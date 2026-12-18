// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"net/http"
	"sync"
)

// File transfers (uploads, their checks and downloads) that may run at
// once, in all and for one user. Each holds a connection and an exec
// stream into a pod for up to FileTransferTimeout. Six per user is what a
// browser opens to one server over HTTP/1.1.
const (
	maxTransfers        = 32
	maxTransfersPerUser = 6
)

// ErrCodeTooManyTransfers answers a file transfer while the limits are reached.
const ErrCodeTooManyTransfers = "too_many_transfers"

// transferSlots counts the file transfers running, in all and per user.
// The zero value is ready to use.
type transferSlots struct {
	mu     sync.Mutex
	total  int
	byUser map[string]int
}

// take reserves a slot for user, or reports false when every slot, or all
// of the user's, are taken. release gives it back; calling it again does
// nothing.
func (s *transferSlots) take(user string) (release func(), ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.total >= maxTransfers || s.byUser[user] >= maxTransfersPerUser {
		return nil, false
	}
	if s.byUser == nil {
		s.byUser = map[string]int{}
	}
	s.total++
	s.byUser[user]++
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.total--
			if s.byUser[user]--; s.byUser[user] <= 0 {
				delete(s.byUser, user)
			}
		})
	}, true
}

// takeTransferSlot reserves a transfer slot for the request's user, or
// answers 429 and reports false.
func (h *Handler) takeTransferSlot(w http.ResponseWriter, r *http.Request) (release func(), ok bool) {
	user, _ := getUserFromContext(r)
	release, ok = h.transfers.take(user)
	if !ok {
		w.Header().Set("Retry-After", "5")
		writeError(w, r, http.StatusTooManyRequests, ErrCodeTooManyTransfers,
			"Too many file uploads and downloads are running. Try again when one has finished.")
	}
	return release, ok
}
