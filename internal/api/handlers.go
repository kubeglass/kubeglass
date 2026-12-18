// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/remotecommand"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
	"github.com/kubeglass/kubeglass/internal/session"
)

// Handler - the central handler struct.

// Handler holds all dependencies required by the REST API handlers.
//
// Thread safety: Handler itself is immutable after construction. The
// referenced subsystems (KubeManager, PrometheusClient, etc.) are individually
// thread-safe, so Handler can be used concurrently by the HTTP server.
type Handler struct {
	// kubeManager gives typed and dynamic access to the Kubernetes API.
	// Used by resource handlers for CRUD operations.
	kubeManager *k8s.KubeManager

	// life ends the checks that outlive their requests when the server
	// stops (SetLifetime); nil, they end by themselves.
	life context.Context

	// metricsProvider runs metric queries (CPU, memory) via
	// either Prometheus (full-featured) or the Kubernetes Metrics API
	// (metrics-server fallback). May be nil if neither is available  -
	// handlers must nil-check.
	metricsProvider metrics.Provider

	// usageSampler keeps usage history from metrics-server. May be nil.
	usageSampler *metrics.Sampler

	// clusterProm holds the Prometheus of each cluster that has a URL of
	// its own. May be nil.
	clusterProm *metrics.ClusterPrometheus

	// alertManager handles alert retrieval and streaming.
	// May be nil if Alertmanager is unavailable - handlers must nil-check.
	alertManager *metrics.AlertManager

	// alertmanagerLocator finds Alertmanager in the cluster when no URL is
	// configured.
	alertmanagerLocator *k8s.ServiceLocator

	// config holds the application configuration (auth mode, feature flags, etc.).
	config *config.AppConfig
	// settings holds values that can change at runtime; see currentConfig.
	settings *config.SettingsManager

	// sessionRegistry isolates cluster contexts per session. Each
	// authenticated session maintains its own active kubeconfig context so that
	// switching clusters is scoped to the individual user/tab rather than
	// affecting the entire server. May be nil in single-user mode.
	sessionRegistry *session.Registry

	// providerDetector detects the cluster provider and capabilities.
	// Used by the /cluster/info endpoint to return provider-specific information.
	providerDetector *k8s.ProviderDetector

	// discovery caches API resource information for dynamic GVR resolution.
	discovery *k8s.ResourceDiscovery

	// wsUpdateFunc is a callback that updates WebSocket handler clients on context switch.
	// Set via SetWSUpdateFunc after both Handler and WS handlers are created.
	wsUpdateFunc func(clientset, streamClientset kubernetes.Interface, restConfig *rest.Config, dynamicClient dynamic.Interface)

	// changes is what the change recorders saw, for the change before each
	// problem. May be nil.
	changes *changes.Manager

	// localShellChecker is a callback that checks whether the local shell feature
	// is enabled. Set via SetLocalShellChecker after both Handler and WS handlers
	// are created. The WS handler owns the resolution logic (env var, config,
	// auto-detection); the API handler just calls through to expose the result
	// in /api/v1/cluster/info.
	localShellChecker func() (on bool, off string)

	// mcpHTTPChecker says whether the server serves MCP over HTTP at /mcp
	// and, when it doesn't, why (a code). Set via SetMCPHTTPChecker.
	mcpHTTPChecker func() (on bool, off string)

	// logger is a child logger scoped to the API package.
	logger zerolog.Logger

	// newPodExecutor, when set, makes the executors of podExecutor
	// instead of the exec API; tests set it (SetPodExecutor).
	newPodExecutor func(namespace, pod string, opts *corev1.PodExecOptions) (remotecommand.Executor, error)

	// transfers bounds the file uploads and downloads running at once.
	transfers transferSlots

	// portForwardRegistry tracks all active port-forward sessions.
	// Protected by portForwardMu for concurrent access.
	portForwardRegistry map[string]*activePortForward
	portForwardMu       sync.RWMutex
	// portForwardsEnded are the forwards that ended by themselves lately,
	// newest first, with why (portForwardMu).
	portForwardsEnded []endedPortForward
	// forwardMoveWait is portForwardMoveWait, and forwardPodCheck
	// portForwardPodCheck, unless a test changes them.
	forwardMoveWait time.Duration
	forwardPodCheck time.Duration

	// rbacCacheMu protects rbacCacheEntries for concurrent access.
	rbacCacheMu sync.Mutex

	// rbacCacheEntries is a bounded, TTL-based cache for expensive RBAC queries.
	// Keys follow the pattern "<operation>:<params>".
	rbacCacheEntries map[string]*rbacCacheEntry

	// stopCh is closed when the server shuts down, signaling background
	// goroutines to exit.
	stopCh <-chan struct{}

	// nodeShells deletes the node shell pods nobody uses (SetNodeShells),
	// and instanceID names this KubeGlass on the pods it makes.
	nodeShells *nodeshell.Tracker
	instanceID string
	// startedAt is when the handler was made: the node shell pods this
	// instance left behind were made before it.
	startedAt time.Time

	// activeDrains maps a cluster and node (drainKey) to its running or
	// recent *drainOp.
	activeDrains sync.Map

	// drainWg tracks running drain goroutines for graceful shutdown.
	// The server's shutdown path should call drainWg.Wait() to ensure
	// in-progress drains complete before the process exits.
	drainWg sync.WaitGroup
}

