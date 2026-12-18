// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Fleet-wide operations: bounded concurrency, partial results on failure.

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"golang.org/x/sync/errgroup"
	"golang.org/x/sync/singleflight"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/version"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Constants - timeouts, concurrency bounds, and limits.

const (
	// fleetHealthTimeout is the per-cluster timeout for the health probe during
	// fleet-wide health checks. 10 seconds accommodates cross-region latency
	// while still failing fast enough for a responsive UI.
	fleetHealthTimeout = 10 * time.Second

	// fleetDiagnoseTimeout is the per-step timeout for connection diagnostics.
	// Each diagnostic step (DNS, TLS, auth, RBAC) gets its own timeout so a
	// single hung step doesn't block the entire diagnosis.
	fleetDiagnoseTimeout = 8 * time.Second

	// fleetHealthSummaryTimeout is the per-cluster timeout for the lightweight
	// health-summary endpoint. Shorter than the full health probe because this
	// endpoint only hits /healthz.
	fleetHealthSummaryTimeout = 5 * time.Second

	// fleetDependencyTimeout is the timeout for the dependency graph walk. The
	// walk may issue multiple API calls (ownerRefs, selectors, volumes) so we
	// allow a generous budget.
	fleetDependencyTimeout = 15 * time.Second

	// maxFleetConcurrency is the maximum number of concurrent cluster API calls
	// during fleet-wide operations. This prevents overwhelming the host's
	// network stack or the target API servers.
	maxFleetConcurrency = 20

	// maxDependencyDepth is the maximum depth for the recursive dependency walk.
	// This prevents infinite loops from circular ownerReferences (which shouldn't
	// exist but could in broken clusters) and keeps response size bounded.
	maxDependencyDepth = 10

	// fleetHealthCacheTTL is how long a check of one cluster, as one
	// identity, is reused. Rapid dashboard refreshes within this window are
	// served from cache to avoid hammering all clusters on every request.
	fleetHealthCacheTTL = 30 * time.Second
)

var (
	// fleetHealthBudget is how long GET /fleet/health waits for the
	// checks, less than the API's request timeout. A check still running
	// then goes on and is ready for the next request; this one says it
	// wasn't checked in time.
	fleetHealthBudget = 25 * time.Second

	// fleetHealthPodPage is how many pods a check lists at a time.
	fleetHealthPodPage int64 = 500
)

// notCheckedInTime is what a cluster whose check didn't finish within the
// fleetHealthBudget says.
const notCheckedInTime = "not checked in time"

// podsListedPartly is what a cluster says whose pods were listed only in
// part, a page of them failing after the first.
const podsListedPartly = "counted only the pods listed before the pod list failed"

// FleetHandler - the handler struct for fleet management endpoints.

// FleetHandler exposes endpoints for fleet management, multi-cluster
// health monitoring, and resource dependency analysis.
//
// It is a separate handler struct (like HelmHandler) rather than methods on
// Handler because fleet management has its own lifecycle concerns and
// doesn't need access to the full API handler's state (promClient, alertManager,
// search engine, etc.).
//
// Thread safety: FleetHandler is immutable after construction. The referenced
// subsystems (kubeManager, discovery, sessionRegistry) are individually
// thread-safe.
type FleetHandler struct {
	// kubeManager gives access to Kubernetes clients and the cluster registry.
	// Used to enumerate contexts, obtain per-cluster clients, and execute API calls.
	kubeManager *k8s.KubeManager

	// discovery caches API resource metadata. Used by the dependency
	// graph builder to resolve GVR from kind names. May be nil - handlers fall
	// back to heuristic resolution when nil.
	discovery *k8s.ResourceDiscovery

	// sessionRegistry isolates per-session contexts. Used to resolve
	// the caller's active cluster context when the request doesn't specify one
	// explicitly. May be nil in single-user mode.
	sessionRegistry *session.Registry

	// logger is a child logger scoped to the fleet handler.
	logger zerolog.Logger

	// fleetProbes keeps each cluster's check, by cluster and the identity
	// it was checked as, for fleetHealthCacheTTL; fleetHealthSF has one
	// check of a cluster as one identity run at a time, for every request
	// that wants it (thundering-herd protection). Nil in handlers made
	// without NewFleetHandler, which then check every time.
	fleetHealthSF singleflight.Group
	fleetProbes   *util.TTLCache[ClusterHealth]

	// fleetRetry and summaryRetry ask the clusters too slow to answer a
	// check's first try again in the background (slowRetry).
	fleetRetry   *slowRetry[ClusterHealth]
	summaryRetry *slowRetry[ContextHealthEntry]

	// life ends the checks that outlive their requests when the server
	// stops (SetLifetime); nil, they end by themselves.
	life context.Context
}

// SetLifetime has the checks that outlive their requests end when ctx
// does: the server's, which ends at shutdown. Set it before serving.
func (h *FleetHandler) SetLifetime(ctx context.Context) {
	h.life = ctx
}

// NewFleetHandler constructs a new FleetHandler with the given dependencies.
//
//	back to heuristic kind -> resource mapping).
func NewFleetHandler(km *k8s.KubeManager, disc *k8s.ResourceDiscovery, sr *session.Registry) *FleetHandler {
	logger := log.With().Str("component", "fleet").Logger()

	h := &FleetHandler{
		kubeManager:     km,
		discovery:       disc,
		sessionRegistry: sr,
		logger:          logger,
		fleetProbes:     util.NewTTLCache[ClusterHealth](fleetHealthCacheTTL, 1000),
		fleetRetry: newSlowRetry(
			func(c ClusterHealth) bool { return c.Why != nil && c.Why.Reason == reasonSlow },
			func(c ClusterHealth) ClusterHealth { c.Rechecking = true; return c },
		),
		summaryRetry: newSlowRetry(
			func(e ContextHealthEntry) bool { return e.Why != nil && e.Why.Reason == reasonSlow },
			func(e ContextHealthEntry) ContextHealthEntry { e.Rechecking = true; return e },
		),
	}

	logger.Info().Msg("FleetHandler initialized")
	return h
}

// RegisterRoutes mounts all fleet management routes onto the given router.
//
// Route hierarchy (all under /api/v1, which the caller prefixes):
//
//	/fleet/health                                          -> fleet-wide health summary
//	/contexts/health-summary                               -> lightweight health for all contexts
//	/contexts/{name}/diagnose                              -> per-context connection diagnostics
//	/namespaces/{ns}/resources/{kind}/{name}/dependencies  -> resource dependency graph
func (h *FleetHandler) RegisterRoutes(r *http.ServeMux) {
	h.logger.Info().Msg("Registering fleet management routes")

	// Fleet-wide health: probes all known contexts in parallel.
	r.HandleFunc("GET /api/v1/fleet/health", h.handleFleetHealth)

	// Lightweight health summary: quick /healthz check across all contexts.
	r.HandleFunc("GET /api/v1/contexts/health-summary", h.handleHealthSummary)

	// Per-context diagnostics: step-by-step connection testing.
	r.HandleFunc("GET /api/v1/contexts/{name}/diagnose", h.handleDiagnoseContext)

	// Resource dependency graph: walks ownerRefs, selectors, and volume refs.
	r.HandleFunc("GET /api/v1/namespaces/{ns}/resources/{kind}/{name}/dependencies", h.handleResourceDependencies)

	h.logger.Info().Msg("Fleet management routes registered")
}

// Response types - Fleet Health

// FleetHealthResponse is the top-level response for GET /api/v1/fleet/health.
type FleetHealthResponse struct {
	// Clusters is the list of health probe results, one per context.
	Clusters []ClusterHealth `json:"clusters"`

	// Summary holds aggregate health statistics across the fleet.
	Summary FleetHealthSummary `json:"summary"`

	// ProviderDistribution maps provider names to cluster counts.
	ProviderDistribution map[string]int `json:"providerDistribution"`

	// StatusDistribution maps status strings to cluster counts.
	StatusDistribution map[string]int `json:"statusDistribution"`

	// RegionDistribution maps region identifiers to cluster counts.
	RegionDistribution map[string]int `json:"regionDistribution"`

	// Regions holds per-region aggregate health summaries.
	Regions []RegionHealthSummary `json:"regions"`

	// Timestamp is the ISO-8601 time when the health check completed.
	Timestamp string `json:"timestamp"`
}

// ClusterHealth holds the health probe result for a single cluster context.
type ClusterHealth struct {
	// Context is the kubeconfig context name.
	Context string `json:"context"`

	// Status is the overall health: "healthy", "warning", "critical", or
	// "unreachable"; "unknown" for a cluster too slow to answer, or one that
	// answered refusing (Why says which).
	Status string `json:"status"`

	// Version is the Kubernetes server version (empty if unreachable).
	Version string `json:"version,omitempty"`

	// Provider is the detected Kubernetes distribution (eks, gke, aks, etc.).
	Provider string `json:"provider,omitempty"`

	// Region is the detected cloud region (us-east-1, us-west-2, europe-west1, etc.).
	Region string `json:"region,omitempty"`

	// NodeCount is the total number of nodes (0 if unreachable).
	NodeCount int `json:"nodeCount"`

	// ReadyNodeCount is the number of nodes in Ready condition.
	ReadyNodeCount int `json:"readyNodeCount"`

	// PodCount is the total number of non-terminal pods (0 if unreachable).
	PodCount int `json:"podCount"`

	// WarningCount is the number of pods with a container in trouble
	// (CrashLoopBackOff, ImagePullBackOff, a config or runtime error, more
	// than 10 restarts), each counted once.
	WarningCount int `json:"warningCount"`

	// CrashLoopCount is the number of pods with a container in
	// CrashLoopBackOff.
	CrashLoopCount int `json:"crashLoopCount"`

	// Error is a human-readable error message if the probe failed (empty on success).
	Error string `json:"error,omitempty"`

	// Why is why the probe got no answer it could use, for the page to say
	// in its words (Status is "unreachable", or "unknown" for a cluster
	// too slow to answer).
	Why *Unreached `json:"why,omitempty"`

	// Rechecking is set on an answer given while the cluster is asked
	// again in the background (ContextProblems.Rechecking).
	Rechecking bool `json:"rechecking,omitempty"`

	// LatencyMs is the round-trip time of the health probe in milliseconds.
	LatencyMs int64 `json:"latencyMs"`

	// LastChecked is the ISO-8601 time of this probe.
	LastChecked string `json:"lastChecked"`
}

