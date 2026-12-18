// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// SPDY port forwarding to K8s pods.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/portforward"
	"k8s.io/client-go/transport/spdy"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/util"
)

// maxConcurrentPortForwards is the maximum number of simultaneous port-forward
// sessions allowed per Handler instance. This prevents resource exhaustion
// from leaked or forgotten sessions.
const maxConcurrentPortForwards = 50

// portForwardMaxLifetime is the maximum duration a port-forward session can
// remain active. This prevents forgotten forwards from consuming resources
// indefinitely. Users can always re-create the forward if needed.
const portForwardMaxLifetime = 12 * time.Hour

// portForwardReadyTimeout is how long a new forward may take to connect to
// the pod and open its local port.
const portForwardReadyTimeout = 10 * time.Second

// portForwardMoveWait is how long a Service forward whose pod went away
// looks for another ready pod behind the Service, every
// portForwardMoveRetry, before it ends: long enough for a rollout's new pod
// to become ready.
const (
	portForwardMoveWait  = 30 * time.Second
	portForwardMoveRetry = time.Second
)

// portForwardPodCheck is how often a forward looks at its pod. Without
// traffic a tunnel to a pod that is gone stays open until the next
// connection fails, so a forward notices this way that its pod went away.
const portForwardPodCheck = 2 * time.Second

// The forwards that ended by themselves are kept this long, at most
// maxEndedPortForwards of them, so the list can say why.
const (
	endedPortForwardTTL  = 24 * time.Hour
	maxEndedPortForwards = 50
)

// Why a forward ended by itself (portForwardEnd.Reason).
const (
	// forwardEndPodGone: its pod was deleted or stopped.
	forwardEndPodGone = "pod_gone"
	// forwardEndNoReadyPod: a Service's pod went away and none of its
	// other pods was ready to take over in time.
	forwardEndNoReadyPod = "no_ready_pod"
	// forwardEndLifetime: it ran for portForwardMaxLifetime.
	forwardEndLifetime = "lifetime"
	// forwardEndConnectionLost: the tunnel to the pod broke while the pod
	// still runs.
	forwardEndConnectionLost = "connection_lost"
	// forwardEndClusterRemoved: its cluster's context was removed from the
	// kubeconfig (EndForwardsOf).
	forwardEndClusterRemoved = "cluster_removed"
)

// activePortForwardsGauge tracks the number of currently active port-forward
// sessions for Prometheus monitoring.
var activePortForwardsGauge = promauto.NewGauge(prometheus.GaugeOpts{
	Namespace: "kubeglass",
	Name:      "active_port_forwards",
	Help:      "Number of currently active port-forward sessions.",
})

// PortForwardRequest is the JSON body for the port forward endpoint. Set
// either PodName or ServiceName.
type PortForwardRequest struct {
	PodName string `json:"podName,omitempty"`

	// ServiceName forwards to a ready pod behind the Service, like
	// kubectl port-forward svc/NAME. RemotePort is then a Service port.
	ServiceName string `json:"serviceName,omitempty"`

	// LocalPort is the local port to listen on. 0 means auto-assign.
	LocalPort int `json:"localPort"`

	// RemotePort is the container port to forward to, or the Service port.
	RemotePort int `json:"remotePort"`
}

// activePortForward tracks a running port-forward session.
type activePortForward struct {
	ID          string `json:"id"`
	Namespace   string `json:"namespace"`
	PodName     string `json:"podName"`
	ServiceName string `json:"serviceName,omitempty"`
	// ServicePort is the Service port asked for; RemotePort is the pod port.
	ServicePort int       `json:"servicePort,omitempty"`
	LocalPort   int       `json:"localPort"`
	RemotePort  int       `json:"remotePort"`
	CreatedAt   time.Time `json:"createdAt"`
	// Owner is the signed-in user who started the forward. Only they, and
	// KubeGlass admins, see and stop it.
	Owner string `json:"owner"`
	// Moved is a Service forward's latest move to another of its pods, and
	// Moving is set while it looks for one. PodName, RemotePort, Moved and
	// Moving change while it runs, under the handler's portForwardMu.
	Moved     *portForwardMove `json:"moved,omitempty"`
	Moving    bool             `json:"moving,omitempty"`
	stopChan  chan struct{}
	closeOnce sync.Once
	// clients is the BaseID of the clients its tunnels open with, and
	// context their kubeconfig context (EndForwardsOf).
	clients uint64
	context string
}

// portForwardMove is a Service forward going on through another pod, after
// the one it went to went away.
type portForwardMove struct {
	From string    `json:"from"`
	At   time.Time `json:"at"`
}

// portForwardEnd says why a forward ended by itself.
type portForwardEnd struct {
	At time.Time `json:"at"`
	// Reason is one of the forwardEnd* codes, which the UI words.
	Reason string `json:"reason"`
	// Pod is the pod it went to last.
	Pod string `json:"pod,omitempty"`
	// Detail is what the API server or the tunnel said.
	Detail string `json:"detail,omitempty"`
}

