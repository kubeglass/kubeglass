// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	streamhttp "k8s.io/streaming/pkg/httpstream"
	streamspdy "k8s.io/streaming/pkg/httpstream/spdy"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// portForwardAPI is an API server with one pod, shop/web. It accepts port
// forwards to it, or refuses them with 403 when refuse is set.
func portForwardAPI(t *testing.T, refuse bool) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/namespaces/shop/pods/web":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"Pod","metadata":{"name":"web","namespace":"shop"}}`))
		case "/api/v1/namespaces/shop/pods/web/portforward":
			if refuse {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403,` +
					`"message":"pods \"web\" is forbidden: User \"alice\" cannot create resource \"pods/portforward\" in the namespace \"shop\""}`))
				return
			}
			if _, err := streamhttp.Handshake(r, w, []string{portforward.PortForwardProtocolV1Name}); err != nil {
				return
			}
			conn := streamspdy.NewResponseUpgrader().UpgradeResponse(w, r, func(streamhttp.Stream, <-chan struct{}) error { return nil })
			if conn == nil {
				return
			}
			<-conn.CloseChan()
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// portForwardRouter is the API with its clients pointed at srv.
func portForwardRouter(t *testing.T, srv *httptest.Server) (*Handler, http.Handler) {
	t.Helper()
	cfg := &rest.Config{Host: srv.URL}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatal(err)
	}
	h := testAPIHandler(t)
	h.kubeManager = k8s.NewTestKubeManager(cs, nil)
	k8s.SetTestRESTConfig(h.kubeManager, cfg)
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return h, mux
}

// holdPort takes a free local port on 127.0.0.1 and ::1, as another program
// would, and returns it.
func holdPort(t *testing.T) int {
	t.Helper()
	l4, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l4.Close() })
	port := l4.Addr().(*net.TCPAddr).Port
	// Without IPv6 the forward can't listen on ::1 either.
	if l6, err := net.Listen("tcp6", fmt.Sprintf("[::1]:%d", port)); err == nil {
		t.Cleanup(func() { _ = l6.Close() })
	}
	return port
}

// freePort is a local port nothing listens on.
func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := l.Addr().(*net.TCPAddr).Port
	_ = l.Close()
	return port
}

func startForward(t *testing.T, router http.Handler, localPort int) (*httptest.ResponseRecorder, time.Duration) {
	t.Helper()
	start := time.Now()
	w := apiPost(t, router, "/api/v1/namespaces/shop/portforward", fmt.Sprintf(`{"podName":"web","remotePort":80,"localPort":%d}`, localPort))
	return w, time.Since(start)
}

func errorBody(t *testing.T, w *httptest.ResponseRecorder) (code, message string) {
	t.Helper()
	var body struct {
		Error   string `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("body %q: %v", w.Body.String(), err)
	}
	return body.Error, body.Message
}

// A forward that can't start says why at once, instead of a 504 after the
// 10 seconds the handler waits for a forward to be ready.
func TestPortForwardStartFailsAtOnce(t *testing.T) {
	before := testutil.ToFloat64(activePortForwardsGauge)

	t.Run("local port in use", func(t *testing.T) {
		h, router := portForwardRouter(t, portForwardAPI(t, false))
		port := holdPort(t)
		w, took := startForward(t, router, port)
		if w.Code != http.StatusConflict {
			t.Fatalf("status = %d, want 409; body %s", w.Code, w.Body.String())
		}
		code, msg := errorBody(t, w)
		if code != "local_port_in_use" || !strings.Contains(msg, fmt.Sprintf("Local port %d is already in use", port)) {
			t.Errorf("error = %q %q", code, msg)
		}
		if took > 5*time.Second {
			t.Errorf("took %v, want an answer at once", took)
		}
		// The forward's goroutine deletes it from the registry as it ends,
		// so the registry is read under its lock.
		h.portForwardMu.RLock()
		n := len(h.portForwardRegistry)
		h.portForwardMu.RUnlock()
		if n != 0 {
			t.Errorf("%d forwards registered, want none", n)
		}
	})

	t.Run("cluster refuses", func(t *testing.T) {
		_, router := portForwardRouter(t, portForwardAPI(t, true))
		w, took := startForward(t, router, freePort(t))
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403; body %s", w.Code, w.Body.String())
		}
		code, msg := errorBody(t, w)
		if code != ErrCodeForbidden || !strings.Contains(msg, "port forwarding to pod web") {
			t.Errorf("error = %q %q", code, msg)
		}
		if took > 5*time.Second {
			t.Errorf("took %v, want an answer at once", took)
		}
	})

	// Failed forwards were never counted, so they must not be taken off.
	time.Sleep(100 * time.Millisecond)
	if got := testutil.ToFloat64(activePortForwardsGauge); got != before {
		t.Errorf("active forwards gauge = %v after failed starts, want %v", got, before)
	}
}

