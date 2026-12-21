// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog/log"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/alert"
	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/auth"
	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/drift"
	"github.com/kubeglass/kubeglass/internal/extensions"
	"github.com/kubeglass/kubeglass/internal/frontend"
	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/login"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/nodeshell"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/telemetry"
	"github.com/kubeglass/kubeglass/internal/updates"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
	"github.com/kubeglass/kubeglass/internal/ws"
)

// Server timeout and limit constants.
//
// Extracted from inline literals so they are documented, grep-able, and
// modifiable in one place. Each constant includes a rationale comment.
const (
	// serverReadTimeout is the maximum duration for reading the entire request
	// (headers + body). Generous for REST API requests but protects against
	// slow clients holding connections open.
	serverReadTimeout = 15 * time.Second

	// serverReadHeaderTimeout limits header-reading time specifically.
	// This is the primary defense against slowloris attacks.
	serverReadHeaderTimeout = 5 * time.Second

	// serverIdleTimeout is the keep-alive idle timeout between requests.
	// 120 s aligns with typical load-balancer idle timeouts (AWS ALB, GCP LB).
	serverIdleTimeout = 120 * time.Second

	// serverMaxHeaderBytes limits the maximum size of request headers to 1 MB.
	// This prevents attacks that send extremely large headers.
	serverMaxHeaderBytes = 1 << 20 // 1 MB

	// apiRequestTimeout is the deadline of a request under /api/ whose
	// route has none of its own in api.RouteTimeouts, applied with
	// http.TimeoutHandler (withAPITimeouts). WebSockets under /ws/ don't go
	// through it.
	apiRequestTimeout = 30 * time.Second

	// sessionCleanupInterval controls how often expired session contexts
	// are reaped from the session registry.
	sessionCleanupInterval = 5 * time.Minute

	// defaultSessionMaxAge is the fallback idle duration for session contexts
	// when KUBEGLASS_SESSION_MAX_AGE is not set. 4 hours balances usability
	// with security (limits window for session hijacking).
	defaultSessionMaxAge = 4 * time.Hour

	// providerDetectTimeout is the maximum time allowed for the initial
	// async Kubernetes provider detection (EKS, GKE, AKS, etc.).
	providerDetectTimeout = 30 * time.Second

	// promHealthClientTimeout is the HTTP client timeout for Prometheus
	// health-check requests made during readiness probes.
	promHealthClientTimeout = 5 * time.Second

	// promHealthIdleTimeout is the idle connection timeout for the dedicated
	// Prometheus health-check HTTP client.
	promHealthIdleTimeout = 30 * time.Second

	// promHealthMaxIdleConns is the maximum number of idle connections
	// maintained by the Prometheus health-check HTTP client.
	promHealthMaxIdleConns = 2

	// prometheusRetryInterval is how often KubeGlass looks for a Prometheus
	// again while it has none.
	prometheusRetryInterval = 5 * time.Minute

	// readyzK8sTimeout is how long the readiness probe waits for the
	// Kubernetes API server: well inside the chart's probe timeout
	// (timeoutSeconds: 3), so the kubelet gets the 503 that says why
	// rather than giving up on the probe.
	readyzK8sTimeout = 2 * time.Second

	// promCheckInterval is how often the configured Prometheus is checked
	// for /readyz to report, and promCheckTimeout how long each check
	// waits for it.
	promCheckInterval = 30 * time.Second
	promCheckTimeout  = 3 * time.Second

	// shutdownFallbackTimeout is used when the caller-provided shutdown
	// context has no deadline. Ensures shutdown always has a bounded duration.
	shutdownFallbackTimeout = 15 * time.Second

	// wsDrainMinBudget is the minimum time allocated for draining WebSocket
	// connections during shutdown, even when the overall deadline is tight.
	wsDrainMinBudget = time.Second

	// helmStopReserve is how long before the shutdown deadline Helm
	// operations still running are stopped, for Helm to mark their
	// releases failed; shutdownStoreReserve is what is left for closing
	// the store.
	helmStopReserve      = 5 * time.Second
	shutdownStoreReserve = time.Second
)

// newPromHealthClient returns a dedicated HTTP client for Prometheus health
// checks with conservative timeouts. Using a dedicated client (instead of
// http.DefaultClient) ensures timeouts are enforced even if the context
// deadline is accidentally omitted.
func newPromHealthClient() *http.Client {
	return &http.Client{
		Timeout: promHealthClientTimeout,
		Transport: &http.Transport{
			MaxIdleConns:       promHealthMaxIdleConns,
			IdleConnTimeout:    promHealthIdleTimeout,
			DisableCompression: true,
		},
	}
}

// Server is the main HTTP server for KubeGlass.
type Server struct {
	// mux holds every route. router is mux wrapped in the global middleware;
	// it is what the HTTP server runs.
	mux    *http.ServeMux
	router http.Handler
	// apiMux holds the /api/v1 routes (mounted on mux behind the API
	// middleware).
	apiMux *http.ServeMux

	// globalMiddleware wraps every request, in order.
	globalMiddleware []func(http.Handler) http.Handler

	// httpServer is the underlying net/http server. We keep a reference so
	// we can call Shutdown() for graceful termination.
	httpServer *http.Server

	// config holds the application configuration (port, TLS settings, etc.).
	config *config.AppConfig

	// kubeManager handles Kubernetes API access.
	kubeManager *k8s.KubeManager

	// localShellOff and localShellWhy say why --local-shell didn't turn
	// the shell on this computer on (localShellAllowed): a code for the
	// UI and the words for the terminal.
	localShellOff, localShellWhy string

	// discovery caches API resource information.
	discovery *k8s.ResourceDiscovery

	// store is the embedded persistence layer (bbolt) for drift results,
	// drift policies and the change log.
	// May be nil in tests or when persistence is not configured.
	store *store.Store

	// wsHub is the WebSocket hub that manages active connections.
	wsHub *ws.Hub

	// wsHandlers holds the real WebSocket endpoint handlers.
	wsHandlers *ws.Handlers

	// nodeShells deletes the node shell pods nobody uses; the API starts
	// them and the terminal handler says when their terminals open and close.
	nodeShells *nodeshell.Tracker

	// apiHandler holds the REST API handler so its subsystems (search engine,
	// alert manager, port forwards) can be cleanly shut down.
	apiHandler *api.Handler

	// helm runs Helm installs, upgrades, rollbacks and uninstalls in the
	// background (api.HelmHandler); shutdown waits for them.
	helm helmWaiter

	// draining is set when shutdown begins; /readyz fails from then on.
	draining atomic.Bool

	// shutdownDelay is how long shutdown keeps serving, with /readyz
	// failing, before it stops taking requests (WithShutdownDelay).
	shutdownDelay time.Duration

	// tlsReloadInterval is how often, with TLS on, the certificate and key
	// files are looked at for a new pair (certReloader).
	tlsReloadInterval time.Duration

	// endRequests ends the contexts of the requests served, when shutdown
	// stops taking them (Serve sets it).
	requestsMu  sync.Mutex
	endRequests context.CancelFunc

	// onStopServing are called when shutdown stops taking requests
	// (WithOnStopServing).
	onStopServing []func()

	// sessionRegistry isolates cluster contexts per session.
	// Created during RegisterRoutes and shared with the api.Handler.
	sessionRegistry *session.Registry

	// oidcValidator is the OIDC token validator, created when auth_mode=oidc.
	// It is nil in other auth modes. The validator runs a background goroutine
	// for JWKS refresh and must be closed during shutdown.
	oidcValidator *auth.OIDCValidator

	// login signs people in in the browser (auth modes oidc and token) and
	// holds their sessions. Nil in the other modes.
	login *login.Manager

	// settingsManager handles runtime-mutable admin settings that
	// can be edited via the UI (local mode) or locked to GitOps (cluster mode).
	settingsManager *config.SettingsManager

	// usageSampler keeps usage history from metrics-server; it is saved to
	// store at shutdown. Nil until the API routes are registered.
	usageSampler *metrics.Sampler

	// extensions is the extensions file; its allowedOrigins go into the
	// UI's Content-Security-Policy. Nil until registerAPIRoutes.
	extensions *extensions.Store

	// promHealthClient is a dedicated HTTP client for Prometheus health checks.
	// Stored as a field (rather than a package-level var) for testability.
	promHealthClient *http.Client

	// promHealth is the last answer of the configured Prometheus to the
	// check watchPrometheus runs, for /readyz to report: promUnchecked,
	// promOK or promUnavailable.
	promHealth atomic.Int32

	// ctx is a server-scoped context that is canceled during Shutdown.
	// Background goroutines should derive from this context rather than
	// context.Background() so they participate in graceful shutdown.
	ctx    context.Context
	cancel context.CancelFunc

	// shutdownWg tracks background goroutines that must complete before
	// Shutdown returns. Currently tracks the session cleanup loop.
	shutdownWg sync.WaitGroup

	// stopCh is closed during Shutdown to signal background goroutines
	// (e.g. the rate-limiter cleanup) to stop.
	stopCh chan struct{}

	// trustedProxies is the parsed list of trusted reverse-proxy CIDR ranges.
	// Shared between the rate limiter and the auth middleware (impersonation mode).
	trustedProxies []*net.IPNet

	// ui holds the web UI's files; nil is the embedded build
	// (frontend.DistFS). Tests set their own.
	ui fs.FS
}

// What the configured Prometheus answered its last check (Server.promHealth).
const (
	promUnchecked int32 = iota
	promOK
	promUnavailable
)

// helmWaiter waits at shutdown for the Helm operations still running
// (api.HelmHandler.Wait).
type helmWaiter interface {
	Wait(ctx context.Context, stopAt time.Time) int
}

