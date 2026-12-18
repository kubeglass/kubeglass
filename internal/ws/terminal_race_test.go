// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// Run picks a pod's default container when none was asked for, while
// another goroutine reads it (Close logs it when the session ends). Run
// with -race.
func TestTerminalContainerNameIsReadSafelyWhileRunPicksIt(t *testing.T) {
	t.Parallel()
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/namespaces/shop/pods/web") {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(&corev1.Pod{
				TypeMeta:   metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"},
				ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web"},
				Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}, {Name: "sidecar"}}},
			})
			return
		}
		http.Error(w, "no exec here", http.StatusBadRequest)
	}))
	defer apiServer.Close()
	restConfig := &rest.Config{Host: apiServer.URL, Timeout: 2 * time.Second, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	clientset, err := kubernetes.NewForConfig(restConfig)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })
	mgr := NewTerminalSessionManager(hub, 0, 0)
	server, _ := wsPair(t)
	ts := NewTerminalSession("race-container", server, hub, TerminalSessionConfig{Namespace: "shop", PodName: "web", Command: []string{"ls"}}, restConfig, "alice", "pod-exec")
	if err := mgr.Add(ts); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Go(func() {
		for {
			select {
			case <-stop:
				return
			default:
				_ = ts.containerName()
			}
		}
	})
	_ = ts.Run(ctx, clientset)
	close(stop)
	wg.Wait()

	if got := ts.containerName(); got != "app" {
		t.Errorf("container = %q, want the pod's default, app", got)
	}
}
