// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// A typed client for querying Prometheus. It wraps the prometheus/client_golang
// HTTP API and adds:
//   - Finding the Prometheus server inside the cluster.
//   - A short cache (5 seconds for instant queries) so dashboard refreshes
//     don't each reach Prometheus.
//   - A circuit breaker, so a Prometheus outage doesn't slow every API call.
//   - Typed results instead of raw model.Value.
//
// Example usage:
//
//	client, err := NewPrometheusClient(ctx, "http://prometheus:9090", nil)
//	if err != nil { ... }
//	cpu, err := client.GetClusterCPUUsage(ctx)

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/api"
	v1 "github.com/prometheus/client_golang/api/prometheus/v1"
	"github.com/prometheus/common/model"
	"github.com/rs/zerolog/log"
	"golang.org/x/sync/errgroup"
)

// Configuration constants - extracted from inline literals for clarity and
// easy tuning.

const (
	// defaultCacheTTL is the default cache time-to-live for instant query results.
	defaultCacheTTL = 5 * time.Second

	// defaultMaxCacheEntries is the maximum number of entries in the metrics cache.
	defaultMaxCacheEntries = 1000

	// circuitBreakerFailureThreshold is the number of consecutive failures
	// before the circuit breaker opens.
	circuitBreakerFailureThreshold = 5

	// circuitBreakerCooldown is how long the circuit breaker stays open
	// before allowing a probe request.
	circuitBreakerCooldown = 30 * time.Second

	// instantQueryTimeout is the timeout for a single Prometheus instant query.
	instantQueryTimeout = 10 * time.Second

	// rangeQueryTimeout is the timeout for a Prometheus range query.
	rangeQueryTimeout = 30 * time.Second

	// rangeCacheTTL is the cache TTL for range query results (longer than
	// instant queries since historical data doesn't change).
	rangeCacheTTL = 15 * time.Second
)

// promQLLabelValueRegex defines the set of characters allowed in a PromQL
// label value used in equality matchers (e.g. namespace="..."). Anything not
// matching this pattern is rejected to prevent PromQL injection. We disallow
// regex metacharacters (*+?{}[]|^$\) because KubeGlass only builds
// equality matchers (=), never regex matchers (=~).
// Dots (.) ARE allowed because Kubernetes permits dots in resource names
// (e.g., "my.service.local", "chart.v1") and dots are harmless in PromQL
// equality matchers - they only have special meaning in regex matchers (=~).
var promQLLabelValueRegex = regexp.MustCompile(`^[a-zA-Z0-9_\-\.\/\:]+$`)

// promQLRegexMetaChars lists the regex metacharacters that are explicitly
// disallowed in PromQL label values to prevent accidental regex injection
// if a future query were to use =~ matchers. Dots are excluded from this
// check because KubeGlass only uses equality matchers (=) where dots are
// literal characters, and Kubernetes resource names commonly contain dots.
var promQLRegexMetaChars = regexp.MustCompile(`[*+?{}\[\]|^$\\]`)

// SanitizePromQLLabelValue validates that a user-supplied string is safe to
// embed inside a PromQL label matcher (e.g. namespace="..."). It returns
// an error if the value contains characters outside the safe set, including
// regex metacharacters that could alter query semantics.
func SanitizePromQLLabelValue(value, label string) error {
	if value == "" {
		return nil // empty is OK, but caller should handle accordingly
	}
	if promQLRegexMetaChars.MatchString(value) {
		return fmt.Errorf("invalid %s value %q: contains regex metacharacters", label, value)
	}
	if !promQLLabelValueRegex.MatchString(value) {
		return fmt.Errorf("invalid %s value %q: contains disallowed characters", label, value)
	}
	return nil
}

// EscapePromQLLabel escapes special characters in a string so it can be safely
// embedded inside a PromQL label matcher (e.g. {namespace="..."}). It escapes
// backslashes, double quotes, and newline characters to prevent PromQL injection.
// This adds defense-in-depth alongside SanitizePromQLLabelValue.
func EscapePromQLLabel(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	s = strings.ReplaceAll(s, "\r", `\r`)
	s = strings.ReplaceAll(s, "\t", `\t`)
	s = strings.ReplaceAll(s, "\x00", ``)
	return s
}

// Well-typed result structs returned by the high-level query methods.
// These are what the rest of the application (HTTP handlers, WebSocket
// pushes) should work with - never raw Prometheus results.

// ClusterResourceUsage holds aggregate cluster-wide resource utilization.
type ClusterResourceUsage struct {
	// CPUUsagePercent is the cluster-wide CPU utilization as a percentage
	// (0-100).
	CPUUsagePercent float64 `json:"cpuUsagePercent"`

	// MemoryUsagePercent is the cluster-wide memory utilization as a
	// percentage (0-100).
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`

	// Timestamp is the Prometheus evaluation time for these values.
	Timestamp time.Time `json:"timestamp"`
}

// NodeResourceUsage holds per-node resource utilization.
type NodeResourceUsage struct {
	// NodeName is the Kubernetes node name.
	NodeName string `json:"nodeName"`

	// CPUUsagePercent is the node's CPU utilization (0-100).
	CPUUsagePercent float64 `json:"cpuUsagePercent"`

	// MemoryUsagePercent is the node's memory utilization (0-100).
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`

	// DiskUsagePercent is the node's root filesystem utilization (0-100).
	DiskUsagePercent float64 `json:"diskUsagePercent"`
}