// endedPortForward is a forward that ended by itself, for the list.
type endedPortForward struct {
	view  portForwardView
	owner string
}

// seesPortForward reports whether the request's user may see and stop pf:
// their own forwards, or anyone's for a KubeGlass admin.
func (h *Handler) seesPortForward(r *http.Request, pf *activePortForward) bool {
	return h.seesForwardOf(r, pf.Owner)
}

// seesForwardOf reports whether the request's user may see owner's forwards.
func (h *Handler) seesForwardOf(r *http.Request, owner string) bool {
	user, groups := getUserFromContext(r)
	return owner == user || (h.config != nil && h.config.IsAdmin(user, groups))
}

// portForwardRegistry is tracked per-Handler instance (h.portForwardRegistry, h.portForwardMu).

// handlePortForward initiates a real SPDY-based port forward to a pod.
//
// POST /api/v1/namespaces/{namespace}/portforward
//
// Request body: {"podName": "my-pod", "localPort": 8080, "remotePort": 80}
//
// The handler verifies the pod exists, creates an SPDY transport, starts the
// port-forward in a background goroutine, and waits up to 10 seconds for the
// forward to become ready. On success it returns the session ID and actual
// local port (which may differ from the requested port when localPort is 0).
func (h *Handler) handlePortForward(w http.ResponseWriter, r *http.Request) {
	namespace := r.PathValue("namespace")
	userID, _ := getUserFromContext(r)

	// The forward listens on the KubeGlass server. Inside a cluster that is
	// the server's pod, which the person's browser can't reach.
	if h.kubeManager.IsInCluster() {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"Port forwarding works only when KubeGlass runs on your machine. Use kubectl port-forward instead.")
		return
	}

	if err := validateK8sNamespace(namespace); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_namespace", err.Error())
		return
	}

	// Enforce the maximum concurrent port-forward limit to prevent resource exhaustion.
	// Note: The definitive check happens under write-lock at registration time
	// to avoid a TOCTOU race. This early read-lock check is a fast-path rejection.
	h.portForwardMu.RLock()
	activeCount := len(h.portForwardRegistry)
	h.portForwardMu.RUnlock()
	if activeCount >= maxConcurrentPortForwards {
		writeError(w, r, http.StatusTooManyRequests, "portforward_limit_reached",
			fmt.Sprintf("maximum concurrent port forwards (%d) reached - stop an existing forward first", maxConcurrentPortForwards))
		return
	}

	var req PortForwardRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, h.config.MaxRequestBodySize)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_body",
			"request body must be JSON with podName, localPort, and remotePort")
		return
	}

	if (req.PodName == "") == (req.ServiceName == "") {
		writeError(w, r, http.StatusBadRequest, "missing_pod_name",
			"set one of podName or serviceName")
		return
	}
	if req.RemotePort <= 0 || req.RemotePort > 65535 {
		writeError(w, r, http.StatusBadRequest, "invalid_port",
			"remotePort must be between 1 and 65535")
		return
	}
	if req.LocalPort < 0 || req.LocalPort > 65535 {
		writeError(w, r, http.StatusBadRequest, "invalid_port",
			"localPort must be between 0 (auto-assign) and 65535")
		return
	}

	// localhost:<its port> is KubeGlass: a forward there would take the
	// address from the page that asked for it.
	if req.LocalPort != 0 && req.LocalPort == h.config.Port {
		writeError(w, r, http.StatusConflict, "local_port_is_kubeglass",
			fmt.Sprintf("Local port %d is the port KubeGlass runs on. Pick another local port.", req.LocalPort))
		return
	}

	h.logger.Info().
		Str("user", userID).
		Str("namespace", namespace).
		Str("pod", req.PodName).
		Int("localPort", req.LocalPort).
		Int("remotePort", req.RemotePort).
		Msg("Port forward requested")

	// Verify the pod exists before starting the forward, or pick one behind
	// the Service. The request's clients apply the caller's RBAC.
	impClientset := h.kubeManager.Request(r.Context()).Clientset
	servicePort := 0
	if req.ServiceName != "" {
		pod, port, err := podForService(r.Context(), impClientset, namespace, req.ServiceName, req.RemotePort)
		if err != nil {
			var bad *servicePortError
			if errors.As(err, &bad) {
				writeError(w, r, http.StatusUnprocessableEntity, "no_ready_pod", bad.Error())
				return
			}
			formatResourceError(w, r, err, "service", req.ServiceName)
			return
		}
		servicePort = req.RemotePort
		req.PodName, req.RemotePort = pod, port
	} else if _, err := impClientset.CoreV1().Pods(namespace).Get(r.Context(), req.PodName, metav1.GetOptions{}); err != nil {
		formatResourceError(w, r, err, "pod", req.PodName)
		return
	}

	// The tunnel is opened as the caller, with the request's clients, and so
	// are the ones a Service forward opens to its other pods later.
	reqClients := h.kubeManager.Request(r.Context())
	clients := forwardClients{cs: impClientset, cfg: reqClients.Config}
	tun, err := startTunnel(r.Context(), clients, namespace, req.PodName, req.LocalPort, req.RemotePort)
	if err != nil {
		var started *tunnelStartError
		switch {
		case errors.As(err, &started):
			writeForwardStartError(w, r, started.err, req.LocalPort, req.PodName)
		case errors.Is(err, errTunnelTimeout):
			writeError(w, r, http.StatusGatewayTimeout, "portforward_timeout",
				"port forward failed to become ready within 10 seconds")
		case r.Context().Err() != nil:
			// The browser went away.
		default:
			h.logger.Error().Err(err).Msg("Failed to start port forward")
			writeError(w, r, http.StatusInternalServerError, "portforward_error", "failed to start the port forward")
		}
		return
	}

	// Generate a unique ID for this forward using a random suffix to avoid
	// determinism issues when localPort is 0 (allocated after forwarding starts).
	var randSuffix [4]byte
	_, _ = rand.Read(randSuffix[:])
	pfID := fmt.Sprintf("%s-%s-%d-%d-%s", namespace, req.PodName, req.LocalPort, req.RemotePort, hex.EncodeToString(randSuffix[:]))

	// Register the active forward under write-lock.
	// Re-check capacity to close the TOCTOU window between the earlier
	// fast-path RLock check and this point.
	pf := &activePortForward{
		ID:          pfID,
		Namespace:   namespace,
		PodName:     req.PodName,
		ServiceName: req.ServiceName,
		ServicePort: servicePort,
		LocalPort:   tun.local,
		RemotePort:  req.RemotePort,
		CreatedAt:   time.Now(),
		Owner:       userID,
		stopChan:    make(chan struct{}),
		clients:     reqClients.BaseID(),
		context:     reqClients.Context,
	}
	h.portForwardMu.Lock()
	select {
	case <-tun.done:
		// It ended between becoming ready and now: the pod went away.
		h.portForwardMu.Unlock()
		writeError(w, r, http.StatusBadGateway, "portforward_ended",
			fmt.Sprintf("The port forward to pod %s ended as soon as it started. Check that the pod is running.", req.PodName))
		return
	default:
	}
	if len(h.portForwardRegistry) >= maxConcurrentPortForwards {
		h.portForwardMu.Unlock()
		tun.close()
		writeError(w, r, http.StatusTooManyRequests, "portforward_limit_reached",
			fmt.Sprintf("maximum concurrent port forwards (%d) reached - stop an existing forward first", maxConcurrentPortForwards))
		return
	}
	h.portForwardRegistry[pfID] = pf
	view := pf.view()
	h.portForwardMu.Unlock()
	activePortForwardsGauge.Inc()
	util.SafeGoNamed("portforward-supervise", func() { h.superviseForward(pf, tun, clients) })

	h.logger.Info().
		Str("user", userID).
		Str("id", pfID).
		Int("localPort", tun.local).
		Int("remotePort", req.RemotePort).
		Msg("Port forward established")

	writeJSON(w, http.StatusCreated, Response{Data: view})
}