// FleetHealthSummary holds aggregate counts across the fleet.
type FleetHealthSummary struct {
	// TotalClusters is the total number of contexts probed.
	TotalClusters int `json:"totalClusters"`

	// HealthyClusters is the count of clusters with status "healthy".
	HealthyClusters int `json:"healthyClusters"`

	// WarningClusters is the count of clusters with status "warning".
	WarningClusters int `json:"warningClusters"`

	// CriticalClusters is the count of clusters with status "critical".
	CriticalClusters int `json:"criticalClusters"`

	// UnreachableClusters is the count of clusters that could not be reached.
	UnreachableClusters int `json:"unreachableClusters"`

	// TotalNodes is the sum of nodes across all reachable clusters.
	TotalNodes int `json:"totalNodes"`

	// TotalPods is the sum of non-terminal pods across all reachable clusters.
	TotalPods int `json:"totalPods"`

	// TotalRegions is the count of distinct regions across the fleet.
	TotalRegions int `json:"totalRegions"`
}

// RegionHealthSummary carries aggregate health for a single cloud region.
type RegionHealthSummary struct {
	// Region is the region identifier (e.g., "us-east-1", "europe-west1").
	Region string `json:"region"`

	// TotalClusters is the number of clusters in this region.
	TotalClusters int `json:"totalClusters"`

	// HealthyClusters is the count of healthy clusters in this region.
	HealthyClusters int `json:"healthyClusters"`

	// WarningClusters is the count of warning clusters in this region.
	WarningClusters int `json:"warningClusters"`

	// CriticalClusters is the count of critical clusters in this region.
	CriticalClusters int `json:"criticalClusters"`

	// UnreachableClusters is the count of unreachable clusters in this region.
	UnreachableClusters int `json:"unreachableClusters"`

	// TotalNodes is the sum of nodes in this region.
	TotalNodes int `json:"totalNodes"`

	// TotalPods is the sum of pods in this region.
	TotalPods int `json:"totalPods"`

	// AvgLatencyMs is the average probe latency for clusters in this region.
	AvgLatencyMs int64 `json:"avgLatencyMs"`
}

// Response types - Context Diagnostics

// DiagnoseResponse is the response for GET /api/v1/contexts/{name}/diagnose.
type DiagnoseResponse struct {
	// Context is the kubeconfig context name that was diagnosed.
	Context string `json:"context"`

	// Steps is the ordered list of diagnostic step results.
	Steps []DiagnoseStep `json:"steps"`

	// OverallStatus is the aggregate status: "pass", "warning", or "fail".
	OverallStatus string `json:"overallStatus"`

	// Timestamp is the ISO-8601 time when the diagnosis completed.
	Timestamp string `json:"timestamp"`
}

// DiagnoseStep holds the result of a single diagnostic check.
type DiagnoseStep struct {
	// Name is the step name (e.g., "dns", "tls", "auth", "rbac").
	Name string `json:"name"`

	// Status is "pass", "warning", or "fail".
	Status string `json:"status"`

	// Message is a human-readable description of the result.
	Message string `json:"message"`

	// LatencyMs is the time this step took in milliseconds.
	LatencyMs int64 `json:"latencyMs"`

	// Details holds additional diagnostic data (e.g., resolved IPs,
	// certificate expiry, RBAC verbs available).
	Details map[string]any `json:"details,omitempty"`
}

// Response types - Health Summary (lightweight)

// HealthSummaryResponse is the response for GET /api/v1/contexts/health-summary.
type HealthSummaryResponse struct {
	// Contexts is the list of lightweight health status entries.
	Contexts []ContextHealthEntry `json:"contexts"`

	// Timestamp is the ISO-8601 time when the summary was generated.
	Timestamp string `json:"timestamp"`
}

// ContextHealthEntry is a lightweight health status for a single context.
type ContextHealthEntry struct {
	// Context is the kubeconfig context name.
	Context string `json:"context"`

	// Reachable indicates whether the API server responded to /healthz.
	Reachable bool `json:"reachable"`

	// LatencyMs is the round-trip time of the /healthz probe in milliseconds.
	LatencyMs int64 `json:"latencyMs"`

	// NotChecked is true when the context was skipped because its
	// credential plugin may start a login and nobody has opened it yet.
	NotChecked bool `json:"notChecked,omitempty"`

	// Error is a human-readable error message if the probe failed.
	Error string `json:"error,omitempty"`

	// Why is why the probe got no answer it could use (Unreached).
	Why *Unreached `json:"why,omitempty"`

	// Rechecking is set on an answer given while the cluster is asked
	// again in the background (ContextProblems.Rechecking).
	Rechecking bool `json:"rechecking,omitempty"`
}

// Response types - Resource Dependencies

// DependencyGraphResponse is the response for the resource dependency endpoint.
type DependencyGraphResponse struct {
	// Root identifies the resource that was queried.
	Root DependencyNode `json:"root"`

	// Nodes is the flat list of all resources in the dependency graph.
	Nodes []DependencyNode `json:"nodes"`

	// Edges is the list of directed relationships between nodes.
	Edges []DependencyEdge `json:"edges"`
}

// DependencyNode represents a single resource in the dependency graph.
type DependencyNode struct {
	// ID is a unique identifier for this node: "kind/namespace/name".
	ID string `json:"id"`

	Kind string `json:"kind"`

	// Name is the resource name.
	Name string `json:"name"`

	// Namespace is the resource namespace (empty for cluster-scoped resources).
	Namespace string `json:"namespace,omitempty"`

	// APIVersion is the resource's apiVersion (e.g., "apps/v1").
	APIVersion string `json:"apiVersion,omitempty"`

	// Status is a high-level status: "running", "pending", "failed", "unknown".
	Status string `json:"status,omitempty"`
}

// DependencyEdge represents a directed relationship between two nodes.
type DependencyEdge struct {
	// Source is the ID of the source node (the "owner" or "referrer").
	Source string `json:"source"`

	// Target is the ID of the target node (the "owned" or "referenced" resource).
	Target string `json:"target"`

	// Type describes the relationship: "ownerRef", "labelSelector", "volumeRef".
	Type string `json:"type"`
}

// Handler: GET /api/v1/fleet/health

