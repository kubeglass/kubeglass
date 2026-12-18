// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/config"
)

// testFlags is the part of main's flag set that the target uses.
func testFlags() (*flag.FlagSet, *launchTarget, *bool) {
	fs := flag.NewFlagSet("kubeglass", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var target launchTarget
	fs.StringVar(&target.Context, "context", "", "")
	fs.StringVar(&target.Namespace, "namespace", "", "")
	fs.StringVar(&target.Namespace, "n", "", "")
	noBrowser := fs.Bool("no-browser", false, "")
	return fs, &target, noBrowser
}

func TestParseCommandLine(t *testing.T) {
	tests := []struct {
		args      []string
		arg       string
		ctx, ns   string
		noBrowser bool
	}{
		{args: nil},
		{args: []string{"pods"}, arg: "pods"},
		// Flags after the kind, as people type them.
		{args: []string{"deploy", "-n", "shop"}, arg: "deploy", ns: "shop"},
		{args: []string{"--context", "prod", "deploy", "--namespace=shop", "--no-browser"}, arg: "deploy", ctx: "prod", ns: "shop", noBrowser: true},
		{args: []string{"-n", "kube-system", "po/coredns-1"}, arg: "po/coredns-1", ns: "kube-system"},
		{args: []string{"--context=colima"}, ctx: "colima"},
	}
	for _, tt := range tests {
		fs, target, noBrowser := testFlags()
		arg, err := parseCommandLine(fs, tt.args)
		if err != nil {
			t.Errorf("%v: %v", tt.args, err)
			continue
		}
		if arg != tt.arg || target.Context != tt.ctx || target.Namespace != tt.ns || *noBrowser != tt.noBrowser {
			t.Errorf("%v: got arg %q ctx %q ns %q no-browser %v", tt.args, arg, target.Context, target.Namespace, *noBrowser)
		}
	}
}

func TestParseCommandLineErrors(t *testing.T) {
	fs, _, _ := testFlags()
	var extra *extraArgsError
	if _, err := parseCommandLine(fs, []string{"pods", "deploy"}); !errors.As(err, &extra) || !strings.Contains(err.Error(), "pods deploy") {
		t.Errorf("two kinds: err = %v", err)
	}
	fs, _, _ = testFlags()
	if _, err := parseCommandLine(fs, []string{"pods", "--contxt", "x"}); err == nil || errors.As(err, &extra) {
		t.Errorf("unknown flag: err = %v, want flag's error", err)
	}
	fs, _, _ = testFlags()
	if _, err := parseCommandLine(fs, []string{"-h"}); !errors.Is(err, flag.ErrHelp) {
		t.Errorf("-h: err = %v", err)
	}
}

func TestParseTargetArg(t *testing.T) {
	good := map[string][2]string{
		"pods":                            {"pods", ""},
		"deploy":                          {"deploy", ""},
		"Deployment":                      {"Deployment", ""},
		"certificates.cert-manager.io":    {"certificates.cert-manager.io", ""},
		"po/web-1":                        {"po", "web-1"},
		"node/ip-10-0-0-1.ec2.internal":   {"node", "ip-10-0-0-1.ec2.internal"},
		"clusterrole/system:aggregate-to": {"clusterrole", "system:aggregate-to"},
	}
	for in, want := range good {
		kind, name, err := parseTargetArg(in)
		if err != nil || kind != want[0] || name != want[1] {
			t.Errorf("%q: got %q %q %v, want %q %q", in, kind, name, err, want[0], want[1])
		}
	}
	for _, in := range []string{"-pods", "po/", "po/web 1", "po/a/b", "../etc", "po/-x"} {
		if _, _, err := parseTargetArg(in); err == nil {
			t.Errorf("%q: no error", in)
		}
	}
}

func TestLaunchTargetPath(t *testing.T) {
	tests := []struct {
		target launchTarget
		want   string
	}{
		{launchTarget{}, "/"},
		{launchTarget{Context: "prod"}, "/?ctx=prod"},
		{launchTarget{Namespace: "shop"}, "/?ns=shop"},
		{launchTarget{Kind: "pods"}, "/resources/pods"},
		{launchTarget{Kind: "deploy", Namespace: "shop", Context: "kind-dev"}, "/resources/deploy?ctx=kind-dev&ns=shop"},
		{launchTarget{Kind: "po", Name: "web-1", Namespace: "shop"}, "/resources/po/shop/web-1?ns=shop"},
		// Without a namespace the UI looks for the name, or opens a cluster-scoped object.
		{launchTarget{Kind: "node", Name: "n1"}, "/resources/node/n1"},
		{launchTarget{Kind: "clusterrole", Name: "system:basic-user"}, "/resources/clusterrole/system:basic-user"},
		{launchTarget{Context: "arn:aws:eks:us-east-1:1:cluster/prod"}, "/?ctx=arn%3Aaws%3Aeks%3Aus-east-1%3A1%3Acluster%2Fprod"},
	}
	for _, tt := range tests {
		if got := tt.target.path(); got != tt.want {
			t.Errorf("%+v: path() = %q, want %q", tt.target, got, tt.want)
		}
	}
	cfg := &config.AppConfig{Port: 8091}
	if got := launchURL(cfg, launchTarget{Kind: "pods"}); got != "http://localhost:8091/resources/pods" {
		t.Errorf("launchURL = %q", got)
	}
	if got := launchURL(cfg, launchTarget{}); got != "http://localhost:8091/" {
		t.Errorf("launchURL without a target = %q", got)
	}
	cfg.BasePath = "/kubeglass"
	if got := browserURL(cfg); got != "http://localhost:8091/kubeglass/" {
		t.Errorf("browserURL under a base path = %q", got)
	}
	if got := launchURL(cfg, launchTarget{Kind: "pods"}); got != "http://localhost:8091/kubeglass/resources/pods" {
		t.Errorf("launchURL under a base path = %q", got)
	}
}

const testKubeconfig = `apiVersion: v1
kind: Config
current-context: colima
clusters:
- name: c
  cluster: {server: "https://127.0.0.1:6443"}
users:
- name: u
  user: {token: t}
contexts:
- name: colima
  context: {cluster: c, user: u}
- name: kind-dev
  context: {cluster: c, user: u}
`

func TestKubeconfigAndContext(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	if err := os.WriteFile(path, []byte(testKubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", "")

	if err := useKubeconfig(filepath.Join(dir, "missing")); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Errorf("missing file: err = %v", err)
	}
	if err := useKubeconfig(dir); err == nil || !strings.Contains(err.Error(), "directory") {
		t.Errorf("directory: err = %v", err)
	}
	if err := useKubeconfig(path); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("KUBECONFIG"); got != path {
		t.Fatalf("KUBECONFIG = %q, want %q", got, path)
	}

	if err := checkContext("kind-dev"); err != nil {
		t.Errorf("kind-dev: %v", err)
	}
	err := checkContext("prod")
	if err == nil || !strings.Contains(err.Error(), `no context "prod"`) || !strings.Contains(err.Error(), "colima, kind-dev") {
		t.Errorf("prod: err = %v, want the missing context and the ones there are", err)
	}
}
