// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"bytes"
	"testing"
	"time"
)

func TestLoginSessions(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	key := []byte("hash-of-a-session-id")
	if err := s.PutLoginSession(key, []byte("sealed"), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	got, err := s.LoginSession(key)
	if err != nil || !bytes.Equal(got, []byte("sealed")) {
		t.Fatalf("LoginSession = %q, %v", got, err)
	}

	if got, _ := s.LoginSession([]byte("unknown")); got != nil {
		t.Errorf("unknown key returned %q", got)
	}

	if err := s.DeleteLoginSession(key); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.LoginSession(key); got != nil {
		t.Errorf("deleted session returned %q", got)
	}
}

func TestLoginSessions_Expiry(t *testing.T) {
	s, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if err := s.PutLoginSession([]byte("ended"), []byte("a"), time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if err := s.PutLoginSession([]byte("current"), []byte("b"), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.LoginSession([]byte("ended")); got != nil {
		t.Errorf("an ended session is returned: %q", got)
	}
	n, err := s.PruneLoginSessions(time.Now())
	if err != nil || n != 1 {
		t.Fatalf("PruneLoginSessions = %d, %v; want 1", n, err)
	}
	if got, _ := s.LoginSession([]byte("current")); got == nil {
		t.Error("pruning removed a current session")
	}
}
