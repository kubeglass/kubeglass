// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// apiServerWanting is an API server that answers /version to the bearer
// token want and refuses any other, as one with anonymous access off does.
func apiServerWanting(t *testing.T, want string) *httptest.Server {
	t.Helper()
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "Bearer "+want {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","message":"Unauthorized","reason":"Unauthorized","code":401}`)
			return
		}
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
		default:
			_, _ = io.WriteString(w, `{"kind":"NamespaceList","apiVersion":"v1","items":[]}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func caOf(srv *httptest.Server) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}))
}

// A connection by token that fails says why, and never with 401 or 403,
// which the browser takes for its own sign-in or the current cluster
// refusing KubeGlass.
func TestConnectToken_SaysWhyItFailed(t *testing.T) {
	srv := apiServerWanting(t, "good")
	useKubeconfig(t, "apiVersion: v1\nkind: Config\n")
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	r := connectRouter(t)

	for _, tc := range []struct {
		name, body string
		status     int
		code, says string
	}{
		{"untrusted certificate", `{"server":"` + srv.URL + `","token":"good"}`, http.StatusBadRequest, "cert_untrusted", "certificate"},
		{"refused token", `{"server":"` + srv.URL + `","token":"bad","caCert":` + jsonString(caOf(srv)) + `}`, http.StatusBadRequest, "token_refused", "refused"},
		{"nothing there", `{"server":"` + closed.URL + `","token":"good"}`, http.StatusBadGateway, "unreachable", "answer"},
	} {
		rec := apiPost(t, r, "/api/v1/connect/token", tc.body)
		var body struct{ Error, Message string }
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		if rec.Code != tc.status || body.Error != tc.code || !strings.Contains(strings.ToLower(body.Message), tc.says) {
			t.Errorf("%s: %d %s %q, want %d %s saying %q", tc.name, rec.Code, body.Error, body.Message, tc.status, tc.code, tc.says)
		}
	}

	rec := apiPost(t, r, "/api/v1/connect/token", `{"server":"`+srv.URL+`","token":"good","caCert":`+jsonString(caOf(srv))+`}`)
	requireStatus(t, rec, http.StatusOK)
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
