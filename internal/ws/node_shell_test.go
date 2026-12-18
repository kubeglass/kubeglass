// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/kubernetes"
	kubefake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
)

// nodeShellAPI is an API server with node shell pods on node-1, which
// answers access reviews as allow says, and records the commands of the
// execs it is asked for, answering each once hold (when set) is closed.
// With noGet, the user may not get pods.
type nodeShellAPI struct {
	mu       sync.Mutex
	allow    map[string]bool // "nodes/proxy", "pods/exec"
	noGet    bool
	commands [][]string
	reviews  []string
	hold     chan struct{}
}

func (a *nodeShellAPI) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	switch {
	case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/pods/"+nodeshell.PodPrefix) && a.noGet:
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`)
	case r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/pods/"+nodeshell.PodPrefix):
		name := r.URL.Path[strings.LastIndex(r.URL.Path, "/")+1:]
		_, _ = io.WriteString(w, `{"kind":"Pod","apiVersion":"v1","metadata":{"name":"`+name+`","namespace":"kubeglass-system","labels":{"kubeglass.io/node-shell":"true"}},"spec":{"nodeName":"node-1"}}`)
	case strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews"):
		var review authorizationv1.SelfSubjectAccessReview
		if err := json.NewDecoder(r.Body).Decode(&review); err != nil || review.Spec.ResourceAttributes == nil {
			http.Error(w, "not a review", http.StatusBadRequest)
			return
		}
		attrs := review.Spec.ResourceAttributes
		what := attrs.Resource
		if attrs.Subresource != "" {
			what += "/" + attrs.Subresource
		}
		a.mu.Lock()
		a.reviews = append(a.reviews, what+" "+attrs.Name)
		review.Status.Allowed = a.allow[what]
		a.mu.Unlock()
		_ = json.NewEncoder(w).Encode(review)
	case strings.HasSuffix(r.URL.Path, "/exec"):
		a.mu.Lock()
		a.commands = append(a.commands, r.URL.Query()["command"])
		hold := a.hold
		a.mu.Unlock()
		if hold != nil {
			<-hold
		}
		w.WriteHeader(http.StatusForbidden)
		_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`)
	default:
		http.NotFound(w, r)
	}
}

func (a *nodeShellAPI) recorded() ([][]string, []string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return slices.Clone(a.commands), slices.Clone(a.reviews)
}

// nodeShellHandlers are terminal handlers whose clients go to api, and
// the URL of their exec socket, without the pod's name.
func nodeShellHandlers(t *testing.T, api http.Handler, on bool) (*Handlers, *nodeshell.Tracker, string) {
	t.Helper()
	srv := httptest.NewServer(api)
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	// JSON, so the server here reads the access reviews.
	cfg := &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	km := k8s.NewTestKubeManager(kubefake.NewSimpleClientset(), nil)
	h := &Handlers{hub: hub, clientset: cs, streamClientset: cs, restConfig: cfg, kubeManager: km, terminalManager: NewTerminalSessionManager(hub, 10, 100), logger: zerolog.Nop()}
	tracker := nodeshell.NewTracker(zerolog.Nop())
	h.SetNodeShells(tracker, on, "")
	mux := http.NewServeMux()
	mux.HandleFunc("/ws/exec", h.HandleExec)
	exec := httptest.NewServer(mux)
	t.Cleanup(exec.Close)
	return h, tracker, "ws" + strings.TrimPrefix(exec.URL, "http") + "/ws/exec?namespace=kubeglass-system&container=shell&pod="
}

// readAll reads conn until it closes, and returns how it closed.
func readAll(conn *websocket.Conn) *websocket.CloseError {
	_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		if _, _, err := conn.ReadMessage(); err != nil {
			var closed *websocket.CloseError
			if errors.As(err, &closed) {
				return closed
			}
			return nil
		}
	}
}

