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
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	kubefake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/session"
)

// A Status the API server answers an exec with, as it writes one.
func statusBody(code int, reason, message string) string {
	b, _ := json.Marshal(metav1.Status{
		TypeMeta: metav1.TypeMeta{Kind: "Status", APIVersion: "v1"},
		Status:   metav1.StatusFailure, Message: message, Reason: metav1.StatusReason(reason), Code: int32(code), //nolint:gosec // an HTTP status code
	})
	return string(b)
}

// refusingAPIServer answers every exec (and attach) with code and body,
// and a GET of the pod web in shop with pod.
func refusingAPIServer(t *testing.T, code int, contentType, body string, pod *corev1.Pod) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/namespaces/shop/pods/web") && pod != nil {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(pod)
			return
		}
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	return srv
}

// runRefused runs a session for container (all shells probed when command
// is nil) against config, and returns the error message the browser got
// and Run's error.
func runRefused(t *testing.T, config *rest.Config, container string, command []string) (execRefusalPayload, error) {
	t.Helper()
	config.Timeout = 5 * time.Second
	config.ContentConfig = rest.ContentConfig{ContentType: "application/json"}
	clientset, err := kubernetes.NewForConfig(config)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })
	server, client := wsPair(t)
	ts := NewTerminalSession("refused", server, hub, TerminalSessionConfig{Namespace: "shop", PodName: "web", ContainerName: container, Command: command}, config, "alice", "pod-exec")
	runErr := ts.Run(ctx, clientset)

	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, data, err := client.ReadMessage()
		if err != nil {
			t.Fatalf("no error message: %v", err)
		}
		var m Message
		if json.Unmarshal(data, &m) != nil || m.Type != MessageTypeError {
			continue
		}
		var p execRefusalPayload
		if err := json.Unmarshal(m.Payload, &p); err != nil {
			t.Fatalf("error payload %s: %v", m.Payload, err)
		}
		return p, runErr
	}
}

// What the browser is told when the API server refuses the exec, for each
// Status it refuses with (and the kubelet's plain text for a container that
// isn't running), for a shell looked for and one asked for.
func TestTerminalSaysWhyTheClusterRefusedTheExec(t *testing.T) {
	t.Parallel()
	debugging := &corev1.Pod{
		TypeMeta:   metav1.TypeMeta{Kind: "Pod", APIVersion: "v1"},
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web"},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "app"}},
			EphemeralContainers: []corev1.EphemeralContainer{{
				EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: "debugger-1"},
				TargetContainerName:      "app",
			}},
		},
	}
	forbidden := `pods "web" is forbidden: User "system:serviceaccount:shop:viewer" cannot create resource "pods/exec" in API group "" in the namespace "shop"`
	for _, tc := range []struct {
		name, container   string
		code              int
		contentType, body string
		pod               *corev1.Pod
		want              execRefusalPayload
	}{
		{
			"pod gone", "app", http.StatusNotFound, "application/json", statusBody(404, "NotFound", `pods "web" not found`), nil,
			execRefusalPayload{Code: RefusedPodNotFound, Detail: `pods "web" not found`, Container: "app"},
		},
		{
			"no such container", "nope", http.StatusBadRequest, "application/json", statusBody(400, "BadRequest", "container nope is not valid for pod web"), nil,
			execRefusalPayload{Code: RefusedContainerNotFound, Detail: "container nope is not valid for pod web", Container: "nope"},
		},
		{
			"not running", "app", http.StatusInternalServerError, "text/plain", `container not found ("app")`, nil,
			execRefusalPayload{Code: RefusedContainerNotRunning, Detail: `container not found ("app")`, Container: "app"},
		},
		{
			"debug container exited", "debugger-1", http.StatusInternalServerError, "text/plain", `container not found ("debugger-1")`, debugging,
			execRefusalPayload{Code: RefusedContainerNotRunning, Detail: `container not found ("debugger-1")`, Container: "debugger-1", Target: "app"},
		},
		{
			"no node yet", "app", http.StatusBadRequest, "application/json", statusBody(400, "BadRequest", "pod web does not have a host assigned"), nil,
			execRefusalPayload{Code: RefusedContainerNotRunning, Detail: "pod web does not have a host assigned", Container: "app"},
		},
		{
			"no exec permission", "app", http.StatusForbidden, "application/json", statusBody(403, "Forbidden", forbidden), nil,
			execRefusalPayload{Code: RefusedForbidden, Detail: forbidden, Container: "app", Verb: "create", Resource: "pods/exec"},
		},
		{
			"token expired", "app", http.StatusUnauthorized, "application/json", statusBody(401, "Unauthorized", "Unauthorized"), nil,
			execRefusalPayload{Code: RefusedUnauthorized, Detail: "Unauthorized", Container: "app"},
		},
		{
			"node unreachable", "app", http.StatusInternalServerError, "application/json", statusBody(500, "", "error dialing backend: dial tcp 10.0.0.5:10250: i/o timeout"), nil,
			execRefusalPayload{Code: RefusedNodeUnreachable, Detail: "error dialing backend: dial tcp 10.0.0.5:10250: i/o timeout", Container: "app"},
		},
		{
			"API server unavailable", "app", http.StatusServiceUnavailable, "application/json", statusBody(503, "ServiceUnavailable", "the server is currently unable to handle the request"), nil,
			execRefusalPayload{Code: RefusedAPIUnreachable, Detail: "the server is currently unable to handle the request", Container: "app"},
		},
		{
			"admission policy", "app", http.StatusForbidden, "application/json", statusBody(403, "Forbidden", `admission webhook "no-exec.example.com" denied the request: exec is off in shop`), nil,
			execRefusalPayload{Code: RefusedOther, Detail: `admission webhook "no-exec.example.com" denied the request: exec is off in shop`, Container: "app"},
		},
		{
			"a proxy's page", "app", http.StatusBadGateway, "text/html", "<html>502 Bad Gateway</html>", nil,
			execRefusalPayload{Code: RefusedAPIUnreachable, Detail: "<html>502 Bad Gateway</html>", Container: "app"},
		},
		{
			"the kubelet lost the pod", "app", http.StatusNotFound, "text/plain", "pod does not exist", nil,
			execRefusalPayload{Code: RefusedPodNotFound, Detail: "pod does not exist", Container: "app"},
		},
		{
			"the kubelet refused the API server", "app", http.StatusForbidden, "text/plain", "Forbidden (user=kube-apiserver, verb=create, resource=nodes, subresource=proxy)", nil,
			execRefusalPayload{Code: RefusedOther, Detail: "Forbidden (user=kube-apiserver, verb=create, resource=nodes, subresource=proxy)", Container: "app"},
		},
	} {
		for _, command := range [][]string{nil, {"/bin/sh"}} {
			srv := refusingAPIServer(t, tc.code, tc.contentType, tc.body, tc.pod)
			got, runErr := runRefused(t, &rest.Config{Host: srv.URL}, tc.container, command)
			var refused *ExecRefusedError
			if !errors.As(runErr, &refused) || refused.Code != tc.want.Code {
				t.Errorf("%s (command %q): Run returned %v, want an ExecRefusedError %s", tc.name, command, runErr, tc.want.Code)
			}
			if got.Message == "" {
				t.Errorf("%s (command %q): no message", tc.name, command)
			}
			got.Message = ""
			if got != tc.want {
				t.Errorf("%s (command %q): payload %+v, want %+v", tc.name, command, got, tc.want)
			}
		}
	}
}

