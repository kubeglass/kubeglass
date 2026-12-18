// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"sync"
	"testing"
	"time"
)

func TestSafeGo_NormalExecution(t *testing.T) {
	t.Parallel()
	var wg sync.WaitGroup
	wg.Add(1)
	executed := false

	SafeGo(func() {
		defer wg.Done()
		executed = true
	})

	wg.Wait()
	if !executed {
		t.Fatal("SafeGo did not execute the function")
	}
}

func TestSafeGo_RecoversPanic(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})

	SafeGo(func() {
		defer close(done)
		panic("test panic")
	})

	select {
	case <-done:
		// Goroutine exited cleanly after recovering the panic.
	case <-time.After(2 * time.Second):
		t.Fatal("SafeGo did not recover from panic within timeout")
	}
}

func TestSafeGoNamed_RecoversPanic(t *testing.T) {
	t.Parallel()
	done := make(chan struct{})

	SafeGoNamed("test-goroutine", func() {
		defer close(done)
		panic("named panic")
	})

	select {
	case <-done:
		// Success - recovered.
	case <-time.After(2 * time.Second):
		t.Fatal("SafeGoNamed did not recover from panic within timeout")
	}
}