// Option configures optional Server dependencies.
type Option func(*Server)

// WithShutdownDelay keeps the server serving for d once shutdown begins,
// with /readyz failing, so the Service's endpoints and load balancers stop
// sending it requests before it stops taking them. The delay is part of
// the shutdown's budget, at most half of it.
func WithShutdownDelay(d time.Duration) Option {
	return func(s *Server) { s.shutdownDelay = d }
}

// WithOnStopServing calls f when shutdown stops taking requests, after its
// delay: for what requests rely on, such as the list cache, which must run
// for as long as requests are served.
func WithOnStopServing(f func()) Option {
	return func(s *Server) { s.onStopServing = append(s.onStopServing, f) }
}

// WithSettings uses an existing settings manager instead of creating one.
// The caller must have created it from the same cfg passed to NewServer.
func WithSettings(m *config.SettingsManager) Option {
	return func(s *Server) { s.settingsManager = m }
}

// NewServer builds a Server with the given dependencies.
func NewServer(cfg *config.AppConfig, km *k8s.KubeManager, disc *k8s.ResourceDiscovery, dataStore *store.Store, opts ...Option) (*Server, error) {
	router := http.NewServeMux()
	ctx, cancel := context.WithCancel(context.Background())

	s := &Server{
		mux:              router,
		router:           router,
		config:           cfg,
		kubeManager:      km,
		discovery:        disc,
		store:            dataStore,
		ctx:              ctx,
		cancel:           cancel,
		stopCh:           make(chan struct{}),
		promHealthClient: newPromHealthClient(),

		tlsReloadInterval: defaultTLSReloadInterval,
	}
	for _, opt := range opts {
		opt(s)
	}
	if s.settingsManager == nil {
		// Applies saved overrides to cfg, so it must run before anything reads cfg.
		s.settingsManager = config.NewSettingsManager(cfg)
	}

	// If auth_mode is "oidc", initialize the OIDC token validator at startup.
	// This performs OIDC discovery and fetches the initial JWKS, so it will
	// fail fast if the OIDC provider is unreachable or misconfigured.
	clientID, audience := cfg.OIDCClient()
	if cfg.AuthMode == "oidc" {
		oidcCfg := auth.OIDCConfig{
			IssuerURL:      cfg.OIDCIssuerURL,
			Audience:       audience,
			UserClaim:      cfg.OIDCUserClaim,
			GroupsClaim:    cfg.OIDCGroupsClaim,
			UsernamePrefix: cfg.OIDCUsernamePrefix,
			GroupsPrefix:   cfg.OIDCGroupsPrefix,
			RequiredScopes: cfg.OIDCRequiredScopeList(),
			ClockSkew:      cfg.OIDCClockSkew,
		}
		validator, err := auth.NewOIDCValidator(ctx, oidcCfg)
		if err != nil {
			cancel()
			return nil, fmt.Errorf("failed to initialize OIDC validator: %w", err)
		}
		s.oidcValidator = validator
		log.Info().Str("issuer", cfg.OIDCIssuerURL).Msg("OIDC validator initialized")
	}

	// Browser sign-in and its sessions, kept sealed in the data directory.
	// oidc mode without a redirect URI accepts bearer tokens only (config
	// validation has warned about it).
	if cfg.OIDCBrowserSignIn() || cfg.AuthMode == "token" {
		loginCfg := login.Config{
			Mode:           cfg.AuthMode,
			Validator:      s.oidcValidator,
			ClientID:       clientID,
			ClientSecret:   cfg.OIDCClientSecret,
			Scopes:         cfg.OIDCScopeList(),
			RedirectURL:    cfg.OIDCRedirectURL,
			ProviderName:   cfg.OIDCProviderName,
			BasePath:       cfg.BasePath,
			Kube:           km,
			IdleTimeout:    cfg.SessionMaxAge,
			Lifetime:       cfg.SessionLifetime,
			TrustedOrigins: cfg.CORSOrigins(),
		}
		if dataStore != nil {
			key, err := login.LoadKey(cfg.SessionKey, cfg.DataDir)
			if err != nil {
				s.closeOIDC()
				cancel()
				return nil, fmt.Errorf("failed to load the session key: %w", err)
			}
			loginCfg.Store, loginCfg.Key = dataStore, key
		}
		mgr, err := login.New(loginCfg)
		if err != nil {
			s.closeOIDC()
			cancel()
			return nil, fmt.Errorf("failed to set up sign-in: %w", err)
		}
		s.login = mgr
	}

	// SECURITY: When auth_mode=impersonation, X-Forwarded-User/Groups headers
	// are trusted to convey user identity. Without trusted proxy validation,
	// any client can spoof these headers and gain arbitrary privileges.
	// Fail-secure: ALWAYS require KUBEGLASS_TRUSTED_PROXIES regardless of
	// environment. Impersonation headers are trivially spoofable - trusting
	// them without proxy CIDR validation is a privilege-escalation vector
	// even in staging/dev environments shared across teams.
	// The CIDRs are read here, once: an entry that isn't one stops the
	// server, as it would otherwise leave forwarded headers believed from
	// any address.
	trusted, err := middleware.ParseTrustedProxies(os.Getenv("KUBEGLASS_TRUSTED_PROXIES"))
	if err != nil {
		cancel()
		return nil, fmt.Errorf("KUBEGLASS_TRUSTED_PROXIES: %w", err)
	}
	s.trustedProxies = trusted
	if cfg.AuthMode == "impersonation" {
		if len(trusted) == 0 {
			cancel()
			return nil, fmt.Errorf(
				"CRITICAL: auth_mode=impersonation requires KUBEGLASS_TRUSTED_PROXIES to be set. " +
					"Without trusted proxy validation, any client can spoof X-Forwarded-User/Groups headers " +
					"and gain cluster-admin privileges. Set KUBEGLASS_TRUSTED_PROXIES to your reverse proxy's own " +
					"address (e.g., \"127.0.0.1/32\" for a proxy in the same pod or on the same host). A pod range " +
					"such as \"10.244.0.0/16\" holds every pod's address, so use one only with a NetworkPolicy " +
					"that lets nothing but the proxy reach KubeGlass (networkPolicy.ingressFrom in the chart)",
			)
		}
	}

	// Set up the HTTP server with production-appropriate timeouts.
	// These timeouts prevent slowloris and other connection-exhaustion attacks.
	s.httpServer = &http.Server{
		Addr: cfg.ListenAddr(),
		// Look the handler up per request: RegisterRoutes replaces s.router.
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.router.ServeHTTP(w, r) }),

		// ReadTimeout covers the time from when the connection is accepted to
		// when the request body is fully read. 15s is generous for API requests
		// but protects against slow clients.
		ReadTimeout: serverReadTimeout,

		// ReadHeaderTimeout limits the time to read request headers specifically.
		// This is the primary defense against slowloris attacks.
		ReadHeaderTimeout: serverReadHeaderTimeout,

		// WriteTimeout is intentionally set to 0 (disabled) for WebSockets. A
		// non-zero WriteTimeout applies to the ENTIRE response lifetime - from
		// the moment headers are read to the last byte written - which includes
		// upgraded WebSocket connections (/ws/exec, /ws/logs, /ws/watch). With a
		// finite WriteTimeout, every long-lived socket would be forcibly closed
		// by the net/http server when the deadline expires.
		WriteTimeout: 0,

		// IdleTimeout is the maximum time to wait for the next request when
		// keep-alives are enabled. 120s matches typical load balancer timeouts.
		IdleTimeout: serverIdleTimeout,

		// MaxHeaderBytes limits the maximum header size to 1 MB.
		// This prevents attacks that send very large headers.
		MaxHeaderBytes: serverMaxHeaderBytes,
	}

	return s, nil
}

// closeOIDC stops the OIDC validator, if there is one.
func (s *Server) closeOIDC() {
	if s.oidcValidator != nil {
		s.oidcValidator.Close()
	}
}

// rootPaths are served at the root of the host under a base path: the
// kubelet's probes and Prometheus's scrapes go to the pod itself, not
// through the ingress that routes the base path to KubeGlass. The probes
// answer under the base path too, where the web app asks; /metrics doesn't,
// so that ingress doesn't reach it.
var rootPaths = middleware.RootPaths{Probes: []string{"/healthz", "/livez", "/readyz"}, RootOnly: []string{"/metrics"}}

// RegisterRoutes sets up all route groups, middleware, and static file serving.
//
// Route architecture, under the base path (config.AppConfig.BasePath,
// middleware.BasePath):
//
//	/                          -> web UI static files
//	/healthz                   -> Health check (is the server alive?)
//	/readyz                    -> Readiness check (can we serve traffic?)
//	/api/v1/...                -> REST API for Kubernetes operations
//	/ws/...                    -> WebSockets: logs, shells, watches
//	/auth/...                  -> sign-in, sign-out and the session
func (s *Server) RegisterRoutes() {
	ws.SetAllowedOrigins(s.config.CORSOrigins())

	s.registerMiddleware()
	s.registerInfraRoutes()
	s.registerAuthRoutes()
	s.apiMux = s.registerAPIRoutes()
	s.registerWSRoutes(s.apiMux)
	s.registerMCPRoute()
	s.serveFrontend()
	// The base path goes inside the global middleware, so the request log
	// shows the path the browser asked for.
	s.router = middleware.Chain(middleware.BasePath(s.config.BasePath, rootPaths)(s.mux), s.globalMiddleware...)

	log.Info().
		Int("port", s.config.Port).
		Str("base_path", s.config.BasePath+"/").
		Str("auth_mode", s.config.AuthMode).
		Msg("All routes registered")
}