func TestPortForwardStarts(t *testing.T) {
	h, router := portForwardRouter(t, portForwardAPI(t, false))
	port := freePort(t)
	w, _ := startForward(t, router, port)
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", w.Code, w.Body.String())
	}
	var body struct {
		Data portForwardView `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Data.LocalPort != port || body.Data.Pod != "web" || body.Data.RemotePort != 80 {
		t.Errorf("forward = %+v", body.Data)
	}
	if _, problem := localPortProblem(t.Context(), port); problem == nil {
		t.Errorf("local port %d is not open", port)
	}

	h.portForwardMu.Lock()
	pf := h.portForwardRegistry[body.Data.ID]
	h.portForwardMu.Unlock()
	if pf == nil {
		t.Fatal("forward not registered")
	}
	pf.closeOnce.Do(func() { close(pf.stopChan) })
	deadline := time.Now().Add(5 * time.Second)
	for _, problem := localPortProblem(t.Context(), port); problem != nil && time.Now().Before(deadline); _, problem = localPortProblem(t.Context(), port) {
		time.Sleep(20 * time.Millisecond)
	}
	if _, problem := localPortProblem(t.Context(), port); problem != nil {
		t.Errorf("local port %d still open after stop: %v", port, problem)
	}
}

// localPortProblem reports why a forward can't listen on port on this
// computer, where the forward does (forwardAddresses), and where:
// errLocalPortInUse when a program answers there or has it. Nil when it
// can.
func localPortProblem(ctx context.Context, port int) (string, error) {
	addresses := forwardAddresses()
	if addr := localPortHolder(ctx, port, addresses); addr != "" {
		return addr, errLocalPortInUse
	}
	return localPortListenProblem(ctx, port, addresses)
}

// holdOn takes a free local port on addr alone, as a program that listens
// only on 127.0.0.1, or only on ::1, does. It skips the test when this
// computer has no such address.
func holdOn(t *testing.T, network, addr string) int {
	t.Helper()
	l, err := net.Listen(network, net.JoinHostPort(addr, "0"))
	if err != nil {
		t.Skipf("can't listen on %s: %v", addr, err)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l.Addr().(*net.TCPAddr).Port
}

// A port another program holds on one loopback address only is refused,
// and the answer names that address: a forward on the other one alone
// would send IPv4 and IPv6 clients of localhost to different programs.
func TestPortForwardRefusesAPortHeldOnOneAddress(t *testing.T) {
	for _, held := range []struct{ network, addr string }{{"tcp4", "127.0.0.1"}, {"tcp6", "::1"}} {
		t.Run(held.addr, func(t *testing.T) {
			if l, err := net.Listen("tcp6", "[::1]:0"); err != nil {
				t.Skip("this computer has no IPv6 loopback")
			} else {
				_ = l.Close()
			}
			h, router := portForwardRouter(t, portForwardAPI(t, false))
			port := holdOn(t, held.network, held.addr)
			w, _ := startForward(t, router, port)
			if w.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409; body %s", w.Code, w.Body.String())
			}
			var body struct {
				Error   string `json:"error"`
				Message string `json:"message"`
				Address string `json:"address"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Error != "local_port_in_use" || body.Address != held.addr ||
				!strings.Contains(body.Message, fmt.Sprintf("Local port %d is already in use", port)) || !strings.Contains(body.Message, held.addr) {
				t.Errorf("answer = %+v", body)
			}
			h.portForwardMu.RLock()
			n := len(h.portForwardRegistry)
			h.portForwardMu.RUnlock()
			if n != 0 {
				t.Errorf("%d forwards registered, want none", n)
			}
		})
	}
}

