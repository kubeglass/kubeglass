// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

//go:build unix

package k8s

// Tests with a file that hangs on read (a FIFO), which only Unix has.

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// mkfifo makes a FIFO at path, which a read waits on until something
// writes to it, as a file on a hung network mount does; unblock lets a
// waiting reader go on.
func mkfifo(t *testing.T, path string) (unblock func()) {
	t.Helper()
	if err := syscall.Mkfifo(path, 0o600); err != nil {
		t.Skip(err)
	}
	return func() {
		if f, err := os.OpenFile(path, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = f.Close()
		}
	}
}

// slowCAKubeconfig is a kubeconfig with current-context current, of
// contexts ctx-one and slow; slow's cluster names the CA file ca.
func slowCAKubeconfig(current, ca string) string {
	return "apiVersion: v1\nkind: Config\ncurrent-context: " + current + "\nclusters:\n" +
		"- cluster:\n    server: https://127.0.0.1:59201\n    insecure-skip-tls-verify: true\n  name: cluster-one\n" +
		"- cluster:\n    server: https://127.0.0.1:59209\n    certificate-authority: " + ca + "\n  name: slow\n" +
		"contexts:\n- context:\n    cluster: cluster-one\n    user: user-one\n  name: ctx-one\n- context:\n    cluster: slow\n    user: user-one\n  name: slow\n" +
		"users:\n- name: user-one\n  user:\n    token: fake-token-one\n"
}

// A look at the kubeconfig that hangs on a file read (a CA file on a stuck
// network mount; here a FIFO nobody writes) held every request behind it:
// requests looked too, under the same lock. Only the follower's goroutine
// reads the files, so a request takes its clients at once.
func TestClientsFor_DoesNotWaitOnAStuckLook(t *testing.T) {
	km, path, _ := followedManager(t)
	fifo := filepath.Join(filepath.Dir(path), "ca.fifo")
	unblock := mkfifo(t, fifo)
	yaml := slowCAKubeconfig("ctx-one", fifo)
	if err := os.WriteFile(path+".tmp", []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		t.Fatal(err)
	}
	stuck := make(chan struct{})
	go func() { km.FollowKubeconfig(); close(stuck) }() // reads the FIFO, and waits
	t.Cleanup(func() {
		unblock()
		<-stuck
	})
	time.Sleep(300 * time.Millisecond)
	for _, ask := range []func() error{
		func() error { _, err := km.ClientsFor("", "alice", nil); return err },
		func() error { _, err := km.ClientsFor("ctx-two", "", nil); return err },
		func() error { return km.CheckHealth(context.Background()) },
	} {
		done := make(chan struct{})
		go func() { _ = ask(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("a request waited behind a look at the kubeconfig stuck on a file read")
		}
	}
}

// Startup read every context's CA file for the follower's fingerprints, so
// one on a hung mount, of a context KubeGlass doesn't start on, held up the
// start (and setup mode's polls). Only the context it starts on is read.
func TestNewKubeManager_DoesNotWaitOnAnotherContextsCAFile(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	fifo := filepath.Join(dir, "ca.fifo")
	unblock := mkfifo(t, fifo)
	yaml := slowCAKubeconfig("ctx-one", fifo)
	if err := os.WriteFile(path, []byte(yaml), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	done := make(chan struct{})
	go func() { _, _ = NewKubeManager(); close(done) }()
	t.Cleanup(func() {
		unblock()
		<-done
	})
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Error("NewKubeManager waited on the CA file of a context it doesn't start on")
	}
}

// When kubectl's current context differs from KubeGlass's, the contexts
// list says why KubeGlass can't use it, reading its CA and certificate
// files, and it did so holding the manager's read lock: with one of those
// files on a hung mount, the next writer (a switch, a follower's change, a
// registry miss) queued behind it, and every request behind the writer.
func TestListContexts_DoesNotHoldTheLockOnAHungFile(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	fifo := filepath.Join(dir, "ca.fifo")
	unblock := mkfifo(t, fifo)
	if err := os.WriteFile(path, []byte(slowCAKubeconfig("ctx-one", fifo)), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	km, err := NewKubeManager()
	if err != nil {
		t.Fatal(err)
	}
	// kubectl config use-context slow
	if err := os.WriteFile(path, []byte(slowCAKubeconfig("slow", fifo)), 0o600); err != nil {
		t.Fatal(err)
	}
	listed := make(chan struct{})
	go func() { _, _ = km.ListContexts(); close(listed) }() // reads slow's CA, and waits
	t.Cleanup(func() {
		unblock()
		<-listed
	})
	time.Sleep(300 * time.Millisecond)
	wrote := make(chan struct{})
	go func() { // a writer, as a switch is
		km.mu.Lock()
		defer km.mu.Unlock()
		close(wrote)
	}()
	done := make(chan struct{})
	go func() { _ = km.CurrentContext(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("a request waited behind the contexts list, which held the lock while a CA file hung")
	}
	<-wrote
}
