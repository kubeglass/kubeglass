// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"k8s.io/client-go/tools/portforward"
	streamhttp "k8s.io/streaming/pkg/httpstream"
	streamspdy "k8s.io/streaming/pkg/httpstream/spdy"
)

// fakeService is an API server with Service shop/web on port 80 (to pod
// port 8080) and the pods behind it, which a test deletes and adds. A
// port forward to a pod stays open until the pod is deleted.
type fakeService struct {
	mu    sync.Mutex
	ready map[string]bool          // pod -> ready; a deleted pod isn't in it
	conns map[string][]chan string // pod -> its open forwards' kill channels
	// quiet leaves a deleted pod's tunnels open, as a kubelet does until a
	// connection through them fails.
	quiet bool
	srv   *httptest.Server
}

func newFakeService(t *testing.T, pods ...string) *fakeService {
	t.Helper()
	f := &fakeService{ready: map[string]bool{}, conns: map[string][]chan string{}}
	for _, p := range pods {
		f.ready[p] = true
	}
	podJSON := func(name string, ready bool) string {
		status := "False"
		if ready {
			status = "True"
		}
		return fmt.Sprintf(`{"apiVersion":"v1","kind":"Pod","metadata":{"name":%q,"namespace":"shop","labels":{"app":"web"}},`+
			`"spec":{"containers":[{"name":"web","ports":[{"name":"http","containerPort":8080}]}]},`+
			`"status":{"phase":"Running","conditions":[{"type":"Ready","status":%q}]}}`, name, status)
	}
	f.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		switch {
		case path == "/api/v1/namespaces/shop/services/web":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"Service","metadata":{"name":"web","namespace":"shop"},` +
				`"spec":{"selector":{"app":"web"},"ports":[{"port":80,"targetPort":"http"}]}}`))
		case path == "/api/v1/namespaces/shop/pods":
			f.mu.Lock()
			var items []string
			for name, ready := range f.ready {
				items = append(items, podJSON(name, ready))
			}
			f.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","metadata":{},"items":[` + strings.Join(items, ",") + `]}`))
		case strings.HasSuffix(path, "/portforward"):
			pod := strings.TrimSuffix(strings.TrimPrefix(path, "/api/v1/namespaces/shop/pods/"), "/portforward")
			f.mu.Lock()
			_, exists := f.ready[pod]
			kill := make(chan string, 1)
			f.conns[pod] = append(f.conns[pod], kill)
			f.mu.Unlock()
			if !exists {
				http.NotFound(w, r)
				return
			}
			if _, err := streamhttp.Handshake(r, w, []string{portforward.PortForwardProtocolV1Name}); err != nil {
				return
			}
			conn := streamspdy.NewResponseUpgrader().UpgradeResponse(w, r, func(streamhttp.Stream, <-chan struct{}) error { return nil })
			if conn == nil {
				return
			}
			select {
			case <-kill:
				_ = conn.Close()
			case <-conn.CloseChan():
			}
		case strings.HasPrefix(path, "/api/v1/namespaces/shop/pods/"):
			pod := strings.TrimPrefix(path, "/api/v1/namespaces/shop/pods/")
			f.mu.Lock()
			ready, ok := f.ready[pod]
			f.mu.Unlock()
			if !ok {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusNotFound)
				_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404,"message":"pods %q not found"}`, pod)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(podJSON(pod, ready)))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.srv.Close)
	return f
}

// delete deletes pod, which ends the forwards to it.
func (f *fakeService) delete(pod string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.ready, pod)
	if f.quiet {
		return
	}
	for _, kill := range f.conns[pod] {
		kill <- "deleted"
	}
	f.conns[pod] = nil
}

func (f *fakeService) add(pod string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ready[pod] = true
}

// setReady marks pod ready or not, as its readiness probe would.
func (f *fakeService) setReady(pod string, ready bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ready[pod] = ready
}

func listForwards(t *testing.T, router http.Handler, path string) []portForwardView {
	t.Helper()
	rec := apiGet(t, router, path)
	requireStatus(t, rec, http.StatusOK)
	var body struct {
		Data []portForwardView `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body.Data
}

// eventually waits up to five seconds for ok.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func listens(port int) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 200*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// A Service forward whose pod is replaced (a rollout) goes on through
// another ready pod behind the Service, on the same local port, and the
// list says it moved.
func TestPortForward_ServiceForwardMovesToAnotherPod(t *testing.T) {
	f := newFakeService(t, "web-1")
	h, router := portForwardRouter(t, f.srv)
	port := freePort(t)
	rec := apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"serviceName":"web","remotePort":80,"localPort":%d}`, port))
	requireStatus(t, rec, http.StatusCreated)
	t.Cleanup(h.Close)

	f.add("web-2")
	f.delete("web-1")
	var moved portForwardView
	eventually(t, "the forward to move to web-2", func() bool {
		list := listForwards(t, router, "/api/v1/portforwards")
		if len(list) == 1 && list[0].Pod == "web-2" {
			moved = list[0]
			return true
		}
		return false
	})
	if moved.Moved == nil || moved.Moved.From != "web-1" || moved.LocalPort != port || moved.RemotePort != 8080 {
		t.Errorf("forward = %+v, moved %+v; want it moved from web-1 on local port %d", moved, moved.Moved, port)
	}
	if !listens(port) {
		t.Errorf("local port %d doesn't listen after the move", port)
	}
	if ended := listForwards(t, router, "/api/v1/portforwards/ended"); len(ended) != 0 {
		t.Errorf("ended = %+v, want none", ended)
	}
}

// When no other pod is ready in time the forward ends, and the list of
// ended forwards says why.
func TestPortForward_ServiceForwardEndsWithoutAReadyPod(t *testing.T) {
	f := newFakeService(t, "web-1")
	h, router := portForwardRouter(t, f.srv)
	h.forwardMoveWait = 300 * time.Millisecond
	port := freePort(t)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"serviceName":"web","remotePort":80,"localPort":%d}`, port)), http.StatusCreated)
	t.Cleanup(h.Close)

	f.delete("web-1")
	var ended []portForwardView
	eventually(t, "the forward to end", func() bool {
		ended = listForwards(t, router, "/api/v1/portforwards/ended")
		return len(ended) == 1
	})
	if e := ended[0].Ended; e == nil || e.Reason != forwardEndNoReadyPod || ended[0].Service != "web" || !strings.Contains(e.Detail, "no ready pod") {
		t.Errorf("ended = %+v (%+v), want no_ready_pod for Service web", ended[0], ended[0].Ended)
	}
	if running := listForwards(t, router, "/api/v1/portforwards"); len(running) != 0 {
		t.Errorf("running = %+v, want none", running)
	}
}

