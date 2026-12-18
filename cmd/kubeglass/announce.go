// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"fmt"
	"io"
	"net"
	"os"
	"slices"
	"strings"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/version"
)

// maxListedContexts is how many context names the start-up summary lists
// before it only gives the count.
const maxListedContexts = 5

// announcer tells the person at the terminal where KubeGlass is running and
// opens it in their browser. Outside quiet mode the log says the same, so
// it prints nothing.
type announcer struct {
	out         io.Writer
	cfg         *config.AppConfig
	quiet       bool
	openBrowser bool
	opened      bool
	logPath     string
	target      launchTarget
	forget      func()
	// warnings are the configuration's (config.LoadConfig), printed with
	// the summary: in quiet mode the log at the terminal has errors only.
	warnings []string
	// shell says whether the shell on this computer is on, or why it
	// stayed off; "" when --local-shell didn't ask for it.
	shell string
}

func newAnnouncer(cfg *config.AppConfig, opts runOptions, logPath string, warnings []string) *announcer {
	return &announcer{out: os.Stdout, cfg: cfg, quiet: opts.quiet, openBrowser: opts.openBrowser, logPath: logPath, target: opts.target, forget: func() {}, warnings: warnings}
}

// ready announces the server with its clusters, the shell on this computer
// when --local-shell asked for it (on, or off and why), and why it started
// on another context than the kubeconfig's current one, when it did.
func (a *announcer) ready(km *k8s.KubeManager, shellOn bool, shellWhy string) {
	var lines []string
	if km != nil {
		if contexts, err := km.ListContexts(); err == nil && len(contexts) > 0 {
			lines = append(lines, "Clusters: "+describeContexts(contexts))
		}
	}
	switch {
	case shellOn:
		a.shell = "Shell on this computer: on. The dock can run commands here as you."
	case shellWhy != "":
		a.shell = "Shell on this computer: off, because " + shellWhy + "."
	}
	if km != nil {
		if note := km.StartNote(); note != nil {
			lines = append(lines, describeStartNote(note))
		}
	}
	a.announce("", lines...)
}

// describeStartNote says why KubeGlass started on note.Started.
func describeStartNote(note *k8s.StartNote) string {
	if note.Context == "" {
		return fmt.Sprintf("The kubeconfig has no current context; KubeGlass started on %s. kubectl has none either.", note.Started)
	}
	return fmt.Sprintf("The kubeconfig's current context %s can't be used: %s. KubeGlass started on %s.", note.Context, note.Problem, note.Started)
}

// waiting announces setup mode, which shows how to add a cluster. kind,
// minikube and colima write to the kubeconfig, so for one that can't be
// read (unreadable) they would fail on it as kubectl does.
func (a *announcer) waiting(reason, kubeconfigPath string, unreadable bool) {
	add := "Add a cluster in the browser, or start one (kind, minikube, colima)."
	if unreadable {
		add = "Fix the file, or add a cluster in the browser, which can move the file aside first."
	}
	a.announce(reason, add,
		"KubeGlass continues as soon as "+tildePath(kubeconfigPath)+" has a usable context.")
}

// demo announces demo mode.
func (a *announcer) demo() {
	a.announce("", "Demo mode: sample data, nothing is read from a cluster.")
}

func (a *announcer) announce(headline string, lines ...string) {
	url := browserURL(a.cfg)
	page := launchURL(a.cfg, a.target)
	a.forget()
	a.forget = recordURL(url, a.cfg.DataDir)
	if a.quiet {
		w := a.out
		fmt.Fprintf(w, "\nKubeGlass %s is running at %s\n", version.GetVersionInfo().Version, url)
		if headline != "" {
			fmt.Fprintf(w, "\n%s\n", headline)
		}
		for _, l := range append(lines, a.configLines()...) {
			fmt.Fprintln(w, l)
		}
		if page != url && headline == "" {
			fmt.Fprintf(w, "Opening %s\n", page)
		}
		if a.logPath != "" {
			fmt.Fprintf(w, "Log: %s\n", tildePath(a.logPath))
		}
		fmt.Fprintf(w, "Press Ctrl+C to stop.\n\n")
	}
	if a.openBrowser && !a.opened {
		a.opened = true
		// Setup mode shows the setup screen; the page comes once there is a cluster.
		if headline != "" {
			page = url
		}
		openBrowser(page)
	}
}

// configLines say what the configuration changes about who can reach
// KubeGlass and what it may do, and its warnings.
func (a *announcer) configLines() []string {
	c := a.cfg
	var lines []string
	if c.ConfigFile != "" {
		lines = append(lines, "Config file: "+tildePath(c.ConfigFile))
	}
	if c.ListensBeyondThisComputer() {
		where := listenText(c.ListenAddr())
		if c.AuthMode == "local" {
			lines = append(lines, "Other computers can reach it: it listens on "+where+", with no sign-in.")
		} else {
			lines = append(lines, fmt.Sprintf("Other computers can reach it: it listens on %s, and people sign in (auth_mode %s).", where, c.AuthMode))
		}
	}
	if a.shell != "" {
		lines = append(lines, a.shell)
	}
	if c.ReadOnly {
		lines = append(lines, "Read-only: changes, shells and port forwards are refused.")
	}
	if origins := c.CORSOrigins(); len(origins) > 0 {
		lines = append(lines, "Other sites allowed to call it from your browser (cors_allowed_origins): "+strings.Join(origins, ", "))
	}
	for _, w := range a.warnings {
		lines = append(lines, "Warning: "+w)
	}
	return lines
}

// listenText names a listen address for people: every network for all
// interfaces, else the address.
func listenText(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if ip := net.ParseIP(host); host == "" || (ip != nil && ip.IsUnspecified()) {
		return "every network this computer is on (port " + port + ")"
	}
	return addr
}

// stopped removes the recorded address.
func (a *announcer) stopped() { a.forget() }

// describeContexts summarizes the kubeconfig contexts, current one first.
func describeContexts(contexts []k8s.ContextInfo) string {
	var current string
	names := make([]string, 0, len(contexts))
	for _, c := range contexts {
		if c.IsCurrent {
			current = c.Name + " (current)"
		} else {
			names = append(names, c.Name)
		}
	}
	slices.Sort(names)
	if current != "" {
		names = append([]string{current}, names...)
	}
	if len(names) > maxListedContexts {
		return fmt.Sprintf("%s and %d more", strings.Join(names[:maxListedContexts], ", "), len(names)-maxListedContexts)
	}
	return strings.Join(names, ", ")
}