func shortGraces(t *testing.T, grace, start time.Duration) {
	t.Helper()
	g, s := nodeshell.Grace, nodeshell.StartGrace
	nodeshell.Grace, nodeshell.StartGrace = grace, start
	t.Cleanup(func() { nodeshell.Grace, nodeshell.StartGrace = g, s })
}

// A terminal on a node shell pod is a shell on the node, though the
// browser names no command; the pod stays while it is open and goes a
// grace after it closes.
func TestATerminalOnANodeShellIsAShellOnTheNode(t *testing.T) {
	shortGraces(t, 50*time.Millisecond, 300*time.Millisecond)
	api := &nodeShellAPI{allow: map[string]bool{"nodes/proxy": true, "pods/exec": true}, hold: make(chan struct{})}
	h, tracker, url := nodeShellHandlers(t, api, true)
	// Answered before the servers close, should the test fail first.
	release := sync.OnceFunc(func() { close(api.hold) })
	t.Cleanup(release)
	key := nodeshell.Key{Cluster: h.kubeManager.CurrentContext(), Namespace: "kubeglass-system", Name: nodeshell.PodPrefix + "node-1-ffff0000"}
	removed := make(chan time.Time, 1)
	made := time.Now()
	tracker.Created(key, func(context.Context) error { removed <- time.Now(); return nil })

	conn := dialWS(t, url+key.Name)
	ended := make(chan struct{})
	go func() { readAll(conn); close(ended) }()
	// The terminal outlasts StartGrace; the pod must stay while it is open.
	time.Sleep(2 * nodeshell.StartGrace)
	select {
	case at := <-removed:
		t.Fatalf("the pod went %v after it was made, with its terminal open", at.Sub(made))
	default:
	}
	release()
	<-ended
	select {
	case <-removed:
	case <-time.After(2 * time.Second):
		t.Fatal("the pod stayed after its terminal closed")
	}
	commands, reviews := api.recorded()
	if len(commands) != 1 || !slices.Equal(commands[0], nodeshell.Command) {
		t.Fatalf("commands %q", commands)
	}
	if !slices.Contains(reviews, "nodes/proxy node-1") || !slices.Contains(reviews, "pods/exec "+key.Name) {
		t.Fatalf("reviews %q", reviews)
	}
}

// Without create on nodes/proxy for the pod's node, a terminal on a node
// shell pod is refused, as making the pod is.
func TestANodeShellTerminalNeedsTheNodeShellPermission(t *testing.T) {
	api := &nodeShellAPI{allow: map[string]bool{"pods/exec": true}}
	_, _, url := nodeShellHandlers(t, api, true)
	closed := readAll(dialWS(t, url+nodeshell.PodPrefix+"node-1-aaaa0000"))
	if closed == nil || closed.Code != 4403 || !strings.HasPrefix(closed.Text, "node_shell_forbidden:") {
		t.Fatalf("closed %+v", closed)
	}
	if commands, _ := api.recorded(); len(commands) != 0 {
		t.Fatalf("exec'd %q", commands)
	}
}

// With node shells off, or with a command the browser names, a terminal on
// a node shell pod runs the container's shell or that command, not the
// node's shell; it still takes the permission a node shell takes, as a
// shell in that container reaches the node too.
func TestANodeShellPodRunsWhatTheBrowserAsksForWithThePermission(t *testing.T) {
	for _, c := range []struct {
		on    bool
		query string
	}{{false, ""}, {true, "&command=sh"}, {false, "&command=sh"}} {
		api := &nodeShellAPI{allow: map[string]bool{"nodes/proxy": true, "pods/exec": true}}
		_, _, url := nodeShellHandlers(t, api, c.on)
		readAll(dialWS(t, url+nodeshell.PodPrefix+"node-1-bbbb0000"+c.query))
		commands, reviews := api.recorded()
		if len(commands) == 0 || slices.Equal(commands[0], nodeshell.Command) || !slices.Contains(reviews, "nodes/proxy node-1") {
			t.Fatalf("on %v%s: commands %q, reviews %q", c.on, c.query, commands, reviews)
		}
	}
}

