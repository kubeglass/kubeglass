// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"errors"
	"fmt"
	"net"
	"syscall"
	"testing"
)

func TestIsAddrInUse(t *testing.T) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = l.Close() }()
	_, again := net.Listen("tcp4", l.Addr().String())
	for _, err := range []error{
		again,
		fmt.Errorf("listen: %w", syscall.EADDRINUSE),
		// What Winsock's WSAEADDRINUSE reads as, which syscall.EADDRINUSE doesn't match on Windows.
		errors.New("listen tcp4 127.0.0.1:8080: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted"),
	} {
		if !IsAddrInUse(err) {
			t.Errorf("IsAddrInUse(%v) = false", err)
		}
	}
	if IsAddrInUse(errors.New("listen tcp4 127.0.0.1:80: bind: permission denied")) || IsAddrInUse(nil) {
		t.Error("IsAddrInUse is true for another error")
	}
}