// handleFleetHealth probes all known kubeconfig contexts in parallel and returns
// a fleet-wide health summary.
//
// Each cluster is checked as the request's user, and as the identity they
// act as only in the session's cluster (everyClusterClients); a
// check is kept for fleetHealthCacheTTL by cluster and identity, so nobody
// sees another identity's view. The checks don't stop with the request:
// what one starts, the next can use.
func (h *FleetHandler) handleFleetHealth(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Fleet health check requested")

	resp, err := h.buildFleetHealth(r.Context())
	if err != nil {
		h.logger.Error().Err(err).Msg("Fleet health probe failed")
		writeError(w, r, http.StatusInternalServerError, "fleet_health_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// buildFleetHealth checks every cluster for the user in ctx and sums them up.
func (h *FleetHandler) buildFleetHealth(ctx context.Context) (*FleetHealthResponse, error) {
	// Enumerate all known contexts from the kubeconfig.
	contexts, err := h.kubeManager.ListContexts()
	if err != nil {
		return nil, fmt.Errorf("failed to enumerate kubeconfig contexts: %w", err)
	}

	if len(contexts) == 0 {
		return &FleetHealthResponse{
			Clusters:             []ClusterHealth{},
			Summary:              FleetHealthSummary{},
			ProviderDistribution: map[string]int{},
			StatusDistribution:   map[string]int{},
			RegionDistribution:   map[string]int{},
			Regions:              []RegionHealthSummary{},
			Timestamp:            time.Now().UTC().Format(time.RFC3339),
		}, nil
	}

	// Build a lookup from context name -> server URL for region detection.
	contextServerURLs := make(map[string]string, len(contexts))
	for _, c := range contexts {
		contextServerURLs[c.Name] = c.ServerURL
	}

	// Check all contexts at once, a bounded number at a time, and take what
	// the fleetHealthBudget allows. A check outlives this request: it fills
	// the cache for the next one.
	type checked struct {
		i  int
		ch ClusterHealth
	}
	results := make([]ClusterHealth, len(contexts))
	done := make(chan checked, len(contexts))
	slots := make(chan struct{}, maxFleetConcurrency)
	pending := 0
	for i, kc := range contexts {
		if !h.kubeManager.MayProbe(kc) {
			results[i] = ClusterHealth{
				Context:  kc.Name,
				Status:   "unknown",
				Provider: detectProviderFromContext(kc.Name, contextServerURLs[kc.Name]),
				Region:   detectRegion(kc.Name, contextServerURLs[kc.Name]),
				Error:    "not checked until opened: its credential plugin may start a login",
			}
			continue
		}
		results[i] = ClusterHealth{
			Context:  kc.Name,
			Status:   "unknown",
			Provider: detectProviderFromContext(kc.Name, contextServerURLs[kc.Name]),
			Region:   detectRegion(kc.Name, contextServerURLs[kc.Name]),
			Error:    notCheckedInTime,
		}
		pending++
		util.SafeGoNamed("fleet-health-probe", func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			ch := h.clusterHealth(ctx, kc.Name)
			// Detect region from context name and server URL.
			ch.Region = detectRegion(kc.Name, contextServerURLs[kc.Name])
			// Detect provider from version string and context name.
			if ch.Provider == "" && ch.Version != "" {
				ch.Provider = detectProviderFromVersion(ch.Version)
			}
			if ch.Provider == "" {
				ch.Provider = detectProviderFromContext(kc.Name, contextServerURLs[kc.Name])
			}
			done <- checked{i, ch}
		})
	}
	budget := time.NewTimer(fleetHealthBudget)
	defer budget.Stop()
wait:
	for ; pending > 0; pending-- {
		select {
		case c := <-done:
			results[c.i] = c.ch
		case <-budget.C:
			break wait
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}

	// Build the aggregate summary and distribution maps.
	summary := FleetHealthSummary{
		TotalClusters: len(results),
	}
	providerDist := make(map[string]int)
	statusDist := make(map[string]int)
	regionDist := make(map[string]int)
	regionMap := make(map[string]*RegionHealthSummary)

	for _, ch := range results {
		switch ch.Status {
		case "healthy":
			summary.HealthyClusters++
		case "warning":
			summary.WarningClusters++
		case "critical":
			summary.CriticalClusters++
		case "unreachable":
			summary.UnreachableClusters++
		}
		summary.TotalNodes += ch.NodeCount
		summary.TotalPods += ch.PodCount

		statusDist[ch.Status]++
		if ch.Provider != "" {
			providerDist[ch.Provider]++
		} else {
			providerDist["unknown"]++
		}

		region := ch.Region
		if region == "" {
			region = "unknown"
		}
		regionDist[region]++

		rs, ok := regionMap[region]
		if !ok {
			rs = &RegionHealthSummary{Region: region}
			regionMap[region] = rs
		}
		rs.TotalClusters++
		rs.TotalNodes += ch.NodeCount
		rs.TotalPods += ch.PodCount
		rs.AvgLatencyMs += ch.LatencyMs // accumulate; we'll average below
		switch ch.Status {
		case "healthy":
			rs.HealthyClusters++
		case "warning":
			rs.WarningClusters++
		case "critical":
			rs.CriticalClusters++
		case "unreachable":
			rs.UnreachableClusters++
		}
	}

	// Compute average latency per region and build the sorted region list.
	regions := make([]RegionHealthSummary, 0, len(regionMap))
	for _, rs := range regionMap {
		if rs.TotalClusters > 0 {
			rs.AvgLatencyMs /= int64(rs.TotalClusters)
		}
		regions = append(regions, *rs)
	}
	sort.Slice(regions, func(i, j int) bool {
		return regions[i].Region < regions[j].Region
	})

	// Count distinct regions (excluding "unknown").
	distinctRegions := 0
	for r := range regionDist {
		if r != "unknown" {
			distinctRegions++
		}
	}
	summary.TotalRegions = distinctRegions

	// Sort results: unreachable/critical first, then warning, then healthy.
	sort.Slice(results, func(i, j int) bool {
		return statusPriority(results[i].Status) > statusPriority(results[j].Status)
	})

	resp := &FleetHealthResponse{
		Clusters:             results,
		Summary:              summary,
		ProviderDistribution: providerDist,
		StatusDistribution:   statusDist,
		RegionDistribution:   regionDist,
		Regions:              regions,
		Timestamp:            time.Now().UTC().Format(time.RFC3339),
	}

	h.logger.Debug().
		Int("total", summary.TotalClusters).
		Int("healthy", summary.HealthyClusters).
		Int("warning", summary.WarningClusters).
		Int("critical", summary.CriticalClusters).
		Int("unreachable", summary.UnreachableClusters).
		Msg("Fleet health check completed")

	return resp, nil
}

// clusterHealth is contextName's check for the user in ctx: one kept from
// the last fleetHealthCacheTTL, the one running for the same identity, or
// a new one. The check runs on a context of its own, so the request that
// started it may end first.
func (h *FleetHandler) clusterHealth(ctx context.Context, contextName string) ClusterHealth {
	cc, err := everyClusterClients(ctx, h.kubeManager, contextName)
	if err != nil {
		h.logger.Warn().Err(err).Str("context", contextName).Msg("Fleet probe: client unavailable")
		ch := ClusterHealth{
			Context: contextName, Status: "unreachable", LastChecked: time.Now().UTC().Format(time.RFC3339),
			Error: noClientsText(err, "failed to obtain client"),
		}
		if why, ok := noClientsWhy(ctx, contextName, err); ok {
			ch.Error, ch.Why = why.Text(), &why
		}
		return ch
	}
	if h.fleetProbes == nil || h.fleetRetry == nil {
		return h.probeClusterHealth(ctx, cc, fleetHealthTimeout)
	}
	// By the clients too, as contextProblems keys its check.
	key := clientsKey(cc) + "\x00" + cc.Identity()
	if cached, ok := h.fleetProbes.Get(key); ok {
		return cached
	}
	if kept, ok := h.fleetRetry.get(key); ok {
		return kept
	}
	v, _, _ := h.fleetHealthSF.Do(key, func() (any, error) {
		// The check outlives the request that started it, not the server.
		first, done := detachedFrom(ctx, h.life)
		// The version gets contextProbeTimeout, as the problems' check
		// does: a cluster slower than that is asked again in the
		// background, with all the time, and this answers "slow".
		ch := h.probeClusterHealth(first, cc, contextProbeTimeout)
		done()
		if ch.Why != nil && ch.Why.Reason == reasonSlow {
			return h.fleetRetry.again(key, ch, func() ClusterHealth {
				again, done := detachedFrom(ctx, h.life)
				defer done()
				return h.probeClusterHealth(again, cc, fleetHealthTimeout)
			}), nil
		}
		h.fleetProbes.Set(key, ch)
		h.fleetRetry.remember(key, ch)
		return ch, nil
	})
	return v.(ClusterHealth)
}

// probeClusterHealth performs a health check against a single cluster with
// cc, within fleetHealthTimeout, giving its version request versionTimeout
// of it. Errors are captured in the Error field rather than propagated, so
// partial results are always available.
func (h *FleetHandler) probeClusterHealth(parentCtx context.Context, cc *k8s.Clients, versionTimeout time.Duration) ClusterHealth {
	contextName := cc.Context
	start := time.Now()
	result := ClusterHealth{
		Context:     contextName,
		Status:      "unreachable",
		LastChecked: start.UTC().Format(time.RFC3339),
	}

	// Apply a timeout to all API calls for this cluster.
	ctx, cancel := context.WithTimeout(parentCtx, fleetHealthTimeout)
	defer cancel()

	// server version - also validates basic connectivity and auth.
	vctx, cancelVersion := context.WithTimeout(ctx, versionTimeout)
	tctx, trace := withProbeTrace(vctx)
	sv, err := serverVersion(tctx, cc)
	cancelVersion()
	if err != nil {
		why := unreachedBy(err, cc, trace)
		if why.Reason == reasonNoAnswer && timedOut(err) && ownChecksPass(h.kubeManager, contextName) {
			why = Unreached{Reason: reasonSlow}
		}
		if why.Reason == reasonSlow || why.Answered() {
			// Not known to be down: slow, or it answered, refusing.
			result.Status = "unknown"
		}
		result.Error, result.Why = why.Text(), &why
		result.LatencyMs = time.Since(start).Milliseconds()
		h.logger.Warn().Err(err).Str("context", contextName).Msg("Fleet probe: API unreachable")
		return result
	}
	result.Version = sv.GitVersion

	// node list - count total and ready nodes.
	nodeList, err := cc.Clientset.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		// Partial result: we got the version but not the nodes.
		result.Status = "warning"
		result.Error = listFailure("nodes", err)
		result.LatencyMs = time.Since(start).Milliseconds()
		return result
	}
	result.NodeCount = len(nodeList.Items)
	for _, node := range nodeList.Items {
		if isNodeReady(&node) {
			result.ReadyNodeCount++
		}
	}

	// pod scan - count the pods that aren't done, those with a container in
	// trouble, and those crash-looping, a page at a time. The FieldSelector
	// leaves out terminal pods, which can be most of a large cluster's.
	opts := metav1.ListOptions{Limit: fleetHealthPodPage, FieldSelector: "status.phase!=Succeeded,status.phase!=Failed"}
	for {
		podList, err := cc.Clientset.CoreV1().Pods("").List(ctx, opts)
		if err != nil && opts.Continue == "" {
			// Partial result: nodes are known but pod listing failed.
			result.Status = "warning"
			result.Error = listFailure("pods", err)
			result.LatencyMs = time.Since(start).Milliseconds()
			return result
		}
		if err != nil {
			// A later page failed: it ran out of time, its continue token
			// expired, or the API server failed. What it counted stands for
			// the cluster, and says so.
			result.Error = podsListedPartly
			h.logger.Debug().Err(err).Str("context", contextName).Msg("Fleet probe: a later page of pods failed")
			break
		}
		for i := range podList.Items {
			countPod(&result, &podList.Items[i])
		}
		if opts.Continue = podList.Continue; opts.Continue == "" {
			break
		}
	}

	// Determine overall status based on probe results.
	result.Status = classifyClusterHealth(result)
	result.LatencyMs = time.Since(start).Milliseconds()

	h.logger.Debug().
		Str("context", contextName).
		Str("status", result.Status).
		Int("nodes", result.NodeCount).
		Int("pods", result.PodCount).
		Int64("latency_ms", result.LatencyMs).
		Msg("Fleet probe completed")

	return result
}

// listFailure says why a check's list of resource failed after the
// cluster answered: "cannot list nodes" only when the user may not (the
// page says so for it), "the cluster was too slow to list nodes" for one
// that ran out of time, and otherwise that it failed.
func listFailure(resource string, err error) string {
	switch {
	case apierrors.IsForbidden(err):
		return "cannot list " + resource
	case timedOut(err) || apierrors.IsTimeout(err) || apierrors.IsServerTimeout(err) || apierrors.IsTooManyRequests(err):
		return "the cluster was too slow to list " + resource
	}
	return "the cluster didn't list " + resource
}

// countPod adds pod to result's counts: the pods that aren't done, those
// with a container in trouble (waiting in CrashLoopBackOff, an image pull
// that failed, a config error or one the runtime gave creating or starting
// it, or restarted more than 10 times) and those
// crash-looping, each pod once.
func countPod(result *ClusterHealth, pod *corev1.Pod) {
	if phase := pod.Status.Phase; phase == corev1.PodSucceeded || phase == corev1.PodFailed {
		return
	}
	result.PodCount++
	warning, crashLoop := false, false
	for _, cs := range pod.Status.ContainerStatuses {
		if cs.State.Waiting != nil {
			switch cs.State.Waiting.Reason {
			case "CrashLoopBackOff":
				crashLoop, warning = true, true
			case "ImagePullBackOff", "ErrImagePull", "CreateContainerConfigError", "CreateContainerError", "RunContainerError":
				warning = true
			}
		}
		if cs.RestartCount > 10 {
			warning = true
		}
	}
	if warning {
		result.WarningCount++
	}
	if crashLoop {
		result.CrashLoopCount++
	}
}

// classifyClusterHealth determines the overall health status based on the probe results.
func classifyClusterHealth(ch ClusterHealth) string {
	// Critical if more than half of nodes are not ready.
	if ch.NodeCount > 0 && ch.ReadyNodeCount < (ch.NodeCount+1)/2 {
		return "critical"
	}

	// Critical if more than 20% of pods have a container in trouble.
	if ch.PodCount > 0 && ch.WarningCount > ch.PodCount/5 {
		return "critical"
	}

	// Warning if any node is not ready or any pod has warnings.
	if ch.ReadyNodeCount < ch.NodeCount || ch.WarningCount > 0 {
		return "warning"
	}

	return "healthy"
}

// isNodeReady checks whether a node has the Ready condition set to True.
func isNodeReady(node *corev1.Node) bool {
	for _, cond := range node.Status.Conditions {
		if cond.Type == corev1.NodeReady {
			return cond.Status == corev1.ConditionTrue
		}
	}
	return false
}

// statusPriority returns a numeric priority for sorting health statuses.
// Higher values indicate worse health, so they sort first.
func statusPriority(status string) int {
	switch status {
	case "unreachable":
		return 4
	case "critical":
		return 3
	case "warning":
		return 2
	case "healthy":
		return 1
	default:
		return 0
	}
}

// detectRegion infers the cloud region from a context name and/or API server URL.
//
// Detection strategy (in priority order):
//  1. AWS EKS: URL patterns like *.eks.amazonaws.com contain the region (e.g.,
//     "https://ABC.gr7.us-east-2.eks.amazonaws.com").
//  2. GKE: URL patterns like *.gke.goog or context names containing gke_PROJECT_ZONE_NAME.
//  3. AKS: Context names often follow "aks-CLUSTER-REGION" patterns.
//  4. Context name heuristics: scan for well-known region identifiers embedded
//     in the context name (e.g., "prod-us-east-1-cluster").
//
// Returns empty string if no region can be determined.
func detectRegion(contextName, serverURL string) string {
	lower := strings.ToLower(contextName)
	lowerURL := strings.ToLower(serverURL)

	// AWS EKS: extract region from *.REGION.eks.amazonaws.com
	if strings.Contains(lowerURL, ".eks.amazonaws.com") {
		parts := strings.Split(lowerURL, ".")
		for i, p := range parts {
			if p == "eks" && i >= 1 {
				return parts[i-1]
			}
		}
	}

	// AWS general: extract region from context names like arn:aws:eks:REGION:ACCOUNT:cluster/NAME
	if strings.HasPrefix(lower, "arn:aws") {
		parts := strings.Split(lower, ":")
		if len(parts) >= 4 {
			return parts[3]
		}
	}

	// GKE: context names follow gke_PROJECT_ZONE_NAME pattern
	if strings.HasPrefix(lower, "gke_") {
		parts := strings.Split(contextName, "_")
		if len(parts) >= 3 {
			zone := parts[2]
			// Convert zone to region: "us-central1-a" -> "us-central1"
			if idx := strings.LastIndex(zone, "-"); idx > 0 {
				candidate := zone[:idx]
				// Verify it looks like a GCP region (has at least one hyphen)
				if strings.Contains(candidate, "-") {
					return candidate
				}
			}
			return zone
		}
	}

	// Azure AKS: server URLs like *.REGION.azmk8s.io
	if strings.Contains(lowerURL, ".azmk8s.io") {
		parts := strings.Split(lowerURL, ".")
		for i, p := range parts {
			if p == "azmk8s" && i >= 1 {
				return parts[i-1]
			}
		}
	}

	// Scan context name and URL for well-known cloud region patterns.
	for _, source := range []string{lower, lowerURL} {
		if r := matchKnownRegion(source); r != "" {
			return r
		}
	}

	return ""
}

// knownRegionPatterns lists region identifiers from major cloud providers.
// These are searched as substrings within context names and server URLs.
var knownRegionPatterns = []string{
	// AWS regions
	"us-east-1", "us-east-2", "us-west-1", "us-west-2",
	"af-south-1", "ap-east-1", "ap-south-1", "ap-south-2",
	"ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4",
	"ap-northeast-1", "ap-northeast-2", "ap-northeast-3",
	"ca-central-1", "ca-west-1",
	"eu-central-1", "eu-central-2", "eu-west-1", "eu-west-2", "eu-west-3",
	"eu-south-1", "eu-south-2", "eu-north-1",
	"il-central-1", "me-south-1", "me-central-1",
	"sa-east-1",
	// GCP regions
	"us-central1", "us-east1", "us-east4", "us-east5", "us-south1", "us-west1", "us-west2", "us-west3", "us-west4",
	"northamerica-northeast1", "northamerica-northeast2", "southamerica-east1", "southamerica-west1",
	"europe-west1", "europe-west2", "europe-west3", "europe-west4", "europe-west6", "europe-west8", "europe-west9", "europe-west10", "europe-west12",
	"europe-north1", "europe-central2", "europe-southwest1",
	"asia-east1", "asia-east2", "asia-northeast1", "asia-northeast2", "asia-northeast3",
	"asia-south1", "asia-south2", "asia-southeast1", "asia-southeast2",
	"australia-southeast1", "australia-southeast2",
	"me-west1", "me-central1", "me-central2",
	"africa-south1",
	// Azure regions (common short names)
	"eastus", "eastus2", "eastus3", "westus", "westus2", "westus3",
	"centralus", "northcentralus", "southcentralus", "westcentralus",
	"canadacentral", "canadaeast",
	"brazilsouth", "brazilsoutheast",
	"northeurope", "westeurope", "uksouth", "ukwest",
	"francecentral", "francesouth", "germanywestcentral", "germanynorth",
	"switzerlandnorth", "switzerlandwest", "norwayeast", "norwaywest",
	"swedencentral", "polandcentral", "italynorth", "spaincentral",
	"eastasia", "southeastasia", "japaneast", "japanwest",
	"koreacentral", "koreasouth", "centralindia", "southindia", "westindia",
	"australiaeast", "australiasoutheast", "australiacentral",
	"southafricanorth", "southafricawest",
	"uaenorth", "uaecentral", "qatarcentral", "israelcentral",
}

// matchKnownRegion scans a string for known cloud region identifiers.
// Returns the first match or empty string. Longer patterns are checked first
// to avoid partial matches (e.g., "us-east-1" before "us-east").
func matchKnownRegion(s string) string {
	// knownRegionPatterns is already ordered with longer patterns first
	// within each cloud provider section, but we need the longest overall match.
	var best string
	for _, r := range knownRegionPatterns {
		if strings.Contains(s, r) && len(r) > len(best) {
			best = r
		}
	}
	return best
}

// detectProviderFromContext infers the Kubernetes provider from context name
// and server URL when version-based detection fails.
func detectProviderFromContext(contextName, serverURL string) string {
	lower := strings.ToLower(contextName)
	lowerURL := strings.ToLower(serverURL)

	switch {
	case strings.Contains(lowerURL, ".eks.amazonaws.com") || strings.HasPrefix(lower, "arn:aws"):
		return "eks"
	case strings.HasPrefix(lower, "gke_") || strings.Contains(lowerURL, ".gke.goog"):
		return "gke"
	case strings.Contains(lowerURL, ".azmk8s.io") || strings.HasPrefix(lower, "aks-"):
		return "aks"
	case strings.Contains(lower, "rosa") || strings.Contains(lower, "openshift"):
		return "rosa"
	case strings.Contains(lower, "rke2") || strings.Contains(lower, "rancher"):
		return "rke2"
	case strings.Contains(lower, "k3s"):
		return "k3s"
	case strings.Contains(lower, "kind-"):
		return "kind"
	case strings.Contains(lower, "minikube"):
		return "minikube"
	default:
		return ""
	}
}

// Handler: GET /api/v1/contexts/{name}/diagnose

// handleDiagnoseContext runs a step-by-step connection diagnosis for a specific
// kubeconfig context. It tests DNS resolution, TLS handshake, authentication,
// and RBAC permissions in sequence, reporting the result of each step.
//
// This endpoint is designed for troubleshooting connectivity issues - when a
// cluster shows as "unreachable" in the fleet dashboard, users can run a
// diagnosis to pinpoint exactly where the connection fails.
func (h *FleetHandler) handleDiagnoseContext(w http.ResponseWriter, r *http.Request) {
	contextName, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}
	userID, _ := getUserFromContext(r)

	h.logger.Debug().
		Str("user", userID).
		Str("context", contextName).
		Msg("Context diagnosis requested")

	// Verify the context exists before running diagnostics.
	contexts, err := h.kubeManager.ListContexts()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, ErrCodeContextListFailed,
			"failed to enumerate kubeconfig contexts")
		return
	}

	var targetCtx *k8s.ContextInfo
	for i := range contexts {
		if contexts[i].Name == contextName {
			targetCtx = &contexts[i]
			break
		}
	}
	if targetCtx == nil {
		writeError(w, r, http.StatusNotFound, "context_not_found",
			fmt.Sprintf("context %q not found in kubeconfig", contextName))
		return
	}

	// Run each diagnostic step in sequence. Each step builds on the previous
	// one - if DNS fails, there's no point trying TLS.
	steps := make([]DiagnoseStep, 0, 4)

	// DNS resolution
	dnsStep := h.diagnoseDNS(r.Context(), targetCtx.ServerURL)
	steps = append(steps, dnsStep)

	// If DNS failed, skip subsequent steps.
	if dnsStep.Status == "fail" {
		resp := DiagnoseResponse{
			Context:       contextName,
			Steps:         steps,
			OverallStatus: "fail",
			Timestamp:     time.Now().UTC().Format(time.RFC3339),
		}
		writeJSON(w, http.StatusOK, Response{Data: resp})
		return
	}

	tlsStep := h.diagnoseTLS(r.Context(), contextName, targetCtx.ServerURL)
	steps = append(steps, tlsStep)

	authStep := h.diagnoseAuth(r.Context(), contextName)
	steps = append(steps, authStep)

	// If auth failed, skip RBAC.
	if authStep.Status == "fail" {
		resp := DiagnoseResponse{
			Context:       contextName,
			Steps:         steps,
			OverallStatus: "fail",
			Timestamp:     time.Now().UTC().Format(time.RFC3339),
		}
		writeJSON(w, http.StatusOK, Response{Data: resp})
		return
	}

	rbacStep := h.diagnoseRBAC(r.Context(), contextName)
	steps = append(steps, rbacStep)

	// Compute overall status: worst step status wins.
	overallStatus := "pass"
	for _, step := range steps {
		if step.Status == "fail" {
			overallStatus = "fail"
			break
		}
		if step.Status == "warning" {
			overallStatus = "warning"
		}
	}

	resp := DiagnoseResponse{
		Context:       contextName,
		Steps:         steps,
		OverallStatus: overallStatus,
		Timestamp:     time.Now().UTC().Format(time.RFC3339),
	}

	h.logger.Debug().
		Str("context", contextName).
		Str("overall_status", overallStatus).
		Int("steps", len(steps)).
		Msg("Context diagnosis completed")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// diagnoseDNS performs DNS resolution for a Kubernetes API server URL.