// forwardClients are what a forward's tunnels open with: the clients of
// the request that started it, which act as its user.
type forwardClients struct {
	cs  kubernetes.Interface
	cfg *rest.Config
}

// tunnel is one forward of a local port to one pod. A forward runs one; a
// Service forward runs another to another pod when its pod goes away.
type tunnel struct {
	stop chan struct{}
	// done is closed when the tunnel has ended; err is why (nil after stop).
	done  chan struct{}
	err   error
	local int
	once  sync.Once
}

// close ends the tunnel; done follows.
func (t *tunnel) close() { t.once.Do(func() { close(t.stop) }) }

// tunnelStartError is a tunnel that ended before it was ready: the cluster
// refused it, or the local port couldn't be opened.
type tunnelStartError struct{ err error }

func (e *tunnelStartError) Error() string {
	if e.err == nil {
		return "the forward stopped before it was ready"
	}
	return e.err.Error()
}

// errTunnelTimeout is a tunnel not ready within portForwardReadyTimeout.
var errTunnelTimeout = errors.New("port forward failed to become ready within 10 seconds")

// startTunnel forwards localPort (0 for a free one) to pod's remotePort
// and returns once it listens, or why it doesn't: a tunnelStartError,
// errTunnelTimeout, or ctx's error.
func startTunnel(ctx context.Context, c forwardClients, namespace, pod string, localPort, remotePort int) (*tunnel, error) {
	transport, upgrader, err := spdy.RoundTripperFor(c.cfg)
	if err != nil {
		return nil, fmt.Errorf("creating the SPDY transport: %w", err)
	}
	pfURL := c.cs.CoreV1().RESTClient().Post().
		Resource("pods").
		Namespace(namespace).
		Name(pod).
		SubResource("portforward").
		URL()
	dialer := spdy.NewDialer(upgrader, &http.Client{Transport: transport, Timeout: 30 * time.Second}, http.MethodPost, pfURL)

	addresses := forwardAddresses()
	// One a program answers on would be bound over on macOS and Windows.
	if localPort > 0 {
		if addr := localPortHolder(ctx, localPort, addresses); addr != "" {
			return nil, &tunnelStartError{err: &portHeldError{addr: addr}}
		}
	}
	// Left to KubeGlass, client-go binds 127.0.0.1:0 and the port it got on
	// ::1. Another program can have that one on ::1: then a new port.
	forwarder := func(stop <-chan struct{}, ready chan struct{}) (*portforward.PortForwarder, error) {
		return portforward.NewOnAddresses(dialer, addresses, []string{fmt.Sprintf("%d:%d", localPort, remotePort)}, stop, ready, io.Discard, io.Discard)
	}
	for attempt := 1; ; attempt++ {
		t, err := openTunnel(ctx, forwarder)
		if localPort != 0 || attempt == autoPortAttempts || !listenFailed(err) {
			return t, err
		}
	}
}