// registerMiddleware sets the middleware that wraps every request, outermost
// first. There is deliberately no global request timeout: WebSocket
// connections stay open, and REST routes get withAPITimeout instead.
func (s *Server) registerMiddleware() {
	// Trusted proxy CIDRs (KUBEGLASS_TRUSTED_PROXIES, read by NewServer)
	// decide when X-Forwarded-* headers are believed, for HSTS and client
	// IPs.
	s.globalMiddleware = []func(http.Handler) http.Handler{
		middleware.RequestID,        // first, so everything else can log it
		telemetry.TracingMiddleware, // no-op unless tracing is enabled
		middleware.RequestLogger,
		middleware.RecoveryMiddleware, // turns panics below into 500s
		hostGuard(s.config),
		middleware.SecurityHeaders(s.trustedProxies, middleware.ForBasePath(s.config.BasePath)),
		middleware.CORSMiddleware(s.config.CORSOrigins()),
		untrustedProxyWarning(s.config, s.trustedProxies),
		// Before ETag and compression, so 429s skip that work. The web UI's
		// hashed files don't count: a page's first load fetches dozens, and
		// behind a proxy every user's would count against one limit. Nor do
		// the liveness checks, which answer from memory: refused, the web
		// app's health check reads as the server being down. /readyz asks
		// the API server, and counts.
		middleware.ExceptPathPrefixes(
			middleware.RateLimiterWithNamespaces(s.config.RateLimit, s.config.RateBurst, s.config.NamespaceRateBurst(), s.stopCh, s.trustedProxies),
			s.config.BasePath+"/assets/", "/healthz", "/livez", s.config.BasePath+"/healthz", s.config.BasePath+"/livez"),
		// Before compression: the ETag is computed on the uncompressed body.
		middleware.ETagMiddleware,
		middleware.CompressionMiddleware,
	}
}

// hostGuard keeps DNS rebinding pages out of "local" auth mode, which has
// no login: see middleware.HostGuard. The other modes need credentials a
// rebinding page doesn't have.
func hostGuard(cfg *config.AppConfig) func(http.Handler) http.Handler {
	if cfg.AuthMode != "local" {
		return func(next http.Handler) http.Handler { return next }
	}
	return middleware.HostGuard(cfg.AllowedHostList())
}

// untrustedProxyWarning says once when requests come through a proxy that
// KUBEGLASS_TRUSTED_PROXIES doesn't name (middleware.WarnUntrustedProxy),
// in the modes people reach through an ingress without having to name it:
// oidc and token. impersonation mode needs the proxy named to start.
func untrustedProxyWarning(cfg *config.AppConfig, trusted []*net.IPNet) func(http.Handler) http.Handler {
	if cfg.AuthMode != "oidc" && cfg.AuthMode != "token" {
		return func(next http.Handler) http.Handler { return next }
	}
	return middleware.WarnUntrustedProxy(trusted)
}

// withAPITimeout bounds each REST API request to apiRequestTimeout. The
// API's long-lived streams are WebSockets under /ws/; some routes have
// longer deadlines, and file transfers none (withAPITimeouts).
func withAPITimeout(next http.Handler) http.Handler {
	return timeoutAfter(next, apiRequestTimeout)
}

// timeoutAfter answers a request still running after d with a 503 and an
// error in the API's format, whose code tells it from other 503s. The
// answer says it is JSON: http.TimeoutHandler sends it without a type,
// which the server would then call text/plain.
func timeoutAfter(next http.Handler, d time.Duration) http.Handler {
	body, _ := json.Marshal(map[string]string{
		"error":   api.ErrCodeRequestTimeout,
		"message": fmt.Sprintf("KubeGlass stopped waiting for the request after %s", d),
	})
	timed := http.TimeoutHandler(next, d, string(body))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		timed.ServeHTTP(&typedTimeout{ResponseWriter: w}, r)
	})
}

// typedTimeout gives http.TimeoutHandler's 503 its JSON type. An answer
// of the handler's own has its headers copied in before its status is
// written, so its type stays; the API's own 503s are typed as JSON too
// (writeError).
type typedTimeout struct{ http.ResponseWriter }

func (w *typedTimeout) WriteHeader(code int) {
	if code == http.StatusServiceUnavailable && w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", "application/json")
	}
	w.ResponseWriter.WriteHeader(code)
}

// Unwrap lets http.ResponseController reach the server's writer.
func (w *typedTimeout) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// withAPITimeouts bounds each REST API request: by its route's deadline in
// routes (api.RouteTimeouts), else by apiRequestTimeout. File transfers
// (isTransfer) are the exception: an upload's body and a download's file
// can take longer than any of these to arrive, and http.TimeoutHandler
// would hold a download in memory until its end. Their handlers give them
// more time (api.FileTransferTimeout) once they have checked the request;
// until then the server's read timeout applies.
func withAPITimeouts(router *http.ServeMux, routes map[string]time.Duration, isTransfer func(*http.Request) bool) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		timed := withAPITimeout(next)
		// One handler per deadline, so each answers with its own in the 503.
		byDeadline := map[time.Duration]http.Handler{}
		for _, d := range routes {
			if _, ok := byDeadline[d]; !ok {
				byDeadline[d] = timeoutAfter(next, d)
			}
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if isTransfer(r) {
				next.ServeHTTP(w, r)
				return
			}
			if _, pattern := router.Handler(r); pattern != "" {
				if d, ok := routes[pattern]; ok {
					byDeadline[d].ServeHTTP(w, r)
					return
				}
			}
			timed.ServeHTTP(w, r)
		})
	}
}

// routedTo reports whether router serves a request with one of patterns,
// such as api.FileUploadPattern.
func routedTo(router *http.ServeMux, patterns ...string) func(*http.Request) bool {
	return func(r *http.Request) bool {
		_, pattern := router.Handler(r)
		return slices.Contains(patterns, pattern)
	}
}

// registerInfraRoutes registers health/readiness probes and metrics endpoints.
// These are intentionally outside the auth middleware so Kubernetes probes and
// Prometheus scrapers can reach them without credentials.
func (s *Server) registerInfraRoutes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealthz)
	s.mux.HandleFunc("GET /livez", s.handleHealthz)
	s.mux.HandleFunc("GET /readyz", s.handleReadyz)
	if s.config.PrometheusURL != "" {
		util.SafeGoNamed("prometheus-health", s.watchPrometheus)
	}

	// Prometheus metrics, outside the auth middleware so that Prometheus
	// scrapes them without credentials, as the kubelet asks the probes.
	// metrics.Handler() serves the default Prometheus registry: the Go and
	// process collectors, and KubeGlass's own metrics (metrics.RegisterMetrics
	// and ws.RegisterWSMetrics).
	//
	// Security: anyone who reaches /metrics reads the build's version and
	// commit, request and error counts per route pattern, WebSocket
	// connection counts and runtime stats; no cluster names, users or
	// objects. Only Prometheus should reach it. Under a base path it answers
	// at the root of the pod only (rootPaths), out of the ingress's way; at
	// the root, keep the ingress from routing it (see the operations guide),
	// or turn it off with metrics_enabled: false.
	if s.config.MetricsEnabled {
		s.mux.Handle("GET /metrics", metrics.Handler())
	} else {
		// Not the web app's page, which every other unknown path gets: a scrape answers 404.
		s.mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "not_found", "message": "Metrics are turned off (metrics_enabled: false)"})
		})
	}

	// Note: pprof debug endpoints are served on a separate localhost-only
	// listener (port 6060) started by main.go - they are intentionally NOT
	// registered on the public API mux to prevent accidental exposure.
}

// registerAuthRoutes mounts sign-in, sign-out and the session endpoint
// under /auth/. They are outside the API's auth middleware: they are how a
// browser gets a session. In modes without sign-in sessions (and in oidc
// mode with bearer tokens only) only /auth/session answers, with the mode.
func (s *Server) registerAuthRoutes() {
	authRouter := http.NewServeMux()
	switch {
	case s.login != nil:
		s.login.RegisterRoutes(authRouter)
	case s.config.AuthMode == "oidc":
		authRouter.HandleFunc("GET /auth/session", login.BearerOnlyInfo(s.oidcValidator))
	default:
		authRouter.HandleFunc("GET /auth/session", login.ModeInfo(s.config.AuthMode))
	}
	authRouter.HandleFunc("/auth/", writeRouteNotFound)
	// A pasted token is a credential: guessing is slowed down per address.
	// So is starting sign-ins, each of which the server holds until it
	// ends or expires.
	tokenRL := middleware.SensitiveRateLimiter(2.0, 5, s.stopCh, s.trustedProxies)
	s.mux.Handle("/auth/", middleware.Chain(authRouter,
		middleware.APISecurityHeaders,
		middleware.MaxBodySize(64<<10),
		middleware.PathPrefixRateLimiter(tokenRL, "/auth/token", "/auth/login"),
	))
}