// The exec never reached the cluster: its credential plugin failed, or the
// API server didn't answer.
func TestTerminalSaysTheClusterGaveNoAnswer(t *testing.T) {
	t.Parallel()
	plugin := &rest.Config{Host: "https://127.0.0.1:1", ExecProvider: &clientcmdapi.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1",
		Command:         "kubeglass-test-no-such-credential-plugin",
		InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
	}}
	got, _ := runRefused(t, plugin, "app", nil)
	if got.Code != RefusedCredentialsFailed || !strings.Contains(got.Detail, "kubeglass-test-no-such-credential-plugin") ||
		!strings.HasPrefix(got.Message, "KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: ") {
		t.Errorf("credential plugin failed: %+v", got)
	}

	// Nothing listens there.
	listener := httptest.NewServer(http.NotFoundHandler())
	gone := listener.URL
	listener.Close()
	got, _ = runRefused(t, &rest.Config{Host: gone}, "app", []string{"/bin/sh"})
	if got.Code != RefusedAPIUnreachable || !strings.Contains(got.Detail, "connection refused") || strings.Contains(got.Detail, "/exec?") {
		t.Errorf("API server gone: %+v, want api_unreachable saying why without the request", got)
	}
}

func TestExecRefusalOfLeavesOtherErrorsAlone(t *testing.T) {
	t.Parallel()
	for _, err := range []error{
		nil,
		errors.New("command terminated with exit code 137"),
		errors.New("read tcp 10.0.0.1:443: connection reset by peer"),
		&NoShellError{},
	} {
		if r := execRefusalOf(err, "app"); r != nil {
			t.Errorf("%v: %+v, want nil", err, r)
		}
	}
}

// A refused exec ends the socket as a failed one: the browser doesn't try
// again by itself.
func TestEndClosesARefusedExecAsFailed(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	hub := NewHub(ctx)
	t.Cleanup(func() { hub.CloseAll() })
	server, client := wsPair(t)
	ts := NewTerminalSession("refused-end", server, hub, TerminalSessionConfig{Namespace: "shop", PodName: "web"}, nil, "alice", "pod-exec")
	go ts.readPump(ctx)
	go ts.End(&ExecRefusedError{Code: RefusedPodNotFound})
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, _, err := client.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != websocket.CloseInternalServerErr {
		t.Errorf("close %v, want 1011", err)
	}
}

// execAs is an exec an API server got: its cluster, and who it acted as.
type execAs struct{ cluster, as string }

