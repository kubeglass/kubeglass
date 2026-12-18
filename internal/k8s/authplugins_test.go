// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// A context whose user is the legacy oidc auth-provider (what Connect's SSO
// saves, and what many kubeconfigs from identity providers hold) opens: the
// clients are built and send the id token as a bearer token.
func TestGetClusterClient_OIDCAuthProvider(t *testing.T) {
	payload, err := json.Marshal(map[string]any{
		"iss": "https://idp.example",
		"aud": "kubeglass",
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatal(err)
	}
	enc := base64.RawURLEncoding
	idToken := enc.EncodeToString([]byte(`{"alg":"none"}`)) + "." + enc.EncodeToString(payload) + "." + enc.EncodeToString([]byte("sig"))

	var auth atomic.Value
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"major":"1","minor":"35","gitVersion":"v1.35.0"}`))
	}))
	t.Cleanup(srv.Close)
	ca := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})

	path := filepath.Join(t.TempDir(), "config")
	kubeconfig := fmt.Sprintf(`apiVersion: v1
kind: Config
current-context: sso
clusters:
- name: sso-cluster
  cluster:
    server: %s
    certificate-authority-data: %s
users:
- name: sso-user
  user:
    auth-provider:
      name: oidc
      config:
        idp-issuer-url: https://idp.example
        client-id: kubeglass
        id-token: %s
        refresh-token: refresh
contexts:
- name: sso
  context: {cluster: sso-cluster, user: sso-user}
`, srv.URL, base64.StdEncoding.EncodeToString(ca), idToken)
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	t.Setenv("KUBERNETES_SERVICE_HOST", "")

	km, err := NewKubeManager()
	if err != nil {
		t.Fatalf("NewKubeManager: %v", err)
	}
	cc, err := km.GetClusterClient("sso")
	if err != nil {
		t.Fatalf("GetClusterClient: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := cc.Clientset.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(ctx); err != nil {
		t.Fatalf("GET /version: %v", err)
	}
	if got, want := auth.Load(), "Bearer "+idToken; got != want {
		t.Fatalf("Authorization = %v, want the id token as a bearer token", got)
	}
}