// PodResourceUsage holds per-pod resource utilization within a namespace.
type PodResourceUsage struct {
	Namespace string `json:"namespace"`

	// PodName is the pod name.
	PodName string `json:"podName"`

	// CPUUsagePercent is the pod's CPU usage relative to its request/limit.
	CPUUsagePercent float64 `json:"cpuUsagePercent"`

	// MemoryUsagePercent is the pod's memory usage relative to its
	// request/limit.
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`

	// CPUCores is the absolute CPU usage in cores.
	CPUCores float64 `json:"cpuCores"`

	// MemoryBytes is the absolute memory usage in bytes.
	MemoryBytes float64 `json:"memoryBytes"`

	// Containers is each container's usage.
	Containers []ContainerUsage `json:"containers,omitempty"`
}

// ContainerUsage is one container's CPU and memory use.
type ContainerUsage struct {
	Name        string  `json:"name"`
	CPUCores    float64 `json:"cpuCores"`
	MemoryBytes float64 `json:"memoryBytes"`
}

// ContainerResourceUsage holds per-container resource utilization.
type ContainerResourceUsage struct {
	// ContainerName is the container name within the pod.
	ContainerName string `json:"containerName"`

	// CPUUsagePercent is the container's CPU utilization (0-100).
	CPUUsagePercent float64 `json:"cpuUsagePercent"`

	// MemoryUsagePercent is the container's memory utilization (0-100).
	MemoryUsagePercent float64 `json:"memoryUsagePercent"`

	// CPUCores is the absolute CPU usage in cores.
	CPUCores float64 `json:"cpuCores"`

	// MemoryBytes is the absolute memory usage in bytes.
	MemoryBytes float64 `json:"memoryBytes"`
}

// NamespaceResourceQuota holds quota vs actual usage for a namespace.
type NamespaceResourceQuota struct {
	Namespace string `json:"namespace"`

	// CPURequestUsed is the sum of CPU requests across all pods (cores).
	CPURequestUsed float64 `json:"cpuRequestUsed"`

	// CPURequestQuota is the namespace's ResourceQuota CPU request limit (cores).
	CPURequestQuota float64 `json:"cpuRequestQuota"`

	// MemoryRequestUsed is the sum of memory requests (bytes).
	MemoryRequestUsed float64 `json:"memoryRequestUsed"`

	// MemoryRequestQuota is the ResourceQuota memory request limit (bytes).
	MemoryRequestQuota float64 `json:"memoryRequestQuota"`

	// CPULimitUsed is the sum of CPU limits across all pods (cores).
	CPULimitUsed float64 `json:"cpuLimitUsed"`

	// CPULimitQuota is the namespace's CPU limit quota (cores).
	CPULimitQuota float64 `json:"cpuLimitQuota"`

	// MemoryLimitUsed is the sum of memory limits (bytes).
	MemoryLimitUsed float64 `json:"memoryLimitUsed"`

	// MemoryLimitQuota is the namespace's memory limit quota (bytes).
	MemoryLimitQuota float64 `json:"memoryLimitQuota"`
}

// TimeSeriesPoint is a single (timestamp, value) pair in a range query
// result.
type TimeSeriesPoint struct {
	// Timestamp is the evaluation time for this data point.
	Timestamp time.Time `json:"timestamp"`

	// Value is the metric value at the given timestamp.
	Value float64 `json:"value"`
}

// TimeSeries represents a labeled series of data points.
type TimeSeries struct {
	// Labels is the Prometheus metric label set (e.g. {"instance": "node-1"}).
	Labels map[string]string `json:"labels"`

	// Points contains the ordered data points.
	Points []TimeSeriesPoint `json:"points"`
}

// Circuit breaker - a minimal implementation to protect against cascading
// failures when Prometheus is temporarily unavailable.

// circuitState represents the three phases of a circuit breaker.
type circuitState int

const (
	circuitClosed   circuitState = iota // Normal operation - requests flow through.
	circuitOpen                         // Tripped - all requests are short-circuited.
	circuitHalfOpen                     // Probing - one request allowed to test recovery.
)

// ErrCircuitOpen is returned by [CircuitBreaker.Execute] when the breaker is
// in the open state and the request is not allowed through.
var ErrCircuitOpen = errors.New("circuit breaker is open")

// CircuitBreaker implements the circuit breaker pattern to protect against
// cascading failures when an external dependency (e.g. Prometheus) becomes
// temporarily unavailable.
//
// The breaker tracks consecutive failures and transitions through three
// states:
//   - Closed: normal operation, all requests flow through.
//   - Open: the failure threshold has been reached; all requests are
//     immediately rejected with [ErrCircuitOpen].
//   - Half-Open: the cooldown period has elapsed; a limited number of
//     probe requests (up to 3) are allowed through to test whether the
//     dependency has recovered. A successful probe closes the breaker;
//     a failed probe re-opens it and restarts the cooldown timer.
//
// CircuitBreaker is safe for concurrent use.
type CircuitBreaker struct {
	mu               sync.Mutex
	state            circuitState
	failures         int
	failureThreshold int           // Number of consecutive failures before opening.
	cooldown         time.Duration // How long to stay open before half-opening.
	lastFailure      time.Time
	probesInFlight   int // Number of concurrent half-open probe requests (mutex-guarded).
}

// NewCircuitBreaker returns a breaker with the given failure threshold
// and cooldown period. The breaker starts in the closed (healthy) state.
//
//	cb := NewCircuitBreaker(5, 30*time.Second)
//	err := cb.Execute(func() error { return callExternalService() })
func NewCircuitBreaker(threshold int, cooldown time.Duration) *CircuitBreaker {
	return &CircuitBreaker{
		state:            circuitClosed,
		failureThreshold: threshold,
		cooldown:         cooldown,
	}
}

// Execute runs fn if the circuit breaker allows it. If the breaker is open,
// [ErrCircuitOpen] is returned immediately without calling fn. On success the
// breaker resets to closed; on failure the failure counter is incremented and
// the breaker may transition to open.
func (cb *CircuitBreaker) Execute(fn func() error) error {
	if !cb.allow() {
		return ErrCircuitOpen
	}
	if err := fn(); err != nil {
		cb.recordFailure()
		return err
	}
	cb.recordSuccess()
	return nil
}

// IsOpen reports whether the circuit breaker is currently in the open state
// (rejecting all requests). It returns false for both closed and half-open
// states.
func (cb *CircuitBreaker) IsOpen() bool {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	return cb.state == circuitOpen
}

// State returns a human-readable string describing the current circuit
// breaker state: "closed", "open", or "half-open".
func (cb *CircuitBreaker) State() string {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	switch cb.state {
	case circuitOpen:
		return "open"
	case circuitHalfOpen:
		return "half-open"
	default:
		return "closed"
	}
}

// allow checks whether a request is allowed through the circuit breaker.
// Returns true if the request may proceed.
//
// In half-open state, multiple concurrent probes are permitted (up to 3)
// so that a single slow request does not monopolize the probing window.
func (cb *CircuitBreaker) allow() bool {
	cb.mu.Lock()
	defer cb.mu.Unlock()

	const maxHalfOpenProbes = 3

	switch cb.state {
	case circuitClosed:
		// Normal - always allow.
		return true

	case circuitOpen:
		// Check if the cooldown has elapsed; if so, transition to half-open.
		if time.Since(cb.lastFailure) > cb.cooldown {
			cb.state = circuitHalfOpen
			cb.probesInFlight = 1
			return true // Allow first probe request.
		}
		return false // Still in cooldown.

	case circuitHalfOpen:
		// Allow multiple probes (up to maxHalfOpenProbes) so that a single
		// slow request does not monopolize the probing window.
		if cb.probesInFlight < maxHalfOpenProbes {
			cb.probesInFlight++
			return true
		}
		return false

	default:
		return true
	}
}

// recordSuccess resets the circuit breaker to the closed state and clears
// the probe counter.
func (cb *CircuitBreaker) recordSuccess() {
	cb.mu.Lock()
	defer cb.mu.Unlock()

	cb.failures = 0
	cb.probesInFlight = 0
	cb.state = circuitClosed
}

// release gives back a half-open probe slot without counting the request
// either way, for a request that tells nothing of the dependency.
func (cb *CircuitBreaker) release() {
	cb.mu.Lock()
	defer cb.mu.Unlock()
	if cb.state == circuitHalfOpen && cb.probesInFlight > 0 {
		cb.probesInFlight--
	}
}

// recordFailure increments the failure count and opens the circuit if the
// threshold has been reached. In half-open state, any failure immediately
// re-opens the circuit and restarts the cooldown timer.
func (cb *CircuitBreaker) recordFailure() {
	cb.mu.Lock()
	defer cb.mu.Unlock()

	cb.failures++
	cb.lastFailure = time.Now()
	cb.probesInFlight = 0

	if cb.failures >= cb.failureThreshold || cb.state == circuitHalfOpen {
		cb.state = circuitOpen
	}
}

// Auto-discovery - probe common in-cluster Prometheus endpoints.

// PrometheusClient

// PrometheusClient wraps the Prometheus v1 API with caching, connection
// pooling (via the underlying http.Client transport), and a circuit breaker.
type PrometheusClient struct {
	// api is the Prometheus v1 query API.
	api v1.API

	// cache stores recent query results to reduce Prometheus load.
	cache *Cache

	// breaker is the circuit breaker protecting against Prometheus outages.
	breaker *CircuitBreaker

	// baseURL is the resolved Prometheus server URL (for logging/debugging).
	baseURL string
}

// NewPrometheusClient creates a client for the Prometheus server at url.
// httpClient may be nil; pass the API server client from k8s.ServiceProxy to
// reach an in-cluster Prometheus through the service proxy.
func NewPrometheusClient(ctx context.Context, url string, httpClient *http.Client) (*PrometheusClient, error) {
	if url == "" {
		return nil, errors.New("prometheus URL is empty")
	}

	// Create the underlying Prometheus HTTP API client
	// The api.Config accepts an http.RoundTripper; we use the default
	// transport which already provides connection pooling.
	cfg := api.Config{Address: url, Client: httpClient}
	client, err := api.NewClient(cfg)
	if err != nil {
		return nil, fmt.Errorf("creating prometheus API client: %w", err)
	}

	return &PrometheusClient{
		api:     v1.NewAPI(client),
		cache:   NewCache(ctx, defaultCacheTTL, defaultMaxCacheEntries),
		breaker: NewCircuitBreaker(circuitBreakerFailureThreshold, circuitBreakerCooldown),
		baseURL: url,
	}, nil
}

// Close releases resources held by the PrometheusClient (e.g. stops the
// cache eviction goroutine).
func (pc *PrometheusClient) Close() {
	pc.cache.Close()
}

// Source returns "prometheus" to identify this as a Prometheus-backed
// metrics provider.  Implements [Provider].
func (pc *PrometheusClient) Source() string { return "prometheus" }

// CircuitBreakerState returns the current state of the Prometheus circuit
// breaker as a human-readable string: "closed", "open", or "half-open".
// This is useful for health-check endpoints and operational dashboards.
func (pc *PrometheusClient) CircuitBreakerState() string {
	return pc.breaker.State()
}

// userQueryKey marks a context's queries as a person's own (UserQuery).
type userQueryKey struct{}

// UserQuery marks ctx's queries as a person's own, as the Metrics
// Explorer runs them: one that runs past KubeGlass's deadline doesn't
// count against Prometheus.
func UserQuery(ctx context.Context) context.Context {
	return context.WithValue(ctx, userQueryKey{}, true)
}

func isUserQuery(ctx context.Context) bool {
	user, _ := ctx.Value(userQueryKey{}).(bool)
	return user
}

// record tells the breaker how a query ended. Only Prometheus not being
// there trips it: no connection, no answer in time to KubeGlass's own
// queries, and a 5xx without Prometheus's error body, as a proxy in front
// of a Prometheus that is down gives. Anything Prometheus answers counts as
// it being there: a query it refuses (a parse or evaluation error, any
// 4xx), one it gave up on (its own query timeout, a 503 with its error
// body), and a body that isn't its JSON. A query its caller gave up on (ctx,
// the query's own, is done because the caller's was canceled), and a
// user's query (UserQuery) that ran past KubeGlass's deadline, say nothing
// either way: five heavy Metrics Explorer queries must not stop every
// chart that reads this Prometheus.
func (pc *PrometheusClient) record(ctx context.Context, err error) {
	var apiErr *v1.Error
	switch {
	case err == nil:
		pc.breaker.recordSuccess()
	case errors.As(err, &apiErr):
		if apiErr.Type == v1.ErrServer && !prometheusErrorBody(apiErr.Detail) {
			pc.breaker.recordFailure()
			return
		}
		pc.breaker.recordSuccess()
	case errors.Is(err, context.Canceled) && errors.Is(ctx.Err(), context.Canceled):
		pc.breaker.release()
	case errors.Is(err, context.DeadlineExceeded) && isUserQuery(ctx):
		pc.breaker.release()
	default:
		pc.breaker.recordFailure()
	}
}

// prometheusErrorBody reports whether a response body is Prometheus's
// own error, {"status":"error","errorType":...}, as it sends with a 503
// for a query that timed out.
func prometheusErrorBody(body string) bool {
	var b struct {
		Status    string `json:"status"`
		ErrorType string `json:"errorType"`
	}
	return json.Unmarshal([]byte(body), &b) == nil && b.Status == "error" && b.ErrorType != ""
}

// QueryInstant executes an instant (point-in-time) PromQL query and returns
// the raw model.Value.  Results are cached for the default TTL.
//
// Most callers should prefer the typed high-level methods (GetClusterCPU…,
// etc.) but this is exposed for ad-hoc queries from the UI.
func (pc *PrometheusClient) QueryInstant(ctx context.Context, query string) (model.Value, error) {
	// Check cache first.
	cacheKey := "instant:" + query
	if cached, ok := pc.cache.Get(cacheKey); ok {
		IncrCacheHit()
		return cached.(model.Value), nil
	}
	IncrCacheMiss()

	// Check circuit breaker.
	if !pc.breaker.allow() {
		return nil, fmt.Errorf("prometheus %w; server at %s may be unavailable", ErrCircuitOpen, pc.baseURL)
	}

	// Execute query with a timeout derived from the caller's context.
	ctx, cancel := context.WithTimeout(ctx, instantQueryTimeout)
	defer cancel()

	result, warnings, _, err := pc.api.Query(ctx, query, time.Now())
	pc.record(ctx, err)
	if err != nil {
		return nil, fmt.Errorf("prometheus instant query %q: %w", query, err)
	}

	// Log warnings if any (non-fatal).
	if len(warnings) > 0 {
		log.Warn().Strs("warnings", []string(warnings)).Str("query", query).Msg("Prometheus query returned warnings")
	}

	// Cache the result.
	_ = pc.cache.Set(cacheKey, result) // oversized keys are logged and skipped

	return result, nil
}

// QueryRange executes a range PromQL query over the given time window and
// returns a slice of TimeSeries.  Results are cached using a key derived
// from the query and time parameters.
func (pc *PrometheusClient) QueryRange(ctx context.Context, query string, start, end time.Time, step time.Duration) ([]TimeSeries, error) {
	// Build a cache key that incorporates the time window (truncated to
	// step precision to improve hit rate).
	cacheKey := fmt.Sprintf("range:%s:%d:%d:%s",
		query,
		start.Unix(),
		end.Unix(),
		step.String(),
	)
	if cached, ok := pc.cache.Get(cacheKey); ok {
		IncrCacheHit()
		return cached.([]TimeSeries), nil
	}
	IncrCacheMiss()

	// Check circuit breaker.
	if !pc.breaker.allow() {
		return nil, fmt.Errorf("prometheus %w; server at %s may be unavailable", ErrCircuitOpen, pc.baseURL)
	}

	ctx, cancel := context.WithTimeout(ctx, rangeQueryTimeout)
	defer cancel()

	r := v1.Range{
		Start: start,
		End:   end,
		Step:  step,
	}

	result, warnings, _, err := pc.api.QueryRange(ctx, query, r)
	pc.record(ctx, err)
	if err != nil {
		return nil, fmt.Errorf("prometheus range query %q: %w", query, err)
	}

	// Log warnings if any (non-fatal).
	if len(warnings) > 0 {
		log.Warn().Strs("warnings", []string(warnings)).Str("query", query).Msg("Prometheus query returned warnings")
	}

	// Convert the raw result to our typed TimeSeries slices.
	series := matrixToTimeSeries(result)

	// Cache with a slightly longer TTL for range queries since the data
	// doesn't change as often.
	_ = pc.cache.SetWithTTL(cacheKey, series, rangeCacheTTL) // oversized keys are logged and skipped

	return series, nil
}

// GetClusterCPUUsage fetches the cluster-wide CPU utilization as a
// percentage (0-100).
//
// PromQL:
//
//	100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)
func (pc *PrometheusClient) GetClusterCPUUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	const query = `100 - (avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)`

	result, err := pc.QueryInstant(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("GetClusterCPUUsage: %w", err)
	}

	val, ok := scalarFromVector(result)
	if !ok || math.IsNaN(val) || math.IsInf(val, 0) {
		return nil, fmt.Errorf("GetClusterCPUUsage: %w", ErrNoClusterUsage)
	}

	return &ClusterResourceUsage{
		CPUUsagePercent: val,
		Timestamp:       time.Now(),
	}, nil
}

// GetClusterMemoryUsage reports the cluster-wide memory utilization as a
// percentage (0-100).
//
// PromQL:
//
//	(1 - sum(node_memory_MemAvailable_bytes) / sum(node_memory_MemTotal_bytes)) * 100
func (pc *PrometheusClient) GetClusterMemoryUsage(ctx context.Context) (*ClusterResourceUsage, error) {
	const query = `(1 - sum(node_memory_MemAvailable_bytes) / sum(node_memory_MemTotal_bytes)) * 100`

	result, err := pc.QueryInstant(ctx, query)
	if err != nil {
		return nil, fmt.Errorf("GetClusterMemoryUsage: %w", err)
	}

	val, ok := scalarFromVector(result)
	if !ok || math.IsNaN(val) || math.IsInf(val, 0) {
		return nil, fmt.Errorf("GetClusterMemoryUsage: %w", ErrNoClusterUsage)
	}

	return &ClusterResourceUsage{
		MemoryUsagePercent: val,
		Timestamp:          time.Now(),
	}, nil
}

// GetNodeResourceUsage returns per-node CPU, memory, and disk utilization.
func (pc *PrometheusClient) GetNodeResourceUsage(ctx context.Context) ([]NodeResourceUsage, error) {
	// We execute three instant queries in parallel to minimize latency.
	queries := map[string]string{
		"cpu": `100 - (avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100)`,
		"mem": `(1 - (node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)) * 100`,
		"disk": `(1 - (node_filesystem_avail_bytes{mountpoint="/",fstype!="tmpfs"} ` +
			`/ node_filesystem_size_bytes{mountpoint="/",fstype!="tmpfs"})) * 100`,
	}

	var mu sync.Mutex
	results := make(map[string]model.Value)

	g, gCtx := errgroup.WithContext(ctx)
	for key, q := range queries {
		g.Go(func() error {
			val, err := pc.QueryInstant(gCtx, q)
			if err != nil {
				return fmt.Errorf("GetNodeResourceUsage (%s): %w", key, err)
			}

			mu.Lock()
			results[key] = val
			mu.Unlock()
			return nil
		})
	}

	if err := g.Wait(); err != nil {
		return nil, err
	}

	// Build a map: instance -> NodeResourceUsage, merging the three
	// query results.
	nodeMap := make(map[string]*NodeResourceUsage)

	// Helper to extract instance labels from a vector result.
	populateFromVector := func(val model.Value, setter func(n *NodeResourceUsage, v float64)) {
		vec, ok := val.(model.Vector)
		if !ok {
			return
		}
		for _, sample := range vec {
			instance := string(sample.Metric["instance"])
			if instance == "" {
				// Fall back to the "node" label used by some exporters.
				instance = string(sample.Metric["node"])
			}
			if instance == "" {
				continue
			}
			if _, exists := nodeMap[instance]; !exists {
				nodeMap[instance] = &NodeResourceUsage{NodeName: instance}
			}
			setter(nodeMap[instance], float64(sample.Value))
		}
	}

	populateFromVector(results["cpu"], func(n *NodeResourceUsage, v float64) { n.CPUUsagePercent = v })
	populateFromVector(results["mem"], func(n *NodeResourceUsage, v float64) { n.MemoryUsagePercent = v })
	populateFromVector(results["disk"], func(n *NodeResourceUsage, v float64) { n.DiskUsagePercent = v })

	// Flatten the map to a slice.
	nodes := make([]NodeResourceUsage, 0, len(nodeMap))
	for _, n := range nodeMap {
		nodes = append(nodes, *n)
	}

	return nodes, nil
}

// runningRequests is the PromQL for the requests of resource ("cpu" or
// "memory") that a pod's usage is a share of, summed by labels (over all
// with none): its containers' and its native sidecars'. A native sidecar
// is an init container that keeps running (restart_policy="Always" on
// kube-state-metrics' kube_pod_init_container_info), and cAdvisor counts
// its usage with the containers', as metrics-server does
// (RunningRequests). An init container that ran to completion uses
// nothing now, so its request is left out. Where kube-state-metrics gives
// no restart_policy label, only the containers' requests count. scope adds
// the namespace and pod matchers.
func runningRequests(resource string, labels []string, scope func(*PromQLSelector) *PromQLSelector) string {
	if scope == nil {
		scope = func(s *PromQLSelector) *PromQLSelector { return s }
	}
	containers := scope(PromQL("kube_pod_container_resource_requests")).Where("resource", resource).Build()
	initContainers := scope(PromQL("kube_pod_init_container_resource_requests")).Where("resource", resource).Build()
	sidecars := scope(PromQL("kube_pod_init_container_info")).Where("restart_policy", "Always").Build()
	expr := fmt.Sprintf("%s or (%s * on (namespace, pod, container) group_left() max by (namespace, pod, container) (%s))", containers, initContainers, sidecars)
	if len(labels) == 0 {
		return Sum(expr)
	}
	return SumBy(labels, expr)
}

// RunningRequestsQuery is runningRequests across the cluster: each pod's
// requests of resource that its usage is a share of, its native sidecars'
// included, summed by labels (over all with none). The Metrics Explorer's
// presets set usage against it.
func RunningRequestsQuery(resource string, labels ...string) string {
	return runningRequests(resource, labels, nil)
}

// GetPodResourceUsage returns per-pod CPU and memory utilization for the
// given namespace.  Pass an empty namespace to query all namespaces.
//
// PromQL uses container_cpu_usage_seconds_total and
// container_memory_working_set_bytes from cAdvisor / kubelet.
func (pc *PrometheusClient) GetPodResourceUsage(ctx context.Context, namespace string) ([]PodResourceUsage, error) {
	// Sanitize the namespace before embedding it in PromQL.
	if err := SanitizePromQLLabelValue(namespace, "namespace"); err != nil {
		return nil, err
	}

	// Build PromQL queries using the type-safe builder.
	podLabels := []string{"namespace", "pod"}
	cpuSel := PromQL("container_cpu_usage_seconds_total").
		WhereIf("namespace", namespace).WhereNot("container", "").WhereNot("container", "POD")
	memSel := PromQL("container_memory_working_set_bytes").
		WhereIf("namespace", namespace).WhereNot("container", "").WhereNot("container", "POD")
	inNamespace := func(s *PromQLSelector) *PromQLSelector { return s.WhereIf("namespace", namespace) }

	// Usage is summed per container so the pods' totals come with each
	// container's share.
	containerLabels := []string{"namespace", "pod", "container"}
	cpuQuery := SumBy(containerLabels, cpuSel.Rate("5m"))
	memQuery := SumBy(containerLabels, memSel.Build())
	cpuReqQuery := runningRequests("cpu", podLabels, inNamespace)
	memReqQuery := runningRequests("memory", podLabels, inNamespace)

	// Execute all four queries in parallel.
	var mu sync.Mutex
	results := make(map[string]model.Value)

	g, gCtx := errgroup.WithContext(ctx)
	for _, item := range []struct {
		key   string
		query string
	}{
		{"cpu", cpuQuery},
		{"mem", memQuery},
		{"cpuReq", cpuReqQuery},
		{"memReq", memReqQuery},
	} {
		g.Go(func() error {
			val, err := pc.QueryInstant(gCtx, item.query)
			if err != nil {
				return fmt.Errorf("GetPodResourceUsage (%s): %w", item.key, err)
			}

			mu.Lock()
			results[item.key] = val
			mu.Unlock()
			return nil
		})
	}

	if err := g.Wait(); err != nil {
		return nil, err
	}

	// Build a lookup map for requests so we can compute percentages.
	reqLookup := func(val model.Value) map[string]float64 {
		m := make(map[string]float64)
		vec, ok := val.(model.Vector)
		if !ok {
			return m
		}
		for _, s := range vec {
			key := string(s.Metric["namespace"]) + "/" + string(s.Metric["pod"])
			m[key] = float64(s.Value)
		}
		return m
	}

	cpuRequests := reqLookup(results["cpuReq"])
	memRequests := reqLookup(results["memReq"])

	// Build per-pod results from the per-container CPU and memory vectors.
	podMap := make(map[string]*PodResourceUsage)
	containerOf := func(s *model.Sample) *ContainerUsage {
		ns, pod := string(s.Metric["namespace"]), string(s.Metric["pod"])
		key := ns + "/" + pod
		p, ok := podMap[key]
		if !ok {
			p = &PodResourceUsage{Namespace: ns, PodName: pod}
			podMap[key] = p
		}
		name := string(s.Metric["container"])
		for i := range p.Containers {
			if p.Containers[i].Name == name {
				return &p.Containers[i]
			}
		}
		p.Containers = append(p.Containers, ContainerUsage{Name: name})
		return &p.Containers[len(p.Containers)-1]
	}
	if cpuVec, ok := results["cpu"].(model.Vector); ok {
		for _, s := range cpuVec {
			containerOf(s).CPUCores = float64(s.Value)
		}
	}
	if memVec, ok := results["mem"].(model.Vector); ok {
		for _, s := range memVec {
			containerOf(s).MemoryBytes = float64(s.Value)
		}
	}

	pods := make([]PodResourceUsage, 0, len(podMap))
	for key, p := range podMap {
		for _, c := range p.Containers {
			p.CPUCores += c.CPUCores
			p.MemoryBytes += c.MemoryBytes
		}
		if req := cpuRequests[key]; req > 0 {
			p.CPUUsagePercent = (p.CPUCores / req) * 100
		}
		if req := memRequests[key]; req > 0 {
			p.MemoryUsagePercent = (p.MemoryBytes / req) * 100
		}
		pods = append(pods, *p)
	}

	return pods, nil
}

// GetSinglePodResourceUsage returns CPU and memory utilization for a single
// pod, querying Prometheus directly with a pod label filter instead of
// fetching all pods in the namespace. This is O(1) with respect to the
// number of pods in the namespace.
func (pc *PrometheusClient) GetSinglePodResourceUsage(ctx context.Context, namespace, podName string) (*PodResourceUsage, error) {
	// Sanitize inputs before embedding them in PromQL.
	if err := SanitizePromQLLabelValue(namespace, "namespace"); err != nil {
		return nil, err
	}
	if err := SanitizePromQLLabelValue(podName, "pod"); err != nil {
		return nil, err
	}

	// Build PromQL queries using the type-safe builder.
	cpuSel := PromQL("container_cpu_usage_seconds_total").
		Where("namespace", namespace).Where("pod", podName).
		WhereNot("container", "").WhereNot("container", "POD")
	memSel := PromQL("container_memory_working_set_bytes").
		Where("namespace", namespace).Where("pod", podName).
		WhereNot("container", "").WhereNot("container", "POD")
	ofPod := func(s *PromQLSelector) *PromQLSelector { return s.Where("namespace", namespace).Where("pod", podName) }

	cpuQuery := Sum(cpuSel.Rate("5m"))
	memQuery := Sum(memSel.Build())
	cpuReqQuery := runningRequests("cpu", nil, ofPod)
	memReqQuery := runningRequests("memory", nil, ofPod)

	// Execute all four queries in parallel.
	var mu sync.Mutex
	results := make(map[string]float64)

	g, gCtx := errgroup.WithContext(ctx)
	for _, item := range []struct {
		key   string
		query string
	}{
		{"cpu", cpuQuery},
		{"mem", memQuery},
		{"cpuReq", cpuReqQuery},
		{"memReq", memReqQuery},
	} {
		g.Go(func() error {
			val, err := pc.QueryInstant(gCtx, item.query)
			if err != nil {
				return fmt.Errorf("GetSinglePodResourceUsage (%s): %w", item.key, err)
			}

			mu.Lock()
			if vec, ok := val.(model.Vector); ok && len(vec) > 0 {
				results[item.key] = float64(vec[0].Value)
			}
			mu.Unlock()
			return nil
		})
	}

	if err := g.Wait(); err != nil {
		return nil, err
	}

	// If we got no CPU and no memory data, the pod has no metrics.
	if _, hasCPU := results["cpu"]; !hasCPU {
		if _, hasMem := results["mem"]; !hasMem {
			return nil, nil
		}
	}

	pod := &PodResourceUsage{
		Namespace:   namespace,
		PodName:     podName,
		CPUCores:    results["cpu"],
		MemoryBytes: results["mem"],
	}

	// Compute CPU percentage if we have the request value.
	if cpuReq := results["cpuReq"]; cpuReq > 0 {
		pod.CPUUsagePercent = (pod.CPUCores / cpuReq) * 100
	}
	// Compute memory percentage if we have the request value.
	if memReq := results["memReq"]; memReq > 0 {
		pod.MemoryUsagePercent = (pod.MemoryBytes / memReq) * 100
	}

	// Per-container figures are a bonus; the pod totals stand without them.
	if cs, err := pc.GetContainerResourceUsage(ctx, namespace, podName); err == nil {
		for _, c := range cs {
			pod.Containers = append(pod.Containers, ContainerUsage{Name: c.ContainerName, CPUCores: c.CPUCores, MemoryBytes: c.MemoryBytes})
		}
	}

	return pod, nil
}

// GetContainerResourceUsage returns per-container CPU and memory for a
// specific pod.
func (pc *PrometheusClient) GetContainerResourceUsage(ctx context.Context, namespace, pod string) ([]ContainerResourceUsage, error) {
	// Sanitize inputs before embedding them in PromQL.
	if err := SanitizePromQLLabelValue(namespace, "namespace"); err != nil {
		return nil, err
	}
	if err := SanitizePromQLLabelValue(pod, "pod"); err != nil {
		return nil, err
	}

	// Build PromQL queries using the type-safe builder.
	cpuSel := PromQL("container_cpu_usage_seconds_total").
		Where("namespace", namespace).Where("pod", pod).
		WhereNot("container", "").WhereNot("container", "POD")
	memSel := PromQL("container_memory_working_set_bytes").
		Where("namespace", namespace).Where("pod", pod).
		WhereNot("container", "").WhereNot("container", "POD")
	cpuLimSel := PromQL("kube_pod_container_resource_limits").
		Where("namespace", namespace).Where("pod", pod).Where("resource", "cpu")
	memLimSel := PromQL("kube_pod_container_resource_limits").
		Where("namespace", namespace).Where("pod", pod).Where("resource", "memory")

	cpuQuery := cpuSel.Rate("5m")
	memQuery := memSel.Build()
	cpuLimQuery := cpuLimSel.Build()
	memLimQuery := memLimSel.Build()

	var mu sync.Mutex
	results := make(map[string]model.Value)

	g, gCtx := errgroup.WithContext(ctx)
	for _, item := range []struct {
		key   string
		query string
	}{
		{"cpu", cpuQuery},
		{"mem", memQuery},
		{"cpuLim", cpuLimQuery},
		{"memLim", memLimQuery},
	} {
		g.Go(func() error {
			val, err := pc.QueryInstant(gCtx, item.query)
			if err != nil {
				return fmt.Errorf("GetContainerResourceUsage (%s): %w", item.key, err)
			}

			mu.Lock()
			results[item.key] = val
			mu.Unlock()
			return nil
		})
	}

	if err := g.Wait(); err != nil {
		return nil, err
	}

	// Build lookup maps for limits.
	limLookup := func(val model.Value) map[string]float64 {
		m := make(map[string]float64)
		vec, ok := val.(model.Vector)
		if !ok {
			return m
		}
		for _, s := range vec {
			m[string(s.Metric["container"])] = float64(s.Value)
		}
		return m
	}

	cpuLimits := limLookup(results["cpuLim"])
	memLimits := limLookup(results["memLim"])

	// Merge CPU and memory results per container.
	containerMap := make(map[string]*ContainerResourceUsage)

	if cpuVec, ok := results["cpu"].(model.Vector); ok {
		for _, s := range cpuVec {
			name := string(s.Metric["container"])
			c := &ContainerResourceUsage{
				ContainerName: name,
				CPUCores:      float64(s.Value),
			}
			if lim, ok := cpuLimits[name]; ok && lim > 0 {
				c.CPUUsagePercent = (float64(s.Value) / lim) * 100
			}
			containerMap[name] = c
		}
	}

	if memVec, ok := results["mem"].(model.Vector); ok {
		for _, s := range memVec {
			name := string(s.Metric["container"])
			if _, exists := containerMap[name]; !exists {
				containerMap[name] = &ContainerResourceUsage{ContainerName: name}
			}
			containerMap[name].MemoryBytes = float64(s.Value)

			if lim, ok := memLimits[name]; ok && lim > 0 {
				containerMap[name].MemoryUsagePercent = (float64(s.Value) / lim) * 100
			}
		}
	}

	containers := make([]ContainerResourceUsage, 0, len(containerMap))
	for _, c := range containerMap {
		containers = append(containers, *c)
	}

	return containers, nil
}

// GetNamespaceResourceQuotas looks up the resource quota usage vs limits for
// a given namespace.  It queries kube-state-metrics ResourceQuota metrics.
func (pc *PrometheusClient) GetNamespaceResourceQuotas(ctx context.Context, namespace string) (*NamespaceResourceQuota, error) {
	// Sanitize the namespace before embedding it in PromQL.
	if err := SanitizePromQLLabelValue(namespace, "namespace"); err != nil {
		return nil, err
	}

	// kube_resourcequota provides both "hard" (quota) and "used" values via
	// the "type" label.
	hardQuery := PromQL("kube_resourcequota").Where("namespace", namespace).Where("type", "hard").Build()
	usedQuery := PromQL("kube_resourcequota").Where("namespace", namespace).Where("type", "used").Build()

	var mu sync.Mutex
	results := make(map[string]model.Value)

	g, gCtx := errgroup.WithContext(ctx)
	g.Go(func() error {
		val, err := pc.QueryInstant(gCtx, hardQuery)
		if err != nil {
			return fmt.Errorf("GetNamespaceResourceQuotas (hard): %w", err)
		}
		mu.Lock()
		results["hard"] = val
		mu.Unlock()
		return nil
	})
	g.Go(func() error {
		val, err := pc.QueryInstant(gCtx, usedQuery)
		if err != nil {
			return fmt.Errorf("GetNamespaceResourceQuotas (used): %w", err)
		}
		mu.Lock()
		results["used"] = val
		mu.Unlock()
		return nil
	})

	if err := g.Wait(); err != nil {
		return nil, err
	}

	quota := &NamespaceResourceQuota{Namespace: namespace}

	// Helper to extract resource values from a vector.
	extract := func(val model.Value, setter func(resource string, v float64)) {
		vec, ok := val.(model.Vector)
		if !ok {
			return
		}
		for _, s := range vec {
			resource := string(s.Metric["resource"])
			setter(resource, float64(s.Value))
		}
	}

	// Populate quota (hard) values.
	extract(results["hard"], func(resource string, v float64) {
		switch resource {
		case "requests.cpu", "cpu":
			quota.CPURequestQuota = v
		case "requests.memory", "memory":
			quota.MemoryRequestQuota = v
		case "limits.cpu":
			quota.CPULimitQuota = v
		case "limits.memory":
			quota.MemoryLimitQuota = v
		}
	})

	// Populate used values.
	extract(results["used"], func(resource string, v float64) {
		switch resource {
		case "requests.cpu", "cpu":
			quota.CPURequestUsed = v
		case "requests.memory", "memory":
			quota.MemoryRequestUsed = v
		case "limits.cpu":
			quota.CPULimitUsed = v
		case "limits.memory":
			quota.MemoryLimitUsed = v
		}
	})

	return quota, nil
}

// scalarFromVector extracts a single scalar value from an instant query
// result.  If the result is a vector with one element, that element's value
// is returned.  The boolean indicates whether a value was found, allowing
// callers to distinguish "the metric is 0" from "no data returned".
func scalarFromVector(val model.Value) (float64, bool) {
	switch v := val.(type) {
	case model.Vector:
		if len(v) > 0 {
			return float64(v[0].Value), true
		}
	case *model.Scalar:
		return float64(v.Value), true
	}
	return 0, false
}

// matrixToTimeSeries converts a Prometheus matrix (range query result) into
// our well-typed []TimeSeries.
func matrixToTimeSeries(val model.Value) []TimeSeries {
	matrix, ok := val.(model.Matrix)
	if !ok {
		return nil
	}

	series := make([]TimeSeries, 0, len(matrix))
	for _, stream := range matrix {
		// Convert the metric label set to a plain map.
		labels := make(map[string]string, len(stream.Metric))
		for k, v := range stream.Metric {
			labels[string(k)] = string(v)
		}

		// Convert sample pairs to TimeSeriesPoint.
		points := make([]TimeSeriesPoint, 0, len(stream.Values))
		for _, sp := range stream.Values {
			points = append(points, TimeSeriesPoint{
				Timestamp: sp.Timestamp.Time(),
				Value:     float64(sp.Value),
			})
		}

		series = append(series, TimeSeries{
			Labels: labels,
			Points: points,
		})
	}

	return series
}
