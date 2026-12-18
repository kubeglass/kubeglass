// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Architecture Decision:
// Rather than scattering kubernetes client-go calls throughout the application, we
// centralize all cluster communication behind KubeManager. This gives us a single
// place for in-cluster vs out-of-cluster detection, a clean API for context
// switching (critical for multi-cluster management), and centralized connection
// health checking for the readiness probe.
package k8s

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	kgmetrics "github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Sentinel errors for common failure modes.

var (
	// ErrContextNotFound is returned when a kubeconfig context name does not
	// exist in the loaded kubeconfig file(s).
	ErrContextNotFound = errors.New("context not found in kubeconfig")

	// ErrInCluster is returned when an operation that requires a kubeconfig
	// file (e.g., context switching) is attempted while running in-cluster.
	ErrInCluster = errors.New("operation not supported in in-cluster mode")

	// ErrNoKubeconfig is returned when no kubeconfig file can be located or
	// parsed.
	ErrNoKubeconfig = errors.New("failed to load kubeconfig")
)

// Default configuration constants.

const (
	// defaultRESTTimeout is the timeout for individual Kubernetes API REST calls.
	defaultRESTTimeout = 30 * time.Second

	// defaultQPS and defaultBurst are the client rate limits used until
	// SetClientRateLimits is called.
	defaultQPS   = 100
	defaultBurst = 200
)

// Client-side rate limits for every cluster client, set once at startup from
// KUBEGLASS_KUBE_QPS and KUBEGLASS_KUBE_BURST.
var (
	clientQPS   atomic.Uint32 // math.Float32bits; 0 means unset
	clientBurst atomic.Int32
)

// SetClientRateLimits sets the QPS and burst used by clients created after
// the call. Values that are not positive keep the defaults.
func SetClientRateLimits(qps float64, burst int) {
	if qps > 0 {
		clientQPS.Store(math.Float32bits(float32(qps)))
	}
	if burst > 0 && burst <= math.MaxInt32 {
		clientBurst.Store(int32(burst))
	}
}

// KubeManager is the central Kubernetes client manager for KubeGlass.
//
// Thread-safety: All fields that may be mutated after construction (e.g., during
// a context switch) are guarded by mu. Read-only access to the clientset is safe
// for concurrent use per client-go's documentation. The cluster registry uses
// a double-checked locking pattern (RLock for reads, Lock only on cache miss)
// to minimize contention in the common case.
//
// Connection pool metrics (active clients, cache hits/misses, evictions)
// are exposed via Prometheus in internal/metrics/collector.go.
type KubeManager struct {
	// opened holds the contexts someone has used in this run (see
	// MarkOpened).
	opened sync.Map
	// onUse are called with a context's name each time it is used.
	onUse atomic.Pointer[[]func(string)]

	// mu protects mutable state during context switches.
	// We use sync.RWMutex so that reads (which are far more frequent) can proceed
	// concurrently, and only writes (context switches) require exclusive access.
	mu sync.RWMutex

	// clientset has typed bindings for Kubernetes core and extended APIs.
	// Example: clientset.CoreV1().Pods("default").List(...)
	clientset kubernetes.Interface

	// restConfig holds the REST transport configuration (host, TLS, auth tokens).
	restConfig *rest.Config

	// currentContext is the name of the kubeconfig context currently in use.
	// When running in-cluster, this is set to the sentinel value "in-cluster".
	currentContext string

	// inCluster indicates whether we detected an in-cluster environment.
	// When true, context switching is disabled (there's no kubeconfig to switch).
	inCluster bool

	// podNamespace is, in a cluster, the namespace KubeGlass runs in, which
	// its service account's credentials are for; "" when it can't tell. It
	// is set once, before the manager is shared.
	podNamespace string

	// streamClientset is a separate clientset for long-running streaming operations
	// (log streaming, watch). It uses the same config but with no timeout so that
	// streams aren't killed after defaultRESTTimeout.
	streamClientset kubernetes.Interface

	// dynamicClient gives unstructured access to any Kubernetes resource,
	// including CRDs. Lazily initialized on first use.
	dynamicClient dynamic.Interface

	// listCache serves lists and watches of built-in types from informers.
	listCache *ListCache

	// clusterRegistry maps context names to their cached ClusterClient instances.
	// This allows multiple clusters to be active simultaneously, enabling features
	// like terminal sessions that target a specific cluster without interfering
	// with the "current" context used by the main UI.
	clusterRegistry map[string]*ClusterClient

	// logger is a child logger with component="k8s" for structured log output.
	logger zerolog.Logger

	// circuitBreaker is the current context's health signal, which
	// subsystems consult before issuing Kubernetes API requests to it. The
	// health-check goroutine is the single writer; all other subsystems
	// are readers.
	circuitBreaker *CircuitBreaker

	// clientsID is the ID (Clients.ID) of clientset and restConfig, given
	// when first asked (currentClientsID) and anew when they change.
	clientsID atomic.Uint64

	// startNote is why KubeGlass didn't start on the kubeconfig's current
	// context (StartNote). Guarded by mu.
	startNote *StartNote

	// currentPrint is the entryPrint of the kubeconfig entry the current
	// context's clients were built from; "" in a cluster and for managers
	// made by hand. Guarded by mu.
	currentPrint string

	// kubeconfig is the kubeconfig as KubeGlass last read it, which
	// FollowKubeconfig compares the files with; nil in a cluster and for
	// managers made by hand. kubeconfigGen counts the times it was read
	// again; it changes under mu.
	kubeconfig    atomic.Pointer[kubeconfigView]
	kubeconfigGen atomic.Uint64
	follow        kubeconfigFollower

	// onRetired and onCurrentChanged are the OnRetired and
	// OnCurrentChanged hooks; retired remembers the clients retired lately
	// (WasRetired).
	onRetired        atomic.Pointer[[]func(RetiredClients)]
	onCurrentChanged atomic.Pointer[[]func()]
	retired          retiredMemo
}

