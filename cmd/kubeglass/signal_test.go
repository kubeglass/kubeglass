// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"context"
	"os"
	"testing"
	"time"
)

// A second signal during shutdown ends its wait, and gives the signals
// back, so a third ends the process; without one, the wait runs to its
// deadline.
func TestCancelOnSignal(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	sigs := make(chan os.Signal, 1)
	released := make(chan struct{})
	go cancelOnSignal(ctx, sigs, cancel, func() { close(released) })
	sigs <- os.Interrupt
	select {
	case <-ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("a second Ctrl-C didn't end the shutdown's wait")
	}
	select {
	case <-released:
	default:
		t.Error("the signals weren't given back, so a third Ctrl-C would do nothing")
	}

	quiet, stop := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer stop()
	called := false
	cancelOnSignal(quiet, make(chan os.Signal), func() { called = true }, func() { called = true })
	if called {
		t.Error("canceled or released without a signal")
	}
}
