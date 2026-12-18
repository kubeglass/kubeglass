// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"testing"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestHasInteractiveAuth(t *testing.T) {
	t.Parallel()
	exec := func(cmd string) *api.AuthInfo { return &api.AuthInfo{Exec: &api.ExecConfig{Command: cmd}} }
	tests := []struct {
		name string
		auth *api.AuthInfo
		want bool
	}{
		{"token", &api.AuthInfo{Token: "x"}, false},
		{"no auth info", nil, false},
		{"aws", exec("aws"), false},
		{"aws by path", exec("/opt/homebrew/bin/aws"), false},
		{"gke plugin on Windows", exec(`C:\gcloud\gke-gcloud-auth-plugin.exe`), false},
		{"kubelogin", exec("kubelogin"), true},
		{"kubectl oidc-login", exec("kubectl"), true},
		{"custom script", exec("/usr/local/bin/get-token.sh"), true},
	}
	for _, tt := range tests {
		if got := hasInteractiveAuth(tt.auth); got != tt.want {
			t.Errorf("%s: hasInteractiveAuth() = %v, want %v", tt.name, got, tt.want)
		}
	}
}

func TestMayProbe(t *testing.T) {
	t.Parallel()
	km := &KubeManager{}
	quiet := ContextInfo{Name: "eks"}
	oidc := ContextInfo{Name: "aks", InteractiveAuth: true}
	if !km.MayProbe(quiet) {
		t.Error("a context without an interactive plugin should be probed")
	}
	if km.MayProbe(oidc) {
		t.Error("an interactive context nobody opened should not be probed")
	}
	km.MarkOpened("aks")
	if !km.MayProbe(oidc) {
		t.Error("an interactive context should be probed once opened")
	}
}

func TestDetachExecPlugin(t *testing.T) {
	t.Parallel()
	cfg := &rest.Config{ExecProvider: &api.ExecConfig{Command: "kubelogin"}}
	detachExecPlugin(cfg)
	if !cfg.ExecProvider.StdinUnavailable {
		t.Fatal("StdinUnavailable should be set")
	}
	detachExecPlugin(&rest.Config{}) // no exec provider: no panic
	detachExecPlugin(nil)
}
