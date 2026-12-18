// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"
)

// An exec the API server refuses fails with its Status as a StatusError;
// any other answer (the kubelet's plain text, a proxy's page) with the
// HTTP status it came with and client-go's words for it.
func TestNewExecutorKeepsWhyTheExecWasRefused(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, contentType, body string
		code                    int
		status                  int32 // of the StatusError, 0 for an UpgradeError
		says                    string
	}{
		{"pod gone", "application/json", `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"pods \"web-1\" not found","reason":"NotFound","details":{"name":"web-1","kind":"pods"},"code":404}`, http.StatusNotFound, 404, `pods "web-1" not found`},
		{"a Status without its code", "application/json", `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"Unauthorized","reason":"Unauthorized"}`, http.StatusUnauthorized, 401, "Unauthorized"},
		{"not running", "text/plain", `container not found ("app")`, http.StatusInternalServerError, 0, `unable to upgrade connection: container not found ("app")`},
		{"a proxy's page", "text/html", `<html>502 Bad Gateway</html>`, http.StatusBadGateway, 0, "502 Bad Gateway"},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", tc.contentType)
			w.WriteHeader(tc.code)
			_, _ = io.WriteString(w, tc.body)
		}))
		u, _ := url.Parse(srv.URL + "/api/v1/namespaces/shop/pods/web-1/exec?command=ls&stdout=true")
		executor, err := NewExecutor(&rest.Config{Host: srv.URL}, u)
		if err != nil {
			t.Fatal(err)
		}
		err = executor.StreamWithContext(context.Background(), remotecommand.StreamOptions{Stdout: io.Discard})
		srv.Close()
		var status apierrors.APIStatus
		var upgrade *UpgradeError
		switch {
		case err == nil:
			t.Errorf("%s: the exec ran", tc.name)
		case tc.status != 0 && (!errors.As(err, &status) || status.Status().Code != tc.status):
			t.Errorf("%s: %v (%T), want a StatusError with code %d", tc.name, err, err, tc.status)
		case tc.status == 0 && (!errors.As(err, &upgrade) || upgrade.StatusCode != tc.code || errors.As(err, &status)):
			t.Errorf("%s: %v (%T), want an UpgradeError with status %d", tc.name, err, err, tc.code)
		case !strings.Contains(err.Error(), tc.says):
			t.Errorf("%s: %q doesn't say %q", tc.name, err, tc.says)
		}
	}
}