// autoPortAttempts is how many ports a forward that leaves the local port
// to KubeGlass tries.
const autoPortAttempts = 3

// listenFailed reports whether a tunnel ended before it was ready because
// the local port couldn't be opened, as client-go says it.
func listenFailed(err error) bool {
	var started *tunnelStartError
	return errors.As(err, &started) && started.err != nil && strings.Contains(started.err.Error(), "unable to listen")
}

// openTunnel is one try of startTunnel, with a forwarder it makes.
func openTunnel(ctx context.Context, forwarder func(stop <-chan struct{}, ready chan struct{}) (*portforward.PortForwarder, error)) (*tunnel, error) {
	t := &tunnel{stop: make(chan struct{}), done: make(chan struct{})}
	ready := make(chan struct{})
	fw, err := forwarder(t.stop, ready)
	if err != nil {
		return nil, fmt.Errorf("creating the port forwarder: %w", err)
	}
	// ForwardPorts returns at once when the cluster refuses the tunnel or
	// the local port can't be opened, and later when the tunnel breaks.
	util.SafeGoNamed("portforward-run", func() {
		t.err = fw.ForwardPorts()
		close(t.done)
	})
	select {
	case <-ready:
	case <-t.done:
		return nil, &tunnelStartError{err: t.err}
	case <-ctx.Done():
		t.close()
		return nil, ctx.Err()
	case <-time.After(portForwardReadyTimeout):
		t.close()
		return nil, errTunnelTimeout
	}
	ports, err := fw.GetPorts()
	if err != nil {
		t.close()
		return nil, fmt.Errorf("reading the forward's local port: %w", err)
	}
	if len(ports) == 0 {
		t.close()
		return nil, errors.New("the forward started but has no local port")
	}
	t.local = int(ports[0].Local)
	return t, nil
}

// superviseForward runs pf until it is stopped or ends by itself. A
// Service forward whose pod goes away goes on through another ready pod
// behind the Service, on the same local port. One that ends by itself is
// kept with why for the list (handleListEndedPortForwards).
func (h *Handler) superviseForward(pf *activePortForward, tun *tunnel, clients forwardClients) {
	lifetime := time.NewTimer(portForwardMaxLifetime)
	defer lifetime.Stop()
	every := h.forwardPodCheck
	if every <= 0 {
		every = portForwardPodCheck
	}
	check := time.NewTicker(every)
	defer check.Stop()
	finish := func(why *portForwardEnd) {
		h.portForwardMu.Lock()
		// A forward its user stopped is out of the registry already.
		_, running := h.portForwardRegistry[pf.ID]
		delete(h.portForwardRegistry, pf.ID)
		if running && why != nil {
			h.noteEndedLocked(pf, *why)
		}
		h.portForwardMu.Unlock()
		activePortForwardsGauge.Dec()
		h.logger.Info().Str("id", pf.ID).Msg("Port forward stopped")
	}
	for {
		select {
		case <-pf.stopChan:
			tun.close()
			<-tun.done
			finish(nil)
			return
		case <-h.stopCh:
			// Server shutting down - close this forward.
			tun.close()
			<-tun.done
			finish(nil)
			return
		case <-lifetime.C:
			h.logger.Warn().Str("id", pf.ID).Dur("lifetime", portForwardMaxLifetime).Msg("Port forward max lifetime reached - closing")
			tun.close()
			<-tun.done
			finish(&portForwardEnd{At: time.Now(), Reason: forwardEndLifetime, Pod: h.forwardPod(pf)})
			return
		case <-check.C:
			pod := h.forwardPod(pf)
			if !podLeft(clients, pf, pod) {
				continue
			}
			h.logger.Info().Str("id", pf.ID).Str("pod", pod).Msg("Port forward's pod went away")
			tun.close()
			<-tun.done
			why := portForwardEnd{At: time.Now(), Reason: forwardEndPodGone, Pod: pod}
			if next, ok := h.forwardEnded(pf, clients, &why); ok {
				tun = next
				continue
			}
			finish(&why)
			return
		case <-tun.done:
			pod := h.forwardPod(pf)
			h.logger.Warn().Err(tun.err).Str("id", pf.ID).Str("pod", pod).Msg("Port forward's tunnel ended")
			why := whyTunnelEnded(clients, pf.Namespace, pod, tun.err)
			if next, ok := h.forwardEnded(pf, clients, &why); ok {
				tun = next
				continue
			}
			finish(&why)
			return
		}
	}
}

