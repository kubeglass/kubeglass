// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	utilerrors "k8s.io/apimachinery/pkg/util/errors"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// StartNote says why KubeGlass didn't start on the kubeconfig's current
// context: Context is that context ("" when the kubeconfig names none),
// Problem why it can't be used, in plain words, and Started the context
// KubeGlass started on instead.
type StartNote struct {
	Context string
	Problem string
	Started string
}

// StartNote is why KubeGlass didn't start on the kubeconfig's current
// context, or nil when it did (or runs in a cluster).
func (km *KubeManager) StartNote() *StartNote {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.startNote
}

// ContextProblem says in plain words why KubeGlass can't build clients for
// context name of cfg, or "" when it can. Nothing is sent to the cluster:
// it is what kubectl would refuse before it connects, such as a client
// certificate file that is gone or a cluster entry the context names that
// isn't in the kubeconfig.
func ContextProblem(cfg *api.Config, name string) string {
	return contextProblem(cfg, name, homePath)
}

// contextProblem is ContextProblem, writing the files it names with path.
func contextProblem(cfg *api.Config, name string, path func(string) string) string {
	kctx := cfg.Contexts[name]
	switch {
	case name == "":
		return "the kubeconfig has no current context"
	case kctx == nil:
		return "it isn't in the kubeconfig"
	}
	// client-go takes a missing entry for an empty one, and says that no
	// configuration has been provided.
	var missing []string
	if cl := cfg.Clusters[kctx.Cluster]; cl == nil {
		missing = append(missing, fmt.Sprintf("its cluster entry %q isn't in the kubeconfig", kctx.Cluster))
	} else if cl.Server == "" {
		missing = append(missing, fmt.Sprintf("its cluster entry %q has no server address", kctx.Cluster))
	}
	if kctx.AuthInfo != "" && cfg.AuthInfos[kctx.AuthInfo] == nil {
		missing = append(missing, fmt.Sprintf("its user entry %q isn't in the kubeconfig", kctx.AuthInfo))
	}
	if len(missing) > 0 {
		return strings.Join(missing, "; ")
	}
	_, err := clientcmd.NewNonInteractiveClientConfig(*cfg, name, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err == nil {
		return ""
	}
	return plainConfigError(err, path)
}

// ContextProblemNow is ContextProblem for context name of the kubeconfig
// as it is now, or "" when KubeGlass can build clients for it or can't
// read the kubeconfig. It reads the kubeconfig: for after building the
// clients failed, not for every request. A file outside the home folder
// is named by its whole path with fullPaths, else by its name only, for
// someone other than the person who runs KubeGlass.
func ContextProblemNow(name string, fullPaths bool) string {
	raw, err := loadRawKubeconfig()
	if err != nil {
		return ""
	}
	path := homePath
	if !fullPaths {
		path = fileName
	}
	return contextProblem(raw, name, path)
}

// fileName is path under the home folder with ~ (homePath), and else its
// file's name only, without the folders it is in.
func fileName(path string) string {
	if p := homePath(path); p != path {
		return p
	}
	return filepath.Base(path)
}

var (
	// unreadableFile is client-go's error for a file a cluster or user
	// entry names that it couldn't read.
	unreadableFile = regexp.MustCompile(`^unable to read (client-cert|client-key|certificate-authority) (.+) for .+ due to `)
	// missingEntry is client-go's error for a cluster or user entry a
	// context names that the kubeconfig hasn't.
	missingEntry = regexp.MustCompile(`^(?:(user|cluster) "(.*)" was not found for context|(auth info|cluster) "(.*)" does not exist)`)
	// noServer is client-go's error for a cluster entry without a server.
	noServer = regexp.MustCompile(`^no server found for cluster "(.*)"`)
)

var fileKinds = map[string]string{
	"client-cert":           "client certificate",
	"client-key":            "client key",
	"certificate-authority": "CA certificate",
}

// plainConfigError puts client-go's error for a kubeconfig context it
// can't build a client config for in plain words: "the client certificate
// ~/.kube/work.crt doesn't exist" for "invalid configuration: [unable to
// read client-cert /home/me/.kube/work.crt for work due to open ...: no
// such file or directory]", writing the files it names with path. An error
// it doesn't know is given as it is, without client-go's "invalid
// configuration" prefix.
func plainConfigError(err error, path func(string) string) string {
	if clientcmd.IsEmptyConfig(err) {
		return "it has no cluster to connect to"
	}
	errs := []error{err}
	var agg utilerrors.Aggregate
	if errors.As(err, &agg) {
		errs = agg.Errors()
	}
	parts := make([]string, 0, len(errs))
	seen := map[string]bool{}
	for _, e := range errs {
		if p := plainOne(e, path); !seen[p] {
			seen[p] = true
			parts = append(parts, p)
		}
	}
	return strings.Join(parts, "; ")
}

func plainOne(err error, pathOf func(string) string) string {
	msg := strings.TrimPrefix(err.Error(), "invalid configuration: ")
	if m := unreadableFile.FindStringSubmatch(msg); m != nil {
		what, path := fileKinds[m[1]], pathOf(m[2])
		if errors.Is(err, fs.ErrNotExist) {
			return fmt.Sprintf("the %s %s doesn't exist", what, path)
		}
		var pe *fs.PathError
		if errors.As(err, &pe) {
			return fmt.Sprintf("the %s %s can't be read: %v", what, path, pe.Err)
		}
		return fmt.Sprintf("the %s %s can't be read", what, path)
	}
	if m := missingEntry.FindStringSubmatch(msg); m != nil {
		kind, name := m[1], m[2]
		if kind == "" {
			kind, name = m[3], m[4]
		}
		if kind == "auth info" {
			kind = "user"
		}
		return fmt.Sprintf("its %s entry %q isn't in the kubeconfig", kind, name)
	}
	if m := noServer.FindStringSubmatch(msg); m != nil {
		return fmt.Sprintf("its cluster entry %q has no server address", m[1])
	}
	return msg
}

// homePath writes path under the home folder with ~, as people write it.
func homePath(path string) string {
	home, err := os.UserHomeDir()
	// A home of "/", as a container's UID that isn't in /etc/passwd
	// gets, is none: every path would be under it.
	if err != nil || home == "" || filepath.Clean(home) == string(filepath.Separator) {
		return path
	}
	if rel, err := filepath.Rel(home, path); err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
		return filepath.Join("~", rel)
	}
	return path
}
