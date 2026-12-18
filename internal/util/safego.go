// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"runtime/debug"

	"github.com/rs/zerolog/log"
)

// SafeGo launches fn in a new goroutine with panic recovery. If fn panics,
// the panic value and a full stack trace are logged at ERROR level, preventing
// the entire process from crashing due to an unhandled panic in a background
// goroutine.
//
// Use this for every `go func()` that is not already wrapped with its own
// `defer recover()` handler.
//
//	util.SafeGo(func() { processEvent(evt) })
func SafeGo(fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Error().
					Interface("panic", r).
					Str("stack", string(debug.Stack())).
					Msg("recovered panic in goroutine")
			}
		}()
		fn()
	}()
}

// SafeGoNamed is like [SafeGo] but attaches a human-readable name to the
// log entry so that panics in background goroutines can be traced back to
// the launching call site.
//
//	util.SafeGoNamed("drift-scan", func() { engine.Scan(ctx) })
func SafeGoNamed(name string, fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Error().
					Interface("panic", r).
					Str("goroutine", name).
					Str("stack", string(debug.Stack())).
					Msg("recovered panic in goroutine")
			}
		}()
		fn()
	}()
}