// A pod forward whose pod is deleted ends, and says its pod went away. One
// its user stops isn't listed as ended.
func TestPortForward_PodForwardEndsWithItsReason(t *testing.T) {
	f := newFakeService(t, "web-1", "web-2")
	h, router := portForwardRouter(t, f.srv)
	t.Cleanup(h.Close)
	start := func(pod string) portForwardView {
		rec := apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"podName":%q,"remotePort":8080,"localPort":%d}`, pod, freePort(t)))
		requireStatus(t, rec, http.StatusCreated)
		var body struct {
			Data portForwardView `json:"data"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		return body.Data
	}
	gone, stopped := start("web-1"), start("web-2")
	requireStatus(t, apiDelete(t, router, "/api/v1/portforward/"+stopped.ID), http.StatusOK)
	f.delete("web-1")
	var ended []portForwardView
	eventually(t, "the forward to end", func() bool {
		ended = listForwards(t, router, "/api/v1/portforwards/ended")
		return len(ended) == 1
	})
	if ended[0].ID != gone.ID || ended[0].Ended == nil || ended[0].Ended.Reason != forwardEndPodGone || ended[0].Ended.Pod != "web-1" {
		t.Errorf("ended = %+v (%+v), want web-1's forward, pod_gone", ended[0], ended[0].Ended)
	}
}

// Without traffic a tunnel to a deleted pod stays open, so a forward
// watches its pod: a Service forward moves as soon as its pod is gone, and
// a pod forward ends saying so.
func TestPortForward_NoticesItsPodGoneWithoutTraffic(t *testing.T) {
	f := newFakeService(t, "web-1", "web-2")
	f.quiet = true
	h, router := portForwardRouter(t, f.srv)
	h.forwardPodCheck = 50 * time.Millisecond
	t.Cleanup(h.Close)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"serviceName":"web","remotePort":80,"localPort":%d}`, freePort(t))), http.StatusCreated)
	svcPod := listForwards(t, router, "/api/v1/portforwards")[0].Pod
	other := map[string]string{"web-1": "web-2", "web-2": "web-1"}[svcPod]
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"podName":%q,"remotePort":8080,"localPort":%d}`, svcPod, freePort(t))), http.StatusCreated)

	f.delete(svcPod)
	eventually(t, "the Service forward to move and the pod forward to end", func() bool {
		running := listForwards(t, router, "/api/v1/portforwards")
		ended := listForwards(t, router, "/api/v1/portforwards/ended")
		return len(running) == 1 && running[0].Pod == other && running[0].Moved != nil &&
			len(ended) == 1 && ended[0].Ended != nil && ended[0].Ended.Reason == forwardEndPodGone
	})
}

// A Service forward stays on a pod that stops being ready when no other
// pod is ready, as kubectl does, and moves once another one is.
func TestPortForward_ServiceForwardStaysOnAnUnreadyPodWithNowhereElse(t *testing.T) {
	f := newFakeService(t, "web-1")
	h, router := portForwardRouter(t, f.srv)
	h.forwardPodCheck = 50 * time.Millisecond
	h.forwardMoveWait = 300 * time.Millisecond
	port := freePort(t)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"serviceName":"web","remotePort":80,"localPort":%d}`, port)), http.StatusCreated)
	t.Cleanup(h.Close)

	f.setReady("web-1", false)
	time.Sleep(500 * time.Millisecond) // ten pod checks, longer than the move wait
	if list := listForwards(t, router, "/api/v1/portforwards"); len(list) != 1 || list[0].Pod != "web-1" || list[0].Moved != nil {
		t.Fatalf("forwards = %+v, want the one to web-1, not moved", list)
	}
	if ended := listForwards(t, router, "/api/v1/portforwards/ended"); len(ended) != 0 {
		t.Fatalf("ended = %+v, want none", ended)
	}
	if !listens(port) {
		t.Fatalf("local port %d doesn't listen", port)
	}

	f.add("web-2")
	eventually(t, "the forward to move to web-2", func() bool {
		list := listForwards(t, router, "/api/v1/portforwards")
		return len(list) == 1 && list[0].Pod == "web-2" && list[0].Moved != nil && list[0].Moved.From == "web-1"
	})
}