// currentClientsID is the ID of the current context's clients.
func (km *KubeManager) currentClientsID() uint64 {
	if id := km.clientsID.Load(); id != 0 {
		return id
	}
	km.clientsID.CompareAndSwap(0, nextClientsID())
	return km.clientsID.Load()
}

// ClusterClient holds all Kubernetes client objects for a single cluster context.
// It is stored in the KubeManager's clusterRegistry so that connections can be
// reused across requests targeting the same cluster (e.g., terminal sessions).
// A client whose kubeconfig entry changed or left is dropped
// (FollowKubeconfig), so the registry holds at most one per context.
type ClusterClient struct {
	// Clientset returns typed access to Kubernetes core and extended APIs.
	Clientset kubernetes.Interface

	// id is the ID (Clients.ID) of the clients built from this one.
	id uint64

	// RESTConfig holds the REST transport configuration for this cluster,
	// credentials included. ClusterRegistryCopy returns copies without them.
	RESTConfig *rest.Config

	// DynamicClient returns unstructured access to any Kubernetes resource.
	DynamicClient dynamic.Interface

	// Context is the kubeconfig context name for this cluster.
	Context string

	// print is the entryPrint of the kubeconfig entry the client was built
	// from, which FollowKubeconfig compares with the file; "" for one made
	// by hand (tests).
	print string
}

// NewKubeManager detects the runtime environment and configures a KubeManager.
//
// Detection strategy (in priority order):
//  1. In-cluster: Checks for the KUBERNETES_SERVICE_HOST env var and the
//     mounted service account token at /var/run/secrets/kubernetes.io/serviceaccount.
//     This is the standard mechanism used by client-go's InClusterConfig().
//  2. Kubeconfig: Falls back to the standard kubeconfig file, respecting:
//     a. $KUBECONFIG environment variable (may be a colon-separated list).
//     b. ~/.kube/config (the conventional default location).
//
// The same binary works in both environments.
func NewKubeManager() (*KubeManager, error) {
	logger := log.With().Str("component", "k8s").Logger()

	km := &KubeManager{
		listCache:       NewListCache(),
		logger:          logger,
		clusterRegistry: make(map[string]*ClusterClient),
		circuitBreaker:  NewCircuitBreaker(),
	}

	// Attempt 1: In-cluster configuration.
	// This succeeds when the binary runs inside a Kubernetes pod with a service
	// account mounted. It reads the token and CA from well-known filesystem paths.
	var built *contextBuild
	restConfig, err := rest.InClusterConfig()
	if err == nil {
		logger.Info().Msg("Detected in-cluster environment - using service account credentials")
		km.inCluster = true
		km.podNamespace = inClusterNamespace(os.Getenv, serviceAccountNamespaceFile)
		logger.Info().Str("namespace", km.podNamespace).Msg("Running in this namespace")
		if built, err = newContextBuild(restConfig, "in-cluster"); err != nil {
			return nil, err
		}
		km.setCurrentLocked("in-cluster", built, "")
	} else {
		// Attempt 2: Kubeconfig file.
		logger.Info().Msg("Not running in-cluster - falling back to kubeconfig")

		// The default loading rules read KUBECONFIG, a list of files that
		// are merged (EKS, AKS and GKE users often have one per cluster),
		// or else ~/.kube/config. The files' stat is taken before they are
		// read, so a change during the read is seen (FollowKubeconfig).
		loadingRules := clientcmd.NewDefaultClientConfigLoadingRules()
		paths := slices.DeleteFunc(loadingRules.GetLoadingPrecedence(), func(p string) bool { return p == "" })
		stamps := statFiles(paths, time.Now())
		rawConfig, err := loadingRules.Load()
		if err != nil {
			return nil, fmt.Errorf("failed to load kubeconfig: %w", err)
		}

		// Start on the current context, or, when it is missing or can't be
		// used (a client certificate file that is gone, say), on the first
		// other context that can, by name, rather than refusing to start.
		// kubectl is not changed; StartNote says why.
		var using string
		var firstErr error
		for _, name := range startCandidates(rawConfig) {
			b, err := buildContext(clientcmd.NewNonInteractiveClientConfig(*rawConfig, name, &clientcmd.ConfigOverrides{}, loadingRules), name)
			if err == nil {
				built, using = b, name
				break
			}
			logger.Warn().Err(err).Str("context", name).Msg("Can't use this kubeconfig context")
			if firstErr == nil {
				firstErr = err
			}
		}
		if built == nil {
			if firstErr == nil {
				// No contexts: client-go's own error says so.
				_, firstErr = clientcmd.NewNonInteractiveClientConfig(*rawConfig, "", &clientcmd.ConfigOverrides{}, loadingRules).ClientConfig()
				firstErr = fmt.Errorf("failed to build REST config from kubeconfig: %w", firstErr)
			}
			return nil, firstErr
		}
		if using != rawConfig.CurrentContext {
			km.startNote = &StartNote{Context: rawConfig.CurrentContext, Problem: ContextProblem(rawConfig, rawConfig.CurrentContext), Started: using}
			logger.Warn().
				Str("current_context", rawConfig.CurrentContext).
				Str("problem", km.startNote.Problem).
				Str("using", using).
				Msg("The kubeconfig's current context can't be used; starting on another context")
		}

		// Record which context is active for UI display & logging.
		logger.Info().
			Str("context", using).
			Str("kubeconfig", kubeconfigDefaultPath()).
			Int("total_contexts", len(rawConfig.Contexts)).
			Msg("Loaded kubeconfig")

		// Only the context started on is printed: another's CA file may sit
		// on a mount that hangs. The follower compares the registry with the
		// prints it reads later, and uses these names alone.
		prints := make(map[string]string, len(rawConfig.Contexts))
		for name := range rawConfig.Contexts {
			prints[name] = ""
		}
		prints[using], _ = entryPrint(rawConfig, using)
		view := &kubeconfigView{paths: paths, stamps: stamps, prints: prints}
		km.setCurrentLocked(using, built, view.prints[using])
		km.kubeconfig.Store(view)
	}

	logger.Info().
		Str("context", km.currentContext).
		Bool("in_cluster", km.inCluster).
		Msg("KubeManager initialized successfully")

	// The context KubeGlass starts on counts as chosen by the user.
	km.MarkOpened(km.currentContext)
	return km, nil
}