// forwardEnded is what follows a tunnel of pf that ended: a Service
// forward goes on through another pod (moveForward); a pod forward ends.
func (h *Handler) forwardEnded(pf *activePortForward, clients forwardClients, why *portForwardEnd) (*tunnel, bool) {
	if pf.ServiceName == "" {
		return nil, false
	}
	return h.moveForward(pf, clients, why)
}

// podLeft reports whether pf should leave pod: it was deleted or stopped,
// or, for a Service's forward, it is being deleted, or isn't ready while
// another pod behind the Service is. A pod that isn't ready with no other
// to take over keeps the forward, as kubectl port-forward does: someone
// may be forwarding to find out why it isn't ready. A pod that can't be
// read now (the API server is slow) counts as there.
func podLeft(c forwardClients, pf *activePortForward, pod string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p, err := c.cs.CoreV1().Pods(pf.Namespace).Get(ctx, pod, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return true
	}
	if err != nil {
		return false
	}
	if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
		return true
	}
	// ServiceName and ServicePort don't change while a forward runs.
	if pf.ServiceName == "" {
		return false
	}
	if p.DeletionTimestamp != nil {
		return true
	}
	if podstatus.Ready(p) {
		return false
	}
	other, _, err := podForService(ctx, c.cs, pf.Namespace, pf.ServiceName, pf.ServicePort)
	return err == nil && other != pod
}

// forwardPod is the pod pf goes to now.
func (h *Handler) forwardPod(pf *activePortForward) string {
	h.portForwardMu.RLock()
	defer h.portForwardMu.RUnlock()
	return pf.PodName
}