// It extracts the hostname from the URL and resolves it, reporting the resolved
// IP addresses and any errors.
func (h *FleetHandler) diagnoseDNS(ctx context.Context, serverURL string) DiagnoseStep {
	start := time.Now()
	step := DiagnoseStep{
		Name:    "dns",
		Status:  "pass",
		Details: make(map[string]any),
	}

	if serverURL == "" {
		step.Status = "fail"
		step.Message = "No server URL configured for this context"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	parsed, err := url.Parse(serverURL)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("serverURL", serverURL).Msg("Invalid server URL in DNS diagnosis")
		step.Message = fmt.Sprintf("Invalid server URL %q", serverURL)
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	hostname := parsed.Hostname()
	step.Details["hostname"] = hostname

	// Skip DNS resolution for IP addresses (they don't need resolution).
	if net.ParseIP(hostname) != nil {
		step.Message = fmt.Sprintf("Server address %s is an IP literal - DNS resolution not needed", hostname)
		step.Details["isIP"] = true
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	// Resolve the hostname with a timeout.
	resolver := &net.Resolver{}
	resolveCtx, cancel := context.WithTimeout(ctx, fleetDiagnoseTimeout)
	defer cancel()

	addrs, err := resolver.LookupHost(resolveCtx, hostname)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("hostname", hostname).Msg("DNS resolution failed")
		step.Message = fmt.Sprintf("DNS resolution failed for %q", hostname)
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	step.Message = fmt.Sprintf("Resolved %s to %d address(es)", hostname, len(addrs))
	step.Details["resolvedAddresses"] = addrs
	step.LatencyMs = time.Since(start).Milliseconds()
	return step
}

// diagnoseTLS checks the API server's certificate as client-go will for
// contextName: against the kubeconfig entry's CA (or the system's when it
// has none) and for its tls-server-name (or the server address's host), and
// says what failed: the names the certificate is for, a CA the kubeconfig
// doesn't trust, an expiry. An entry that skips the check
// (insecure-skip-tls-verify) is a warning.
func (h *FleetHandler) diagnoseTLS(ctx context.Context, contextName, serverURL string) DiagnoseStep {
	start := time.Now()
	step := DiagnoseStep{
		Name:    "tls",
		Status:  "pass",
		Details: make(map[string]any),
	}

	if serverURL == "" {
		step.Status = "fail"
		step.Message = "No server URL configured"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	parsed, err := url.Parse(serverURL)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("serverURL", serverURL).Msg("Invalid server URL in TLS diagnosis")
		step.Message = "Invalid server URL"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	// Non-TLS connections (http://) are noted as a warning.
	if parsed.Scheme == "http" {
		step.Status = "warning"
		step.Message = "Server uses plain HTTP - TLS is not configured"
		step.Details["scheme"] = "http"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	// Determine the address to dial. If no port is specified, default to 443.
	host := parsed.Host
	if parsed.Port() == "" {
		host = net.JoinHostPort(parsed.Hostname(), "443")
	}

	// The cluster entry's TLS settings, from the kubeconfig: they don't
	// need the user's entry, which may be what can't be used. Else the
	// clients' (a context added since), else nothing is checked.
	entry, err := h.kubeManager.ClusterTLS(contextName)
	if err != nil {
		cc, cerr := everyClusterClients(ctx, h.kubeManager, contextName)
		if cerr != nil || cc.Config == nil {
			step.Status = "warning"
			step.Message = "The certificate wasn't checked: KubeGlass couldn't read the kubeconfig entry's TLS settings: " + err.Error()
			step.LatencyMs = time.Since(start).Milliseconds()
			return step
		}
		entry = cc.Config.TLSClientConfig
	}
	serverName := entry.ServerName
	if serverName == "" {
		serverName = parsed.Hostname()
	}
	step.Details["checkedFor"] = serverName
	var roots *x509.CertPool
	if !entry.Insecure {
		base, err := rest.TLSConfigFor(&rest.Config{TLSClientConfig: rest.TLSClientConfig{CAFile: entry.CAFile, CAData: entry.CAData, ServerName: entry.ServerName}})
		if err != nil {
			step.Status = "fail"
			step.Message = "The kubeconfig entry's CA certificate can't be read: " + err.Error()
			step.LatencyMs = time.Since(start).Milliseconds()
			return step
		}
		if base != nil {
			roots = base.RootCAs
		}
	}

	// The handshake doesn't verify, so the certificate can be read and
	// checked below the way client-go checks it, and what fails said.
	dialer := &tls.Dialer{
		Config: &tls.Config{
			InsecureSkipVerify: true, //nolint:gosec // verified below, to say why it fails
			ServerName:         serverName,
		},
	}

	dialCtx, cancel := context.WithTimeout(ctx, fleetDiagnoseTimeout)
	defer cancel()

	conn, err := dialer.DialContext(dialCtx, "tcp", host)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("host", host).Msg("TLS handshake failed")
		step.Message = "TLS handshake failed"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}
	defer conn.Close()

	tlsConn, ok := conn.(*tls.Conn)
	if !ok || len(tlsConn.ConnectionState().PeerCertificates) == 0 {
		step.Message = "TLS handshake successful - no certificate details available"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}
	certs := tlsConn.ConnectionState().PeerCertificates
	cert := certs[0]
	step.Details["subject"] = cert.Subject.CommonName
	step.Details["issuer"] = cert.Issuer.CommonName
	step.Details["notBefore"] = cert.NotBefore.UTC().Format(time.RFC3339)
	step.Details["notAfter"] = cert.NotAfter.UTC().Format(time.RFC3339)
	step.Details["dnsNames"] = certificateNames(cert)

	if entry.Insecure {
		step.Status = "warning"
		step.Message = "The kubeconfig entry skips the certificate check (insecure-skip-tls-verify), so any certificate passes, one an attacker sends too"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}
	opts := x509.VerifyOptions{Roots: roots, DNSName: serverName, Intermediates: x509.NewCertPool()}
	for _, c := range certs[1:] {
		opts.Intermediates.AddCert(c)
	}
	if _, err := cert.Verify(opts); err != nil {
		why, ok := certificateProblem(err)
		if !ok {
			why = Unreached{Reason: reasonCertificate, Detail: err.Error()}
		}
		step.Status = "fail"
		step.Message = upperFirst(why.Text())
		if why.Reason == reasonCertificateHost && entry.ServerName != "" {
			step.Message += " (the kubeconfig entry's tls-server-name)"
		}
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	if time.Until(cert.NotAfter) < 30*24*time.Hour {
		step.Status = "warning"
		step.Message = fmt.Sprintf("TLS certificate expires soon: %s", cert.NotAfter.UTC().Format(time.RFC3339))
	} else {
		step.Message = fmt.Sprintf("TLS handshake successful - certificate valid until %s", cert.NotAfter.UTC().Format(time.RFC3339))
	}
	step.LatencyMs = time.Since(start).Milliseconds()
	return step
}

// upperFirst is s with its first letter upper case, for a sentence that
// starts a step's message.
func upperFirst(s string) string {
	r, size := utf8.DecodeRuneInString(s)
	return string(unicode.ToUpper(r)) + s[size:]
}

// diagnoseAuth tests authentication against a cluster by calling the /version
// endpoint with the context's credentials. This validates that the kubeconfig
// auth configuration (token, certificate, exec plugin, etc.) is working.
func (h *FleetHandler) diagnoseAuth(parentCtx context.Context, contextName string) DiagnoseStep {
	start := time.Now()
	step := DiagnoseStep{
		Name:    "auth",
		Status:  "pass",
		Details: make(map[string]any),
	}

	cc, err := everyClusterClients(parentCtx, h.kubeManager, contextName)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("context", contextName).Msg("Failed to build client for auth diagnosis")
		step.Message = fmt.Sprintf("Failed to build client for context %q", contextName)
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	ctx, cancel := context.WithTimeout(parentCtx, fleetDiagnoseTimeout)
	defer cancel()

	// /version needs authentication but no RBAC, so a successful call proves
	// the credentials work. Discovery().ServerVersion() ignores ctx, hence
	// the raw request.
	body, err := rawGet(ctx, cc, "/version")
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("context", contextName).Msg("Auth probe failed")
		step.Message = authFailure(err, cc)
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	var sv struct {
		GitVersion string `json:"gitVersion"`
		Platform   string `json:"platform"`
	}
	if jsonErr := json.Unmarshal(body, &sv); jsonErr != nil {
		step.Status = "fail"
		h.logger.Error().Err(jsonErr).Str("context", contextName).Msg("Failed to parse version response after auth probe")
		step.Message = "Auth probe succeeded but failed to parse version response"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	step.Message = fmt.Sprintf("Authenticated successfully - server version %s", sv.GitVersion)
	step.Details["serverVersion"] = sv.GitVersion
	step.Details["platform"] = sv.Platform
	step.LatencyMs = time.Since(start).Milliseconds()
	return step
}

// authFailure says why the auth step's request to cc's cluster failed:
// what the API server answered, or, when it didn't, why (unreachedBy): a
// credential plugin, a certificate. Only an error without an answer is
// read for a certificate, so a refusal that names a user such as
// "x509-reader" isn't one.
func authFailure(err error, cc *k8s.Clients) string {
	why := unreachedBy(err, cc, nil)
	switch why.Reason {
	case reasonCredentials:
		return "Authentication failed - check credentials, token expiry, or exec plugin configuration"
	case reasonClientCertificateExpired:
		return "Authentication failed - " + why.Text()
	case reasonActFor:
		return "KubeGlass's credentials for the cluster may not act for you - an admin has to grant them impersonate on users and groups"
	case reasonRefusedUser:
		return "The cluster refused this user"
	case reasonPluginMissing, reasonPluginFailed:
		return upperFirst(why.Text())
	case reasonCertificateHost, reasonCertificateAuthority, reasonCertificateExpired, reasonCertificate:
		return "Certificate verification failed - " + why.Text()
	}
	return "Auth probe failed"
}

// diagnoseRBAC tests RBAC permissions by attempting to list pods in all namespaces
// and list namespaces. These are the minimum permissions KubeGlass needs.
func (h *FleetHandler) diagnoseRBAC(parentCtx context.Context, contextName string) DiagnoseStep {
	start := time.Now()
	step := DiagnoseStep{
		Name:    "rbac",
		Status:  "pass",
		Details: make(map[string]any),
	}

	cc, err := everyClusterClients(parentCtx, h.kubeManager, contextName)
	if err != nil {
		step.Status = "fail"
		h.logger.Error().Err(err).Str("context", contextName).Msg("Failed to build client for RBAC diagnosis")
		step.Message = "Failed to build client"
		step.LatencyMs = time.Since(start).Milliseconds()
		return step
	}

	ctx, cancel := context.WithTimeout(parentCtx, fleetDiagnoseTimeout)
	defer cancel()

	// Test 1: Can we list namespaces? This is essential for the namespace picker.
	canListNamespaces := true
	_, err = cc.Clientset.CoreV1().Namespaces().List(ctx, metav1.ListOptions{Limit: 1})
	if err != nil {
		canListNamespaces = false
	}
	step.Details["canListNamespaces"] = canListNamespaces

	// Test 2: Can we list pods across all namespaces? This is needed for the
	// overview dashboard and fleet health checks.
	canListPods := true
	_, err = cc.Clientset.CoreV1().Pods("").List(ctx, metav1.ListOptions{Limit: 1})
	if err != nil {
		canListPods = false
	}
	step.Details["canListPods"] = canListPods

	// Test 3: Can we list nodes? This is needed for the node overview and
	// cluster health assessment.
	canListNodes := true
	_, err = cc.Clientset.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 1})
	if err != nil {
		canListNodes = false
	}
	step.Details["canListNodes"] = canListNodes

	// Test 4: Can we list deployments across all namespaces?
	canListDeployments := true
	_, err = cc.Clientset.AppsV1().Deployments("").List(ctx, metav1.ListOptions{Limit: 1})
	if err != nil {
		canListDeployments = false
	}
	step.Details["canListDeployments"] = canListDeployments

	// Classify RBAC status based on which permissions are available.
	if !canListNamespaces && !canListPods {
		step.Status = "fail"
		step.Message = "Insufficient RBAC permissions - cannot list namespaces or pods"
	} else if !canListNamespaces || !canListPods || !canListNodes {
		step.Status = "warning"
		missing := make([]string, 0, 3)
		if !canListNamespaces {
			missing = append(missing, "namespaces")
		}
		if !canListPods {
			missing = append(missing, "pods")
		}
		if !canListNodes {
			missing = append(missing, "nodes")
		}
		step.Message = fmt.Sprintf("Limited RBAC permissions - cannot list: %s", strings.Join(missing, ", "))
	} else {
		step.Message = "RBAC permissions are sufficient for KubeGlass operations"
	}

	step.LatencyMs = time.Since(start).Milliseconds()
	return step
}

// Handler: GET /api/v1/contexts/health-summary

// handleHealthSummary returns a lightweight health status for all configured
// contexts. Unlike the full fleet health endpoint, this only checks whether
// each API server responds to /healthz - no node or pod scanning.
//
// This is designed for the cluster-switcher dropdown, which needs to show
// a green/red indicator next to each context without incurring the overhead
// of a full fleet health check.
func (h *FleetHandler) handleHealthSummary(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Health summary requested")

	contexts, err := h.kubeManager.ListContexts()
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to list contexts for health summary")
		writeError(w, r, http.StatusInternalServerError, ErrCodeContextListFailed,
			"failed to enumerate kubeconfig contexts")
		return
	}

	if len(contexts) == 0 {
		writeJSON(w, http.StatusOK, Response{Data: HealthSummaryResponse{
			Contexts:  []ContextHealthEntry{},
			Timestamp: time.Now().UTC().Format(time.RFC3339),
		}})
		return
	}

	// Probe all contexts in parallel with bounded concurrency using errgroup.
	entries := make([]ContextHealthEntry, len(contexts))
	g, gCtx := errgroup.WithContext(r.Context())
	g.SetLimit(maxFleetConcurrency)

	for i, ctx := range contexts {
		i, ctx := i, ctx
		if !h.kubeManager.MayProbe(ctx) {
			entries[i] = ContextHealthEntry{Context: ctx.Name, NotChecked: true}
			continue
		}
		g.Go(func() error {
			entries[i] = h.probeContextHealthz(gCtx, ctx.Name)
			return nil // errors captured in ContextHealthEntry.Error
		})
	}

	_ = g.Wait()

	resp := HealthSummaryResponse{
		Contexts:  entries,
		Timestamp: time.Now().UTC().Format(time.RFC3339),
	}

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// probeContextHealthz performs a lightweight /healthz check against a single
// cluster context. Returns a ContextHealthEntry with the result.
func (h *FleetHandler) probeContextHealthz(parentCtx context.Context, contextName string) ContextHealthEntry {
	cc, err := everyClusterClients(parentCtx, h.kubeManager, contextName)
	if err != nil {
		entry := ContextHealthEntry{Context: contextName, Error: noClientsText(err, "failed to obtain client")}
		h.logger.Warn().Err(err).Str("context", contextName).Msg("Failed to obtain client for healthz probe")
		if why, ok := noClientsWhy(parentCtx, contextName, err); ok {
			entry.Error, entry.Why = why.Text(), &why
		}
		return entry
	}
	if h.summaryRetry == nil {
		return h.healthz(parentCtx, cc, fleetHealthSummaryTimeout)
	}
	// A slow cluster's answer, or the background check's (summaryRetry).
	key := clientsKey(cc) + "\x00" + cc.Identity()
	if kept, ok := h.summaryRetry.get(key); ok {
		return kept
	}
	entry := h.healthz(parentCtx, cc, contextProbeTimeout)
	switch {
	case parentCtx.Err() != nil:
		// A request that went away says nothing about the cluster.
	case entry.Why == nil:
		// One that answers is asked each time.
		h.summaryRetry.remember(key, entry)
	case entry.Why.Reason == reasonSlow:
		return h.summaryRetry.again(key, entry, func() ContextHealthEntry {
			ctx, done := detachedFrom(parentCtx, h.life)
			defer done()
			return h.healthz(ctx, cc, fleetHealthSummaryTimeout)
		})
	default:
		// Kept a while, so a cluster whose handshake hangs doesn't hold
		// every summary for its time.
		h.summaryRetry.keep(key, entry)
	}
	return entry
}

// healthz asks cc's cluster for /healthz, giving it timeout to answer.
// /healthz is unauthenticated on most clusters (or requires minimal
// permissions) and is very lightweight.
func (h *FleetHandler) healthz(ctx context.Context, cc *k8s.Clients, timeout time.Duration) ContextHealthEntry {
	start := time.Now()
	entry := ContextHealthEntry{Context: cc.Context}
	body, why, err := probeCluster(ctx, h.kubeManager, cc, "/healthz", timeout)
	entry.LatencyMs = time.Since(start).Milliseconds()
	if err != nil {
		// Expected for clusters that are down; the UI polls this.
		h.logger.Debug().Err(err).Str("context", cc.Context).Msg("Healthz probe failed")
		entry.Error, entry.Why = why.Text(), &why
		return entry
	}
	entry.Reachable = string(body) == "ok"
	if !entry.Reachable {
		entry.Error = fmt.Sprintf("healthz returned unexpected status: %s", string(body))
	}
	return entry
}

// Handler: GET /api/v1/namespaces/{ns}/resources/{kind}/{name}/dependencies

// handleResourceDependencies builds a dependency graph for a given resource.
// It walks ownerReferences upward, label selectors downward, and volume
// references laterally to produce a directed graph of related resources.
//
// The response is a flat list of nodes and edges suitable for rendering with
// a graph library (e.g., dagre, d3-force) on the frontend.
func (h *FleetHandler) handleResourceDependencies(w http.ResponseWriter, r *http.Request) {
	ns, ok := requirePathVar(w, r, "ns")
	if !ok {
		return
	}
	kind, ok := requirePathVar(w, r, "kind")
	if !ok {
		return
	}
	name, ok := requirePathVar(w, r, "name")
	if !ok {
		return
	}

	userID, _ := getUserFromContext(r)
	h.logger.Debug().
		Str("user", userID).
		Str("namespace", ns).
		Str("kind", kind).
		Str("name", name).
		Msg("Resource dependency graph requested")

	clientset := h.resolveClientset(r)
	if clientset == nil {
		writeError(w, r, http.StatusInternalServerError, "no_client",
			"unable to resolve a Kubernetes client for this session")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), fleetDependencyTimeout)
	defer cancel()

	// Build the dependency graph starting from the requested resource.
	builder := &dependencyBuilder{
		clientset: clientset,
		namespace: ns,
		nodes:     make(map[string]DependencyNode),
		edges:     make([]DependencyEdge, 0),
		visited:   make(map[string]bool),
		logger:    h.logger,
	}

	rootID := nodeID(kind, ns, name)
	root, err := builder.fetchAndAddNode(ctx, kind, ns, name, 0)
	if err != nil {
		h.logger.Warn().Err(err).
			Str("kind", kind).
			Str("namespace", ns).
			Str("name", name).
			Msg("Failed to fetch root resource for dependency graph")
		writeError(w, r, http.StatusNotFound, "resource_not_found",
			fmt.Sprintf("resource %s/%s/%s not found", kind, ns, name))
		return
	}

	// Walk dependencies recursively.
	builder.walkDependencies(ctx, root, 0)

	// Collect nodes into a sorted slice.
	nodes := make([]DependencyNode, 0, len(builder.nodes))
	for _, n := range builder.nodes {
		nodes = append(nodes, n)
	}
	sort.Slice(nodes, func(i, j int) bool {
		return nodes[i].ID < nodes[j].ID
	})

	resp := DependencyGraphResponse{
		Root:  builder.nodes[rootID],
		Nodes: nodes,
		Edges: builder.edges,
	}

	h.logger.Debug().
		Int("nodes", len(nodes)).
		Int("edges", len(builder.edges)).
		Msg("Dependency graph built")

	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// resolveClientset returns the request's clientset: the cluster it is for
// (the session's, or the one it names), acting as the signed-in user. The
// session's ClusterClient is KubeGlass's own, so it isn't used here.
func (h *FleetHandler) resolveClientset(r *http.Request) kubernetes.Interface {
	return h.kubeManager.Request(r.Context()).Clientset
}

// dependencyBuilder accumulates the dependency graph state during a recursive
// walk of resource relationships. It is NOT thread-safe - each request gets
// its own builder instance.
type dependencyBuilder struct {
	// clientset is the Kubernetes client for the target cluster.
	clientset kubernetes.Interface

	// namespace is the starting namespace for the dependency walk.
	namespace string

	// nodes maps node IDs to their DependencyNode representations.
	nodes map[string]DependencyNode

	// edges is the accumulated list of dependency edges.
	edges []DependencyEdge

	// visited tracks which node IDs have already been processed to prevent
	// infinite loops from circular references.
	visited map[string]bool

	// logger is used for debug-level logging during the walk.
	logger zerolog.Logger
}

// nodeID builds a unique identifier for a dependency graph node.
func nodeID(kind, namespace, name string) string {
	if namespace != "" {
		return fmt.Sprintf("%s/%s/%s", kind, namespace, name)
	}
	return fmt.Sprintf("%s/%s", kind, name)
}

// fetchAndAddNode fetches a resource by kind/namespace/name and adds it to the
// graph. Returns the unstructured resource for further processing.
func (b *dependencyBuilder) fetchAndAddNode(ctx context.Context, kind, namespace, name string, depth int) (*unstructured.Unstructured, error) {
	id := nodeID(kind, namespace, name)

	// Return early if already visited.
	if _, exists := b.nodes[id]; exists {
		return nil, nil
	}

	// Fetch the resource using the appropriate typed or dynamic API.
	obj, status, err := b.fetchResource(ctx, kind, namespace, name)
	if err != nil {
		return nil, err
	}

	node := DependencyNode{
		ID:        id,
		Kind:      kind,
		Name:      name,
		Namespace: namespace,
		Status:    status,
	}
	if obj != nil {
		node.APIVersion = obj.GetAPIVersion()
	}

	b.nodes[id] = node
	return obj, nil
}

// fetchResource fetches a single resource by kind, namespace, and name.
// Returns the unstructured object, a high-level status string, and any error.
//
// Common resource kinds use the typed clientset for better performance;
// everything else falls back to a minimal unstructured object suitable
// for graph nodes.
func (b *dependencyBuilder) fetchResource(ctx context.Context, kind, namespace, name string) (*unstructured.Unstructured, string, error) {
	switch strings.ToLower(kind) {
	case "pod":
		pod, err := b.clientset.CoreV1().Pods(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		status := podStatus(pod)
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("v1")
		obj.SetKind("Pod")
		obj.SetName(pod.Name)
		obj.SetNamespace(pod.Namespace)
		obj.SetOwnerReferences(pod.OwnerReferences)
		obj.SetLabels(pod.Labels)
		// Attach volumes as an annotation for the dependency walker.
		setVolumeAnnotations(obj, pod.Spec.Volumes)
		return obj, status, nil

	case "deployment":
		deploy, err := b.clientset.AppsV1().Deployments(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("apps/v1")
		obj.SetKind("Deployment")
		obj.SetName(deploy.Name)
		obj.SetNamespace(deploy.Namespace)
		obj.SetOwnerReferences(deploy.OwnerReferences)
		obj.SetLabels(deploy.Labels)
		// Store the match labels for selector-based dependency walking.
		if deploy.Spec.Selector != nil && deploy.Spec.Selector.MatchLabels != nil {
			setMatchLabels(obj, deploy.Spec.Selector.MatchLabels)
		}
		status := "running"
		if deploy.Status.ReadyReplicas < deploy.Status.Replicas {
			status = "pending"
		}
		return obj, status, nil

	case "replicaset":
		rs, err := b.clientset.AppsV1().ReplicaSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("apps/v1")
		obj.SetKind("ReplicaSet")
		obj.SetName(rs.Name)
		obj.SetNamespace(rs.Namespace)
		obj.SetOwnerReferences(rs.OwnerReferences)
		obj.SetLabels(rs.Labels)
		if rs.Spec.Selector != nil && rs.Spec.Selector.MatchLabels != nil {
			setMatchLabels(obj, rs.Spec.Selector.MatchLabels)
		}
		status := "running"
		if rs.Status.ReadyReplicas < rs.Status.Replicas {
			status = "pending"
		}
		return obj, status, nil

	case "statefulset":
		ss, err := b.clientset.AppsV1().StatefulSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("apps/v1")
		obj.SetKind("StatefulSet")
		obj.SetName(ss.Name)
		obj.SetNamespace(ss.Namespace)
		obj.SetOwnerReferences(ss.OwnerReferences)
		obj.SetLabels(ss.Labels)
		if ss.Spec.Selector != nil && ss.Spec.Selector.MatchLabels != nil {
			setMatchLabels(obj, ss.Spec.Selector.MatchLabels)
		}
		status := "running"
		if ss.Status.ReadyReplicas < ss.Status.Replicas {
			status = "pending"
		}
		return obj, status, nil

	case "daemonset":
		ds, err := b.clientset.AppsV1().DaemonSets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("apps/v1")
		obj.SetKind("DaemonSet")
		obj.SetName(ds.Name)
		obj.SetNamespace(ds.Namespace)
		obj.SetOwnerReferences(ds.OwnerReferences)
		obj.SetLabels(ds.Labels)
		if ds.Spec.Selector != nil && ds.Spec.Selector.MatchLabels != nil {
			setMatchLabels(obj, ds.Spec.Selector.MatchLabels)
		}
		status := "running"
		if ds.Status.NumberReady < ds.Status.DesiredNumberScheduled {
			status = "pending"
		}
		return obj, status, nil

	case "service":
		svc, err := b.clientset.CoreV1().Services(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("v1")
		obj.SetKind("Service")
		obj.SetName(svc.Name)
		obj.SetNamespace(svc.Namespace)
		obj.SetOwnerReferences(svc.OwnerReferences)
		obj.SetLabels(svc.Labels)
		// Store the service's selector for finding backing pods.
		if svc.Spec.Selector != nil {
			setMatchLabels(obj, svc.Spec.Selector)
		}
		return obj, "running", nil

	case "configmap":
		cm, err := b.clientset.CoreV1().ConfigMaps(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("v1")
		obj.SetKind("ConfigMap")
		obj.SetName(cm.Name)
		obj.SetNamespace(cm.Namespace)
		return obj, "running", nil

	case "secret":
		secret, err := b.clientset.CoreV1().Secrets(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("v1")
		obj.SetKind("Secret")
		obj.SetName(secret.Name)
		obj.SetNamespace(secret.Namespace)
		return obj, "running", nil

	case "persistentvolumeclaim", "pvc":
		pvc, err := b.clientset.CoreV1().PersistentVolumeClaims(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("v1")
		obj.SetKind("PersistentVolumeClaim")
		obj.SetName(pvc.Name)
		obj.SetNamespace(pvc.Namespace)
		status := "running"
		if pvc.Status.Phase != corev1.ClaimBound {
			status = "pending"
		}
		return obj, status, nil

	case "job":
		job, err := b.clientset.BatchV1().Jobs(namespace).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return nil, "", err
		}
		obj := &unstructured.Unstructured{}
		obj.SetAPIVersion("batch/v1")
		obj.SetKind("Job")
		obj.SetName(job.Name)
		obj.SetNamespace(job.Namespace)
		obj.SetOwnerReferences(job.OwnerReferences)
		obj.SetLabels(job.Labels)
		if job.Spec.Selector != nil && job.Spec.Selector.MatchLabels != nil {
			setMatchLabels(obj, job.Spec.Selector.MatchLabels)
		}
		status := "running"
		if job.Status.Succeeded > 0 {
			status = "succeeded"
		} else if job.Status.Failed > 0 {
			status = "failed"
		}
		return obj, status, nil

	default:
		// For unknown kinds, return a minimal node. The resource exists but
		// we can't fetch detailed status without knowing the GVR.
		obj := &unstructured.Unstructured{}
		obj.SetKind(kind)
		obj.SetName(name)
		obj.SetNamespace(namespace)
		return obj, "unknown", nil
	}
}

// walkDependencies recursively walks the dependency graph from a resource.
func (b *dependencyBuilder) walkDependencies(ctx context.Context, obj *unstructured.Unstructured, depth int) {
	if obj == nil || depth > maxDependencyDepth {
		return
	}

	id := nodeID(obj.GetKind(), obj.GetNamespace(), obj.GetName())
	if b.visited[id] {
		return
	}
	b.visited[id] = true

	// 1. Walk ownerReferences (upward).
	for _, ref := range obj.GetOwnerReferences() {
		ownerID := nodeID(ref.Kind, obj.GetNamespace(), ref.Name)
		b.edges = append(b.edges, DependencyEdge{
			Source: ownerID,
			Target: id,
			Type:   "ownerRef",
		})

		// Fetch and recursively walk the owner.
		ownerObj, err := b.fetchAndAddNode(ctx, ref.Kind, obj.GetNamespace(), ref.Name, depth+1)
		if err != nil {
			b.logger.Debug().Err(err).
				Str("owner_kind", ref.Kind).
				Str("owner_name", ref.Name).
				Msg("Could not fetch owner for dependency graph")
			continue
		}
		b.walkDependencies(ctx, ownerObj, depth+1)
	}

	// 2. Walk label selectors (downward).
	// Resources with matchLabels (Deployments, Services, etc.) select pods.
	matchLabels := getMatchLabels(obj)
	if len(matchLabels) > 0 && depth < maxDependencyDepth {
		b.walkLabelSelector(ctx, obj, matchLabels, depth)
	}

	// 3. Walk volume references (lateral, pods only).
	if strings.EqualFold(obj.GetKind(), "Pod") {
		b.walkVolumeReferences(ctx, obj, depth)
	}
}

// walkLabelSelector finds pods matching the given label selector and adds them
// to the dependency graph.
func (b *dependencyBuilder) walkLabelSelector(ctx context.Context, parent *unstructured.Unstructured, matchLabels map[string]string, depth int) {
	// Build a label selector string from the map.
	parts := make([]string, 0, len(matchLabels))
	for k, v := range matchLabels {
		parts = append(parts, fmt.Sprintf("%s=%s", k, v))
	}
	sort.Strings(parts)
	labelSelector := strings.Join(parts, ",")

	// List pods matching the selector in the same namespace.
	podList, err := b.clientset.CoreV1().Pods(parent.GetNamespace()).List(ctx, metav1.ListOptions{
		LabelSelector: labelSelector,
		Limit:         50, // Cap to avoid excessive results.
	})
	if err != nil {
		b.logger.Debug().Err(err).
			Str("selector", labelSelector).
			Msg("Could not list pods by selector for dependency graph")
		return
	}

	parentID := nodeID(parent.GetKind(), parent.GetNamespace(), parent.GetName())
	for i := range podList.Items {
		pod := &podList.Items[i]
		podID := nodeID("Pod", pod.Namespace, pod.Name)

		// Add the pod node if not already present.
		if _, exists := b.nodes[podID]; !exists {
			b.nodes[podID] = DependencyNode{
				ID:         podID,
				Kind:       "Pod",
				Name:       pod.Name,
				Namespace:  pod.Namespace,
				APIVersion: "v1",
				Status:     podStatus(pod),
			}
		}

		b.edges = append(b.edges, DependencyEdge{
			Source: parentID,
			Target: podID,
			Type:   "labelSelector",
		})

		// Walk volume references for each selected pod.
		if depth+1 <= maxDependencyDepth {
			podObj := &unstructured.Unstructured{}
			podObj.SetAPIVersion("v1")
			podObj.SetKind("Pod")
			podObj.SetName(pod.Name)
			podObj.SetNamespace(pod.Namespace)
			setVolumeAnnotations(podObj, pod.Spec.Volumes)
			b.visited[podID] = true // Mark visited to prevent re-walking.
			b.walkVolumeReferences(ctx, podObj, depth+1)
		}
	}
}

// walkVolumeReferences inspects a pod's volumes and adds ConfigMap, Secret,
// and PVC volume sources to the dependency graph.
func (b *dependencyBuilder) walkVolumeReferences(ctx context.Context, obj *unstructured.Unstructured, depth int) {
	podID := nodeID(obj.GetKind(), obj.GetNamespace(), obj.GetName())

	// Read volume references from the annotations we stored during fetch.
	annotations := obj.GetAnnotations()
	if annotations == nil {
		return
	}

	// ConfigMap volumes.
	if cms, ok := annotations["kubeglass.io/volume-configmaps"]; ok && cms != "" {
		for _, cmName := range strings.Split(cms, ",") {
			cmName = strings.TrimSpace(cmName)
			if cmName == "" {
				continue
			}
			cmID := nodeID("ConfigMap", obj.GetNamespace(), cmName)
			if _, exists := b.nodes[cmID]; !exists {
				b.fetchAndAddNode(ctx, "ConfigMap", obj.GetNamespace(), cmName, depth+1) //nolint:errcheck // best-effort
			}
			b.edges = append(b.edges, DependencyEdge{
				Source: podID,
				Target: cmID,
				Type:   "volumeRef",
			})
		}
	}

	// Secret volumes.
	if secrets, ok := annotations["kubeglass.io/volume-secrets"]; ok && secrets != "" {
		for _, secretName := range strings.Split(secrets, ",") {
			secretName = strings.TrimSpace(secretName)
			if secretName == "" {
				continue
			}
			secretID := nodeID("Secret", obj.GetNamespace(), secretName)
			if _, exists := b.nodes[secretID]; !exists {
				b.fetchAndAddNode(ctx, "Secret", obj.GetNamespace(), secretName, depth+1) //nolint:errcheck // best-effort
			}
			b.edges = append(b.edges, DependencyEdge{
				Source: podID,
				Target: secretID,
				Type:   "volumeRef",
			})
		}
	}

	// PVC volumes.
	if pvcs, ok := annotations["kubeglass.io/volume-pvcs"]; ok && pvcs != "" {
		for _, pvcName := range strings.Split(pvcs, ",") {
			pvcName = strings.TrimSpace(pvcName)
			if pvcName == "" {
				continue
			}
			pvcID := nodeID("PersistentVolumeClaim", obj.GetNamespace(), pvcName)
			if _, exists := b.nodes[pvcID]; !exists {
				b.fetchAndAddNode(ctx, "PersistentVolumeClaim", obj.GetNamespace(), pvcName, depth+1) //nolint:errcheck // best-effort
			}
			b.edges = append(b.edges, DependencyEdge{
				Source: podID,
				Target: pvcID,
				Type:   "volumeRef",
			})
		}
	}
}

// Helpers - volume annotation storage.

// setVolumeAnnotations encodes a pod's volume sources into annotations on an
// unstructured object. This allows the dependency walker to inspect volumes
// without carrying the full pod spec through the recursion.
//
// We store comma-separated names in kubeglass.io/volume-{configmaps,secrets,pvcs}
// annotations. This is an internal mechanism - the annotations are never persisted
// to the API server.
func setVolumeAnnotations(obj *unstructured.Unstructured, volumes []corev1.Volume) {
	var configMaps, secrets, pvcs []string

	for _, vol := range volumes {
		if vol.ConfigMap != nil {
			configMaps = append(configMaps, vol.ConfigMap.Name)
		}
		if vol.Secret != nil {
			secrets = append(secrets, vol.Secret.SecretName)
		}
		if vol.PersistentVolumeClaim != nil {
			pvcs = append(pvcs, vol.PersistentVolumeClaim.ClaimName)
		}
	}

	annotations := obj.GetAnnotations()
	if annotations == nil {
		annotations = make(map[string]string)
	}

	if len(configMaps) > 0 {
		annotations["kubeglass.io/volume-configmaps"] = strings.Join(configMaps, ",")
	}
	if len(secrets) > 0 {
		annotations["kubeglass.io/volume-secrets"] = strings.Join(secrets, ",")
	}
	if len(pvcs) > 0 {
		annotations["kubeglass.io/volume-pvcs"] = strings.Join(pvcs, ",")
	}

	if len(annotations) > 0 {
		obj.SetAnnotations(annotations)
	}
}

// setMatchLabels stores label selector match labels on an unstructured object
// using an internal annotation. This allows the dependency walker to find
// selected pods without carrying the full spec.
func setMatchLabels(obj *unstructured.Unstructured, labels map[string]string) {
	annotations := obj.GetAnnotations()
	if annotations == nil {
		annotations = make(map[string]string)
	}

	parts := make([]string, 0, len(labels))
	for k, v := range labels {
		parts = append(parts, fmt.Sprintf("%s=%s", k, v))
	}
	sort.Strings(parts)
	annotations["kubeglass.io/match-labels"] = strings.Join(parts, ",")
	obj.SetAnnotations(annotations)
}

// getMatchLabels retrieves label selector match labels from the internal
// annotation on an unstructured object. Returns nil if no match labels are set.
func getMatchLabels(obj *unstructured.Unstructured) map[string]string {
	annotations := obj.GetAnnotations()
	if annotations == nil {
		return nil
	}
	raw, ok := annotations["kubeglass.io/match-labels"]
	if !ok || raw == "" {
		return nil
	}

	labels := make(map[string]string)
	for _, part := range strings.Split(raw, ",") {
		kv := strings.SplitN(part, "=", 2)
		if len(kv) == 2 {
			labels[kv[0]] = kv[1]
		}
	}
	return labels
}

// podStatus returns a high-level status string for a pod.
func podStatus(pod *corev1.Pod) string {
	switch pod.Status.Phase {
	case corev1.PodRunning:
		for _, cs := range pod.Status.ContainerStatuses {
			if !cs.Ready {
				return "warning"
			}
		}
		return "running"
	case corev1.PodPending:
		return "pending"
	case corev1.PodSucceeded:
		return "succeeded"
	case corev1.PodFailed:
		return "failed"
	default:
		return "unknown"
	}
}

// rawGet fetches a non-resource path such as /healthz from the cluster. A
// refusal is the API server's Status, with its message and details, which
// DoRaw leaves out: they say whether the credentials may not impersonate
// (unansweredText).
func rawGet(ctx context.Context, cc *k8s.Clients, path string) ([]byte, error) {
	rc := cc.Clientset.Discovery().RESTClient()
	if rc == nil { // fake clientsets have none
		return nil, errors.New("no REST client for this cluster")
	}
	res := rc.Get().AbsPath(path).Do(ctx)
	body, err := res.Raw()
	if err != nil {
		return nil, res.Error()
	}
	return body, nil
}

// serverVersion is the cluster's version, from rawGet, so a refusal says
// why; the discovery client's leaves that out. Fake clientsets have their
// own.
func serverVersion(ctx context.Context, cc *k8s.Clients) (*version.Info, error) {
	if cc.Clientset.Discovery().RESTClient() == nil {
		return discovery.ToServerVersionInterfaceWithContext(cc.Clientset.Discovery()).ServerVersionWithContext(ctx)
	}
	body, err := rawGet(ctx, cc, "/version")
	if err != nil {
		return nil, err
	}
	var info version.Info
	if err := json.Unmarshal(body, &info); err != nil {
		return nil, fmt.Errorf("reading the server version: %w", err)
	}
	return &info, nil
}
