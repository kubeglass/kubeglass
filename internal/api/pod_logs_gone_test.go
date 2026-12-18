// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// After a restart the kubelet may answer a previous container's log with
// its note that the log is gone. That is no line the app wrote (the
// Overview showed it as the last log line), so the log is empty.
func TestPodLogs_KubeletsNoteThatTheLogIsGoneIsNoLog(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("a line the app wrote\n", 40)
	for body, want := range map[string]string{
		"unable to retrieve container logs for docker://3f2a9c01b2d4": "",
		"started\nlistening on :8080\n":                               "started\nlistening on :8080\n",
		long:                                                          long,
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, body)
		}))
		cs, _ := realClients(t, srv.URL)
		_, router := testAPIRouter(t)
		req := httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/log?previous=true", nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Clientset: cs}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		srv.Close()
		if rec.Code != http.StatusOK || rec.Body.String() != want {
			t.Errorf("log %.30q: %d %.40q, want %.40q", body, rec.Code, rec.Body.String(), want)
		}
	}
}