// Clientset returns the typed client for the current context. It is safe
// for concurrent use.
func (km *KubeManager) Clientset() kubernetes.Interface {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.clientset
}

// StreamClientset returns a Kubernetes clientset configured for long-running
// streaming operations (no timeout). Use this for log streaming and watches.
func (km *KubeManager) StreamClientset() kubernetes.Interface {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.streamClientset
}

// RESTConfig returns the REST config for the current context, for exec,
// port-forward and other calls the typed clientset does not cover.
func (km *KubeManager) RESTConfig() *rest.Config {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.restConfig
}

// DynamicClient returns the dynamic client for the current context, used for
// CRDs and other types without Go structs.
func (km *KubeManager) DynamicClient() dynamic.Interface {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.dynamicClient
}

// CurrentContext returns the active kubeconfig context name, or "in-cluster"
// when running inside a cluster.
func (km *KubeManager) CurrentContext() string {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.currentContext
}

// ContextNamespace returns the namespace the given context's credentials
// are for: the one set on the kubeconfig context, or in a cluster the
// namespace KubeGlass runs in, whose service account it uses. Returns an
// empty string if the context or its namespace is not set.
func (km *KubeManager) ContextNamespace(contextName string) string {
	if contextName == "" {
		return ""
	}
	if km.IsInCluster() {
		if contextName == "in-cluster" {
			return km.podNamespace
		}
		return ""
	}
	rawConfig, err := loadRawKubeconfig()
	if err != nil {
		return ""
	}
	if ctx, ok := rawConfig.Contexts[contextName]; ok {
		return ctx.Namespace
	}
	return ""
}

// serviceAccountNamespaceFile is where Kubernetes puts the namespace of a
// pod's service account. A variable so tests can point it elsewhere.
var serviceAccountNamespaceFile = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"

// inClusterNamespace is the namespace KubeGlass runs in, in a cluster, as
// client-go's in-cluster config finds it: POD_NAMESPACE when it is set
// (a Deployment can set it from metadata.namespace), else the service
// account's namespace file. "" when neither names a valid namespace.
func inClusterNamespace(getenv func(string) string, file string) string {
	ns := strings.TrimSpace(getenv("POD_NAMESPACE"))
	if ns == "" {
		data, err := os.ReadFile(file) //nolint:gosec // a fixed path, or a test's
		if err != nil {
			return ""
		}
		ns = strings.TrimSpace(string(data))
	}
	if len(validation.IsDNS1123Label(ns)) > 0 {
		return ""
	}
	return ns
}