// registerAPIRoutes registers the REST API under /api/ behind auth and the
// other API middleware. It returns the API mux so that registerWSRoutes can
// add the terminal session endpoints to it.
func (s *Server) registerAPIRoutes() *http.ServeMux {
	apiRouter := http.NewServeMux()

	// Each browser session keeps its own selected cluster context.
	s.sessionRegistry = session.NewRegistry(
		s.kubeManager,
		s.kubeManager.CurrentContext(),
	)
	// A tab whose session is gone (a restart, a dropped session) comes back
	// on the cluster it names, when a switch there would be allowed.
	s.sessionRegistry.SetStartCheck(api.SessionStartCheck(s.kubeManager))
	s.sessionRegistry.SetCookieSuffix(config.CookieSuffix(s.config.BasePath))
	// Determine session max age from config, with fallback to default.
	sessionMaxAge := s.config.SessionMaxAge
	if sessionMaxAge <= 0 {
		sessionMaxAge = defaultSessionMaxAge
	}

	// Run the session cleanup loop in a goroutine tracked by shutdownWg.
	// This ensures Shutdown() waits for the cleanup goroutine to exit cleanly
	// before proceeding, preventing races with in-progress cleanup sweeps.
	s.shutdownWg.Add(1)
	util.SafeGoNamed("session-cleanup", func() {
		defer s.shutdownWg.Done()
		ticker := time.NewTicker(sessionCleanupInterval)
		defer ticker.Stop()

		log.Info().
			Dur("interval", sessionCleanupInterval).
			Dur("max_age", sessionMaxAge).
			Msg("Session cleanup loop started")

		for {
			select {
			case <-s.stopCh:
				log.Info().Msg("Session cleanup loop stopped (server shutting down)")
				return
			case <-ticker.C:
				s.sessionRegistry.CleanupStaleSessions(sessionMaxAge)
				if s.login != nil {
					if n := s.login.Sweep(); n > 0 {
						log.Debug().Int("ended", n).Msg("Removed ended sign-in sessions")
					}
				}
			}
		}
	})
	// The audit ring keeps the latest mutating requests for the audit page.
	auditRing := audit.NewRing(audit.DefaultRingSize)
	auditor := audit.NewAuditor(log.Logger).WithRing(auditRing)

	// Stricter per-IP limit (2 req/s) for endpoints that take credentials.
	sensitiveRL := middleware.SensitiveRateLimiter(2.0, 5, s.stopCh, s.trustedProxies)

	// File transfers have a body limit (uploads) and a deadline of their
	// own, and manifests the larger limit max_dynamic_body_size.
	isUpload := routedTo(apiRouter, api.FileUploadPattern)
	isTransfer := routedTo(apiRouter, api.FileUploadPattern, api.FileDownloadPattern)
	isManifest := routedTo(apiRouter, api.YAMLApplyPatterns...)
	bodyLimit := func(r *http.Request) int64 {
		switch {
		case isUpload(r):
			return -1 // api.MaxUploadBytes, in the handler
		case isManifest(r):
			return s.config.MaxDynamicBodySize
		}
		return s.config.MaxRequestBodySize
	}
	// Health and metrics endpoints are outside this chain and need no login.
	apiMiddleware := []func(http.Handler) http.Handler{
		middleware.APISecurityHeaders,
		middleware.RouteMetrics(apiRouter),
		middleware.AuthMiddleware(s.authContext(), middleware.AuthConfig{
			AuthMode:       s.config.AuthMode,
			Validator:      s.oidcValidator,
			CacheTTL:       s.config.AuthCacheTTL,
			CacheMax:       s.config.AuthCacheMax,
			TrustedProxies: s.trustedProxies,
			Sessions:       s.sessionAuthenticator(),
		}),
		middleware.ImpersonationMiddleware,
		middleware.ReadOnly(s.config.ReadOnly),
		middleware.RequireAdmin(s.config.IsAdmin),
		// Mutations need a header that forces a CORS preflight.
		middleware.CSRFProtection,
		middleware.MaxBodySizeBy(bodyLimit),
		withAPITimeouts(apiRouter, api.RouteTimeouts, isTransfer),
		// After auth, so the session belongs to the signed-in user.
		session.Middleware(s.sessionRegistry),
		// The session's cluster, acting as the signed-in user.
		api.ClientsMiddleware(s.kubeManager, s.sessionRegistry),
		middleware.PathPrefixRateLimiter(sensitiveRL,
			"/api/v1/connect/token",
			"/api/v1/connect/kubeconfig",
			"/api/v1/connect/serviceaccount",
			"/api/v1/connect/sso",
		),
		audit.Middleware(auditor),
	}

	// Wire up the real API handler with full Kubernetes CRUD operations,
	// including the provider detector for multi-distribution support.
	providerDetector := k8s.NewProviderDetector(s.kubeManager.Clientset(), s.discovery)
	// Detect provider asynchronously to not block startup, with a timeout
	// to avoid blocking forever if the API server is unreachable.
	util.SafeGoNamed("provider-detect", func() {
		// Detection reads the discovered API groups.
		s.discovery.WaitInitial(s.ctx)
		detectCtx, detectCancel := context.WithTimeout(s.ctx, providerDetectTimeout)
		defer detectCancel()
		if _, err := providerDetector.Detect(detectCtx); err != nil {
			log.Warn().Err(err).Msg("Initial provider detection failed - will retry on next cluster info request")
		}
	})

	// Metrics come from Prometheus when one is configured or found in the
	// cluster, and from metrics-server otherwise: node usage and pod usage
	// each from Prometheus only when it has those metrics. Looking for
	// Prometheus can take seconds, so metrics-server serves until the
	// search is done.
	metricsProvider := metrics.NewSwitch(nil)
	// A cluster with a Prometheus URL of its own reads from that one instead.
	clusterSettings, clusterProm := s.clusterSettings()
	// The default cluster's metrics-server, read with its clients as they
	// are now: they are built again when its kubeconfig entry changes.
	var metricsServer metrics.Provider = metrics.NewFollowingK8sMetrics(ownClients(s.kubeManager, ""))
	metricsProvider.Set(metricsServer)
	// Whether a Prometheus has the default cluster's container metrics, so
	// KubeGlass needn't keep their history itself.
	var promContainers atomic.Bool
	// The search for a Prometheus starts again when the default cluster's
	// clients change (another address, another cluster): promSearch numbers
	// the searches, and promInUse is the Prometheus found in the cluster,
	// through its API server. promMu orders a search's end with the start
	// of the next.
	var (
		promSearch atomic.Uint64
		promMu     sync.Mutex
		promInUse  *metrics.PrometheusClient
	)
	searchPrometheus := func(search uint64) {
		// A Prometheus installed later, or one in a cluster that was down
		// when KubeGlass started, is picked up by looking again now and then.
		for attempt := 0; promSearch.Load() == search; attempt++ {
			if prom, info := s.connectPrometheus(attempt == 0); prom != nil {
				promMu.Lock()
				if promSearch.Load() == search {
					metricsProvider.Set(metrics.NewMixed(metricsServer, prom, info))
					promContainers.Store(info.ContainerMetrics)
					promInUse = prom
				} else {
					prom.Close() // found through clients replaced meanwhile
				}
				promMu.Unlock()
				return
			}
			if attempt == 0 {
				if metricsProvider.Current() != nil {
					log.Info().Msg("Using metrics-server for metrics; KubeGlass keeps a day of usage history")
				} else {
					log.Warn().Msg("Metrics are unavailable: no Prometheus and no Kubernetes Metrics API client")
				}
			}
			if s.config.PrometheusURL != "" {
				return // a configured URL that doesn't parse won't start to
			}
			select {
			case <-s.ctx.Done():
				return
			case <-time.After(prometheusRetryInterval):
			}
		}
	}
	util.SafeGoNamed("prometheus-connect", func() { searchPrometheus(promSearch.Load()) })
	s.kubeManager.OnCurrentChanged(func() {
		if s.config.PrometheusURL != "" {
			return // the configured one isn't reached through the cluster
		}
		promMu.Lock()
		search := promSearch.Add(1)
		if promInUse != nil {
			// Reached through the old clients' API server.
			promInUse.Close()
			promInUse = nil
			metricsProvider.Set(metricsServer)
			promContainers.Store(false)
		}
		promMu.Unlock()
		util.SafeGoNamed("prometheus-connect", func() { searchPrometheus(search) })
	})

	// A day of usage history from metrics-server, for clusters whose
	// Prometheus (if any) doesn't have it. KubeGlass samples as itself; the
	// history endpoint checks each user may read what they ask for.
	var historyPersister metrics.HistoryPersister
	if s.store != nil {
		historyPersister = s.store
	}
	s.usageSampler = metrics.NewSampler(s.ctx, metrics.NewHistoryStore(metrics.DefaultMaxSeries),
		func(cluster string) (metrics.UsageReader, error) {
			if _, err := s.kubeManager.ClientsFor(cluster, "", nil); err != nil {
				return nil, err
			}
			return metrics.NewFollowingK8sMetrics(ownClients(s.kubeManager, cluster)), nil
		},
		historyPersister,
		func(cluster string) bool {
			if prom, info := clusterProm.For(cluster); prom != nil {
				return info.ContainerMetrics
			}
			return promContainers.Load() && cluster == s.kubeManager.CurrentContext()
		},
		s.kubeManager.CurrentContext,
		log.With().Str("component", "usage-history").Logger(),
	)
	s.kubeManager.OnUse(s.usageSampler.Use)
	s.usageSampler.Use(s.kubeManager.CurrentContext())
	util.SafeGoNamed("usage-history", s.usageSampler.Run)

	s.apiHandler = api.NewHandler(s.kubeManager, metricsProvider, nil, s.config, providerDetector, s.discovery, s.sessionRegistry, s.stopCh)
	s.apiHandler.SetSettings(s.settingsManager)
	s.apiHandler.SetUsageHistory(s.usageSampler)
	s.apiHandler.SetClusterPrometheus(clusterProm)
	s.apiHandler.StartAlertPolling(s.ctx)
	s.apiHandler.SetLifetime(s.ctx)
	s.nodeShells = nodeshell.NewTracker(log.With().Str("component", "node-shell").Logger())
	s.apiHandler.SetNodeShells(s.nodeShells, nodeshell.InstanceID(s.config.DataDir))
	if s.config.EnableNodeShell {
		// This KubeGlass's node shell pods left over from an unclean shutdown.
		util.SafeGoNamed("debug-pod-reconcile", s.apiHandler.ReconcileOrphanedDebugPods)
	}

	// In production, strip source file locations from error responses.
	api.SetProductionMode(s.config.Environment == "production")

	// Start the RBAC cache cleanup goroutine, tied to the server's lifecycle.
	// When s.stopCh is closed during Shutdown(), this goroutine exits cleanly.
	s.apiHandler.StartRBACCacheCleanup(s.stopCh)

	s.apiHandler.RegisterRoutes(apiRouter)

	auditHandler := api.NewAuditHandler(auditRing)
	auditHandler.RegisterRoutes(apiRouter)

	// Fleet management endpoints
	fleetHandler := api.NewFleetHandler(s.kubeManager, s.discovery, s.sessionRegistry)
	fleetHandler.SetLifetime(s.ctx) // its checks that outlive their requests end at shutdown
	fleetHandler.RegisterRoutes(apiRouter)

	// Universal Cluster Connect endpoints
	connectHandler := api.NewConnectHandler(s.kubeManager, s.sessionRegistry)
	connectHandler.SetBasePath(s.config.BasePath)
	connectHandler.RegisterRoutes(apiRouter)
	connectHandler.StartSSOCleanup(s.ctx) // periodic cleanup of expired SSO sessions

	// Helm management endpoints
	// Note: Helm SDK mutation routes (install, upgrade, add-repo) are protected
	// by the global rate limiter. For additional protection in high-risk
	// environments, configure KUBEGLASS_RATE_LIMIT and KUBEGLASS_RATE_BURST
	// conservatively, or deploy an API gateway with per-endpoint rate limiting.
	helmHandler := api.NewHelmHandler(s.kubeManager)
	s.helm = helmHandler
	helmHandler.RegisterRoutes(apiRouter)
	helmHandler.RegisterSDKRoutes(apiRouter)

	// Drift policies scan clusters' inventories.
	invScanner := inventory.NewScanner(s.kubeManager, log.With().Str("component", "inventory").Logger())

	// Drift detection endpoints
	alertManager := alert.NewManager(s.alertChannels, alert.DefaultManagerConfig())
	driftEngine := drift.NewEngine(s.kubeManager, s.store, invScanner, alertManager, drift.DefaultDetectorConfig())
	driftEngine.Start(s.ctx)
	driftHandler := api.NewDriftHandler(s.store, driftEngine)
	driftHandler.RegisterRoutes(apiRouter)

	// GitOps provider discovery endpoints (ArgoCD, Flux auto-detect)
	gitopsProviderHandler := api.NewGitOpsProviderHandler(s.kubeManager)
	gitopsProviderHandler.RegisterRoutes(apiRouter)

	// Health scan (best-practices / Popeye-style scanner) endpoints
	healthScanHandler := api.NewHealthScanHandler(s.kubeManager)
	healthScanHandler.RegisterRoutes(apiRouter)

	// Workload diagnosis ("Why isn't my app working?") endpoints
	diagnoseHandler := api.NewDiagnoseHandler(s.kubeManager)
	diagnoseHandler.RegisterRoutes(apiRouter)

	// Network policy coverage scanner
	netpolCoverageHandler := api.NewNetpolCoverageHandler(s.kubeManager)
	netpolCoverageHandler.RegisterRoutes(apiRouter)

	// Xray (resource dependency tree) endpoints
	xrayHandler := api.NewXrayHandler(s.kubeManager)
	xrayHandler.RegisterRoutes(apiRouter)

	// Certificate dashboard endpoints
	certHandler := api.NewCertHandler(s.kubeManager.Clientset(), s.kubeManager.DynamicClient()).WithContextNamespace(s.kubeManager.ContextNamespace)
	certHandler.RegisterRoutes(apiRouter)

	// Policy violation dashboard endpoints
	policyHandler := api.NewPolicyHandler(s.kubeManager.DynamicClient()).WithContextNamespace(s.kubeManager.ContextNamespace)
	policyHandler.RegisterRoutes(apiRouter)

	// Image vulnerability dashboard endpoints
	vulnHandler := api.NewVulnHandler(s.kubeManager.DynamicClient())
	vulnHandler.RegisterRoutes(apiRouter)

	// PromQL query / Metrics Explorer endpoints
	promQueryHandler := api.NewPromQueryHandler(metricsProvider).WithCurrentContext(s.kubeManager.CurrentContext).WithClusterPrometheus(clusterProm)
	promQueryHandler.RegisterRoutes(apiRouter)

	// Argo Rollouts visualization endpoints
	rolloutHandler := api.NewRolloutHandler(s.kubeManager.DynamicClient())
	rolloutHandler.RegisterRoutes(apiRouter)

	// Cluster upgrade readiness endpoints
	upgradeHandler := api.NewUpgradeHandler(s.kubeManager.Clientset())
	upgradeHandler.RegisterRoutes(apiRouter)

	// Top pods / nodes (kubectl top equivalent) endpoints
	apiRouter.HandleFunc("GET /api/v1/top/pods", s.apiHandler.HandleTopPods)
	apiRouter.HandleFunc("GET /api/v1/top/nodes", s.apiHandler.HandleTopNodes)

	// Node allocation breakdown
	apiRouter.HandleFunc("GET /api/v1/nodes/{name}/allocation", s.apiHandler.HandleNodeAllocation)

	// Resource right-sizing recommendations
	apiRouter.HandleFunc("GET /api/v1/rightsizing", s.apiHandler.HandleRightsizing)

	// Pod environment variable resolution
	apiRouter.HandleFunc("GET /api/v1/namespaces/{namespace}/pods/{name}/env", s.apiHandler.HandlePodEnv)

	// Container image inventory
	apiRouter.HandleFunc("GET /api/v1/images", s.apiHandler.HandleImages)

	// Changes to workloads and config, recorded in each cluster someone uses.
	changesLogger := log.With().Str("component", "changes").Logger()
	changeLog := changes.NewManager(s.ctx, s.kubeManager.WatchClient, api.NewChangeStore(s.store, changesLogger), changesLogger)
	// A recorder's client is its cluster's kubeconfig entry as it was; a
	// context that left the kubeconfig is neither recorded nor sampled.
	s.kubeManager.OnRetired(func(r k8s.RetiredClients) {
		if r.Removed {
			changeLog.Stop(r.Context)
			s.usageSampler.Stop(r.Context)
		} else {
			changeLog.Restart(r.Context)
		}
	})
	// The audit log says who made the changes that came through KubeGlass,
	// and tells of the deletes and uninstalls the recorder doesn't watch for.
	changeLog.SetAttributor(api.ChangeAuthor(auditRing))
	auditor.OnLog(api.AuditedChanges(changeLog))
	// Helm's release records go back further than the recorder.
	changeLog.SetHelmClients(func(cluster string) (*changes.HelmClients, error) {
		md, secrets, err := s.kubeManager.HelmRecordClients(cluster)
		if err != nil {
			return nil, err
		}
		return &changes.HelmClients{Metadata: md, Secrets: secrets}, nil
	})
	// Where KubeGlass may list a kind in some namespaces only, it records
	// those, these first.
	changeLog.SetNamespaceHints(s.changeNamespaces)
	s.kubeManager.OnUse(func(name string) { changeLog.Use(name) })
	changeLog.Use(s.kubeManager.CurrentContext())
	util.SafeGoNamed("change-recorders", changeLog.Run)
	api.NewChangesHandler(s.kubeManager, changeLog).RegisterRoutes(apiRouter)
	s.apiHandler.SetChanges(changeLog)
	// The timeline: changes, events and containers that stopped, newest first.
	api.NewTimelineHandler(s.kubeManager, changeLog).RegisterRoutes(apiRouter)

	// The extensions file: actions, columns, aliases, hotkeys, links and
	// panels, and the editor in Settings › Extensions.
	s.extensions = extensions.NewStore(s.config.ExtensionsFile)
	local := s.kubeManager == nil || !s.kubeManager.IsInCluster()
	api.NewExtensionsHandler(s.extensions, s.config.IsAdmin, local, s.config.ReadOnly).RegisterRoutes(apiRouter)

	// Note: /resources and /resources/groups are registered by s.apiHandler.RegisterRoutes above.

	// Runtime settings. Running locally everything is editable; in a cluster
	// only the keys listed in KUBEGLASS_UI_CONFIGURABLE are.
	configurableKeys := config.ParseUIConfigurable(os.Getenv("KUBEGLASS_UI_CONFIGURABLE"))
	settingsHandler := api.NewSettingsHandler(s.settingsManager, s.kubeManager, configurableKeys, config.DetectEnvKeys(), s.config.IsAdmin)
	settingsHandler.RegisterRoutes(apiRouter)

	// Whether a newer KubeGlass is out, for admins: a check once a day
	// while update_check is on, in release builds only.
	checker := updates.NewChecker(version.GetVersionInfo().Version,
		func() bool { return s.settingsManager.Current().UpdateCheck },
		updates.Detect(updates.Here()), version.UserAgent())
	go checker.Run(s.ctx)
	api.NewUpdatesHandler(checker).RegisterRoutes(apiRouter)
	s.registerClusterSettings(apiRouter, clusterSettings, clusterProm, configurableKeys, changeLog.NamespacesChanged)

	// Unknown API paths get a JSON 404 rather than the UI.
	apiRouter.HandleFunc("/api/", writeRouteNotFound)
	s.mux.Handle("/api/", middleware.Chain(apiRouter, apiMiddleware...))
	return apiRouter
}

