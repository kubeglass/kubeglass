// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package nodeshell

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// removals records which pods were deleted.
type removals struct {
	mu   sync.Mutex
	pods []string
}

func (r *removals) of(name string) func(context.Context) error {
	return func(context.Context) error {
		r.mu.Lock()
		defer r.mu.Unlock()
		r.pods = append(r.pods, name)
		return nil
	}
}

func (r *removals) list() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.pods...)
}

func shorten(t *testing.T) {
	t.Helper()
	grace, start := Grace, StartGrace
	Grace, StartGrace = 50*time.Millisecond, 100*time.Millisecond
	t.Cleanup(func() { Grace, StartGrace = grace, start })
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAPodGoesAfterItsLastTerminalCloses(t *testing.T) {
	shorten(t)
	removed := &removals{}
	tr := NewTracker(zerolog.Nop())
	k := Key{Cluster: "prod", Namespace: "kubeglass-system", Name: "kubeglass-node-shell-n1-a"}
	tr.Created(k, removed.of("a"))
	if !tr.Known(k) {
		t.Fatal("not tracked")
	}

	first := tr.Open(k)
	second := tr.Open(k)
	time.Sleep(3 * StartGrace)
	if got := removed.list(); len(got) != 0 {
		t.Fatalf("deleted while terminals were open: %v", got)
	}
	first()
	first() // a second call changes nothing
	time.Sleep(3 * Grace)
	if got := removed.list(); len(got) != 0 {
		t.Fatalf("deleted with a terminal still open: %v", got)
	}
	second()
	// A terminal that reconnects within the grace keeps it.
	time.Sleep(Grace / 3)
	third := tr.Open(k)
	time.Sleep(2 * Grace)
	if got := removed.list(); len(got) != 0 {
		t.Fatalf("deleted although a terminal came back: %v", got)
	}
	third()
	waitFor(t, func() bool { return len(removed.list()) == 1 })
	if tr.Known(k) {
		t.Fatal("still tracked once deleted")
	}
}

// Terminals that close at once while the pod starts don't end it before
// StartGrace; after that, the last one to close ends it after Grace.
func TestAStartingPodStaysThroughFailedTerminals(t *testing.T) {
	shorten(t)
	removed := &removals{}
	tr := NewTracker(zerolog.Nop())
	k := Key{Name: "pulling"}
	tr.Created(k, removed.of("pulling"))
	tr.Open(k)()
	time.Sleep(Grace + Grace/2)
	if got := removed.list(); len(got) != 0 {
		t.Fatalf("deleted %v while it was starting", got)
	}
	waitFor(t, func() bool { return len(removed.list()) == 1 })
}

func TestAPodNoTerminalOpenedOnGoes(t *testing.T) {
	shorten(t)
	removed := &removals{}
	tr := NewTracker(zerolog.Nop())
	tr.Created(Key{Name: "unused"}, removed.of("unused"))
	waitFor(t, func() bool { return len(removed.list()) == 1 })
	// A terminal on a pod the tracker doesn't keep changes nothing.
	tr.Open(Key{Name: "other"})()
}

func TestClosingDeletesEveryPod(t *testing.T) {
	removed := &removals{}
	tr := NewTracker(zerolog.Nop())
	tr.Created(Key{Name: "a"}, removed.of("a"))
	tr.Created(Key{Name: "b"}, removed.of("b"))
	defer tr.Open(Key{Name: "b"})()
	tr.Close(context.Background())
	if got := removed.list(); len(got) != 2 {
		t.Fatalf("deleted %v", got)
	}
	var none *Tracker
	none.Created(Key{}, nil)
	none.Open(Key{})()
	none.Close(context.Background())
}

func TestTheInstanceIDStays(t *testing.T) {
	dir := t.TempDir()
	id := InstanceID(dir)
	if !validID(id) || InstanceID(dir) != id {
		t.Fatalf("got %q, then %q", id, InstanceID(dir))
	}
	if err := os.WriteFile(filepath.Join(dir, instanceFile), []byte("not an id"), 0o600); err != nil {
		t.Fatal(err)
	}
	if again := InstanceID(dir); !validID(again) || again == id {
		t.Fatalf("a file that isn't an ID: %q", again)
	}
	if a, b := InstanceID(""), InstanceID(""); a == b || !validID(a) {
		t.Fatalf("without a data directory: %q and %q", a, b)
	}
}

// In the chart the data directory is an emptyDir, so each pod would get a
// new ID and never find the pods an earlier one left behind. The chart
// sets KUBEGLASS_INSTANCE_ID per release instead, which wins over the file.
func TestTheInstanceIDComesFromTheEnvironment(t *testing.T) {
	const id = "0123456789abcdef"
	t.Setenv(instanceEnv, id)
	a, b := t.TempDir(), t.TempDir()
	if got, again := InstanceID(a), InstanceID(b); got != id || again != id {
		t.Fatalf("with %s=%s: %q in one data directory and %q in another", instanceEnv, id, got, again)
	}
	if got := InstanceID(""); got != id {
		t.Fatalf("without a data directory: %q", got)
	}

	// One that can't be a label value, or isn't 16 hex digits, is left
	// alone: the data directory's is used.
	t.Setenv(instanceEnv, "not an id")
	if got := InstanceID(a); !validID(got) || got == id || InstanceID(a) != got {
		t.Fatalf("with a %s that isn't an ID: %q, then %q", instanceEnv, got, InstanceID(a))
	}
}

// The script the command runs on the node starts bash when the node has
// it and sh when it doesn't; `exec bash -l || exec sh -l` wouldn't fall
// back, since a failed exec ends the shell. Shells that say which they are
// stand in for the node's.
func TestTheCommandFallsBackToSh(t *testing.T) {
	if Command[0] != "nsenter" || Command[len(Command)-3] != "sh" {
		t.Fatalf("command %q", Command)
	}
	script := Command[len(Command)-1]
	run := func(shells ...string) string {
		t.Helper()
		bin := t.TempDir()
		for _, sh := range shells {
			if err := os.WriteFile(filepath.Join(bin, sh), []byte("#!/bin/sh\necho "+sh+" \"$@\"\n"), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		cmd := exec.Command("/bin/sh", "-c", script)
		cmd.Env = []string{"PATH=" + bin}
		out, _ := cmd.CombinedOutput()
		return strings.TrimSpace(string(out))
	}
	if got := run("bash", "sh"); got != "bash -l" {
		t.Errorf("with bash: %q", got)
	}
	if got := run("sh"); got != "sh -l" {
		t.Errorf("without bash: %q", got)
	}
	if !IsNodeShell(map[string]string{LabelNodeShell: "true"}) || IsNodeShell(nil) {
		t.Fatal("IsNodeShell")
	}
}