// IsInCluster indicates whether KubeGlass detected an in-cluster environment.
func (km *KubeManager) IsInCluster() bool {
	km.mu.RLock()
	defer km.mu.RUnlock()
	return km.inCluster
}

// CircuitBreaker returns the shared circuit breaker that tracks cluster
// API server reachability. Subsystems should check IsHealthy() before
// issuing requests and use WaitForRecovery() during outages.
func (km *KubeManager) CircuitBreaker() *CircuitBreaker {
	return km.circuitBreaker
}

// CircuitBreakerFor returns the circuit breaker of the cluster contextName
// names ("" for the current one), or nil. The health check that feeds the
// breaker probes the current context only (Clientset), so other clusters
// have none: their watches and log streams back off on their own, and an
// outage of the cluster KubeGlass started on doesn't pause them.
func (km *KubeManager) CircuitBreakerFor(contextName string) *CircuitBreaker {
	if contextName == "" || contextName == km.CurrentContext() {
		return km.circuitBreaker
	}
	return nil
}

// ListContexts returns all contexts defined in the kubeconfig file.
//
// This is used by the UI to populate the cluster switcher dropdown. Each context
// typically corresponds to a cluster + user + namespace tuple.
//
// Returns an error if running in-cluster (no kubeconfig to read) or if the
// kubeconfig cannot be parsed.
func (km *KubeManager) ListContexts() ([]ContextInfo, error) {
	// The lock only for what the list needs of the manager: the files are
	// read without it, and one on a hung mount (a CA file ContextProblem
	// reads) must not hold up a writer, and every request behind it.
	km.mu.RLock()
	inCluster, current := km.inCluster, km.currentContext
	host := ""
	if km.restConfig != nil {
		host = km.restConfig.Host
	}
	km.mu.RUnlock()

	// Context listing is only meaningful when using a kubeconfig file.
	if inCluster {
		return []ContextInfo{
			{
				Name:         "in-cluster",
				Cluster:      "in-cluster",
				Namespace:    "",
				IsCurrent:    true,
				AuthInfoType: "service-account",
				ServerURL:    host,
			},
		}, nil
	}

	// Load the raw kubeconfig to enumerate contexts.
	// loadRawKubeconfig now uses NewDefaultClientConfigLoadingRules which
	// handles KUBECONFIG merging automatically.
	rawConfig, err := loadRawKubeconfig()
	if err != nil {
		return nil, fmt.Errorf("failed to load kubeconfig for context listing: %w", err)
	}

	contexts := make([]ContextInfo, 0, len(rawConfig.Contexts))
	for name, ctx := range rawConfig.Contexts {
		// Detect auth type from the AuthInfo referenced by this context.
		authType := "unknown"
		interactive := false
		if authInfo, ok := rawConfig.AuthInfos[ctx.AuthInfo]; ok {
			authType = detectAuthInfoType(authInfo)
			interactive = hasInteractiveAuth(authInfo)
		}

		// Get the server URL from the cluster referenced by this context.
		serverURL := ""
		if cluster, ok := rawConfig.Clusters[ctx.Cluster]; ok {
			serverURL = cluster.Server
		}

		info := ContextInfo{
			Name:              name,
			Cluster:           ctx.Cluster,
			Namespace:         ctx.Namespace,
			IsCurrent:         name == current,
			KubeconfigCurrent: name == rawConfig.CurrentContext,
			DisplayName:       KubeconfigDisplayName(ctx),
			AuthInfoType:      authType,
			InteractiveAuth:   interactive,
			ServerURL:         serverURL,
		}
		// KubeGlass started elsewhere when the kubeconfig's current context
		// can't be used; it says why, as the file is now.
		if info.KubeconfigCurrent && !info.IsCurrent {
			info.Problem = ContextProblem(rawConfig, name)
		}
		contexts = append(contexts, info)
	}

	km.logger.Debug().Int("count", len(contexts)).Msg("Listed kubeconfig contexts")
	return contexts, nil
}