// registerWSRoutes mounts the /ws routes and registers all WebSocket
// endpoint handlers plus the terminal session management REST endpoints
// (which live on the API mux for shared auth).
func (s *Server) registerWSRoutes(apiRouter *http.ServeMux) {
	// Create the WebSocket hub and start it. The hub manages all active
	// WebSocket connections and handles broadcasting.
	s.wsHub = ws.NewHub(s.ctx)

	// A sign-in session that ends takes its shells, log streams and watches
	// with it, closed with a code the page reads as signed out (or as the
	// sign-in having ended). Off the request that ended it: a sign-out
	// doesn't wait for the close frames.
	if s.login != nil {
		hub := s.wsHub
		s.login.OnSessionEnd(func(session string, signedOut bool) {
			reason := middleware.WSReasonSessionEnded
			if signedOut {
				reason = middleware.WSReasonSignedOut
			}
			util.SafeGoNamed("close-sign-in-sockets", func() { hub.CloseSignIn(session, reason) })
		})
		// What is typed into a shell is use of the session, as a request is:
		// a tab in the background makes none.
		hub.OnUse(s.login.Touch)
	}

	// Register WebSocket metrics explicitly, when metrics are served (mirrors
	// metrics.RegisterMetrics() in main for core app metrics).
	if s.config.MetricsEnabled {
		ws.RegisterWSMetrics()
	}

	// Create WebSocket handlers with real Kubernetes clients.
	s.wsHandlers = ws.NewHandlers(
		s.wsHub,
		s.kubeManager.Clientset(),
		s.kubeManager.StreamClientset(),
		s.kubeManager.RESTConfig(),
		s.kubeManager.DynamicClient(),
		s.kubeManager,
	)
	s.wsHandlers.ConfigureLocalShell(ws.LocalShellConfig{
		On:     s.localShellAllowed(),
		Off:    s.localShellOff,
		Tmux:   s.config.EnableTmux,
		Listen: s.config.ListenAddr(),
	})
	s.wsHandlers.SetNodeShells(s.nodeShells, s.config.EnableNodeShell, s.config.NodeShellNamespace)

	wsRouter := http.NewServeMux()
	s.mux.Handle("/ws/", middleware.Chain(wsRouter,
		// Refusals below close the socket with a code the page can read.
		middleware.WithWSRefuser(ws.Refuse),
		middleware.AuthMiddleware(s.authContext(), middleware.AuthConfig{
			AuthMode:       s.config.AuthMode,
			Validator:      s.oidcValidator,
			CacheTTL:       s.config.AuthCacheTTL,
			CacheMax:       s.config.AuthCacheMax,
			TrustedProxies: s.trustedProxies,
			Sessions:       s.sessionAuthenticator(),
		}),
		middleware.ImpersonationMiddleware,
		middleware.ReadOnly(s.config.ReadOnly),
		// Browsers can't set headers on a WebSocket, so the URL carries the
		// tab's session (sid) and the cluster it shows (ctx).
		session.WebSocketMiddleware(s.sessionRegistry),
		api.ClientsMiddleware(s.kubeManager, s.sessionRegistry),
		ws.SessionGuard,
	))
	wsRouter.HandleFunc("/ws/", writeRouteNotFound)

	wsRouter.HandleFunc("GET /ws/exec", s.wsHandlers.HandleExec)
	wsRouter.HandleFunc("GET /ws/logs", s.wsHandlers.HandleLogs)
	wsRouter.HandleFunc("GET /ws/watch", s.wsHandlers.HandleWatch)
	wsRouter.HandleFunc("GET /ws/local-shell", s.wsHandlers.HandleLocalShell)

	removeTerminalSnapshots(s.config.DataDir)

	// Wire the WebSocket client-update callback into the API handler so that
	// context switches propagate to WS handlers (terminal, logs, watch).
	s.apiHandler.SetWSUpdateFunc(s.wsHandlers.UpdateClients)
	// When the kubeconfig changes under KubeGlass, what was built from the
	// current context's clients takes the new ones, and the WebSockets of
	// clients retired end with a reason the page knows: it opens a watch or
	// log stream again on the new clients, or says the cluster is gone.
	s.kubeManager.OnCurrentChanged(s.apiHandler.FollowCurrentClients)
	s.kubeManager.OnRetired(func(r k8s.RetiredClients) {
		s.wsHub.CloseRetired(r)
		s.apiHandler.EndForwardsOf(r)
	})
	s.apiHandler.SetLocalShellChecker(func() (bool, string) {
		return s.wsHandlers.IsLocalShellEnabled(), s.wsHandlers.LocalShellOff()
	})
	s.wsHandlers.SetStopCh(s.stopCh)
}

