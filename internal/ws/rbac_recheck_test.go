// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	kubefake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// recheckClientset answers SelfSubjectAccessReviews with allowed and
// counts them. A SubjectAccessReview, which names a user without groups,
// is always denied, as it is for a user whose access comes from a group.
func recheckClientset(t *testing.T, allowed bool) (*kubefake.Clientset, *atomic.Int32) {
	t.Helper()
	cs := kubefake.NewClientset()
	var reviews atomic.Int32
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		a := review.Spec.ResourceAttributes
		if a == nil || a.Verb != "create" || a.Resource != "pods" || a.Subresource != "exec" || a.Namespace != "shop" || a.Name != "web" {
			t.Errorf("review asks about %+v, want create pods/exec on shop/web", a)
		}
		reviews.Add(1)
		review.Status.Allowed = allowed
		return true, review, nil
	})
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		review := action.(k8stesting.CreateAction).GetObject().(*authorizationv1.SubjectAccessReview)
		review.Status.Allowed = false
		return true, review, nil
	})
	return cs, &reviews
}

// recheckSession is a pod exec session for alice on shop/web whose
// permission is checked every few milliseconds. ended is closed when the
// watchdog ends it.
func recheckSession(t *testing.T) (ts *TerminalSession, ended chan struct{}, read func() string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	hub := NewHub(ctx)
	t.Cleanup(func() { cancel(); hub.CloseAll() })
	server, client := wsPair(t)
	ts = NewTerminalSession("rbac-recheck", server, hub, TerminalSessionConfig{Namespace: "shop", PodName: "web"}, nil, "alice", "pod-exec")
	ts.recheckEvery = 5 * time.Millisecond
	ended = make(chan struct{})
	var once sync.Once
	ts.cancel = func() { once.Do(func() { close(ended) }) }
	read = func() string {
		_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
		_, data, err := client.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	return ts, ended, read
}

// The recheck asks as the session's own identity, so exec permission that
// comes from a group (or, in local mode, from KubeGlass's credentials)
// keeps the session open.
func TestRbacRecheckWatchdog_KeepsASessionAllowedThroughAGroup(t *testing.T) {
	t.Parallel()
	cs, reviews := recheckClientset(t, true)
	ts, ended, _ := recheckSession(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { ts.rbacRecheckWatchdog(ctx, cs); close(done) }()

	deadline := time.Now().Add(5 * time.Second)
	for reviews.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if reviews.Load() < 3 {
		t.Fatalf("%d reviews, want the watchdog to keep checking", reviews.Load())
	}
	select {
	case <-ended:
		t.Fatal("the watchdog ended a session that may still exec")
	default:
	}
	cancel()
	<-done
}

func TestRbacRecheckWatchdog_EndsTheSessionWhenExecIsRevoked(t *testing.T) {
	t.Parallel()
	cs, _ := recheckClientset(t, false)
	ts, ended, read := recheckSession(t)
	go ts.rbacRecheckWatchdog(context.Background(), cs)

	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the watchdog didn't end a session whose exec permission is gone")
	}
	if msg := read(); !strings.Contains(msg, `"code":"exec_revoked"`) || !strings.Contains(msg, "revoked") {
		t.Errorf("message = %s, want the reason's code and words", msg)
	}
}

// A credential the API server no longer accepts (a pasted token that was
// revoked or expired) can't be checked again, so the shell ends. Other
// errors, such as a timeout, are retried.
func TestRbacRecheckWatchdog_EndsTheSessionWhenTheCredentialIsRefused(t *testing.T) {
	t.Parallel()
	cs := kubefake.NewClientset()
	cs.PrependReactor("create", "selfsubjectaccessreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewUnauthorized("token has been revoked")
	})
	ts, ended, read := recheckSession(t)
	go ts.rbacRecheckWatchdog(context.Background(), cs)

	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("the watchdog kept a shell whose credential the API server refuses")
	}
	if msg := read(); !strings.Contains(msg, `"code":"credentials_refused"`) || !strings.Contains(msg, "terminated") {
		t.Errorf("message = %s, want the reason's code and words", msg)
	}

	// A timeout is retried.
	flaky := kubefake.NewClientset()
	var calls atomic.Int32
	flaky.PrependReactor("create", "selfsubjectaccessreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
		calls.Add(1)
		return true, nil, apierrors.NewTimeoutError("slow", 1)
	})
	ts2, ended2, _ := recheckSession(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { ts2.rbacRecheckWatchdog(ctx, flaky); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for calls.Load() < 3 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	select {
	case <-ended2:
		t.Error("a timeout ended the shell")
	default:
	}
	cancel()
	<-done
}