// SwitchContext changes the active Kubernetes context to the specified name.
//
// This is the core of multi-cluster support: the UI calls this when the user
// selects a different cluster from the dropdown. It validates the context exists
// in the kubeconfig, builds a new REST config for it, creates fresh clientset
// and dynamic client instances, and atomically swaps them in.
//
// Returns an error if running in-cluster (context switching is meaningless in-pod)
// or if the context name is not found in the kubeconfig.
func (km *KubeManager) SwitchContext(contextName string) error {
	// Exclusive lock - we're replacing the clientset and config.
	km.mu.Lock()
	defer km.mu.Unlock()

	// Guard: context switching is not supported in-cluster.
	if km.inCluster {
		return fmt.Errorf("%w: cannot switch context", ErrInCluster)
	}

	km.logger.Info().Str("target_context", contextName).Msg("Switching Kubernetes context")

	// Load the kubeconfig and build a client config for the target context.
	// Use merged kubeconfig loading rules so contexts from multiple files work.
	loadingRules := clientcmd.NewDefaultClientConfigLoadingRules()
	configOverrides := &clientcmd.ConfigOverrides{
		CurrentContext: contextName, // Override the current context.
	}
	kubeConfig := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		loadingRules,
		configOverrides,
	)

	// Verify the context exists by resolving the raw config.
	rawConfig, err := kubeConfig.RawConfig()
	if err != nil {
		return fmt.Errorf("failed to load kubeconfig: %w", err)
	}
	if _, exists := rawConfig.Contexts[contextName]; !exists {
		return fmt.Errorf("%w: %q", ErrContextNotFound, contextName)
	}

	built, err := buildContext(kubeConfig, contextName)
	if err != nil {
		return err
	}

	// Atomic swap of all context-dependent state, under the lock already
	// held. The new clients are cached in the cluster registry, so
	// lookups (terminal sessions, say) reuse them; the registry's own for
	// the context, built from another entry, are retired, without the
	// request waiting for that.
	print, _ := entryPrint(&rawConfig, contextName)
	if replaced := km.setCurrentLocked(contextName, built, print); replaced != nil {
		util.SafeGoNamed("retire-replaced-clients", func() { km.retire(RetiredClients{ID: replaced.id, Context: contextName}) })
	}

	km.logger.Info().Str("context", contextName).Msg("Context switch completed successfully")
	return nil
}

// GetClusterClient returns the cached ClusterClient for the given context name,
// using a read-first, write-on-miss double-checked locking pattern to minimize
// lock contention for the common case (cache hit).
//
// Locking strategy:
//  1. Acquire RLock and check the registry - if found, return immediately.
//  2. If not found, RUnlock, acquire exclusive Lock, and double-check.
//  3. If still absent, release Lock, build the client without holding any lock,
//     then Lock again and store (with a final race check).
func (km *KubeManager) GetClusterClient(contextName string) (*ClusterClient, error) {
	// Fast path (read-only): acquire RLock and check if the client already exists.
	// No write lock is taken on cache hit, reducing contention when many goroutines
	// concurrently access the same cluster client.
	km.mu.RLock()
	if cc, ok := km.clusterRegistry[contextName]; ok {
		km.mu.RUnlock()
		kgmetrics.ClusterRegistryHitsTotal.Inc()
		km.logger.Debug().
			Str("context", contextName).
			Msg("Returning cached cluster client from registry")
		return cc, nil
	}
	km.mu.RUnlock()

	// Slow path: client not in cache. Acquire exclusive lock and double-check
	// to avoid a TOCTOU race where another goroutine may have created the
	// client between our RUnlock and Lock.
	km.mu.Lock()
	if cc, ok := km.clusterRegistry[contextName]; ok {
		km.mu.Unlock()
		km.logger.Debug().
			Str("context", contextName).
			Msg("Returning cached cluster client from registry (won race)")
		return cc, nil
	}
	km.mu.Unlock()

	km.logger.Info().
		Str("context", contextName).
		Msg("Building new cluster client for registry")

	for attempt := 0; ; attempt++ {
		// Read the kubeconfig again if it changes while the client is built
		// (applyKubeconfig): this one may be from the file as it was, which
		// nothing would compare with the file again.
		gen := km.kubeconfigGen.Load()
		cc, err := buildClusterClient(contextName)
		if err != nil {
			return nil, err
		}

		// Store under exclusive lock, but check first - another goroutine may
		// have built and stored a client for the same context while we were
		// constructing ours (the mutex was not held during client creation).
		km.mu.Lock()
		if existing, ok := km.clusterRegistry[contextName]; ok {
			// Another goroutine won the race. Use its client to avoid leaking
			// the one we just built.
			km.mu.Unlock()
			km.logger.Debug().
				Str("context", contextName).
				Msg("Returning cached cluster client from registry (lost build race)")
			_ = closeClusterClientTransport(cc) // discarding the duplicate client; nothing to report
			return existing, nil
		}
		if km.kubeconfigGen.Load() != gen && attempt == 0 {
			km.mu.Unlock()
			_ = closeClusterClientTransport(cc) // built from the file as it was; nothing to report
			continue
		}
		km.clusterRegistry[contextName] = cc
		registrySize := len(km.clusterRegistry)
		km.mu.Unlock()

		kgmetrics.ClusterRegistryMissesTotal.Inc()
		kgmetrics.ClusterRegistrySize.Set(float64(registrySize))

		km.logger.Info().
			Str("context", contextName).
			Msg("Cluster client built and cached in registry")
		return cc, nil
	}
}

