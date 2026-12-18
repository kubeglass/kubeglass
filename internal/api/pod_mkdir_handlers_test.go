// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func mkdirRequest(t *testing.T, h http.Handler, dir string) *httptest.ResponseRecorder {
	t.Helper()
	q := url.Values{"container": {"app"}, "path": {dir}}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/namespaces/shop/pods/web-1/files/mkdir?"+q.Encode(), nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestMkdir_MakesTheDirectoryAndTheOnesAboveIt(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{}
	rec := mkdirRequest(t, uploadRouter(t, c), "/tmp/site/assets")
	requireStatus(t, rec, http.StatusCreated)

	var got PodDirectory
	decodeAPIResponse(t, rec, &got)
	if got.Path != "/tmp/site/assets" {
		t.Errorf("path = %q, want /tmp/site/assets", got.Path)
	}
	cmds := c.commands()
	// mkdir itself: the path is an argument, never shell text.
	want := []string{"mkdir", "-p", "--", "/tmp/site/assets"}
	if len(cmds) != 1 || fmt.Sprint(cmds[0]) != fmt.Sprint(want) {
		t.Errorf("ran %q, want %q", cmds, want)
	}
}

func TestMkdir_RefusesAPathThatClimbsOut(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{}
	rec := mkdirRequest(t, uploadRouter(t, c), "/tmp/../etc/cron.d")
	requireStatus(t, rec, http.StatusBadRequest)
	if len(c.commands()) != 0 {
		t.Errorf("ran %q for a path with ..", c.commands())
	}
}

func TestMkdir_SaysWhyTheFolderCouldNotBeMade(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name, dir string
		result    execResult
		status    int
		want      string
	}{
		{
			"no mkdir", "/tmp/x",
			execResult{err: errors.New(`exec: "mkdir": executable file not found in $PATH`)},
			http.StatusUnprocessableEntity,
			"This container has no mkdir (for example a distroless image), so folders can't be made in it.",
		},
		{
			"a file in the way", "/tmp/notes.txt/x",
			execResult{code: 1, stderr: "mkdir: can't create directory '/tmp/notes.txt/x': Not a directory\n"},
			http.StatusConflict,
			"A file is in the way of the folder /tmp/notes.txt/x.",
		},
		{
			"read-only", "/etc/x",
			execResult{code: 1, stderr: "mkdir: cannot create directory '/etc/x': Read-only file system\n"},
			http.StatusForbidden,
			"/etc/x is on a read-only filesystem.",
		},
		{
			"not allowed", "/root/x",
			execResult{code: 1, stderr: "mkdir: can't create directory '/root/x': Permission denied\n"},
			http.StatusForbidden,
			"The container user may not make the folder /root/x.",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			rec := mkdirRequest(t, uploadRouter(t, &fakeContainer{check: tc.result}), tc.dir)
			requireStatus(t, rec, tc.status)
			if got := errorMessage(t, rec); got != tc.want {
				t.Errorf("message = %q, want %q", got, tc.want)
			}
		})
	}
}
