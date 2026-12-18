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
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/remotecommand"
)

// A command that still writes after its context ended writes nowhere: the
// exec API doesn't wait for its output goroutines, and the caller is
// already reading the buffers (go test -race finds the old race).
func TestExecInPod_DropsOutputAfterItReturns(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	late := make(chan error, 2)
	h.newPodExecutor = func(_, _ string, _ *corev1.PodExecOptions) (remotecommand.Executor, error) {
		return &clientGoExecutor{command: func(ctx context.Context, _ io.Reader, stdout, stderr io.Writer) error {
			_, _ = io.WriteString(stdout, "early")
			<-ctx.Done()
			time.Sleep(20 * time.Millisecond) // StreamWithContext has returned by now
			_, err := io.WriteString(stdout, "late")
			late <- err
			_, err = io.WriteString(stderr, "late")
			late <- err
			return nil
		}}, nil
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	r := httptest.NewRequest(http.MethodGet, "/", nil).WithContext(ctx)

	var out bytes.Buffer
	stderr, err := h.execInPod(r, podFileTarget{namespace: "shop", pod: "web-1", container: "app"}, []string{"ls"}, &out, 1024)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want the deadline", err)
	}
	for range 2 {
		if werr := <-late; !errors.Is(werr, errOutputClosed) {
			t.Errorf("a late write got %v, want errOutputClosed", werr)
		}
	}
	if out.String() != "early" || stderr != "" {
		t.Errorf("stdout %q, stderr %q: late output got in", out.String(), stderr)
	}
}