// Without create on nodes/proxy for its node, every terminal on a node
// shell pod is refused: one naming a command, and one with node shells off.
func TestEveryTerminalOnANodeShellPodNeedsTheNodeShellPermission(t *testing.T) {
	for _, c := range []struct {
		on    bool
		query string
	}{{true, "&command=sh"}, {false, ""}, {false, "&command=sh"}} {
		api := &nodeShellAPI{allow: map[string]bool{"pods/exec": true}}
		_, _, url := nodeShellHandlers(t, api, c.on)
		closed := readAll(dialWS(t, url+nodeshell.PodPrefix+"node-1-dddd0000"+c.query))
		if closed == nil || closed.Code != 4403 || !strings.HasPrefix(closed.Text, "node_shell_forbidden:") {
			t.Fatalf("on %v%s: closed %+v", c.on, c.query, closed)
		}
		if commands, _ := api.recorded(); len(commands) != 0 {
			t.Fatalf("on %v%s: exec'd %q", c.on, c.query, commands)
		}
	}
}

// Someone who may exec into a node shell pod but not read it gets no
// terminal on it: its node, and so the permission it takes, isn't known.
func TestANodeShellPodThatCantBeReadIsRefused(t *testing.T) {
	api := &nodeShellAPI{allow: map[string]bool{"nodes/proxy": true, "pods/exec": true}, noGet: true}
	_, _, url := nodeShellHandlers(t, api, true)
	closed := readAll(dialWS(t, url+nodeshell.PodPrefix+"node-1-eeee0000&command=sh"))
	if closed == nil || closed.Code != 4403 || !strings.HasPrefix(closed.Text, "node_shell_unread:") {
		t.Fatalf("closed %+v", closed)
	}
	if commands, _ := api.recorded(); len(commands) != 0 {
		t.Fatalf("exec'd %q", commands)
	}
}

// A pod named like a node shell pod outside the node shell namespace is an
// ordinary pod.
func TestAPodNamedLikeANodeShellElsewhereIsOrdinary(t *testing.T) {
	api := &nodeShellAPI{allow: map[string]bool{"pods/exec": true}}
	_, _, url := nodeShellHandlers(t, api, true)
	readAll(dialWS(t, strings.Replace(url, "namespace=kubeglass-system", "namespace=shop", 1)+nodeshell.PodPrefix+"node-1-ffff1111"))
	commands, reviews := api.recorded()
	if len(commands) == 0 || slices.ContainsFunc(commands, func(c []string) bool { return slices.Equal(c, nodeshell.Command) }) || len(reviews) != 0 {
		t.Fatalf("commands %q, reviews %q", commands, reviews)
	}
}

// Someone who may not exec into a node shell pod can't keep it from going
// by opening terminals on it.
func TestOnlyWhoMayExecKeepsANodeShellPod(t *testing.T) {
	shortGraces(t, 5*time.Second, 200*time.Millisecond)
	api := &nodeShellAPI{allow: map[string]bool{"nodes/proxy": true}, hold: make(chan struct{})}
	h, tracker, url := nodeShellHandlers(t, api, true)
	key := nodeshell.Key{Cluster: h.kubeManager.CurrentContext(), Namespace: "kubeglass-system", Name: nodeshell.PodPrefix + "node-1-cccc0000"}
	removed := make(chan struct{})
	tracker.Created(key, func(context.Context) error { close(removed); return nil })
	conn := dialWS(t, url+key.Name)
	defer close(api.hold)
	go readAll(conn)
	// Had the terminal counted, the pod would stay while it is open.
	select {
	case <-removed:
	case <-time.After(2 * time.Second):
		t.Fatal("a terminal without exec permission kept the pod")
	}
}
