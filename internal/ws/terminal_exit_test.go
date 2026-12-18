// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	utilexec "k8s.io/client-go/util/exec"
)

// A shell that ran and exited with a code other than 0 ended; any other
// error from the stream is a failure.
func TestShellExitCode(t *testing.T) {
	t.Parallel()
	killed := fmt.Errorf("exec stream: %w", utilexec.CodeExitError{Err: errors.New("command terminated with exit code 137"), Code: 137})
	if code, ok := shellExitCode(killed); !ok || code != 137 {
		t.Errorf("killed shell: code %d, ok %v, want 137", code, ok)
	}
	if code, ok := shellExitCode(utilexec.CodeExitError{Err: errors.New("exit 1"), Code: 1}); !ok || code != 1 {
		t.Errorf("exit 1: code %d, ok %v", code, ok)
	}
	if _, ok := shellExitCode(errors.New("stream reset by peer")); ok {
		t.Error("a broken stream counted as a shell that exited")
	}
}

// A UTF-8 character the exec stream splits between two writes reaches the
// browser whole: output goes as binary messages of the bytes as they are,
// where a JSON string replaced each half with U+FFFD.
func TestTerminalSession_WriteKeepsSplitCharacters(t *testing.T) {
	t.Parallel()
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	ts := NewTerminalSession("utf8", server, hub, TerminalSessionConfig{Namespace: "shop", PodName: "web"}, nil, "alice", "pod-exec")

	text := []byte("日本語のテキスト")
	for _, part := range [][]byte{text[:4], text[4:11], text[11:]} {
		if _, err := ts.Write(part); err != nil {
			t.Fatal(err)
		}
	}
	var got []byte
	for range 3 {
		_ = client.SetReadDeadline(time.Now().Add(2 * time.Second))
		kind, data, err := client.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if kind != websocket.BinaryMessage {
			t.Fatalf("message kind %d, want binary", kind)
		}
		got = append(got, data...)
	}
	if !bytes.Equal(got, text) {
		t.Errorf("received %q, want %q", got, text)
	}
}