// terminalSnapshotsFile is a file in the data directory that KubeGlass
// doesn't use. It can hold local shells' scrollback, what was typed and
// printed in them, so startup deletes it.
const terminalSnapshotsFile = "terminal-snapshots.bolt"

// removeTerminalSnapshots deletes terminalSnapshotsFile from the data
// directory, if it is there.
func removeTerminalSnapshots(dataDir string) {
	if dataDir == "" {
		return
	}
	path := filepath.Join(dataDir, terminalSnapshotsFile)
	switch err := os.Remove(path); {
	case err == nil:
		log.Info().Str("path", path).Msg("Removed the terminal snapshots file, which KubeGlass no longer uses")
	case !errors.Is(err, fs.ErrNotExist):
		log.Warn().Err(err).Str("path", path).Msg("Couldn't remove the terminal snapshots file, which KubeGlass no longer uses")
	}
}

// Start begins listening for HTTP(S) connections.
//
// Blocks until the server is shut down. Returns an error if the
// server fails to start (e.g., port already in use) but NOT if Shutdown() is
// called (that returns http.ErrServerClosed, which we filter out).
func (s *Server) Start() error {
	return s.serve(nil)
}

// serve serves on ln, or listens on the configured address when ln is nil.
func (s *Server) serve(ln net.Listener) error {
	addr := s.httpServer.Addr
	if ln != nil {
		addr = ln.Addr().String()
	}
	log.Info().
		Str("addr", addr).
		Bool("tls", s.config.TLSEnabled).
		Msg("Starting KubeGlass HTTP server")

	var err error
	if s.config.TLSEnabled {
		// The pair is read now, so a bad one stops start-up, and again when
		// its files change, so a renewed certificate is served without a
		// restart.
		certs, certErr := newCertReloader(s.config.TLSCert, s.config.TLSKey, s.tlsReloadInterval)
		if certErr != nil {
			return fmt.Errorf("server failed: %w", certErr)
		}
		// Apply a hardened TLS configuration: TLS 1.3 minimum. With TLS 1.3,
		// cipher suite selection is handled automatically by the Go runtime
		// (the CipherSuites field is ignored), ensuring only AEAD ciphers
		// with forward secrecy are used.
		s.httpServer.TLSConfig = &tls.Config{
			MinVersion:     tls.VersionTLS13,
			GetCertificate: certs.GetCertificate,
		}
		if ln != nil {
			err = s.httpServer.ServeTLS(ln, "", "")
		} else {
			err = s.httpServer.ListenAndServeTLS("", "")
		}
	} else if ln != nil {
		err = s.httpServer.Serve(ln)
	} else {
		// Serve without TLS. This is common when running behind a reverse proxy
		// (NGINX, Envoy, Cloudflare Tunnel) that terminates TLS.
		err = s.httpServer.ListenAndServe()
	}

	// ErrServerClosed is the expected error when Shutdown() is called.
	if err != nil && err != http.ErrServerClosed {
		return fmt.Errorf("server failed: %w", err)
	}

	return nil
}

// Run starts the HTTP(S) server with the given context's values propagated
// to all request handlers via [http.Server.BaseContext]. Their contexts
// end when [Server.Shutdown] stops taking requests, after its delay, so
// in-flight handlers can abort long-running operations (Kubernetes API
// calls, etc.) rather than wait for their own timeouts; until then, as
// during the delay after SIGTERM, they run on.
//
// Run blocks until the server is shut down. It returns nil on clean shutdown
// (via [Server.Shutdown]) and a non-nil error if the listener encounters a
// fatal error (e.g. port conflict, TLS misconfiguration).
func (s *Server) Run(ctx context.Context) error {
	return s.Serve(ctx, nil)
}

// Serve is Run on a listener the caller has already opened. A nil ln makes
// it listen on the configured address.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	base, end := context.WithCancel(context.WithoutCancel(ctx))
	s.requestsMu.Lock()
	s.endRequests = end
	s.requestsMu.Unlock()
	s.httpServer.BaseContext = func(_ net.Listener) context.Context { return base }
	return s.serve(ln)
}

// endRequestContexts ends the contexts of the requests being served.
func (s *Server) endRequestContexts() {
	s.requestsMu.Lock()
	defer s.requestsMu.Unlock()
	if s.endRequests != nil {
		s.endRequests()
	}
}

// sessionAuthenticator returns the sign-in sessions for the auth
// middleware, or nil in modes without them. (A nil *login.Manager in the
// interface would not compare equal to nil.)
func (s *Server) sessionAuthenticator() middleware.SessionAuthenticator {
	if s.login == nil {
		return nil
	}
	return s.login
}

// authContext returns a context.Context that is canceled when the server's
// stopCh is closed. This is used to propagate shutdown signals to background
// goroutines started by middleware (e.g. the token-cache cleanup loop).
func (s *Server) authContext() context.Context {
	return s.ctx
}

