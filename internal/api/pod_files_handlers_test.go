// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func TestParseFileListing(t *testing.T) {
	t.Parallel()
	out := "total|5\n" +
		"directory|4096|drwxr-xr-x|root|root|1700000000|./etc\n" +
		"regular file|12|-rw-r--r--|app|app|1700000100|./a|b.txt\n" +
		"symbolic link|11|lrwxrwxrwx|root|root|1700000200|./current\n" +
		"character special file|0|crw-rw-rw-|root|root|1700000300|./null\n" +
		"garbage line\n" +
		"->./current\n" +
		"/opt/app/v2\n"

	got, total := parseFileListing(out, "/srv")
	if len(got) != 4 || total != 5 {
		t.Fatalf("entries = %d of %d, want 4 of 5: %+v", len(got), total, got)
	}
	want := []PodFileEntry{
		{Name: "etc", Path: "/srv/etc", Type: "directory", Size: 4096, Permissions: "drwxr-xr-x", Owner: "root", Group: "root", ModifiedAt: time.Unix(1700000000, 0).UTC()},
		{Name: "a|b.txt", Path: "/srv/a|b.txt", Type: "file", Size: 12, Permissions: "-rw-r--r--", Owner: "app", Group: "app", ModifiedAt: time.Unix(1700000100, 0).UTC()},
		{Name: "current", Path: "/srv/current", Type: "symlink", Size: 11, Permissions: "lrwxrwxrwx", Owner: "root", Group: "root", ModifiedAt: time.Unix(1700000200, 0).UTC(), Target: "/opt/app/v2"},
		{Name: "null", Path: "/srv/null", Type: "file", Permissions: "crw-rw-rw-", Owner: "root", Group: "root", ModifiedAt: time.Unix(1700000300, 0).UTC()},
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("entry %d = %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestParseFileListing_EmptyDirectory(t *testing.T) {
	t.Parallel()
	if got, total := parseFileListing("", "/"); got == nil || len(got) != 0 || total != 0 {
		t.Errorf("got %v, want an empty (non-nil) list", got)
	}
}

func TestCappedWriter(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	w := &cappedWriter{buf: &buf, max: 5}
	if _, err := w.Write([]byte("abc")); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("defg")); !errors.Is(err, errOutputLimit) {
		t.Errorf("err = %v, want errOutputLimit", err)
	}
	if buf.String() != "abcde" {
		t.Errorf("buffer = %q, want the first 5 bytes", buf.String())
	}
}

// A debug container refused its target's files says why, and what would
// let it read them.
func TestPodExecErrorExplainsADebugContainersTargetFiles(t *testing.T) {
	t.Parallel()
	denied := errors.New("command terminated with exit code 2")
	for _, tc := range []struct {
		path, want string
	}{
		{"/proc/1/root/etc", "root with SYS_PTRACE"},
		{"/proc/1/root", "root with SYS_PTRACE"},
		{"/etc/shadow", "cannot read that path"},
		{"/proc/1/rootfs", "cannot read that path"},
	} {
		rec := httptest.NewRecorder()
		writePodExecError(rec, httptest.NewRequest(http.MethodGet, "/", nil), denied, "sh: cd: can't cd to x: Permission denied", tc.path)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), tc.want) {
			t.Errorf("%s: %d %s, want 403 saying %q", tc.path, rec.Code, rec.Body, tc.want)
		}
	}
}

// The API server answers an exec it refuses with a Status, before the
// stream starts. The executor fails with it as a StatusError, so that a
// pod that is gone, a container it doesn't have and a token that expired
// can be told apart; a proxy's error page stays the error it was.
func TestPodExecutorKeepsTheAPIServersRefusal(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name   string
		code   int
		body   string
		status int32 // of the StatusError, 0 for none
	}{
		{"pod gone", http.StatusNotFound, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"pods \"web-1\" not found","reason":"NotFound","details":{"name":"web-1","kind":"pods"},"code":404}`, 404},
		{"no such container", http.StatusBadRequest, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"container nope is not valid for pod web-1","reason":"BadRequest","code":400}`, 400},
		{"token expired", http.StatusUnauthorized, `{"kind":"Status","apiVersion":"v1","metadata":{},"status":"Failure","message":"Unauthorized","reason":"Unauthorized","code":401}`, 401},
		{"a proxy's page", http.StatusBadGateway, `<html>502 Bad Gateway</html>`, 0},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(tc.code)
			_, _ = io.WriteString(w, tc.body)
		}))
		config := &rest.Config{Host: srv.URL}
		cs, err := kubernetes.NewForConfig(config)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "exec-refusal", Clientset: cs, Config: config}))
		executor, err := testAPIHandler(t).podExecutor(req, "shop", "web-1", &corev1.PodExecOptions{Container: "app", Command: []string{"ls"}, Stdout: true})
		if err != nil {
			t.Fatal(err)
		}
		err = executor.StreamWithContext(context.Background(), remotecommand.StreamOptions{Stdout: io.Discard})
		srv.Close()
		var status apierrors.APIStatus
		switch {
		case err == nil:
			t.Errorf("%s: the exec ran", tc.name)
		case tc.status == 0 && errors.As(err, &status):
			t.Errorf("%s: %v is a Status", tc.name, err)
		case tc.status != 0 && (!errors.As(err, &status) || status.Status().Code != tc.status):
			t.Errorf("%s: %v (%T), want a StatusError with code %d", tc.name, err, err, tc.status)
		}
	}
}

// What the Files view, a download and an upload answer when the API
// server refused the exec: the pod's error, the forbidden one as before.
func TestPodFilesSayWhyTheAPIServerRefusedTheExec(t *testing.T) {
	t.Parallel()
	pods := schema.GroupResource{Resource: "pods"}
	for _, tc := range []struct {
		name string
		err  error
		code int
		says string
	}{
		{"pod gone", apierrors.NewNotFound(pods, "web-1"), http.StatusNotFound, `pods "web-1" not found`},
		{"no such container", apierrors.NewBadRequest("container nope is not valid for pod web-1"), http.StatusBadRequest, "bad request"},
		{"token expired", apierrors.NewUnauthorized("Unauthorized"), http.StatusUnauthorized, "authentication required"},
		{"no exec permission", apierrors.NewForbidden(schema.GroupResource{Resource: "pods/exec"}, "web-1", errors.New(`User "dev" cannot create resource "pods/exec" in API group "" in the namespace "shop"`)), http.StatusForbidden, "pods/exec"},
	} {
		h, router := testAPIRouter(t)
		h.newPodExecutor = (&fakeContainer{check: execResult{err: tc.err}}).executor
		for _, req := range []*http.Request{
			httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files?container=app&path=/tmp", nil),
			httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files/content?container=app&path=/tmp/a.txt", nil),
			httptest.NewRequest(http.MethodGet, downloadURL, nil),
			httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), strings.NewReader("content")),
		} {
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != tc.code || !strings.Contains(errorMessage(t, rec), tc.says) {
				t.Errorf("%s: %s %s: %d %s, want %d saying %q", tc.name, req.Method, req.URL.Path, rec.Code, rec.Body, tc.code, tc.says)
			}
		}
	}
}
