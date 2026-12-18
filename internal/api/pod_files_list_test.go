// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// statLines are what stat prints for n regular files named f-0000….
func statLines(n int) string {
	var b strings.Builder
	for i := range n {
		fmt.Fprintf(&b, "regular file|1|-rw-r--r--|app|app|1700000000|./f-%04d\n", i)
	}
	return b.String()
}

// A folder of more entries than the view lists says how many it holds, so
// the view can say it shows only the first 2,000. The cut was silent.
func TestListPodFilesSaysHowManyThereAre(t *testing.T) {
	t.Parallel()
	for name, out := range map[string]string{
		"with the script's count": "total|2500\n" + statLines(maxListedFiles),
		"counted from the lines":  statLines(2500),
	} {
		h, router := testAPIRouter(t)
		h.newPodExecutor = (&fakeContainer{check: execResult{stdout: out}}).executor
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files?container=app&path=/tmp", nil))
		requireStatus(t, rec, http.StatusOK)
		var resp struct {
			Data []PodFileEntry `json:"data"`
			Meta struct {
				Total int `json:"total"`
			} `json:"meta"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if len(resp.Data) != maxListedFiles || resp.Meta.Total != 2500 {
			t.Errorf("%s: %d entries of %d, want %d of 2500", name, len(resp.Data), resp.Meta.Total, maxListedFiles)
		}
		if resp.Data[0].Name != "f-0000" || resp.Data[0].Path != "/tmp/f-0000" {
			t.Errorf("%s: first entry %+v, want f-0000 without ./", name, resp.Data[0])
		}
	}
}

// A listing that runs out of time says so, as its own error, and not
// "Could not run a command in the container".
func TestListPodFilesTimeoutSaysSo(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.newPodExecutor = (&fakeContainer{check: execResult{err: context.DeadlineExceeded}}).executor
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files?container=app&path=/tmp", nil))
	if rec.Code != http.StatusGatewayTimeout || !strings.Contains(errorMessage(t, rec), "20 seconds") {
		t.Errorf("%d %s, want 504 saying it took longer than 20 seconds", rec.Code, rec.Body)
	}
}

// bsdStat is stat -c, as the listing calls it, on BSD stat (macOS), so
// the script runs there too.
const bsdStat = `#!/bin/sh
[ "$1" = -c ] && [ "$3" = -- ] || exit 2
shift 3
/usr/bin/stat -f '%HT|%z|%Sp|%Su|%Sg|%m|%N' -- "$@" | awk -F'|' 'BEGIN { OFS = "|" } { $1 = tolower($1); print }'
`

// runListScript runs listScript on dir with this machine's sh, and
// returns its output and how many times it ran readlink.
func runListScript(t *testing.T, dir string) (string, int) {
	t.Helper()
	bin := t.TempDir()
	readlink, err := exec.LookPath("readlink")
	if err != nil {
		t.Skip("no readlink here")
	}
	calls := filepath.Join(bin, "readlink.calls")
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write("readlink", "#!/bin/sh\necho x >> '"+calls+"'\nexec '"+readlink+"' \"$@\"\n")
	if exec.Command("stat", "-c", "%n", "/").Run() != nil {
		if _, err := os.Stat("/usr/bin/stat"); err != nil {
			t.Skip("stat here takes neither -c nor -f")
		}
		write("stat", bsdStat)
	}
	cmd := exec.Command("sh", "-c", listScript, "sh", dir)
	cmd.Env = append(os.Environ(), "PATH="+bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("script: %v", err)
	}
	logged, _ := os.ReadFile(calls)
	return string(out), strings.Count(string(logged), "x")
}

// The listing script with this machine's sh, find, sort and stat (BSD
// stat behind a stand-in for stat -c): the count of all entries, one stat
// for all of them, the first 2,000 by name, and the targets of the listed
// symlinks, read for those only: a readlink per symlink of the whole
// folder could take the 20 seconds by itself.
func TestListScriptRuns(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	for i := range 2100 {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f-%04d", i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// Before the f-… files by name, so among the first 2,000.
	for _, name := range []string{".hidden", "a space", "a|b"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink("/etc/hosts", filepath.Join(dir, "a-link")); err != nil {
		t.Fatal(err)
	}
	// After them: not listed.
	for i := range 50 {
		if err := os.Symlink("/etc/hosts", filepath.Join(dir, fmt.Sprintf("z-link-%02d", i))); err != nil {
			t.Fatal(err)
		}
	}
	out, readlinks := runListScript(t, dir)
	entries, total := parseFileListing(out, dir)
	if total != 2154 || len(entries) != maxListedFiles {
		t.Fatalf("%d entries of %d, want %d of 2154", len(entries), total, maxListedFiles)
	}
	byName := map[string]PodFileEntry{}
	for _, e := range entries {
		byName[e.Name] = e
	}
	for _, name := range []string{".hidden", "a space", "a|b"} {
		if _, ok := byName[name]; !ok {
			t.Errorf("%q missing from the first entries by name", name)
		}
	}
	if l := byName["a-link"]; l.Type != "symlink" || l.Target != "/etc/hosts" {
		t.Errorf("a-link = %+v, want a symlink to /etc/hosts", l)
	}
	if readlinks != 1 {
		t.Errorf("readlink ran %d times, want once, for the one symlink listed", readlinks)
	}
}

// The listing's advice for a folder that took too long is for the
// listing: a preview of a file that ran out of time (a FIFO, a slow mount)
// doesn't tell the user to open a folder inside it.
func TestPreviewTimeoutSaysNothingOfFolders(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.newPodExecutor = (&fakeContainer{check: execResult{err: context.DeadlineExceeded}}).executor
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files/content?container=app&path=/tmp/fifo", nil))
	if msg := errorMessage(t, rec); strings.Contains(msg, "folder") {
		t.Errorf("%d %q, want no word of folders", rec.Code, msg)
	}
}

// A preview that runs out of time answered 502 internal_error, which the
// UI asks again twice, about a minute for a FIFO. It answers 504 timeout,
// which it doesn't ask again (retryWontHelp), in words of its own.
func TestPreviewTimeoutIs504Timeout(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.newPodExecutor = (&fakeContainer{check: execResult{err: context.DeadlineExceeded}}).executor
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files/content?container=app&path=/tmp/fifo", nil))
	requireStatus(t, rec, http.StatusGatewayTimeout)
	var body struct{ Error, Message string }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Error != ErrCodeTimeout || !strings.Contains(body.Message, "Reading this file took longer than 20 seconds") {
		t.Errorf("answer %+v, want %s and the preview's own words", body, ErrCodeTimeout)
	}
	// A download of a pipe or a device blocks the same way: the way out is
	// a command that stops, not a download.
	if strings.Contains(body.Message, "download it, or") || !strings.Contains(body.Message, "head -c") {
		t.Errorf("message %q: want no download for a pipe, and a command that stops", body.Message)
	}
}