// Shutdown gracefully stops the server within the deadline of the provided
// context. The caller is responsible for setting an appropriate timeout.
//
// Shutdown sequence:
//  1. /readyz fails, so the pod leaves the Service's endpoints; the server
//     serves on for the shutdown delay (WithShutdownDelay, at most half the
//     budget), while endpoints and load balancers catch up.
//  2. Stop accepting new HTTP connections, end the requests' contexts and
//     wait for in-flight requests (up to a third of what is left of the
//     budget, then they are closed).
//  3. Drain active WebSocket connections, which step 2 doesn't wait for.
//  4. Stop background goroutines and the API handler's subsystems.
//  5. Wait for running Helm operations; a few seconds before the deadline,
//     stop those still running, so Helm marks their releases failed rather
//     than leaving them pending.
//  6. Close the store, which every step before may still write to.
//
// The timeout should be less than the pod's terminationGracePeriodSeconds;
// the chart sets it 5 seconds lower (KUBEGLASS_DRAIN_TIMEOUT).
func (s *Server) Shutdown(ctx context.Context) error {
	log.Info().Msg("Initiating graceful server shutdown")
	s.draining.Store(true)

	// One deadline for every phase, so they share the time rather than
	// each having a timeout of its own.
	deadline, hasDeadline := ctx.Deadline()
	if !hasDeadline {
		deadline = time.Now().Add(shutdownFallbackTimeout)
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}

	// Phase 1: readiness fails from here on. Requests still arrive until
	// the endpoints drop this pod, so they are served for the delay.
	if delay := min(s.shutdownDelay, time.Until(deadline)/2); delay > 0 {
		log.Info().Dur("delay", delay).Msg("Readiness fails; serving on until the endpoints drop this server")
		select {
		case <-time.After(delay):
		case <-ctx.Done():
		}
	}

	// Phase 2: in-flight requests. Their contexts end now, so most return
	// at once.
	s.endRequestContexts()
	for _, f := range s.onStopServing {
		f()
	}
	httpCtx, httpCancel := context.WithTimeout(ctx, max(time.Until(deadline)/3, wsDrainMinBudget))
	shutdownErr := s.httpServer.Shutdown(httpCtx)
	httpCancel()
	if shutdownErr != nil {
		log.Error().Err(shutdownErr).Msg("Requests still running at shutdown - closing their connections")
		shutdownErr = errors.Join(fmt.Errorf("graceful shutdown failed: %w", shutdownErr), s.httpServer.Close())
	}

	// Phase 3: WebSockets, which are hijacked connections.
	if s.wsHub != nil {
		drainCtx, drainCancel := context.WithTimeout(ctx, max(time.Until(deadline)/3, wsDrainMinBudget))
		s.wsHub.Drain(drainCtx)
		drainCancel()
	}

	// Phase 4: background goroutines (rate limiter and session cleanup)
	// and the API handler's subsystems: the search engine, the alert
	// manager and port forwards.
	close(s.stopCh)
	s.cancel()
	s.shutdownWg.Wait()
	if s.apiHandler != nil {
		s.apiHandler.Close()
	}
	if s.oidcValidator != nil {
		s.oidcValidator.Close()
	}

	// Phase 5: Helm operations, which run apart from their requests.
	if s.helm != nil {
		helmCtx, helmCancel := context.WithDeadline(ctx, deadline.Add(-shutdownStoreReserve))
		s.helm.Wait(helmCtx, deadline.Add(-helmStopReserve))
		helmCancel()
	}

	// Phase 6: the store (bbolt) for drift results, policies, inventory,
	// the change log and the usage history, last.
	if s.usageSampler != nil {
		s.usageSampler.Save()
	}
	if s.store != nil {
		if err := s.store.Close(); err != nil {
			log.Error().Err(err).Msg("Error closing persistence store")
		}
	}

	if shutdownErr != nil {
		return shutdownErr
	}
	log.Info().Msg("Server shut down gracefully")
	return nil
}

// Route Handlers - Infrastructure

// handleHealthz is the liveness probe endpoint.
//
// Kubernetes calls this to determine whether the pod should be restarted.
// It should return 200 if the server process is alive, regardless of whether
// it can actually serve traffic (that's what readyz is for).
//
// We keep this deliberately simple - if the HTTP server can respond, it's alive.
func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	w.Header().Set(version.HTTPHeader, version.GetVersionInfo().Version)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")
	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]string{"status": "ok"}); err != nil {
		log.Error().Err(err).Msg("Failed to encode healthz response")
	}
}

// handleReadyz is the readiness probe endpoint.
//
// Kubernetes calls this to determine whether the pod should receive traffic.
//
// If this returns non-200, Kubernetes removes the pod from the Service endpoints
// (no traffic is routed to it) but does NOT restart it.
func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-cache, no-store, must-revalidate")

	// Shutting down: the pod should leave the Service's endpoints.
	if s.draining.Load() {
		w.WriteHeader(http.StatusServiceUnavailable)
		if err := json.NewEncoder(w).Encode(map[string]string{"status": "shutting down"}); err != nil {
			log.Error().Err(err).Msg("Failed to encode readyz response")
		}
		return
	}

	// If the KubeManager is not initialized, the server cannot serve traffic.
	if s.kubeManager == nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		resp := map[string]interface{}{
			"status": "not ready",
			"components": map[string]string{
				"kubernetes": "not initialized",
			},
		}
		if err := json.NewEncoder(w).Encode(resp); err != nil {
			log.Error().Err(err).Msg("Failed to encode readyz response")
		}
		return
	}

	// Check Kubernetes API server connectivity with a bounded timeout
	// to prevent the readiness probe from hanging indefinitely.
	healthCtx, healthCancel := context.WithTimeout(r.Context(), readyzK8sTimeout)
	defer healthCancel()

	if err := s.kubeManager.CheckHealth(healthCtx); err != nil {
		w.WriteHeader(http.StatusServiceUnavailable)
		resp := map[string]interface{}{
			"status": "not ready",
			"components": map[string]string{
				"kubernetes": "unreachable",
			},
		}
		if err := json.NewEncoder(w).Encode(resp); err != nil {
			log.Error().Err(err).Msg("Failed to encode readyz response")
		}
		return
	}

	// Build a detailed health report with component-level status.
	// Operators can quickly identify which subsystem is degraded.
	components := map[string]string{
		"kubernetes": "ok",
	}

	// A configured Prometheus is reported, never waited for: the
	// dashboard works without metrics, and one that hangs would take the
	// probe past its timeout. "degraded" tells "metrics broken" from
	// "metrics not configured".
	overallStatus := "ready"
	if s.config.PrometheusURL != "" {
		switch s.promHealth.Load() {
		case promOK:
			components["prometheus"] = "ok"
		case promUnavailable:
			components["prometheus"] = "unavailable"
			overallStatus = "degraded"
		default:
			components["prometheus"] = "not checked yet"
		}
	}

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"status":     overallStatus,
		"components": components,
	}); err != nil {
		log.Error().Err(err).Msg("Failed to encode readyz response")
	}
}

// watchPrometheus checks the configured Prometheus now and every
// promCheckInterval until shutdown, for /readyz to report.
func (s *Server) watchPrometheus() {
	ticker := time.NewTicker(promCheckInterval)
	defer ticker.Stop()
	for {
		s.checkPrometheus(s.ctx)
		select {
		case <-s.ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// checkPrometheus asks the configured Prometheus whether it is healthy and
// keeps the answer for /readyz. When it stops answering, that is logged
// once: in a cluster, most often the chart's NetworkPolicy keeps
// KubeGlass from reaching it.
func (s *Server) checkPrometheus(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, promCheckTimeout)
	defer cancel()
	url := s.config.PrometheusURL
	err := s.pingPrometheus(ctx, url)
	if errors.Is(err, context.Canceled) {
		return // shutting down
	}
	if err == nil {
		if s.promHealth.Swap(promOK) == promUnavailable {
			log.Info().Str("url", url).Msg("The configured Prometheus answers again")
		}
		return
	}
	if s.promHealth.Swap(promUnavailable) != promUnavailable {
		log.Warn().Err(err).Str("url", url).
			Msg("The configured Prometheus does not answer its health check, so /readyz says degraded and its metrics are missing. " +
				"With the chart's NetworkPolicy, let KubeGlass reach it with networkPolicy.additionalEgress")
	}
}

// pingPrometheus asks Prometheus at url for /-/healthy.
func (s *Server) pingPrometheus(ctx context.Context, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/-/healthy", nil)
	if err != nil {
		return err
	}
	resp, err := s.promHealthClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10)) // drained for the connection's reuse
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("/-/healthy answered %d", resp.StatusCode)
	}
	return nil
}

// Static file serving for the embedded web UI.

