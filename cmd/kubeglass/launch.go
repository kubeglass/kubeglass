// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
)

// portSearchRange is how many ports after the default one KubeGlass tries
// when the default is taken and the user did not pick a port.
const portSearchRange = 10

// errAlreadyRunning means another KubeGlass already serves the address.
var errAlreadyRunning = errors.New("KubeGlass is already running")

// listen binds the server's address. If the port is taken by another
// KubeGlass of the same kind, a demo for a demo, it returns
// errAlreadyRunning. If it is taken by something else and the user did
// not choose the port, it moves to the next free one and updates cfg.Port.
func listen(ctx context.Context, cfg *config.AppConfig, portChosen bool) (net.Listener, error) {
	first := cfg.Port
	for {
		ln, err := new(net.ListenConfig).Listen(ctx, "tcp", cfg.ListenAddr())
		if err == nil {
			return ln, nil
		}
		if !util.IsAddrInUse(err) {
			return nil, err
		}
		inUse := "another program"
		if isKubeGlass(cfg) {
			if isDemo(cfg) == cfg.DemoMode {
				return nil, errAlreadyRunning
			}
			// kubeglass --demo wants the demo, not the cluster's.
			inUse = "a KubeGlass demo"
			if cfg.DemoMode {
				inUse = "a KubeGlass on a cluster"
			}
		}
		if portChosen {
			return nil, fmt.Errorf("port %d is in use by %s", cfg.Port, inUse)
		}
		if cfg.Port >= first+portSearchRange {
			return nil, fmt.Errorf("ports %d to %d are in use; choose another with --port", first, cfg.Port)
		}
		cfg.Port++
	}
}

// isKubeGlass reports whether a KubeGlass answers on cfg's port.
func isKubeGlass(cfg *config.AppConfig) bool {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	scheme := "http"
	if cfg.TLSEnabled {
		scheme = "https"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, scheme+"://"+loopbackAddr(cfg)+"/healthz", nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.Header.Get(version.HTTPHeader) != ""
}

// isDemo reports whether the KubeGlass on cfg's port runs in demo mode,
// as it answers the UI (/api/v1/demo-config).
func isDemo(cfg *config.AppConfig) bool {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	scheme := "http"
	if cfg.TLSEnabled {
		scheme = "https"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, scheme+"://"+loopbackAddr(cfg)+cfg.BasePath+"/api/v1/demo-config", nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	var answer struct {
		DemoMode bool `json:"demoMode"`
	}
	return resp.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&answer) == nil && answer.DemoMode
}

// loopbackAddr is the address to reach this machine's server on.
func loopbackAddr(cfg *config.AppConfig) string {
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(cfg.Port))
}

// browserURL is the address to show people and open in the browser, under
// the base path.
func browserURL(cfg *config.AppConfig) string {
	scheme := "http"
	if cfg.TLSEnabled {
		scheme = "https"
	}
	return fmt.Sprintf("%s://localhost:%d%s/", scheme, cfg.Port, cfg.BasePath)
}

// launchURL is the address to open for target: browserURL with the page.
func launchURL(cfg *config.AppConfig, target launchTarget) string {
	return strings.TrimSuffix(browserURL(cfg), "/") + target.path()
}

// shouldOpenBrowser reports whether starting KubeGlass should open a
// browser tab: only for someone at a terminal on their own desktop.
func shouldOpenBrowser(noBrowser bool) bool {
	switch {
	case noBrowser, !isTerminal():
		return false
	case os.Getenv("KUBEGLASS_NO_BROWSER") != "", os.Getenv("BROWSER") == "none":
		return false
	case os.Getenv("KUBERNETES_SERVICE_HOST") != "", os.Getenv("SSH_CONNECTION") != "", os.Getenv("CI") != "":
		return false
	case runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "":
		return false
	}
	return true
}

// openBrowser opens url in the default browser without waiting for it.
func openBrowser(url string) {
	// The launchers hand the URL to the browser and exit.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	var cmd *exec.Cmd
	switch runtime.GOOS {
	// url comes from browserURL: a localhost address with a port number.
	case "darwin":
		cmd = exec.CommandContext(ctx, "open", url) //nolint:gosec // see above
	case "windows":
		cmd = exec.CommandContext(ctx, "rundll32", "url.dll,FileProtocolHandler", url) //nolint:gosec // see above
	default:
		cmd = exec.CommandContext(ctx, "xdg-open", url) //nolint:gosec // see above
	}
	if err := cmd.Start(); err != nil {
		cancel()
		log.Debug().Err(err).Msg("Could not open a browser")
		return
	}
	go func() {
		defer cancel()
		_ = cmd.Wait()
	}()
}