// Each start dialed 127.0.0.1 and then ::1, up to 300 ms each, where a
// closed loopback port may not answer at once (Windows retries the SYN
// after the reset).
func TestLocalPortHolderDialsEveryAddressAtOnce(t *testing.T) {
	const slow = 200 * time.Millisecond
	var mu sync.Mutex
	answering := map[string]bool{}
	saved := dialLocal
	t.Cleanup(func() { dialLocal = saved })
	dialLocal = func(_ context.Context, _, address string) (net.Conn, error) {
		time.Sleep(slow)
		host, _, _ := net.SplitHostPort(address)
		mu.Lock()
		defer mu.Unlock()
		if !answering[host] {
			return nil, errors.New("i/o timeout")
		}
		conn, other := net.Pipe()
		_ = other.Close()
		return conn, nil
	}
	addresses := []string{"127.0.0.1", "::1"}
	start := time.Now()
	if got := localPortHolder(t.Context(), 8080, addresses); got != "" {
		t.Errorf("holder = %q where nothing answers", got)
	}
	if took := time.Since(start); took >= 2*slow {
		t.Errorf("took %v for two addresses, want under %v", took, 2*slow)
	}
	mu.Lock()
	answering["::1"] = true
	mu.Unlock()
	if got := localPortHolder(t.Context(), 8080, addresses); got != "::1" {
		t.Errorf("holder = %q, want ::1", got)
	}
	mu.Lock()
	answering["127.0.0.1"] = true
	mu.Unlock()
	if got := localPortHolder(t.Context(), 8080, addresses); got != "127.0.0.1" {
		t.Errorf("holder = %q, want the first address that answers", got)
	}
}

// A start the pre-check refused dialed the port again to say why, and a
// program that quit in between read as "The cluster refused the port
// forward", though the cluster was never asked.
func TestPortForwardSaysWhatThePreCheckFound(t *testing.T) {
	_, router := portForwardRouter(t, portForwardAPI(t, false))
	port := holdOn(t, "tcp4", "127.0.0.1")
	var mu sync.Mutex
	dials := map[string]int{}
	saved := dialLocal
	t.Cleanup(func() { dialLocal = saved })
	dialLocal = func(ctx context.Context, network, address string) (net.Conn, error) {
		mu.Lock()
		dials[address]++
		mu.Unlock()
		return saved(ctx, network, address)
	}
	w, _ := startForward(t, router, port)
	if code, _ := errorBody(t, w); w.Code != http.StatusConflict || code != "local_port_in_use" {
		t.Fatalf("status = %d %q, want 409 local_port_in_use; body %s", w.Code, code, w.Body.String())
	}
	mu.Lock()
	defer mu.Unlock()
	for address, n := range dials {
		if n > 1 {
			t.Errorf("dialed %s %d times, want once", address, n)
		}
	}
}

// A forward on the port KubeGlass serves on would take localhost from it.
func TestPortForwardRefusesKubeGlassOwnPort(t *testing.T) {
	h, router := portForwardRouter(t, portForwardAPI(t, false))
	h.config.Port = freePort(t)
	w, _ := startForward(t, router, h.config.Port)
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", w.Code, w.Body.String())
	}
	code, msg := errorBody(t, w)
	if code != "local_port_is_kubeglass" || !strings.Contains(msg, fmt.Sprintf("Local port %d is the port KubeGlass runs on", h.config.Port)) {
		t.Errorf("error = %q %q", code, msg)
	}
}