// serveFrontend configures the router to serve the embedded web UI.
//
// The frontend is a Single Page Application (SPA), which means:
//   - All static assets (JS, CSS, images) are served from their exact paths.
//   - ALL other GET requests that don't match an API route should return index.html
//     so the client-side router can handle them, except under assets/,
//     where a file that isn't there is a 404 (frontend.UI).
//
// This "try files -> fallback to index.html" pattern is the standard way to serve
// SPAs from a Go backend. It's equivalent to nginx's try_files directive.
func (s *Server) serveFrontend() {
	// Strip the embedded directory prefix to get a clean filesystem root.
	// The embed.FS includes the "dist" directory prefix, so we use fs.Sub
	// to strip it and get a filesystem rooted at the dist/ contents.
	distFS := s.ui
	if distFS == nil {
		var err error
		if distFS, err = fs.Sub(frontend.DistFS, "dist"); err != nil {
			log.Error().Err(err).Msg("Failed to create sub-filesystem for the web UI; it will not be served")
			return
		}
	}

	// Pre-read index.html at startup so we don't hit the embedded FS on every
	// SPA-fallback request. This turns the hot path into a simple byte copy.
	cachedIndex, err := fs.ReadFile(distFS, "index.html")
	if err != nil {
		log.Warn().Err(err).Msg("No index.html found in embedded frontend - SPA fallback will be unavailable")
	}
	if cachedIndex != nil {
		// The page's URLs and the base path the app reads.
		cachedIndex = frontend.Index(cachedIndex, s.basePath(), version.GetVersionInfo().Version)
		// Tell the UI a live server answered, so it skips asking whether this
		// is the demo or setup server and starts loading data at once.
		cachedIndex = bytes.Replace(cachedIndex, []byte("<head>"), []byte(`<head><meta name="kubeglass-mode" content="live">`), 1)
	}

	// The embedded files, gzip-encoded where the build compressed them,
	// and index.html for every other path, for the app's router. Panels of
	// the extensions file may frame the origins it allows.
	ui := frontend.NewUI(distFS, cachedIndex, func() string { return frontend.ContentSecurityPolicy(s.frameOrigins()) })
	s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		// API and WebSocket paths never fall back to the UI: a client calling
		// a missing endpoint should get a JSON error, not index.html.
		if isBackendPath(r.URL.Path) {
			writeRouteNotFound(w, r)
			return
		}
		ui.ServeHTTP(w, r)
	})

	log.Info().Str("base_path", s.basePath()+"/").Msg("Web UI served")
}

// basePath is the path KubeGlass is served under, "" for the root.
func (s *Server) basePath() string {
	if s.config == nil {
		return ""
	}
	return s.config.BasePath
}

// alertChannels returns the alert destinations from the current settings, so
// changes made on the Settings page apply to the next alert.
func (s *Server) alertChannels() []alert.Channel {
	cfg := s.settingsManager.Current()
	logger := log.With().Str("component", "alerts").Logger()
	channels := []alert.Channel{&alert.LogChannel{Logger: logger}}
	if cfg.AlertWebhookEnabled && cfg.AlertWebhookURL != "" {
		channels = append(channels, &alert.WebhookChannel{URL: cfg.AlertWebhookURL, Logger: logger})
	}
	if cfg.AlertSlackEnabled && cfg.AlertSlackWebhookURL != "" {
		channels = append(channels, &alert.SlackChannel{WebhookURL: cfg.AlertSlackWebhookURL, Logger: logger})
	}
	return channels
}

// isBackendPath reports whether path belongs to the API or WebSocket routes.
func isBackendPath(path string) bool {
	for _, prefix := range []string{"/api", "/ws", "/auth"} {
		if path == prefix || strings.HasPrefix(path, prefix+"/") {
			return true
		}
	}
	return false
}

// writeRouteNotFound answers requests that match no API route. The router
// also ends up here when the path exists but the method does not.
func writeRouteNotFound(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":   "not_found",
		"message": "No API route for " + r.Method + " " + r.URL.Path,
	})
}

// ownClients is KubeGlass's own clients for cluster ("" for the default
// one) as they are now, for a reader that follows them.
func ownClients(km *k8s.KubeManager, cluster string) metrics.ClientsSource {
	return func() (kubernetes.Interface, *rest.Config, uint64, error) {
		c, err := km.ClientsFor(cluster, "", nil)
		if err != nil {
			return nil, nil, 0, err
		}
		return c.Clientset, c.Config, c.ID(), nil
	}
}

// connectPrometheus returns a client for the configured Prometheus, or for one
// found in the cluster, and what it has. Only the first attempt warns. A discovered Prometheus is only used
// if it answers queries (it can be found but unreachable without the
// services/proxy permission). One without node-exporter or cAdvisor metrics
// is still used for PromQL and alerts; the metrics it lacks come from
// metrics-server.
func (s *Server) connectPrometheus(first bool) (*metrics.PrometheusClient, metrics.PrometheusInfo) {
	ctx, cancel := context.WithTimeout(s.ctx, 10*time.Second)
	defer cancel()
	// Later attempts say why they failed only in the debug log.
	warn := log.Warn
	if !first {
		warn = log.Debug
	}
	if url := s.config.PrometheusURL; url != "" {
		prom, err := metrics.NewPrometheusClient(s.ctx, url, nil)
		if err != nil {
			log.Warn().Err(err).Str("url", url).Msg("Cannot use the configured Prometheus")
			return nil, metrics.PrometheusInfo{}
		}
		info, err := metrics.ProbePrometheus(ctx, prom, url)
		if err != nil {
			// Someone set it, so it is used even if it doesn't answer yet.
			log.Warn().Err(err).Str("url", url).Msg("The configured Prometheus does not answer; using it anyway")
			info = metrics.PrometheusInfo{Location: url, NodeMetrics: true, ContainerMetrics: true}
		}
		logPrometheus(info, "Using the configured Prometheus")
		return prom, info
	}

	svc, found, err := k8s.FindService(ctx, s.kubeManager.Clientset(), k8s.PrometheusQuery)
	if err != nil || !found {
		if err != nil {
			log.Debug().Err(err).Msg("Could not look for Prometheus in the cluster")
		}
		return nil, metrics.PrometheusInfo{}
	}
	baseURL, client, err := k8s.ServiceProxy(s.kubeManager.RESTConfig(), svc, 30*time.Second)
	if err != nil {
		warn().Err(err).Stringer("service", svc).Msg("Found Prometheus but not using it; using metrics-server")
		return nil, metrics.PrometheusInfo{}
	}
	prom, err := metrics.NewPrometheusClient(s.ctx, baseURL, client)
	if err != nil {
		warn().Err(err).Stringer("service", svc).Msg("Cannot use the Prometheus found in the cluster")
		return nil, metrics.PrometheusInfo{}
	}
	info, err := metrics.ProbePrometheus(ctx, prom, svc.Namespace+"/"+svc.Name)
	if err != nil {
		prom.Close()
		warn().Err(err).Stringer("service", svc).Msg("Found Prometheus but it does not answer; using metrics-server")
		return nil, metrics.PrometheusInfo{}
	}
	logPrometheus(info, "Using the Prometheus found in the cluster")
	return prom, info
}

// logPrometheus says which metrics the Prometheus in use serves.
func logPrometheus(info metrics.PrometheusInfo, msg string) {
	ev := log.Info().Str("prometheus", info.Location).Bool("node_metrics", info.NodeMetrics).Bool("container_metrics", info.ContainerMetrics)
	switch {
	case info.NodeMetrics && info.ContainerMetrics:
		ev.Msg(msg)
	case info.ContainerMetrics:
		ev.Msg(msg + " for pods and queries; node usage comes from metrics-server (no node-exporter)")
	case info.NodeMetrics:
		ev.Msg(msg + " for nodes and queries; pod usage comes from metrics-server (no cAdvisor metrics)")
	default:
		ev.Msg(msg + " for queries and alerts; usage comes from metrics-server (it has no node or container metrics)")
	}
}

// frameOrigins are the sites the extensions file lets panels frame.
func (s *Server) frameOrigins() []string {
	if s.extensions == nil {
		return nil
	}
	return s.extensions.Get().AllowedOrigins
}

// Why --local-shell didn't turn the shell on this computer on: the codes
// /api/v1/cluster/info answers in localShellOff, which Settings explains.
const (
	localShellOffAuthMode  = "auth_mode"
	localShellOffInCluster = "in_cluster"
	localShellOffReadOnly  = "read_only"
	localShellOffExposed   = "exposed"
	localShellOffWindows   = "windows"
)

// goos is the system KubeGlass runs on.
var goos = runtime.GOOS

// localShellAllowed reports whether to offer a shell on this computer
// (--local-shell). Only where the one person who can reach KubeGlass is the
// one who started it: local auth mode, listening on this computer only,
// outside a cluster, and not read-only. When --local-shell asked for it
// and it stays off, localShellOff and localShellWhy say why.
func (s *Server) localShellAllowed() bool {
	s.localShellOff, s.localShellWhy = "", ""
	if !s.config.EnableLocalShell {
		return false
	}
	switch {
	case goos == "windows":
		// No PTY to start a shell in: creack/pty has no ConPTY.
		s.localShellOff, s.localShellWhy = localShellOffWindows, "it isn't available on Windows yet"
	case s.config.AuthMode != "local":
		s.localShellOff, s.localShellWhy = localShellOffAuthMode, "it needs auth_mode local, where only the person who started KubeGlass can reach it"
	case s.kubeManager != nil && s.kubeManager.IsInCluster():
		s.localShellOff, s.localShellWhy = localShellOffInCluster, "KubeGlass runs in a cluster, where a shell would run in its own container"
	case s.config.ReadOnly:
		s.localShellOff, s.localShellWhy = localShellOffReadOnly, "KubeGlass is read-only"
	case s.config.ListensBeyondThisComputer():
		s.localShellOff, s.localShellWhy = localShellOffExposed, fmt.Sprintf(
			"KubeGlass listens on %s with no sign-in, so other computers could run commands on this one; leave bind_address empty or set it to 127.0.0.1",
			s.config.ListenAddr())
	}
	if s.localShellOff != "" {
		log.Warn().Str("reason", s.localShellWhy).Msg("Local shell not turned on")
		return false
	}
	log.Warn().Msg("Local shell is on: the dock can run commands on this computer as the KubeGlass process")
	return true
}

// LocalShell says whether the shell on this computer is on and, when
// --local-shell asked for it and it is off, why. Call it after
// RegisterRoutes.
func (s *Server) LocalShell() (on bool, why string) {
	return s.wsHandlers != nil && s.wsHandlers.IsLocalShellEnabled(), s.localShellWhy
}