// whyTunnelEnded says why a tunnel to pod ended by itself with err: the
// pod went away, or, while it still runs, the connection broke.
func whyTunnelEnded(c forwardClients, namespace, pod string, err error) portForwardEnd {
	why := portForwardEnd{At: time.Now(), Reason: forwardEndConnectionLost, Pod: pod}
	if err != nil {
		why.Detail = err.Error()
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	p, gerr := c.cs.CoreV1().Pods(namespace).Get(ctx, pod, metav1.GetOptions{})
	gone := apierrors.IsNotFound(gerr) ||
		(gerr == nil && (p.DeletionTimestamp != nil || p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed))
	if gone {
		why.Reason = forwardEndPodGone
	}
	return why
}

// moveForward forwards pf's local port to another ready pod behind its
// Service, looking for one for up to portForwardMoveWait. why is why the
// last tunnel ended; when no pod takes over, it says why the forward ends.
func (h *Handler) moveForward(pf *activePortForward, c forwardClients, why *portForwardEnd) (*tunnel, bool) {
	h.portForwardMu.Lock()
	pf.Moving = true
	from := pf.PodName
	h.portForwardMu.Unlock()
	defer func() {
		h.portForwardMu.Lock()
		pf.Moving = false
		h.portForwardMu.Unlock()
	}()

	wait := h.forwardMoveWait
	if wait <= 0 {
		wait = portForwardMoveWait
	}
	deadline := time.Now().Add(wait)
	for {
		ctx, cancel := context.WithTimeout(context.Background(), portForwardReadyTimeout)
		pod, port, err := podForService(ctx, c.cs, pf.Namespace, pf.ServiceName, pf.ServicePort)
		if err == nil {
			var tun *tunnel
			if tun, err = startTunnel(ctx, c, pf.Namespace, pod, pf.LocalPort, port); err == nil {
				cancel()
				h.portForwardMu.Lock()
				pf.PodName, pf.RemotePort = pod, port
				pf.Moved = &portForwardMove{From: from, At: time.Now()}
				h.portForwardMu.Unlock()
				h.logger.Info().Str("id", pf.ID).Str("from", from).Str("to", pod).Msg("Service port forward moved to another pod")
				return tun, true
			}
			*why = portForwardEnd{At: time.Now(), Reason: forwardEndConnectionLost, Pod: pod, Detail: err.Error()}
		} else {
			var none *servicePortError
			if errors.As(err, &none) {
				*why = portForwardEnd{At: time.Now(), Reason: forwardEndNoReadyPod, Pod: from, Detail: none.Error()}
			} else {
				*why = portForwardEnd{At: time.Now(), Reason: forwardEndConnectionLost, Pod: from, Detail: err.Error()}
			}
		}
		cancel()
		if time.Now().After(deadline) {
			return nil, false
		}
		select {
		case <-pf.stopChan:
			return nil, false
		case <-h.stopCh:
			return nil, false
		case <-time.After(portForwardMoveRetry):
		}
	}
}

// noteEndedLocked keeps pf, which ended by itself, for the list. Call it
// with portForwardMu held.
func (h *Handler) noteEndedLocked(pf *activePortForward, why portForwardEnd) {
	v := pf.view()
	v.Ended = &why
	cutoff := time.Now().Add(-endedPortForwardTTL)
	kept := []endedPortForward{{view: v, owner: pf.Owner}}
	for _, e := range h.portForwardsEnded {
		if len(kept) < maxEndedPortForwards && e.view.Ended.At.After(cutoff) {
			kept = append(kept, e)
		}
	}
	h.portForwardsEnded = kept
}

// EndForwardsOf ends the port forwards on the context of clients r, which
// KubeGlass retired because the context left the kubeconfig: they would go
// on with credentials removed from it. Each is kept for the list,
// with forwardEndClusterRemoved. Forwards on clients built again for a
// changed entry go on; one whose cluster moved ends by itself when its
// tunnel breaks.
func (h *Handler) EndForwardsOf(r k8s.RetiredClients) {
	if !r.Removed || (r.ID == 0 && r.Context == "") {
		return
	}
	h.portForwardMu.Lock()
	defer h.portForwardMu.Unlock()
	for id, pf := range h.portForwardRegistry {
		// Also one kept on clients since retired for a changed entry.
		if (r.ID == 0 || pf.clients != r.ID) && (r.Context == "" || pf.context != r.Context) {
			continue
		}
		pf.closeOnce.Do(func() { close(pf.stopChan) })
		delete(h.portForwardRegistry, id)
		h.noteEndedLocked(pf, portForwardEnd{At: time.Now(), Reason: forwardEndClusterRemoved, Pod: pf.PodName, Detail: r.Context})
		h.logger.Info().Str("id", id).Str("context", r.Context).Msg("Port forward ended: its context was removed from the kubeconfig")
	}
}

// handleStopPortForward stops an active port forward: one of the user's own,
// or anyone's for an admin. Someone else's answers 404 like a missing one.
//
// DELETE /api/v1/portforward/{id}
func (h *Handler) handleStopPortForward(w http.ResponseWriter, r *http.Request) {
	pfID := r.PathValue("id")
	userID, _ := getUserFromContext(r)

	h.portForwardMu.Lock()
	pf, ok := h.portForwardRegistry[pfID]
	ok = ok && h.seesPortForward(r, pf)
	if ok {
		pf.closeOnce.Do(func() { close(pf.stopChan) })
		delete(h.portForwardRegistry, pfID)
	}
	h.portForwardMu.Unlock()

	if !ok {
		writeError(w, r, http.StatusNotFound, "portforward_not_found",
			fmt.Sprintf("port forward %q not found", pfID))
		return
	}

	h.logger.Info().Str("user", userID).Str("id", pfID).Msg("Port forward stopped by user")

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"status":  "stopped",
			"id":      pfID,
			"message": fmt.Sprintf("Port forward %s stopped", pfID),
		},
	})
}

// handleListPortForwards returns the user's active port forwards, or
// everyone's for an admin.
//
// GET /api/v1/portforwards
func (h *Handler) handleListPortForwards(w http.ResponseWriter, r *http.Request) {
	h.portForwardMu.RLock()
	forwards := make([]portForwardView, 0, len(h.portForwardRegistry))
	for _, pf := range h.portForwardRegistry {
		if h.seesPortForward(r, pf) {
			forwards = append(forwards, pf.view())
		}
	}
	h.portForwardMu.RUnlock()
	slices.SortFunc(forwards, func(a, b portForwardView) int { return a.CreatedAt.Compare(b.CreatedAt) })

	writeJSON(w, http.StatusOK, Response{Data: forwards})
}

// handleListEndedPortForwards returns the forwards that ended by themselves
// in the last day, newest first, with why: the user's own, or everyone's
// for an admin.
//
// GET /api/v1/portforwards/ended
func (h *Handler) handleListEndedPortForwards(w http.ResponseWriter, r *http.Request) {
	cutoff := time.Now().Add(-endedPortForwardTTL)
	h.portForwardMu.RLock()
	ended := make([]portForwardView, 0, len(h.portForwardsEnded))
	for _, e := range h.portForwardsEnded {
		if e.view.Ended.At.After(cutoff) && h.seesForwardOf(r, e.owner) {
			ended = append(ended, e.view)
		}
	}
	h.portForwardMu.RUnlock()
	writeJSON(w, http.StatusOK, Response{Data: ended})
}