// NewHandler constructs a new Handler with the given dependencies.
func NewHandler(
	km *k8s.KubeManager,
	mp metrics.Provider,
	am *metrics.AlertManager,
	cfg *config.AppConfig,
	pd *k8s.ProviderDetector,
	disc *k8s.ResourceDiscovery,
	sr *session.Registry,
	stopCh <-chan struct{},
) *Handler {
	logger := log.With().Str("component", "api").Logger()

	handler := &Handler{
		kubeManager:         km,
		metricsProvider:     mp,
		alertManager:        am,
		config:              cfg,
		sessionRegistry:     sr,
		providerDetector:    pd,
		discovery:           disc,
		logger:              logger,
		portForwardRegistry: make(map[string]*activePortForward),
		rbacCacheEntries:    make(map[string]*rbacCacheEntry),
		stopCh:              stopCh,
		startedAt:           time.Now(),
	}

	handler.alertmanagerLocator = k8s.NewServiceLocator(km, k8s.AlertmanagerQuery, 15*time.Second)

	logger.Info().Msg("Handler initialized")
	return handler
}

// SetNodeShells has the node shells this handler starts tracked by t, which
// deletes each pod once no terminal uses it, and labeled with instanceID
// (nodeshell.InstanceID), so ReconcileOrphanedDebugPods deletes only this
// KubeGlass's. Set it before serving.
func (h *Handler) SetNodeShells(t *nodeshell.Tracker, instanceID string) {
	h.nodeShells, h.instanceID = t, instanceID
}

// Close stops the handler's background work. It is safe to call on a
// zero-value or partially initialized handler.
func (h *Handler) Close() {
	if h.alertManager != nil {
		h.alertManager.Close()
	}
	// Stop all active port-forward sessions to release local ports.
	h.portForwardMu.Lock()
	for id, pf := range h.portForwardRegistry {
		pf.closeOnce.Do(func() { close(pf.stopChan) })
		delete(h.portForwardRegistry, id)
	}
	h.portForwardMu.Unlock()
	// The node shells' terminals end with the server, so their pods go too.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	h.nodeShells.Close(ctx)
	cancel()

	h.logger.Info().Msg("Handler subsystems closed")
}

// SetPodExecutor makes the commands the Files view and file transfers run
// in pods go to f instead of the exec API, for tests outside this package
// that drive the whole server.
func (h *Handler) SetPodExecutor(f func(namespace, pod string, opts *corev1.PodExecOptions) (remotecommand.Executor, error)) {
	h.newPodExecutor = f
}

