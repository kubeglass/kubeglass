// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/rs/zerolog/log"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
)

// clusterPollInterval is how often setup mode checks for a usable kubeconfig.
const clusterPollInterval = 3 * time.Second

// waitForCluster runs when no cluster is configured. It serves the UI, which
// shows a setup screen, and returns once a usable kubeconfig exists: either
// one the user pasted into the UI, or one written by a tool such as
// `kind create cluster`. The caller then starts the normal server on the same
// port.
func waitForCluster(ctx context.Context, cfg *config.AppConfig, ln net.Listener, ui *announcer, cause error) (*k8s.KubeManager, error) {
	kubeconfigPath := clientcmd.NewDefaultPathOptions().GetDefaultFilename()
	reason := describeKubeconfigProblem(kubeconfigPath, cause)
	unreadable := unreadableKubeconfig(kubeconfigPath) != nil
	log.Warn().Err(cause).Str("kubeconfig", kubeconfigPath).Msg("No usable Kubernetes cluster; waiting for one")

	added := make(chan struct{}, 1)
	router := http.NewServeMux()
	router.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(version.HTTPHeader, version.GetVersionInfo().Version)
		writeSetupJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	router.HandleFunc("GET /readyz", func(w http.ResponseWriter, _ *http.Request) {
		writeSetupJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "waiting for a Kubernetes cluster"})
	})
	router.HandleFunc("GET /api/v1/demo-config", func(w http.ResponseWriter, _ *http.Request) {
		// The file may have contexts, none of which can be used; the setup
		// screen offers them, marks the current one and says what is wrong
		// with each. Read each time: a tool may add one, or fix one.
		contexts, current, problems := kubeconfigContexts(kubeconfigPath)
		unreadable := unreadableKubeconfig(kubeconfigPath) != nil
		answer := map[string]any{
			"demoMode":          false,
			"waitingForCluster": true,
			"reason":            describeKubeconfigProblem(kubeconfigPath, cause),
			"kubeconfigPath":    kubeconfigPath,
			"contexts":          contexts,
			"currentContext":    current,
			"problems":          problems,
		}
		// A file nothing can read: the screen offers to move it aside, not
		// local clusters, whose tools fail on it as kubectl does.
		if unreadable {
			answer["unreadable"] = true
			answer["moveAside"] = moveAsideCommand(kubeconfigPath)
		}
		writeSetupJSON(w, http.StatusOK, answer)
	})
	// The page's connection check asks it every few seconds; a 503 would log a console error each time.
	router.HandleFunc("GET /api/v1/cluster/reach", func(w http.ResponseWriter, _ *http.Request) {
		writeSetupJSON(w, http.StatusOK, map[string]any{"data": map[string]bool{"waitingForCluster": true}})
	})
	router.HandleFunc("POST /api/v1/setup/kubeconfig", func(w http.ResponseWriter, r *http.Request) {
		handleAddKubeconfig(w, r, added)
	})
	router.HandleFunc("POST /api/v1/setup/use-context", func(w http.ResponseWriter, r *http.Request) {
		handleUseContext(w, r, added)
	})
	for _, prefix := range []string{"/api/", "/ws/"} {
		router.HandleFunc(prefix, func(w http.ResponseWriter, _ *http.Request) {
			writeSetupJSON(w, http.StatusServiceUnavailable, map[string]string{
				"error":   "no_cluster",
				"message": "KubeGlass is waiting for a Kubernetes cluster.",
			})
		})
	}
	serveEmbeddedUI(router, cfg.BasePath)

	srv := &http.Server{
		// It takes a kubeconfig, which can run commands through exec
		// credentials, without a login: answer only to this machine's names.
		Handler: middleware.Chain(router, middleware.HostGuard(cfg.AllowedHostList()), middleware.SecurityHeaders(nil, middleware.ForBasePath(cfg.BasePath)),
			middleware.BasePath(cfg.BasePath, middleware.RootPaths{Probes: []string{"/healthz", "/readyz"}})),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
	}
	serverErr := make(chan error, 1)
	util.SafeGoNamed("setup-server", func() { serverErr <- srv.Serve(ln) })
	ui.waiting(reason, kubeconfigPath, unreadable)
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	ticker := time.NewTicker(clusterPollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case err := <-serverErr:
			return nil, fmt.Errorf("setup server: %w", err)
		case <-added:
		case <-ticker.C:
		}
		if km, err := k8s.NewKubeManager(); err == nil {
			log.Info().Str("context", km.CurrentContext()).Msg("Found a Kubernetes cluster; starting")
			return km, nil
		}
	}
}