// portForwardView is how a forward appears in API responses.
type portForwardView struct {
	ID          string    `json:"id"`
	Namespace   string    `json:"namespace"`
	Pod         string    `json:"pod"`
	Service     string    `json:"service,omitempty"`
	ServicePort int       `json:"servicePort,omitempty"`
	LocalPort   int       `json:"localPort"`
	RemotePort  int       `json:"remotePort"`
	CreatedAt   time.Time `json:"createdAt"`
	ExpiresAt   time.Time `json:"expiresAt"`
	// Owner is who started the forward; admins see everyone's.
	Owner string `json:"owner"`
	// Moved is a Service forward's latest move to another of its pods;
	// Moving is set while it looks for one.
	Moved  *portForwardMove `json:"moved,omitempty"`
	Moving bool             `json:"moving,omitempty"`
	// Ended says why a forward that ended by itself did, in the list of
	// those (GET /api/v1/portforwards/ended).
	Ended *portForwardEnd `json:"ended,omitempty"`
}

// view is pf for the API. Call it with the handler's portForwardMu held.
func (pf *activePortForward) view() portForwardView {
	return portForwardView{
		ID: pf.ID, Namespace: pf.Namespace, Pod: pf.PodName, Service: pf.ServiceName, ServicePort: pf.ServicePort,
		LocalPort: pf.LocalPort, RemotePort: pf.RemotePort,
		CreatedAt: pf.CreatedAt, ExpiresAt: pf.CreatedAt.Add(portForwardMaxLifetime),
		Owner: pf.Owner, Moved: pf.Moved, Moving: pf.Moving,
	}
}

// servicePortError explains why a Service can't be forwarded to.
type servicePortError struct{ msg string }

func (e *servicePortError) Error() string { return e.msg }

// podForService picks a ready pod behind a Service and the pod port that
// Service port servicePort sends traffic to, as kubectl port-forward svc/
// does.
func podForService(ctx context.Context, cs kubernetes.Interface, namespace, name string, servicePort int) (string, int, error) {
	svc, err := cs.CoreV1().Services(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return "", 0, err
	}
	var port *corev1.ServicePort
	for i := range svc.Spec.Ports {
		if int(svc.Spec.Ports[i].Port) == servicePort {
			port = &svc.Spec.Ports[i]
		}
	}
	if port == nil {
		return "", 0, &servicePortError{fmt.Sprintf("Service %s has no port %d", name, servicePort)}
	}
	if len(svc.Spec.Selector) == 0 {
		return "", 0, &servicePortError{fmt.Sprintf("Service %s has no selector, so it has no pods to forward to", name)}
	}
	pods, err := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{LabelSelector: labels.SelectorFromSet(svc.Spec.Selector).String()})
	if err != nil {
		return "", 0, err
	}
	for i := range pods.Items {
		pod := &pods.Items[i]
		if pod.Status.Phase != corev1.PodRunning || pod.DeletionTimestamp != nil || !podstatus.Ready(pod) {
			continue
		}
		target := port.TargetPort
		if target.IntValue() > 0 {
			return pod.Name, target.IntValue(), nil
		}
		if target.StrVal == "" {
			return pod.Name, servicePort, nil // targetPort defaults to port
		}
		for _, c := range pod.Spec.Containers {
			for _, cp := range c.Ports {
				if cp.Name == target.StrVal {
					return pod.Name, int(cp.ContainerPort), nil
				}
			}
		}
	}
	return "", 0, &servicePortError{fmt.Sprintf("Service %s has no ready pod to forward to", name)}
}

// lowPortOffset moves a local port below 1024 to one that needs no admin
// rights, as the dialog suggests: 80 becomes 8080.
const lowPortOffset = 8000

// writeForwardStartError answers a forward that failed before it was ready:
// this computer won't open the local port, or the cluster refused the tunnel.
func writeForwardStartError(w http.ResponseWriter, r *http.Request, err error, localPort int, pod string) {
	if err == nil {
		err = errors.New("the forward stopped before it was ready")
	}
	if localPort == 0 && strings.Contains(err.Error(), "unable to listen") {
		writeDetailedError(w, r, http.StatusConflict, "local_port_unavailable",
			"KubeGlass found no local port it could open on every loopback address of this computer. Pick a local port.", err.Error())
		return
	}
	if held := (*portHeldError)(nil); errors.As(err, &held) {
		writeLocalPortInUse(w, r, localPort, held.addr, err)
		return
	}
	if localPort > 0 {
		// startTunnel dialed the port and nothing answered: only the listens
		// are left to try.
		addr, problem := localPortListenProblem(r.Context(), localPort, forwardAddresses())
		switch {
		case errors.Is(problem, errLocalPortInUse):
			writeLocalPortInUse(w, r, localPort, addr, err)
			return
		case errors.Is(problem, os.ErrPermission):
			msg := fmt.Sprintf("Local port %d needs admin rights on this computer. Pick a port from 1024 up", localPort)
			if localPort < 1024 {
				msg += fmt.Sprintf(", such as %d", localPort+lowPortOffset)
			}
			writeDetailedError(w, r, http.StatusUnprocessableEntity, "local_port_not_allowed", msg+".", err.Error())
			return
		case problem != nil:
			writeDetailedError(w, r, http.StatusConflict, "local_port_unavailable",
				fmt.Sprintf("KubeGlass can't listen on local port %d: %v", localPort, problem), err.Error())
			return
		}
	}
	// The port is free, so the cluster refused the tunnel. client-go keeps
	// only the API server's message, not its status.
	if strings.Contains(strings.ToLower(err.Error()), "forbidden") {
		writeDetailedError(w, r, http.StatusForbidden, ErrCodeForbidden,
			fmt.Sprintf("Your Kubernetes permissions don't allow port forwarding to pod %s.", pod), err.Error())
		return
	}
	writeDetailedError(w, r, http.StatusBadGateway, "portforward_refused",
		fmt.Sprintf("The cluster refused the port forward to pod %s.", pod), err.Error())
}