// execClusters adds clusters named names to km, whose API servers refuse
// every exec after noting it in the channel returned.
func execClusters(t *testing.T, km *k8s.KubeManager, names ...string) chan execAs {
	t.Helper()
	execs := make(chan execAs, 8)
	for _, name := range names {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/exec") {
				execs <- execAs{name, r.Header.Get("Impersonate-User")}
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, statusBody(http.StatusForbidden, "Forbidden", "pods \"web\" is forbidden"))
		}))
		t.Cleanup(srv.Close)
		if err := k8s.RegisterTestCluster(km, name, &rest.Config{Host: srv.URL, ContentConfig: rest.ContentConfig{ContentType: "application/json"}}); err != nil {
			t.Fatal(err)
		}
	}
	return execs
}

// terminals is a HandleExec with km's clusters.
func terminals(t *testing.T, km *k8s.KubeManager) http.Handler {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	hub := NewHub(ctx)
	t.Cleanup(hub.CloseAll)
	h := &Handlers{hub: hub, kubeManager: km, terminalManager: NewTerminalSessionManager(hub, 10, 100), logger: zerolog.Nop()}
	return http.HandlerFunc(h.HandleExec)
}

// signedIn runs requests as local mode's user, local-user.
func signedIn(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), middleware.ContextKeyUserID, "local-user")))
	})
}

// A terminal on another cluster than the session's, named with ?cluster=,
// runs there as the user: Act As is the session's cluster's. One on a
// cluster that isn't in the kubeconfig is refused, saying so, and so is
// one whose header and URL name different clusters: the clients
// middleware takes the header's, so the terminal ran on the URL's
// cluster with the checks of the header's.
func TestATerminalOnAnotherClusterRunsAsTheUser(t *testing.T) {
	km := k8s.NewTestKubeManager(kubefake.NewSimpleClientset(), nil)
	execs := execClusters(t, km, "test-ws-other", "test-ws-third")
	srv := httptest.NewServer(middleware.Chain(terminals(t, km),
		middleware.WithWSRefuser(Refuse), signedIn, middleware.ImpersonationMiddleware, api.ClientsMiddleware(km, nil)))
	t.Cleanup(srv.Close)
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/exec?namespace=shop&pod=web&command=sh&as=system:serviceaccount:shop:viewer&cluster="

	readAll(dialWS(t, url+"test-ws-other"))
	select {
	case e := <-execs:
		if e != (execAs{"test-ws-other", ""}) {
			t.Fatalf("the exec reached %s as %q, want test-ws-other as the user", e.cluster, e.as)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no exec reached the cluster")
	}

	closed := readAll(dialWS(t, url+"test-ws-missing"))
	if closed == nil || closed.Code != 4404 || !strings.HasPrefix(closed.Text, "context_not_found:") {
		t.Fatalf("closed %+v", closed)
	}

	conn, _, err := websocket.DefaultDialer.Dial(url+"test-ws-other", http.Header{middleware.HeaderCluster: {"test-ws-third"}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	if closed := readAll(conn); closed == nil || closed.Code != 4400 || !strings.HasPrefix(closed.Text, "invalid_parameter:") {
		t.Fatalf("two clusters named: closed %+v", closed)
	}
	select {
	case e := <-execs:
		t.Fatalf("with two clusters named, an exec reached %s", e.cluster)
	default:
	}
}

// A terminal that names the session's own cluster, in its cluster
// parameter or in that and the header alike, runs there as the Act As
// identity: neither the clients middleware nor the terminal refuses it.
func TestATerminalNamingTheSessionsClusterRunsAsTheActAsIdentity(t *testing.T) {
	km := k8s.NewTestKubeManager(kubefake.NewSimpleClientset(), nil)
	execs := execClusters(t, km, "test-ws-session")
	reg := session.NewRegistry(km, "test-ws-session")
	srv := httptest.NewServer(middleware.Chain(terminals(t, km),
		middleware.WithWSRefuser(Refuse), signedIn, middleware.ImpersonationMiddleware, session.WebSocketMiddleware(reg), api.ClientsMiddleware(km, reg)))
	t.Cleanup(srv.Close)
	url := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws/exec?sid=tab-ws&namespace=shop&pod=web&command=sh&as=system:serviceaccount:shop:viewer&cluster=test-ws-session"

	for _, header := range []string{"", "test-ws-session"} {
		h := http.Header{}
		if header != "" {
			h.Set(middleware.HeaderCluster, header)
		}
		conn, _, err := websocket.DefaultDialer.Dial(url, h)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		closed := readAll(conn)
		select {
		case e := <-execs:
			if e != (execAs{"test-ws-session", "system:serviceaccount:shop:viewer"}) {
				t.Errorf("header %q: the exec reached %s as %q, want test-ws-session as the Act As identity", header, e.cluster, e.as)
			}
		case <-time.After(5 * time.Second):
			t.Errorf("header %q: no exec reached the cluster (closed %+v)", header, closed)
		}
	}
}
