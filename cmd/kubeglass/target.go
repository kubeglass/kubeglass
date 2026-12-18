// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"k8s.io/client-go/tools/clientcmd"
)

// launchTarget is the page the command line asks for, as in k9s:
// `kubeglass deploy -n shop --context prod`.
type launchTarget struct {
	Context   string
	Namespace string
	// Kind is what the UI accepts in /resources/<kind>: a plural, a kind or
	// a short name ("pods", "Deployment", "po").
	Kind string
	// Name is an object of Kind, from "po/web-1".
	Name string
}

var (
	// kindPattern accepts kubectl's ways to name a kind, including a group
	// ("certificates.cert-manager.io").
	kindPattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$`)
	// namePattern accepts object names, including RBAC names with colons.
	namePattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9._:@-]*[A-Za-z0-9])?$`)
)

// parseTargetArg reads the optional argument: "pods", "deploy" or "po/web-1".
func parseTargetArg(arg string) (kind, name string, err error) {
	kind, name, hasName := strings.Cut(arg, "/")
	if !kindPattern.MatchString(kind) {
		return "", "", fmt.Errorf("%q is not a kind; use a kind such as pods, deploy or svc", arg)
	}
	if hasName && !namePattern.MatchString(name) {
		return "", "", fmt.Errorf("%q is not an object name; write kind/name, such as po/web-1", name)
	}
	return kind, name, nil
}

// path is the address in the UI that shows t, with the cluster and
// namespace in ?ctx= and ?ns= as the UI's own links have them.
func (t launchTarget) path() string {
	p := "/"
	switch {
	case t.Kind != "" && t.Name != "" && t.Namespace != "":
		p = "/resources/" + url.PathEscape(t.Kind) + "/" + url.PathEscape(t.Namespace) + "/" + url.PathEscape(t.Name)
	case t.Kind != "" && t.Name != "":
		// A cluster-scoped object; for a namespaced kind the UI looks for
		// the name in every namespace.
		p = "/resources/" + url.PathEscape(t.Kind) + "/" + url.PathEscape(t.Name)
	case t.Kind != "":
		p = "/resources/" + url.PathEscape(t.Kind)
	}
	q := url.Values{}
	if t.Namespace != "" {
		q.Set("ns", t.Namespace)
	}
	if t.Context != "" {
		q.Set("ctx", t.Context)
	}
	if len(q) == 0 {
		return p
	}
	return p + "?" + q.Encode()
}

// parseCommandLine parses args (without the program name) into the flags
// set on fs and the optional target argument. Flags may come before or
// after the argument, as in `kubeglass deploy -n shop`.
func parseCommandLine(fs *flag.FlagSet, args []string) (string, error) {
	var positional []string
	rest := args
	for {
		if err := fs.Parse(rest); err != nil {
			return "", err
		}
		rest = fs.Args()
		if len(rest) == 0 {
			break
		}
		positional = append(positional, rest[0])
		rest = rest[1:]
	}
	switch len(positional) {
	case 0:
		return "", nil
	case 1:
		return positional[0], nil
	default:
		return "", &extraArgsError{positional}
	}
}

// extraArgsError is a command line with more than one argument.
type extraArgsError struct{ args []string }

func (e *extraArgsError) Error() string {
	return "expected one kind to open, got " + strings.Join(e.args, " ")
}

// useKubeconfig makes every kubeconfig lookup in this process read path,
// as kubectl --kubeconfig does. It checks that the file exists.
func useKubeconfig(path string) error {
	if strings.HasPrefix(path, "~"+string(filepath.Separator)) || path == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			path = filepath.Join(home, strings.TrimPrefix(path, "~"))
		}
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	info, err := os.Stat(abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("kubeconfig %s does not exist", path)
		}
		return fmt.Errorf("kubeconfig %s: %w", path, err)
	}
	if info.IsDir() {
		return fmt.Errorf("kubeconfig %s is a directory, not a file", path)
	}
	return os.Setenv("KUBECONFIG", abs)
}

// checkContext reports whether the kubeconfig has a context named name, and
// if not, which contexts it has.
func checkContext(name string) error {
	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	cfg, err := rules.Load()
	if err != nil {
		return fmt.Errorf("can't read the kubeconfig to find context %q: %w", name, err)
	}
	if _, ok := cfg.Contexts[name]; ok {
		return nil
	}
	names := make([]string, 0, len(cfg.Contexts))
	for n := range cfg.Contexts {
		names = append(names, n)
	}
	slices.Sort(names)
	where := tildePath(kubeconfigFiles(rules))
	if len(names) == 0 {
		return fmt.Errorf("there is no context %q: %s has no contexts", name, where)
	}
	return fmt.Errorf("there is no context %q in %s. Contexts: %s", name, where, strings.Join(names, ", "))
}

// kubeconfigFiles names the files the loading rules read, for messages.
func kubeconfigFiles(rules *clientcmd.ClientConfigLoadingRules) string {
	if rules.ExplicitPath != "" {
		return rules.ExplicitPath
	}
	if len(rules.Precedence) == 1 {
		return rules.Precedence[0]
	}
	return "$KUBECONFIG (" + strings.Join(rules.Precedence, string(os.PathListSeparator)) + ")"
}