// ipv6Loopback reports whether this computer can listen on ::1. A test
// sets it to see a computer without IPv6.
var ipv6Loopback = func() bool {
	l, err := net.Listen("tcp6", "[::1]:0")
	if err != nil {
		return false
	}
	_ = l.Close()
	return true
}

// forwardAddresses are where a forward listens: 127.0.0.1 and, where this
// computer has IPv6, ::1, the two addresses localhost names. Each is
// required: client-go's "localhost" starts a forward that gets only one of
// them, and then IPv4 and IPv6 clients of localhost reach different
// programs. A test sets it.
var forwardAddresses = func() []string {
	if ipv6Loopback() {
		return []string{"127.0.0.1", "::1"}
	}
	return []string{"127.0.0.1"}
}

func listenNetwork(addr string) string {
	if strings.Contains(addr, ":") {
		return "tcp6"
	}
	return "tcp4"
}

// writeLocalPortInUse answers a forward whose local port another program
// holds on addr. The answer's address lets the page name it in its own
// words.
func writeLocalPortInUse(w http.ResponseWriter, r *http.Request, port int, addr string, err error) {
	writeErrorAt(w, r, http.StatusConflict, "local_port_in_use",
		fmt.Sprintf("Local port %d is already in use on this computer, on %s. Pick another local port.", port, addr),
		err.Error(), 2, false, func(e *ErrorResponse) { e.Address = addr })
}

// errLocalPortInUse is a local port another program has.
var errLocalPortInUse = errors.New("another program has the local port")

// localPortDialTimeout is how long a check waits for a program on a local
// port to answer; one listening answers at once.
const localPortDialTimeout = 300 * time.Millisecond

// dialLocal dials a local port, waiting at most localPortDialTimeout. A
// test sets it.
var dialLocal = func(ctx context.Context, network, address string) (net.Conn, error) {
	d := net.Dialer{Timeout: localPortDialTimeout}
	return d.DialContext(ctx, network, address)
}

// localPortHolder is the first of addresses where a program answers on
// port, or "". A program listening on every address (0.0.0.0 or [::]) does
// answer there, and macOS and Windows let a forward bind the loopback
// address over it anyway, which then takes localhost from that program.
// It dials them all at once, so a start waits one dial timeout at most.
func localPortHolder(ctx context.Context, port int, addresses []string) string {
	answered := make([]bool, len(addresses))
	var wg sync.WaitGroup
	for i, addr := range addresses {
		wg.Go(func() {
			if conn, err := dialLocal(ctx, listenNetwork(addr), net.JoinHostPort(addr, strconv.Itoa(port))); err == nil {
				_ = conn.Close()
				answered[i] = true
			}
		})
	}
	wg.Wait()
	for i, addr := range addresses {
		if answered[i] {
			return addr
		}
	}
	return ""
}

// portHeldError is a local port a program answered on, at addr, when a
// forward was about to start: the answer names that address without
// dialing again.
type portHeldError struct{ addr string }

func (e *portHeldError) Error() string { return fmt.Sprintf("%v on %s", errLocalPortInUse, e.addr) }

func (e *portHeldError) Is(target error) bool { return target == errLocalPortInUse }

// localPortListenProblem reports why a forward can't listen on port on
// addresses, and the address that refused it (errLocalPortInUse when a
// program has it there), or nil when it can. It finds what the dial of
// localPortHolder doesn't: a program that has the port but doesn't
// answer, such as one whose backlog is full.
func localPortListenProblem(ctx context.Context, port int, addresses []string) (string, error) {
	for _, addr := range addresses {
		l, err := new(net.ListenConfig).Listen(ctx, listenNetwork(addr), net.JoinHostPort(addr, strconv.Itoa(port)))
		if err != nil {
			if util.IsAddrInUse(err) {
				return addr, fmt.Errorf("%w: %w", errLocalPortInUse, err)
			}
			return addr, err
		}
		_ = l.Close()
	}
	return "", nil
}