// buildClusterClient builds the clients of contextName from the kubeconfig
// as it is now, for the cluster registry.
func buildClusterClient(contextName string) (*ClusterClient, error) {
	loadingRules := clientcmd.NewDefaultClientConfigLoadingRules()
	configOverrides := &clientcmd.ConfigOverrides{
		CurrentContext: contextName,
	}
	kubeConfig := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		loadingRules,
		configOverrides,
	)

	// Verify the context exists.
	rawConfig, err := kubeConfig.RawConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to load kubeconfig for context %q: %w", contextName, err)
	}
	if _, exists := rawConfig.Contexts[contextName]; !exists {
		return nil, fmt.Errorf("%w: %q", ErrContextNotFound, contextName)
	}
	built, err := buildContext(kubeConfig, contextName)
	if err != nil {
		return nil, err
	}
	print, _ := entryPrint(&rawConfig, contextName)

	// The registry keeps the config with its credentials: the session's log
	// streams, shells, port forwards and per-user clients for this cluster
	// are built from it, and without them the API server answers 401. The
	// clientsets' transports hold the same credentials anyway.
	// ClusterRegistryCopy hands out copies without them.
	return &ClusterClient{
		Clientset:     built.clientset,
		RESTConfig:    rest.CopyConfig(built.config),
		DynamicClient: built.dynamic,
		Context:       contextName,
		id:            nextClientsID(),
		print:         print,
	}, nil
}

// RESTConfigForContext returns a REST config for a specific kubeconfig context.
// This creates a new config from the kubeconfig (not from the cluster registry)
// so it includes all credentials.
func (km *KubeManager) RESTConfigForContext(contextName string) (*rest.Config, error) {
	km.mu.RLock()
	defer km.mu.RUnlock()

	if km.inCluster {
		if contextName == "in-cluster" {
			return rest.CopyConfig(km.restConfig), nil
		}
		return nil, fmt.Errorf("%w: %q", ErrContextNotFound, contextName)
	}

	loadingRules := clientcmd.NewDefaultClientConfigLoadingRules()
	configOverrides := &clientcmd.ConfigOverrides{
		CurrentContext: contextName,
	}
	kubeConfig := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		loadingRules,
		configOverrides,
	)

	rawConfig, err := kubeConfig.RawConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to load kubeconfig: %w", err)
	}
	if _, exists := rawConfig.Contexts[contextName]; !exists {
		return nil, fmt.Errorf("%w: %q", ErrContextNotFound, contextName)
	}

	restConfig, err := kubeConfig.ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to build REST config for context %q: %w", contextName, err)
	}
	detachExecPlugin(restConfig)
	return restConfig, nil
}

// RemoveContext removes a kubeconfig context and its associated cluster/user
// entries from the kubeconfig file. Returns an error if the context does not
// exist. Cannot remove the currently active context (caller must switch first).
func (km *KubeManager) RemoveContext(contextName string) error {
	cc, err := km.removeContext(contextName)
	if err != nil {
		return err
	}
	// Its WebSockets close, as for a context removed with kubectl, also
	// those kept on clients the registry no longer holds; the request
	// doesn't wait for that.
	r := RetiredClients{Context: contextName, Removed: true}
	if cc != nil {
		r.ID = cc.id
	}
	util.SafeGoNamed("retire-removed-context", func() { km.retire(r) })
	km.logger.Info().
		Str("context", contextName).
		Msg("Removed kubeconfig context")
	return nil
}