// startedForward is the forward a 201 answer describes; the test stops it
// when it ends.
func startedForward(t *testing.T, h *Handler, w *httptest.ResponseRecorder) portForwardView {
	t.Helper()
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", w.Code, w.Body.String())
	}
	var body struct {
		Data portForwardView `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		h.portForwardMu.Lock()
		pf := h.portForwardRegistry[body.Data.ID]
		h.portForwardMu.Unlock()
		if pf != nil {
			pf.closeOnce.Do(func() { close(pf.stopChan) })
		}
	})
	return body.Data
}

// On a computer without IPv6 loopback a forward listens on 127.0.0.1
// alone, and starts.
func TestPortForwardStartsWithoutIPv6(t *testing.T) {
	saved := ipv6Loopback
	ipv6Loopback = func() bool { return false }
	t.Cleanup(func() { ipv6Loopback = saved })
	h, router := portForwardRouter(t, portForwardAPI(t, false))
	port := freePort(t)
	// Where ::1 exists, something else holding it there doesn't matter.
	if l6, err := net.Listen("tcp6", fmt.Sprintf("[::1]:%d", port)); err == nil {
		t.Cleanup(func() { _ = l6.Close() })
	}
	w, _ := startForward(t, router, port)
	if got := startedForward(t, h, w); got.LocalPort != port {
		t.Errorf("local port = %d, want %d", got.LocalPort, port)
	}
}

// A forward that leaves the local port to KubeGlass gets one it listens on
// at every loopback address.
func TestPortForwardPicksAFreeLocalPort(t *testing.T) {
	h, router := portForwardRouter(t, portForwardAPI(t, false))
	w, _ := startForward(t, router, 0)
	got := startedForward(t, h, w)
	if got.LocalPort == 0 {
		t.Fatal("local port 0, want the one picked")
	}
	for _, addr := range forwardAddresses() {
		conn, err := net.DialTimeout(listenNetwork(addr), net.JoinHostPort(addr, strconv.Itoa(got.LocalPort)), time.Second)
		if err != nil {
			t.Errorf("forward doesn't listen on %s: %v", addr, err)
			continue
		}
		_ = conn.Close()
	}
}

// A program listening on every address (Node's listen(3000), python -m
// http.server, Docker's -p 8080:80) answers on both loopbacks, and macOS
// and Windows let a forward bind them over it, which then takes
// localhost from it. The port is refused instead, naming the address.
func TestPortForwardRefusesAPortHeldOnEveryAddress(t *testing.T) {
	for _, held := range []struct{ network, addr string }{{"tcp", "::"}, {"tcp4", "0.0.0.0"}} {
		t.Run(held.network+" "+held.addr, func(t *testing.T) {
			h, router := portForwardRouter(t, portForwardAPI(t, false))
			port := holdOn(t, held.network, held.addr)
			w, _ := startForward(t, router, port)
			if w.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409; body %s", w.Code, w.Body.String())
			}
			var body struct {
				Error   string `json:"error"`
				Address string `json:"address"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Error != "local_port_in_use" || body.Address != "127.0.0.1" {
				t.Errorf("answer = %s", w.Body.String())
			}
			h.portForwardMu.RLock()
			n := len(h.portForwardRegistry)
			h.portForwardMu.RUnlock()
			if n != 0 {
				t.Errorf("%d forwards registered, want none", n)
			}
		})
	}
}

// A local port left to KubeGlass that can't be opened says so; it read as
// the cluster refusing the forward, or as an internal error.
func TestPortForwardSaysWhenItFindsNoLocalPort(t *testing.T) {
	saved := forwardAddresses
	// ::2 is on no interface, so the forward can never listen on every address.
	forwardAddresses = func() []string { return []string{"127.0.0.1", "::2"} }
	t.Cleanup(func() { forwardAddresses = saved })
	_, router := portForwardRouter(t, portForwardAPI(t, false))
	w, _ := startForward(t, router, 0)
	if w.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", w.Code, w.Body.String())
	}
	if code, msg := errorBody(t, w); code != "local_port_unavailable" || !strings.Contains(msg, "local port") {
		t.Errorf("error = %q %q", code, msg)
	}
}