// SetWSUpdateFunc assigns the callback used to update WebSocket handler clients
// when the Kubernetes context is switched. This is called from server.go after
// both the Handler and WS handlers are created.
func (h *Handler) SetWSUpdateFunc(fn func(kubernetes.Interface, kubernetes.Interface, *rest.Config, dynamic.Interface)) {
	h.wsUpdateFunc = fn
}

// SetLifetime has the checks that outlive their requests (a slow
// cluster's, asked again in the background) end when ctx does: the
// server's, which ends at shutdown. Set it before serving.
func (h *Handler) SetLifetime(ctx context.Context) {
	h.life = ctx
}

// StartAlertPolling starts polling Alertmanager for firing alerts. The
// Alertmanager is looked up on every poll, so one installed or configured
// later is picked up without a restart.
func (h *Handler) StartAlertPolling(ctx context.Context) {
	h.alertManager = metrics.NewAlertManagerWithContext(ctx, metrics.AlertManagerConfig{
		Endpoint: h.AlertmanagerEndpointFunc(),
	})
}

// SetSettings gives the handler access to runtime settings that can change
// while the server runs.
func (h *Handler) SetSettings(m *config.SettingsManager) {
	h.settings = m
}

// currentConfig returns the configuration with the latest runtime settings.
func (h *Handler) currentConfig() *config.AppConfig {
	if h.settings != nil {
		return h.settings.Current()
	}
	return h.config
}

// SetChanges gives the handler the change recorders, so problems can say
// what changed before they began.
func (h *Handler) SetChanges(m *changes.Manager) {
	h.changes = m
}

// SetLocalShellChecker assigns the callback used to query whether the local shell
// feature is enabled, and why not when --local-shell asked for it. Called
// from server.go after WS handlers are initialized.
func (h *Handler) SetLocalShellChecker(fn func() (on bool, off string)) {
	h.localShellChecker = fn
}

// isLocalShellEnabled delegates to the WS handler's IsLocalShellEnabled via the
// registered callback. Returns false if no checker has been wired up.
func (h *Handler) isLocalShellEnabled() bool {
	on, _ := h.localShell()
	return on
}

// localShell is whether the local shell is on and, when --local-shell
// asked for it and it is off, why (a code the UI explains).
func (h *Handler) localShell() (on bool, off string) {
	if h.localShellChecker != nil {
		return h.localShellChecker()
	}
	return false, ""
}

// SetMCPHTTPChecker assigns the callback that says whether the server
// serves MCP over HTTP at /mcp and, when it doesn't, why: "auth_mode" or
// "exposed". cluster/info passes it on as mcpHttp and mcpHttpOff.
func (h *Handler) SetMCPHTTPChecker(fn func() (on bool, off string)) {
	h.mcpHTTPChecker = fn
}

// mcpHTTP is what the mcpHTTPChecker says, or off with no reason when
// none was set.
func (h *Handler) mcpHTTP() (on bool, off string) {
	if h.mcpHTTPChecker != nil {
		return h.mcpHTTPChecker()
	}
	return false, ""
}