// removeContext is RemoveContext but for telling the OnRetired hooks: it
// returns the context's cluster client, if it had one.
func (km *KubeManager) removeContext(contextName string) (*ClusterClient, error) {
	km.mu.Lock()
	defer km.mu.Unlock()

	if km.inCluster {
		return nil, fmt.Errorf("%w: cannot remove context in in-cluster mode", ErrInCluster)
	}

	err := UpdateKubeconfig(func(cfg *api.Config) error {
		ctxDef, exists := cfg.Contexts[contextName]
		if !exists {
			return fmt.Errorf("%w: %q", ErrContextNotFound, contextName)
		}
		delete(cfg.Contexts, contextName)

		// Drop the cluster and user entries unless another context uses them.
		clusterUsed, userUsed := false, false
		for _, c := range cfg.Contexts {
			clusterUsed = clusterUsed || c.Cluster == ctxDef.Cluster
			userUsed = userUsed || c.AuthInfo == ctxDef.AuthInfo
		}
		if !clusterUsed && ctxDef.Cluster != "" {
			delete(cfg.Clusters, ctxDef.Cluster)
		}
		if !userUsed && ctxDef.AuthInfo != "" {
			delete(cfg.AuthInfos, ctxDef.AuthInfo)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	// Remove from the cluster registry if cached.
	cc := km.clusterRegistry[contextName]
	delete(km.clusterRegistry, contextName)
	return cc, nil
}

// ClusterRegistryCopy returns a deep copy of the cluster registry map.
// This is safe for the caller to iterate and mutate without holding
// KubeManager's lock or affecting the internal registry state.
func (km *KubeManager) ClusterRegistryCopy() map[string]*ClusterClient {
	km.mu.RLock()
	defer km.mu.RUnlock()

	result := make(map[string]*ClusterClient, len(km.clusterRegistry))
	for k, v := range km.clusterRegistry {
		cc := *v // copy the struct
		// Deep-copy the REST config and scrub sensitive fields so that
		// callers never have access to credentials from the registry.
		if v.RESTConfig != nil {
			sanitized := rest.CopyConfig(v.RESTConfig)
			sanitized.BearerToken = ""
			sanitized.BearerTokenFile = ""
			sanitized.Password = ""
			sanitized.KeyFile = ""
			sanitized.KeyData = nil
			sanitized.CertData = nil
			cc.RESTConfig = sanitized
		}
		result[k] = &cc
	}
	return result
}

// ContextInfo represents a single kubeconfig context for the UI.
type ContextInfo struct {
	// Name is the context name as defined in the kubeconfig.
	Name string `json:"name"`

	Cluster string `json:"cluster"`

	// Namespace is the default namespace for this context (may be empty).
	Namespace string `json:"namespace,omitempty"`

	// IsCurrent indicates whether this is the currently active context.
	IsCurrent bool `json:"is_current"`

	// KubeconfigCurrent is set for the kubeconfig's current-context, the
	// one kubectl uses.
	KubeconfigCurrent bool `json:"kubeconfigCurrent,omitempty"`

	// Problem says why KubeGlass can't build clients for the kubeconfig's
	// current context, when it started on another one (ContextProblem).
	Problem string `json:"problem,omitempty"`

	// DisplayName is the name the kubeconfig gives the context through
	// Headlamp's headlamp_info extension (customName), or "".
	DisplayName string `json:"displayName,omitempty"`

	// AuthInfoType describes the authentication mechanism (token, certificate, oidc, exec, gcp, aws, azure).
	AuthInfoType string `json:"authInfoType,omitempty"`

	// InteractiveAuth is true when the context's credential plugin may start
	// a login (kubelogin, for example), so it is not checked in the
	// background until someone opens it.
	InteractiveAuth bool `json:"interactiveAuth,omitempty"`

	// ServerURL is the Kubernetes API server URL for this context.
	ServerURL string `json:"serverUrl,omitempty"`

	// IsReachable indicates if a lightweight probe succeeded (populated asynchronously).
	IsReachable *bool `json:"isReachable,omitempty"`

	// Region is the detected cloud region for this context (may be empty).
	Region string `json:"region,omitempty"`
}

// CheckHealth performs a lightweight health check against the Kubernetes API server.
//
// We hit the /healthz endpoint on the API server, which is the standard
// Kubernetes health check endpoint. This is used by our own /readyz endpoint
// to determine whether we can serve traffic (if the API server is unreachable,
// we shouldn't be in the load balancer rotation).
//
// Returns nil if healthy, an error otherwise.
func (km *KubeManager) CheckHealth(ctx context.Context) error {
	return km.probeHealth(ctx)
}

// probeHealth is CheckHealth without looking at the kubeconfig first.
func (km *KubeManager) probeHealth(ctx context.Context) error {
	km.mu.RLock()
	cs := km.clientset
	km.mu.RUnlock()

	// Use the /healthz endpoint via the discovery client. The Body will contain
	// "ok" on success. We discard the body and only check for errors.
	body, err := cs.Discovery().RESTClient().
		Get().
		AbsPath("/healthz").
		DoRaw(ctx)
	if err != nil {
		km.logger.Warn().Err(err).Msg("Kubernetes API server health check failed")
		return fmt.Errorf("API server health check failed: %w", err)
	}

	// The API server returns "ok" as plain text when healthy.
	if string(body) != "ok" {
		km.logger.Warn().Str("body", string(body)).Msg("Unexpected health check response")
		return fmt.Errorf("API server returned unexpected health response: %s", string(body))
	}

	km.logger.Trace().Msg("Kubernetes API server health check passed")
	return nil
}

// closeClusterClientTransport attempts to close the underlying HTTP transport
// of a ClusterClient's clientset. This releases idle TCP/TLS connections held
// by evicted cluster clients. Because kubernetes.Interface does not expose a
// Close method, we reach into the discovery REST client's HTTP transport.
//
// Returns nil if the transport was closed successfully or if the transport
// does not support closing (no-op). Returns an error only on actual close failures.
func closeClusterClientTransport(cc *ClusterClient) error {
	if cc == nil || cc.Clientset == nil {
		return nil
	}
	// The discovery REST client exposes the underlying HTTP client, whose
	// transport may implement CloseIdleConnections (standard *http.Transport does).
	type idleCloser interface {
		CloseIdleConnections()
	}
	type httpClientProvider interface {
		GetHTTPClient() interface{}
	}
	// Attempt to close idle connections via the REST client's underlying transport.
	// kubernetes.Interface's Discovery().RESTClient() returns rest.Interface which
	// does not expose GetHTTPClient directly. Fall back to a type assertion.
	restClient := cc.Clientset.Discovery().RESTClient()
	if provider, ok := restClient.(httpClientProvider); ok {
		if httpClient := provider.GetHTTPClient(); httpClient != nil {
			type transportProvider interface {
				Transport() interface{}
			}
			// Check the returned HTTP client for an idleCloser-compatible transport.
			if tp, ok := httpClient.(transportProvider); ok {
				if closer, ok := tp.Transport().(idleCloser); ok {
					closer.CloseIdleConnections()
				}
			}
		}
	}
	return nil
}

// ListCache returns the informer cache for lists and watches. It may be nil
// (a zero KubeManager in tests); its methods then report a miss.
func (km *KubeManager) ListCache() *ListCache { return km.listCache }

// configuredQPS returns the client QPS set by SetClientRateLimits, or defaultQPS.
func configuredQPS() float32 {
	if bits := clientQPS.Load(); bits != 0 {
		return math.Float32frombits(bits)
	}
	return defaultQPS
}

// configuredBurst returns the client burst set by SetClientRateLimits, or defaultBurst.
func configuredBurst() int {
	if burst := clientBurst.Load(); burst > 0 {
		return int(burst)
	}
	return defaultBurst
}

// kubeconfigDefaultPath returns the default kubeconfig file path.
// It respects the $KUBECONFIG environment variable; if unset, falls back to
// the conventional ~/.kube/config location.
func kubeconfigDefaultPath() string {
	if env := os.Getenv("KUBECONFIG"); env != "" {
		// KUBECONFIG can be a colon-separated (or semicolon on Windows) list
		// of paths. client-go's loading rules handle merging automatically,
		// so we return the raw value and let the loading rules split it.
		return env
	}
	home, err := os.UserHomeDir()
	if err != nil {
		// Log a warning - falling back to a best-effort path that may not
		// exist for non-root users.
		fallback := "/root/.kube/config"
		switch runtime.GOOS {
		case "windows":
			fallback = `C:\Users\Default\.kube\config`
		case "darwin":
			fallback = "/var/root/.kube/config"
		}
		log.Warn().
			Err(err).
			Str("fallback", fallback).
			Msg("Failed to determine user home directory for kubeconfig - using fallback path")
		return fallback
	}
	return filepath.Join(home, ".kube", "config")
}

// loadRawKubeconfig loads and returns the raw kubeconfig API object.
// Used internally for context enumeration and context switching.
// Supports merged kubeconfigs from colon-separated KUBECONFIG paths.
func loadRawKubeconfig() (*api.Config, error) {
	loadingRules := clientcmd.NewDefaultClientConfigLoadingRules()
	// NewDefaultClientConfigLoadingRules automatically handles:
	// - KUBECONFIG env var (colon/semicolon-separated list of paths)
	// - Default ~/.kube/config fallback
	// - Merging multiple kubeconfig files
	configOverrides := &clientcmd.ConfigOverrides{}
	kubeConfig := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		loadingRules,
		configOverrides,
	)
	rawConfig, err := kubeConfig.RawConfig()
	if err != nil {
		return nil, fmt.Errorf("failed to load raw kubeconfig: %w", err)
	}
	return &rawConfig, nil
}

// detectAuthInfoType inspects a kubeconfig AuthInfo to determine the auth mechanism.
// This helps UIs show what kind of credential each context uses.
func detectAuthInfoType(authInfo *api.AuthInfo) string {
	if authInfo == nil {
		return "unknown"
	}
	// Check exec-based auth (used by EKS aws-iam-authenticator, GKE gke-gcloud-auth-plugin, AKS kubelogin)
	if authInfo.Exec != nil {
		cmd := authInfo.Exec.Command
		switch {
		case util.ContainsIgnoreCase(cmd, "aws") || util.ContainsIgnoreCase(cmd, "eks"):
			return "aws-exec"
		case util.ContainsIgnoreCase(cmd, "gke-gcloud-auth-plugin") || util.ContainsIgnoreCase(cmd, "gcloud"):
			return "gcp-exec"
		case util.ContainsIgnoreCase(cmd, "kubelogin") || util.ContainsIgnoreCase(cmd, "azure"):
			return "azure-exec"
		case util.ContainsIgnoreCase(cmd, "oc"):
			return "openshift-exec"
		default:
			return "exec"
		}
	}
	// Check auth provider (legacy, used by older GKE/OIDC configs)
	if authInfo.AuthProvider != nil {
		switch authInfo.AuthProvider.Name {
		case "gcp":
			return "gcp-auth-provider"
		case "azure":
			return "azure-auth-provider"
		case "oidc":
			return "oidc"
		default:
			return "auth-provider-" + authInfo.AuthProvider.Name
		}
	}
	if authInfo.Token != "" || authInfo.TokenFile != "" {
		return "token"
	}
	if authInfo.ClientCertificate != "" || len(authInfo.ClientCertificateData) > 0 {
		return "certificate"
	}
	if authInfo.Username != "" {
		return "basic-auth"
	}
	return "unknown"
}