// A running KubeGlass records its address so that `kubeglass mcp` finds
// it when it is not on the default port: in url in its data directory,
// and in ~/.kubeglass/url, which it reads when the data directory has none,
// unless another KubeGlass that still answers holds that one.

// dataDirURLFile is the url file in dataDir, or "" without one.
func dataDirURLFile(dataDir string) string {
	if dataDir == "" {
		return ""
	}
	return filepath.Join(dataDir, "url")
}

// sharedURLFile is ~/.kubeglass/url, or "" without a home directory.
func sharedURLFile() string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".kubeglass", "url")
}

// recordURL writes url to the url files and returns a function that
// removes those that still hold it.
func recordURL(url, dataDir string) func() {
	var written []string
	for _, path := range []string{dataDirURLFile(dataDir), sharedURLFile()} {
		if path == "" {
			continue
		}
		if held := readURLFile(path); held != "" && held != strings.TrimRight(url, "/") && kubeGlassAt(held) {
			continue // another KubeGlass's, still running
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			continue
		}
		if err := writeFileAtomically(path, []byte(url+"\n")); err == nil {
			written = append(written, path)
		}
	}
	return func() {
		for _, path := range written {
			if readURLFile(path) == strings.TrimRight(url, "/") {
				_ = os.Remove(path)
			}
		}
	}
}

// renameURLFile is os.Rename; tests make it fail.
var renameURLFile = os.Rename

// writeFileAtomically replaces path with data in one step: a temporary
// file beside it, renamed over it. kubeglass mcp reads the url file before
// each call, and a file truncated and written again would read empty in
// between. Where the temporary file can't be made or renamed, as on
// Windows while another program has path open, it writes path in place.
func writeFileAtomically(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".*")
	if err == nil {
		_, err = tmp.Write(data)
		if closeErr := tmp.Close(); err == nil {
			err = closeErr
		}
		if err == nil {
			err = renameURLFile(tmp.Name(), path) // CreateTemp made it 0600
		}
		if err != nil {
			_ = os.Remove(tmp.Name())
		}
	}
	if err != nil {
		return os.WriteFile(path, data, 0o600)
	}
	return nil
}

// recordedURL returns the address a running KubeGlass recorded, or "": the
// one for the data directory KUBEGLASS_DATA_DIR names (defaultDataDir),
// else ~/.kubeglass/url's.
func recordedURL() string {
	for _, path := range []string{dataDirURLFile(defaultDataDir()), sharedURLFile()} {
		if url := readURLFile(path); url != "" {
			return url
		}
	}
	return ""
}

// defaultDataDir is the data directory KUBEGLASS_DATA_DIR names, else the
// configuration's default, for when kubeglass.yaml isn't read.
func defaultDataDir() string {
	if dir := os.Getenv("KUBEGLASS_DATA_DIR"); dir != "" {
		return dir
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		return filepath.Join(home, ".kubeglass", "data")
	}
	return "/var/lib/kubeglass/data"
}

// readURLFile returns the address in a url file, without a trailing slash,
// or "".
func readURLFile(path string) string {
	if path == "" {
		return ""
	}
	b, err := os.ReadFile(path) //nolint:gosec // a url file in the data or home directory
	if err != nil {
		return ""
	}
	return strings.TrimRight(strings.TrimSpace(string(b)), "/")
}

// kubeGlassAt reports whether a KubeGlass answers at url.
func kubeGlassAt(url string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/healthz", nil)
	if err != nil {
		return false
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.Header.Get(version.HTTPHeader) != ""
}

// errNotLoopback refuses to dial an address that isn't this machine's.
var errNotLoopback = errors.New("not a loopback address")

// tlsAnswersAt reports whether a TLS handshake completes at rawURL, an
// https address on this machine, whatever certificate the server presents.
// A KubeGlass whose certificate names the host it serves records a
// localhost address that the certificate doesn't cover, so kubeGlassAt
// gets no answer from it. This only decides the wording of a message:
// nothing is sent over the connection, and no other address is dialed.
func tlsAnswersAt(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme != "https" || u.Port() == "" {
		return false
	}
	dialer := &tls.Dialer{
		NetDialer: &net.Dialer{Control: func(_, address string, _ syscall.RawConn) error {
			if !isLoopback(address) {
				return errNotLoopback
			}
			return nil
		}},
		Config: &tls.Config{
			MinVersion:         tls.VersionTLS12,
			InsecureSkipVerify: true, //nolint:gosec // G402: the handshake only shows that a server answers; nothing is sent
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	conn, err := dialer.DialContext(ctx, "tcp", u.Host)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// tildePath shortens a path under the home directory to ~/...
func tildePath(path string) string {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return path
	}
	if rel, err := filepath.Rel(home, path); err == nil && !strings.HasPrefix(rel, "..") {
		return filepath.Join("~", rel)
	}
	return path
}
