// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"io"

	"k8s.io/client-go/tools/remotecommand"
)

// errCommandExited is what stdin gets once the fake command has ended.
var errCommandExited = errors.New("command exited")

// clientGoExecutor runs a command in the test as client-go's exec streams
// do: stdin is copied on a goroutine of its own, which can still be
// reading when the command has ended, and StreamWithContext returns when
// the command ends or ctx does, without waiting for that goroutine or for
// output the command still writes.
type clientGoExecutor struct {
	// command runs as the container would, reading stdin and writing output.
	command func(ctx context.Context, stdin io.Reader, stdout, stderr io.Writer) error
	// stdinDone is closed when the stdin goroutine has ended, if set.
	stdinDone chan struct{}
}

func (e *clientGoExecutor) Stream(o remotecommand.StreamOptions) error {
	return e.StreamWithContext(context.Background(), o)
}

func (e *clientGoExecutor) StreamWithContext(ctx context.Context, o remotecommand.StreamOptions) error {
	pr, pw := io.Pipe()
	go func() {
		if e.stdinDone != nil {
			defer close(e.stdinDone)
		}
		if o.Stdin == nil {
			_ = pw.Close()
			return
		}
		_, err := io.Copy(pw, o.Stdin)
		_ = pw.CloseWithError(err)
	}()
	stdout, stderr := o.Stdout, o.Stderr
	if stdout == nil {
		stdout = io.Discard
	}
	if stderr == nil {
		stderr = io.Discard
	}
	done := make(chan error, 1)
	go func() {
		err := e.command(ctx, pr, stdout, stderr)
		// The process is gone: what is still sent to its stdin fails.
		_ = pr.CloseWithError(errCommandExited)
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}