// loadKubeconfigFile reads the kubeconfig at path, with the files its
// entries name relative to it made absolute, as kubectl reads them.
func loadKubeconfigFile(path string) (*api.Config, error) {
	cfg, err := clientcmd.LoadFromFile(path)
	if err != nil {
		return nil, err
	}
	if err := clientcmd.ResolveLocalPaths(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

// unreadableKubeconfig says why the kubeconfig at path is there but can't
// be read, as a file that isn't valid YAML, or nil when it reads or isn't
// there.
func unreadableKubeconfig(path string) error {
	_, err := clientcmd.LoadFromFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// plainParseError is a kubeconfig's parse error without client-go's
// prefixes: "yaml: line 6: did not find expected key".
func plainParseError(err error) string {
	msg := err.Error()
	for _, prefix := range []string{"error converting YAML to JSON: ", "error loading config file "} {
		msg = strings.TrimPrefix(msg, prefix)
	}
	return msg
}

// moveAsideCommand is the command that moves the kubeconfig at path aside,
// for a new one to take its place.
func moveAsideCommand(path string) string {
	p := tildePath(path)
	return "mv " + p + " " + p + ".broken"
}

// describeKubeconfigProblem explains in plain words why no cluster could be
// loaded from path. KubeGlass starts on any context that can be used
// (k8s.NewKubeManager), so with contexts, none can.
func describeKubeconfigProblem(path string, cause error) string {
	if parseErr := unreadableKubeconfig(path); parseErr != nil {
		return fmt.Sprintf("%s can't be read (%s), so kubectl can't read it either. Fix it, or move it aside: %s.", tildePath(path), plainParseError(parseErr), moveAsideCommand(path))
	}
	cfg, err := loadKubeconfigFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return "There is no kubeconfig file yet."
	case err != nil:
		return "The kubeconfig file could not be read: " + err.Error() + "."
	case len(cfg.Contexts) == 0:
		return "The kubeconfig file has no contexts."
	case cfg.CurrentContext == "":
		return "The kubeconfig file has no current context, and none of its contexts can be used."
	case cfg.Contexts[cfg.CurrentContext] == nil:
		return fmt.Sprintf("The kubeconfig's current context, %s, isn't in it, and none of its contexts can be used.", cfg.CurrentContext)
	}
	if problem := k8s.ContextProblem(cfg, cfg.CurrentContext); problem != "" {
		return fmt.Sprintf("None of the kubeconfig's contexts can be used. Its current context, %s, can't be used because %s.", cfg.CurrentContext, problem)
	}
	return "The kubeconfig file could not be used: " + cause.Error()
}

// kubeconfigContexts lists the contexts in the kubeconfig at path, sorted,
// with its current-context and, by name, what is wrong with each one that
// can't be used (k8s.ContextProblem); none when it is missing or can't be
// read.
func kubeconfigContexts(path string) (names []string, current string, problems map[string]string) {
	problems = map[string]string{}
	cfg, err := loadKubeconfigFile(path)
	if err != nil {
		return []string{}, "", problems
	}
	names = make([]string, 0, len(cfg.Contexts))
	for name := range cfg.Contexts {
		names = append(names, name)
		if p := k8s.ContextProblem(cfg, name); p != "" {
			problems[name] = p
		}
	}
	sort.Strings(names)
	return names, cfg.CurrentContext, problems
}

// handleUseContext makes one of the kubeconfig's contexts the current one,
// for a kubeconfig that has contexts but no usable current context. Like
// adding a kubeconfig, it only accepts JSON from this machine.
func handleUseContext(w http.ResponseWriter, r *http.Request, added chan<- struct{}) {
	if !fromThisMachine(r) {
		writeSetupJSON(w, http.StatusForbidden, map[string]string{
			"error":   "forbidden",
			"message": "The kubeconfig can only be changed from the machine KubeGlass runs on.",
		})
		return
	}
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		writeSetupJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "bad_request", "message": "Content-Type must be application/json"})
		return
	}
	var body struct {
		Context string `json:"context"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body); err != nil || body.Context == "" {
		writeSetupJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request", "message": "a context name is required"})
		return
	}
	if err := useContext(clientcmd.NewDefaultPathOptions(), body.Context); err != nil {
		code := "invalid_context"
		if errors.Is(err, errUnusableContext) {
			code = "unusable_context"
		}
		writeSetupJSON(w, http.StatusBadRequest, map[string]string{"error": code, "message": err.Error()})
		return
	}
	log.Info().Str("context", body.Context).Msg("Current context chosen on the setup screen")
	select {
	case added <- struct{}{}:
	default:
	}
	writeSetupJSON(w, http.StatusOK, map[string]string{"context": body.Context})
}

// errUnusableContext is useContext's error for a context KubeGlass can't
// build clients for.
var errUnusableContext = errors.New("context can't be used")

// useContext sets the current context of the kubeconfig managed by opts,
// as `kubectl config use-context` does, unless it can't be used: the file
// isn't changed then, and the error says why.
func useContext(opts *clientcmd.PathOptions, name string) error {
	cfg, err := opts.GetStartingConfig()
	if err != nil {
		return fmt.Errorf("reading the kubeconfig: %w", err)
	}
	if cfg.Contexts[name] == nil {
		return fmt.Errorf("the kubeconfig has no context named %q", name)
	}
	if problem := k8s.ContextProblem(cfg, name); problem != "" {
		return fmt.Errorf("%w: %s can't be used because %s. The kubeconfig wasn't changed", errUnusableContext, name, problem)
	}
	cfg.CurrentContext = name
	if err := clientcmd.ModifyConfig(opts, *cfg, true); err != nil {
		return fmt.Errorf("saving the kubeconfig: %w", err)
	}
	return nil
}

// handleAddKubeconfig merges a pasted kubeconfig into the user's kubeconfig
// file. Setup mode runs before authentication is configured, so it only
// accepts requests from this machine.
func handleAddKubeconfig(w http.ResponseWriter, r *http.Request, added chan<- struct{}) {
	if !fromThisMachine(r) {
		writeSetupJSON(w, http.StatusForbidden, map[string]string{
			"error":   "forbidden",
			"message": "A kubeconfig can only be added from the machine KubeGlass runs on.",
		})
		return
	}
	// Requiring JSON makes browsers send a CORS preflight for cross-site
	// requests, which this server does not answer.
	if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") {
		writeSetupJSON(w, http.StatusUnsupportedMediaType, map[string]string{"error": "bad_request", "message": "Content-Type must be application/json"})
		return
	}
	var body struct {
		Kubeconfig string `json:"kubeconfig"`
		// MoveAside moves the kubeconfig file aside first when it can't be
		// read, which the person agreed to on the setup screen.
		MoveAside bool `json:"moveAside"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&body); err != nil {
		writeSetupJSON(w, http.StatusBadRequest, map[string]string{"error": "bad_request", "message": "invalid JSON"})
		return
	}

	opts := clientcmd.NewDefaultPathOptions()
	path := opts.GetDefaultFilename()
	movedTo := ""
	if parseErr := unreadableKubeconfig(path); parseErr != nil {
		// Merging reads the file first, and fails on it.
		if !body.MoveAside {
			writeSetupJSON(w, http.StatusConflict, map[string]string{
				"error":   "unreadable_kubeconfig",
				"message": fmt.Sprintf("%s can't be read (%s), so this kubeconfig can't be added to it. Fix it, or move it aside and save this one in its place.", tildePath(path), plainParseError(parseErr)),
			})
			return
		}
		to, err := moveAside(path, time.Now())
		if err != nil {
			writeSetupJSON(w, http.StatusInternalServerError, map[string]string{"error": "move_failed", "message": err.Error()})
			return
		}
		movedTo = to
		log.Warn().Str("from", path).Str("to", to).Msg("Moved a kubeconfig that can't be read aside, as asked on the setup screen")
	}

	contextName, err := mergeKubeconfig(opts, []byte(body.Kubeconfig))
	if err != nil {
		answer := map[string]string{"error": "invalid_kubeconfig", "message": err.Error()}
		if movedTo != "" {
			// The old file stays where it went; the screen says where.
			answer["movedTo"] = movedTo
		}
		writeSetupJSON(w, http.StatusBadRequest, answer)
		return
	}
	log.Info().Str("context", contextName).Msg("Kubeconfig added from the setup screen")
	select {
	case added <- struct{}{}:
	default:
	}
	answer := map[string]string{"context": contextName}
	if movedTo != "" {
		answer["movedTo"] = movedTo
	}
	writeSetupJSON(w, http.StatusOK, answer)
}

