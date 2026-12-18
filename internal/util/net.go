// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package util

import (
	"errors"
	"strings"
	"syscall"
)

// IsAddrInUse reports whether err is a listen that failed because another
// socket has the address. Windows reports WSAEADDRINUSE, which doesn't
// match syscall.EADDRINUSE there, so its words count too.
func IsAddrInUse(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, syscall.EADDRINUSE) ||
		strings.Contains(err.Error(), "address already in use") ||
		strings.Contains(err.Error(), "Only one usage of each socket address")
}