// RegisterRoutes mounts all API sub-handlers onto the given router.
//
// Route hierarchy (all under /api/v1, which is the caller's responsibility to prefix):
//
//	/namespaces                                      -> list namespaces
//	/namespaces/{namespace}/pods                     -> list pods
//	/namespaces/{namespace}/pods/{pod}               -> get pod
//	/namespaces/{namespace}/deployments              -> list deployments
//	/namespaces/{namespace}/deployments/{name}       -> get deployment
//	/namespaces/{namespace}/services                 -> list services
func (h *Handler) RegisterRoutes(r *http.ServeMux) {
	h.logger.Info().Msg("Registering API v1 routes")

	// Resource endpoints (resources.go)

	// Namespace listing.
	r.HandleFunc("GET /api/v1/namespaces", h.handleListNamespaces)

	// Pod operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/pods", h.handleListPods)
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/pods/{pod}/log", h.handleGetPodLogs)

	// Deployment operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/deployments", h.handleListDeployments)

	// StatefulSet listing.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/statefulsets", h.handleListStatefulSets)

	// DaemonSet listing.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/daemonsets", h.handleListDaemonSets)

	// CronJob listing.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/cronjobs", h.handleListCronJobs)

	// CronJob manual trigger.
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/cronjobs/{name}/trigger", h.handleTriggerCronJob)

	// CronJob suspend/resume.
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/cronjobs/{name}/suspend", h.handleSuspendCronJob)
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/cronjobs/{name}/resume", h.handleResumeCronJob)

	// Service listing.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/services", h.handleListServices)

	// Ingress listing.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/ingresses", h.handleListIngresses)

	// Cluster-wide list endpoints (all namespaces)
	// These endpoints list resources across ALL namespaces by passing "" to the
	// Kubernetes API. Used when the frontend selects "all" namespaces. The
	// lists of other kinds go through /api/v1/objects.
	r.HandleFunc("GET /api/v1/pods", h.handleListAllPods)
	r.HandleFunc("GET /api/v1/deployments", h.handleListAllDeployments)
	r.HandleFunc("GET /api/v1/services", h.handleListAllServices)
	r.HandleFunc("GET /api/v1/statefulsets", h.handleListAllStatefulSets)
	r.HandleFunc("GET /api/v1/daemonsets", h.handleListAllDaemonSets)
	r.HandleFunc("GET /api/v1/cronjobs", h.handleListAllCronJobs)
	r.HandleFunc("GET /api/v1/ingresses", h.handleListAllIngresses)

	// Node operations.
	r.HandleFunc("GET /api/v1/nodes", h.handleListNodes)
	r.HandleFunc("GET /api/v1/nodes/{node}", h.handleGetNode)

	// ReplicaSet operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/replicasets", h.handleListReplicaSets)
	r.HandleFunc("GET /api/v1/replicasets", h.handleListAllReplicaSets)

	// HorizontalPodAutoscaler operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/horizontalpodautoscalers", h.handleListHPAs)
	r.HandleFunc("GET /api/v1/horizontalpodautoscalers", h.handleListAllHPAs)

	// PodDisruptionBudget operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/poddisruptionbudgets", h.handleListPDBs)
	r.HandleFunc("GET /api/v1/poddisruptionbudgets", h.handleListAllPDBs)

	// LimitRange operations.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/limitranges", h.handleListLimitRanges)
	r.HandleFunc("GET /api/v1/limitranges", h.handleListAllLimitRanges)

	// The UI asks every backend whether it runs in demo mode; the demo
	// server answers true (see cmd/kubeglass/demo.go).
	r.HandleFunc("GET /api/v1/demo-config", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"demoMode": false})
	})

	// Generic namespaced resource GET for types without a specific handler
	// above (statefulsets, daemonsets, ...). The more specific patterns win.
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/{resource}/{name}", h.handleGetAnyResource)
	r.HandleFunc("GET /api/v1/cluster/{resource}/{name}", h.handleGetAnyResource)

	// Cluster-scoped resource GET endpoints.
	r.HandleFunc("GET /api/v1/namespaces/{name}", h.handleGetNamespace)
	r.HandleFunc("GET /api/v1/persistentvolumes/{name}", h.handleGetPersistentVolume)
	r.HandleFunc("GET /api/v1/storageclasses/{name}", h.handleGetStorageClass)
	r.HandleFunc("GET /api/v1/clusterroles/{name}", h.handleGetClusterRole)
	r.HandleFunc("GET /api/v1/clusterrolebindings/{name}", h.handleGetClusterRoleBinding)

	// Apply YAML to create/update resources.
	r.HandleFunc(applyPattern, h.handleApplyResource)
	// Which namespaces a project (kubeglass.io/project) has.
	r.HandleFunc("POST /api/v1/projects/apply", h.handleProjectApply)
	r.HandleFunc("POST /api/v1/manifests/fetch", h.handleFetchManifest)

	// Port forwarding - real SPDY-based forwarding with lifecycle management.
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/portforward", h.handlePortForward)
	r.HandleFunc("DELETE /api/v1/portforward/{id}", h.handleStopPortForward)
	r.HandleFunc("GET /api/v1/portforwards", h.handleListPortForwards)
	r.HandleFunc("GET /api/v1/portforwards/ended", h.handleListEndedPortForwards)

	// Cluster info & node operations (cluster_handlers.go)
	r.HandleFunc("GET /api/v1/cluster/info", h.handleGetClusterInfo)
	r.HandleFunc("GET /api/v1/cluster/health", h.handleGetClusterHealth)
	r.HandleFunc("GET /api/v1/cluster/reach", h.handleClusterReach)

	// Dashboard aggregation (dashboard_handlers.go)
	r.HandleFunc("GET /api/v1/dashboard/summary", h.handleGetDashboardSummary)

	// API Discovery endpoints - list all API resources and groups.
	r.HandleFunc("GET /api/v1/resources", h.handleListAPIResources)
	r.HandleFunc("GET /api/v1/resources/groups", h.handleListAPIGroups)

	// Node operations (cordon, uncordon, drain, shell).
	r.HandleFunc("POST /api/v1/nodes/{node}/cordon", h.handleCordonNode)
	r.HandleFunc("POST /api/v1/nodes/{node}/uncordon", h.handleUncordonNode)
	r.HandleFunc("POST /api/v1/nodes/{node}/drain", h.handleDrainNode)
	r.HandleFunc("GET /api/v1/nodes/{node}/drain", h.handleGetDrain)
	r.HandleFunc("DELETE /api/v1/nodes/{node}/drain", h.handleCancelDrain)
	r.HandleFunc("POST /api/v1/nodes/{node}/shell", h.handleNodeShell)

	// Node taint management (node_handlers.go).
	r.HandleFunc("POST /api/v1/nodes/{node}/taint", h.handleAddTaint)
	r.HandleFunc("DELETE /api/v1/nodes/{node}/taint/{key}", h.handleRemoveTaint)

	// Ephemeral container debug (debug_handlers.go)
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/pods/{pod}/debug", h.handleDebugPod)
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/pods/{pod}/eviction", h.handleEvictPod)

	// File transfer (file_transfer_handlers.go)
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/pods/{pod}/files", h.handleListPodFiles)
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/pods/{pod}/files/content", h.handleReadPodFile)
	r.HandleFunc(FileDownloadPattern, h.handleFileDownload)
	r.HandleFunc(FileUploadPattern, h.handleUploadPodFile)
	r.HandleFunc(PodFileMkdirPattern, h.handleMakePodDirectory)

	// Lists of any kind, custom resources included (objects_handlers.go).
	r.HandleFunc("GET /api/v1/objects/{group}/{version}/{resource}", h.handleListObjects)
	r.HandleFunc("GET /api/v1/objects/{group}/{version}/{resource}/{name}", h.handleObjectTable)
	r.HandleFunc("GET /api/v1/problems", h.handleProblems)
	// A list for each of several namespaces in one request, for users
	// limited to some (per_namespace.go).
	r.HandleFunc(PerNamespacePattern, perNamespace(r, h.namespacedKind))
	r.HandleFunc("GET /api/v1/contexts/problems", h.handleContextProblems)
	r.HandleFunc("GET /api/v1/graph", h.handleGraph)

	// Cross-cluster diff, compare, and drift detection (crosscluster_handlers.go)
	// These enable multi-cluster resource comparison and configuration drift
	// detection - the core multi-cluster features.
	r.HandleFunc("POST /api/v1/cross-cluster/diff", h.handleCrossClusterDiff)
	r.HandleFunc("POST /api/v1/cross-cluster/compare", h.handleCrossClusterCompare)
	r.HandleFunc("POST /api/v1/cross-cluster/drift", h.handleCrossClusterDrift)
	r.HandleFunc("POST /api/v1/cross-cluster/rbac-diff", h.handleCrossClusterRBACDiff)

	// Search every cluster (crosscluster_search.go)
	r.HandleFunc("POST /api/v1/cross-cluster/search", h.handleCrossClusterSearch)

	// Deployment rollback.
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/deployments/{name}/rollback", h.handleRollbackDeployment)

	// Mutating resource operations - these use specific HTTP verbs to distinguish
	// the action. The {resource} path variable makes them generic across resource
	// types (deployments, statefulsets, etc.).
	r.HandleFunc("POST /api/v1/namespaces/{namespace}/{resource}/{name}/restart", h.handleRestartResource)
	r.HandleFunc("PUT /api/v1/namespaces/{namespace}/{resource}/{name}/scale", h.handleScaleResource)
	r.HandleFunc(applyYAMLPattern, h.handleApplyYAML)
	r.HandleFunc("PATCH /api/v1/namespaces/{namespace}/{resource}/{name}/metadata", h.handlePatchMetadata)
	r.HandleFunc("DELETE /api/v1/namespaces/{namespace}/{resource}/{name}", h.handleDeleteResource)

	// Cluster-scoped metadata patching (node_handlers.go).
	r.HandleFunc("PATCH /api/v1/{resource}/{name}/metadata", h.handlePatchClusterMetadata)

	// Cluster-scoped resources of any type (namespaced ones use /namespaces/...).
	r.HandleFunc(applyClusterYAMLPattern, h.handleApplyYAML)
	r.HandleFunc("DELETE /api/v1/cluster/{resource}/{name}", h.handleDeleteResource)

	// Event endpoints (events.go)
	r.HandleFunc("GET /api/v1/events", h.handleListEvents)
	r.HandleFunc("GET /api/v1/namespaces/{namespace}/events", h.handleListNamespacedEvents)

	// Search endpoints (search.go)
	r.HandleFunc("POST /api/v1/search", h.handleSearch)

	// Context management endpoints (context.go)
	r.HandleFunc("GET /api/v1/contexts", h.handleListContexts)
	r.HandleFunc("PUT /api/v1/contexts/{name}/switch", h.handleSwitchContext)

	// RBAC endpoints (rbac_handlers.go)
	r.HandleFunc("GET /api/v1/rbac/matrix/{subject}", h.handleGetAccessMatrix)
	r.HandleFunc("GET /api/v1/rbac/roles", h.handleListRoles)
	r.HandleFunc("GET /api/v1/rbac/bindings", h.handleListBindings)

	// Authorization endpoints (authz_handlers.go)
	r.HandleFunc("POST /api/v1/authz/can-i", h.handleCanI)
	r.HandleFunc("GET /api/v1/authz/whoami", h.handleWhoAmI)
	r.HandleFunc("GET /api/v1/authz/identity", h.handleIdentity)
	r.HandleFunc("GET /api/v1/authz/rules", h.handleOwnRules)

	// Metrics endpoints (metrics_handlers.go)
	r.HandleFunc("GET /api/v1/metrics/cluster", h.handleClusterMetrics)
	r.HandleFunc("GET /api/v1/metrics/history", h.handleUsageHistory)
	r.HandleFunc("GET /api/v1/metrics/source", h.handleMetricsSource)
	r.HandleFunc("GET /api/v1/metrics/namespaces/{namespace}/pods/{pod}", h.handlePodMetrics)
	r.HandleFunc("GET /api/v1/metrics/namespaces/{namespace}/pods", h.handleNamespacePodMetrics)
	r.HandleFunc("GET /api/v1/metrics/alerts", clusterWide(h.handleListAlerts))

	h.registerAlertManagerRoutes(r)
	h.registerRBACMutationRoutes(r)

	h.logger.Info().Msg("All API v1 routes registered")
}
