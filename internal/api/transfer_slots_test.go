// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTransferSlots_LimitsEachUserAndAll(t *testing.T) {
	t.Parallel()
	var s transferSlots
	var releases []func()
	for range maxTransfersPerUser {
		release, ok := s.take("alice")
		if !ok {
			t.Fatal("alice got fewer slots than the limit")
		}
		releases = append(releases, release)
	}
	if _, ok := s.take("alice"); ok {
		t.Error("alice got a slot past her limit")
	}
	if release, ok := s.take("bob"); !ok {
		t.Error("bob got no slot while alice holds hers")
	} else {
		release()
	}
	releases[0]()
	releases[0]() // a second release gives nothing back
	if release, ok := s.take("alice"); !ok {
		t.Error("alice got no slot after giving one back")
	} else {
		releases[0] = release
	}
	if _, ok := s.take("alice"); ok {
		t.Error("a double release freed two slots")
	}
	for _, release := range releases {
		release()
	}

	// All users together.
	for i := range maxTransfers {
		if _, ok := s.take(fmt.Sprintf("user-%d", i)); !ok {
			t.Fatalf("slot %d refused below the total", i)
		}
	}
	if _, ok := s.take("one-more"); ok {
		t.Error("a slot past the total")
	}
}

// With the user's transfers all running, another answers 429 without
// running anything in the pod.
func TestUpload_TooManyTransfers(t *testing.T) {
	t.Parallel()
	c := &fakeContainer{check: execResult{stdout: "cat\n"}}
	h, r := testAPIRouter(t)
	h.newPodExecutor = c.executor
	for range maxTransfersPerUser {
		if _, ok := h.transfers.take("local-user"); !ok {
			t.Fatal("couldn't fill the slots")
		}
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, uploadPath("/tmp", "a.txt"), nil))
	requireStatus(t, rec, http.StatusTooManyRequests)
	if rec.Header().Get("Retry-After") == "" {
		t.Error("no Retry-After")
	}
	if n := len(c.commands()); n != 0 {
		t.Errorf("ran %d commands past the limit", n)
	}
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/namespaces/shop/pods/web-1/files/download?container=app&path=/tmp/a", nil))
	requireStatus(t, rec, http.StatusTooManyRequests)
}