// moveAside renames the kubeconfig at path to path.broken-<time>, with a
// number after it when that is taken, and returns the new name.
func moveAside(path string, now time.Time) (string, error) {
	base := path + ".broken-" + now.Format("20060102-150405")
	to := base
	for i := 2; ; i++ {
		if _, err := os.Lstat(to); errors.Is(err, os.ErrNotExist) {
			break
		}
		to = fmt.Sprintf("%s-%d", base, i)
	}
	if err := os.Rename(path, to); err != nil {
		return "", fmt.Errorf("moving the kubeconfig aside: %w", err)
	}
	return to, nil
}

// mergeKubeconfig adds the clusters, users and contexts from raw to the
// kubeconfig managed by opts and returns the context KubeGlass will use.
// Existing entries are never replaced; a name clash is an error.
func mergeKubeconfig(opts *clientcmd.PathOptions, raw []byte) (string, error) {
	incoming, err := clientcmd.Load(raw)
	if err != nil {
		return "", fmt.Errorf("not a valid kubeconfig: %w", err)
	}
	if incoming.CurrentContext == "" && len(incoming.Contexts) == 1 {
		for name := range incoming.Contexts {
			incoming.CurrentContext = name
		}
	}
	if incoming.CurrentContext == "" {
		return "", errors.New("the kubeconfig has no current-context")
	}
	if err := clientcmd.Validate(*incoming); err != nil {
		return "", err
	}

	existing, err := opts.GetStartingConfig()
	if err != nil {
		return "", fmt.Errorf("reading the existing kubeconfig: %w", err)
	}
	var clashes []string
	clashes = append(clashes, addAll(existing.Clusters, incoming.Clusters, "cluster")...)
	clashes = append(clashes, addAll(existing.AuthInfos, incoming.AuthInfos, "user")...)
	clashes = append(clashes, addAll(existing.Contexts, incoming.Contexts, "context")...)
	if len(clashes) > 0 {
		return "", fmt.Errorf("the kubeconfig already has %s; rename them and try again", strings.Join(clashes, ", "))
	}
	if existing.CurrentContext == "" || existing.Contexts[existing.CurrentContext] == nil {
		existing.CurrentContext = incoming.CurrentContext
	}
	if err := clientcmd.ModifyConfig(opts, *existing, true); err != nil {
		return "", fmt.Errorf("saving the kubeconfig: %w", err)
	}
	return existing.CurrentContext, nil
}

// addAll copies entries from src into dst and returns the names that already
// existed. Nothing is copied when there is a clash.
func addAll[T any](dst, src map[string]*T, kind string) []string {
	var clashes []string
	for name := range src {
		if _, ok := dst[name]; ok {
			clashes = append(clashes, fmt.Sprintf("a %s named %q", kind, name))
		}
	}
	if len(clashes) == 0 {
		for name, v := range src {
			dst[name] = v
		}
	}
	return clashes
}

// fromThisMachine reports whether r comes from the machine KubeGlass runs
// on: a loopback address, and no header a proxy adds. A reverse proxy on the
// same machine connects from 127.0.0.1 for every visitor.
func fromThisMachine(r *http.Request) bool {
	return middleware.ProxyHeader(r) == "" && isLoopback(r.RemoteAddr)
}

func isLoopback(remoteAddr string) bool { return middleware.IsLoopbackAddr(remoteAddr) }

func writeSetupJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
