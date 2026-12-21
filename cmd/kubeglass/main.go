// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package main is the entry point for the KubeGlass Kubernetes console.
//
// KubeGlass is a web-based Kubernetes dashboard built for power users who need
// real-time cluster visibility, CRD-aware resource browsing, shell-in-browser,
// and multi-cluster management. Ships as a single, statically-linked binary
// with the web UI embedded.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"net/http/pprof"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/api"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	mcpserver "github.com/kubeglass/kubeglass/internal/mcp"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/server"
	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/telemetry"
	"github.com/kubeglass/kubeglass/internal/util"
	"github.com/kubeglass/kubeglass/internal/version"
)

// Default values for environment-variable-driven settings that are not part
// of the core AppConfig (which lives in internal/config).
const (
	// envKeyDrainTimeout is the environment variable key for the graceful
	// shutdown drain timeout. Accepts Go duration strings (e.g. "30s", "1m")
	// or plain integer seconds.
	envKeyDrainTimeout = "KUBEGLASS_DRAIN_TIMEOUT"

	// envKeyShutdownDelay is how long shutdown keeps serving, with /readyz
	// failing, before it stops taking requests: time for the Service's
	// endpoints and load balancers to drop the pod. It is part of the drain
	// timeout. Unset, there is none; the chart sets 5 seconds.
	envKeyShutdownDelay = "KUBEGLASS_SHUTDOWN_DELAY"

	// envKeyHealthInterval is the environment variable key for the cluster
	// health-check interval.
	envKeyHealthInterval = "KUBEGLASS_HEALTH_INTERVAL"

	// defaultShutdownTimeout is the maximum time the server waits for in-flight
	// requests to complete during graceful shutdown. This MUST be less than
	// the Kubernetes terminationGracePeriodSeconds (default 30 s) so the
	// process exits cleanly before the kubelet sends SIGKILL.
	defaultShutdownTimeout = 25 * time.Second

	// defaultHealthCheckInterval is how often the background health-check
	// goroutine pings the Kubernetes API server to validate connectivity.
	defaultHealthCheckInterval = 30 * time.Second

	// healthCheckEscalationThreshold is the number of consecutive health-check
	// failures before the log severity is escalated from warn to error. This
	// ensures that transient API server blips are logged as warnings, while
	// sustained connectivity loss triggers error-level entries that Prometheus
	// alerting rules or log-based alerts can fire on.
	healthCheckEscalationThreshold = 3
)

// main parses the command line and hands off to run for the server lifecycle.
func main() {
	// "kubeglass mcp" runs the MCP stdio server and has its own flags.
	if len(os.Args) > 1 && os.Args[1] == "mcp" {
		if err := runMCPServer(); err != nil {
			fmt.Fprintf(os.Stderr, "mcp server error: %v\n", err)
			os.Exit(1)
		}
		return
	}

	flags := flag.NewFlagSet("kubeglass", flag.ContinueOnError)
	demo := flags.Bool("demo", false, "run with built-in sample data; no cluster needed")
	port := flags.Int("port", 0, "port to listen on (default 8090, or the next free one)")
	basePath := flags.String("base-path", "", "serve KubeGlass under this path, such as /kubeglass behind a shared ingress (default the root)")
	noBrowser := flags.Bool("no-browser", false, "don't open a browser tab on start")
	readOnly := flags.Bool("read-only", false, "refuse every change: no edits, deletes, scaling, shells or port forwarding")
	localShell := flags.Bool("local-shell", false, "offer a shell on this computer in the dock, set to the cluster you have open")
	verbose := flags.Bool("verbose", false, "print the full server log to the terminal")
	showVersion := flags.Bool("version", false, "print version information and exit")
	healthcheck := flags.Bool("healthcheck", false, "check the local server's /healthz and exit (for container health checks)")
	var target launchTarget
	flags.StringVar(&target.Context, "context", "", "open this kubeconfig context")
	flags.StringVar(&target.Namespace, "namespace", "", "open this namespace")
	flags.StringVar(&target.Namespace, "n", "", "short for --namespace")
	kubeconfig := flags.String("kubeconfig", "", "read this kubeconfig file instead of $KUBECONFIG or ~/.kube/config")
	configFile := flags.String("config", "", "read this config file instead of kubeglass.yaml in ~/.kubeglass, else /etc/kubeglass (env KUBEGLASS_CONFIG)")
	flags.Usage = func() {
		fmt.Fprint(flags.Output(), usageHead)
		flags.PrintDefaults()
	}
	arg, err := parseCommandLine(flags, os.Args[1:])
	var extra *extraArgsError
	switch {
	case errors.Is(err, flag.ErrHelp):
		return
	case errors.As(err, &extra):
		fmt.Fprintf(os.Stderr, "kubeglass: %v\n", err)
		os.Exit(2)
	case err != nil:
		os.Exit(2) // flag printed the error and the usage
	}
	switch arg {
	case "help":
		flags.SetOutput(os.Stdout)
		flags.Usage()
		return
	case "version":
		*showVersion = true
	case "":
	default:
		if target.Kind, target.Name, err = parseTargetArg(arg); err != nil {
			fmt.Fprintf(os.Stderr, "kubeglass: %v\n", err)
			os.Exit(2)
		}
	}
	if *kubeconfig != "" {
		if err := useKubeconfig(*kubeconfig); err != nil {
			fmt.Fprintf(os.Stderr, "kubeglass: %v\n", err)
			os.Exit(2)
		}
	}
	// The sample clusters aren't in the kubeconfig.
	if target.Context != "" && !*demo && !*showVersion && !*healthcheck {
		if err := checkContext(target.Context); err != nil {
			fmt.Fprintf(os.Stderr, "kubeglass: %v\n", err)
			os.Exit(2)
		}
	}

	// Before the health check, which reads the configuration too.
	if *configFile != "" {
		_ = os.Setenv(config.EnvConfigFile, *configFile)
	}
	// Before the health check, which asks the port given.
	if *port != 0 {
		_ = os.Setenv("KUBEGLASS_PORT", strconv.Itoa(*port))
	}
	switch {
	case *showVersion:
		version.PrintVersion(os.Stdout)
		return
	case *healthcheck:
		if err := runDockerHealthCheck(); err != nil {
			fmt.Fprintf(os.Stderr, "healthcheck failed: %v\n", err)
			os.Exit(1)
		}
		return
	case *demo:
		// config.LoadConfig reads KUBEGLASS_DEMO_MODE.
		_ = os.Setenv("KUBEGLASS_DEMO_MODE", "true")
	}
	if *basePath != "" {
		// config.LoadConfig reads and checks KUBEGLASS_BASE_PATH.
		_ = os.Setenv("KUBEGLASS_BASE_PATH", *basePath)
	}
	if *readOnly {
		// config.LoadConfig reads KUBEGLASS_READ_ONLY.
		_ = os.Setenv("KUBEGLASS_READ_ONLY", "true")
	}
	if *localShell {
		_ = os.Setenv("KUBEGLASS_ENABLE_LOCAL_SHELL", "true")
	}

	opts := runOptions{
		portChosen:  os.Getenv("KUBEGLASS_PORT") != "",
		openBrowser: shouldOpenBrowser(*noBrowser),
		// At a terminal, people get a short summary; the log goes to a file.
		quiet:      isTerminal() && !*verbose && os.Getenv("KUBERNETES_SERVICE_HOST") == "",
		target:     target,
		kubeconfig: *kubeconfig,
	}
	if err := run(opts); err != nil {
		// In quiet mode the log file has the details.
		if opts.quiet {
			fmt.Fprintf(os.Stderr, "kubeglass: %v\n", err)
		} else {
			log.Error().Err(err).Msg("fatal error - exiting")
		}
		os.Exit(1)
	}
}

// runOptions are the command-line choices that shape how run behaves.
type runOptions struct {
	portChosen  bool // the user picked the port with --port or KUBEGLASS_PORT, so don't move to another
	openBrowser bool
	quiet       bool // print a summary instead of the log
	// target is the page to open: a cluster, namespace or kind from the
	// command line.
	target     launchTarget
	kubeconfig string // --kubeconfig, already in $KUBECONFIG
}

// run contains the main application lifecycle. It is extracted from main()
// so that deferred cleanup functions execute on error returns, and so the
// startup sequence is testable without calling os.Exit.
func run(opts runOptions) error {
	// Record process start time so we can report total startup duration.
	startTime := time.Now()

	// PHASE 2 - Configuration
	//
	// Configuration must load first because every subsequent subsystem
	// depends on it (log level, port, auth mode, TLS toggles, etc.).
	//
	// Priority order (highest -> lowest):
	//   1. Environment variables (KUBEGLASS_*)
	//   2. Config file (--config, else kubeglass.yaml in ~/.kubeglass, else /etc/kubeglass)
	//   3. Compiled-in defaults
	//
	// If config loading fails we cannot even initialize the logger properly,
	// so we fall back to fmt.Fprintf for the error message.
	cfg, configWarnings, err := config.LoadConfig()
	if err != nil {
		return fmt.Errorf("failed to load configuration: %w", err)
	}
	k8s.SetClientRateLimits(cfg.KubeQPS, cfg.KubeBurst)

	// The shutdown and health-check timings come from the environment, apart
	// from AppConfig: they belong to the process, not to what it serves.
	drainTimeout, shutdownDelay, healthInterval := lifecycleDurations()

	// PHASE 3 - Structured Logging (rs/zerolog)
	logs := initLogger(cfg, opts.quiet)

	// Apply settings saved from the Settings page on top of the environment
	// config. Log level changes take effect immediately.
	settings := config.NewSettingsManager(cfg)
	setLogLevel(cfg.LogLevel)
	settings.OnChange(func(c *config.AppConfig) { setLogLevel(c.LogLevel) })

	// Log any configuration warnings now that the logger is initialized.
	// Validate() collects warnings without logging them directly, so callers
	// are responsible for emitting them once the logger is ready.
	if cfg.ConfigFile != "" {
		log.Info().Str("file", cfg.ConfigFile).Msg("Loaded config file")
	} else {
		log.Info().Msg("No config file: using defaults and environment variables")
	}
	for _, w := range configWarnings {
		log.Warn().Msg(w)
	}

	// Emit the first structured log line - useful to verify that the logger
	// is working and to record the exact build that is running.
	vInfo := version.GetVersionInfo()
	log.Info().
		Str("version", vInfo.Version).
		Str("commit", vInfo.Commit).
		Str("build_date", vInfo.BuildDate).
		Str("go_version", runtime.Version()).
		Str("platform", fmt.Sprintf("%s/%s", runtime.GOOS, runtime.GOARCH)).
		Int("port", cfg.Port).
		Str("log_level", cfg.LogLevel).
		Str("auth_mode", cfg.AuthMode).
		Bool("tls", cfg.TLSEnabled).
		Bool("metrics", cfg.MetricsEnabled).
		Bool("demo_mode", cfg.DemoMode).
		Dur("drain_timeout", drainTimeout).
		Dur("shutdown_delay", shutdownDelay).
		Dur("health_interval", healthInterval).
		Msg("KubeGlass starting")

	// PHASE 4 - Signal Handling
	//
	// We create a signal-aware context as early as possible so every
	// subsystem launched hereafter can react to cancellation.
	//
	// Signals handled:
	//   SIGINT  - Developer pressing Ctrl+C during local development.
	//   SIGTERM - Kubernetes kubelet sending the termination signal during
	//             pod shutdown (rolling update, node drain, scale-down).
	//   SIGHUP  - The terminal KubeGlass was started from was closed.
	//
	// When any of them is received the context is canceled, which
	// triggers the graceful shutdown sequence in Phase 8.
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()

	// What requests rely on (discovery, the health checks, the list cache)
	// runs until shutdown stops taking requests, after its delay, not until
	// the signal: lists served during the delay would each start an informer
	// nothing stops.
	serving, stopServing := context.WithCancel(context.WithoutCancel(ctx))
	defer stopServing()

	log.Info().
		Str("signals", "SIGINT, SIGTERM, SIGHUP").
		Msg("signal handler registered")

	// PHASE 4b - OpenTelemetry Tracing (optional)
	//
	// When KUBEGLASS_OTEL_ENABLED=true and an OTLP endpoint is configured,
	// InitTracer installs a TracerProvider with OTLP gRPC export,
	// probabilistic sampling, and W3C TraceContext propagation. When disabled,
	// the returned ShutdownFunc is a zero-cost no-op.
	otelShutdown, err := telemetry.InitTracer(telemetry.TracerConfig{
		Enabled:        cfg.OTelEnabled,
		Endpoint:       cfg.OTelEndpoint,
		ServiceName:    cfg.OTelServiceName,
		ServiceVersion: vInfo.Version,
		SampleRate:     cfg.OTelSampleRate,
		Insecure:       cfg.OTelInsecure,
	})
	if err != nil {
		return fmt.Errorf("failed to initialize OpenTelemetry tracer: %w", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := otelShutdown(shutdownCtx); err != nil {
			log.Error().Err(err).Msg("telemetry: failed to shut down tracer")
		}
	}()

	// Bind the port before anything talks to a cluster, so the UI is up at
	// once whatever state the clusters are in.
	ln, err := listen(ctx, cfg, opts.portChosen || cfg.PortInConfigFile)
	if errors.Is(err, errAlreadyRunning) {
		url := launchURL(cfg, opts.target)
		fmt.Printf("KubeGlass is already running at %s\n", url)
		if opts.kubeconfig != "" {
			fmt.Printf("It keeps the kubeconfig it was started with; stop it to use %s.\n", opts.kubeconfig)
		}
		if opts.openBrowser {
			openBrowser(url)
		}
		return nil
	}
	if err != nil {
		return err
	}
	// Only now that the port is ours, and then the data directory: a
	// second kubeglass that found one already running, on this port or on
	// the data directory, must not rotate that one's log.
	dataStore, logPath, err := claimDataDir(cfg, logs)
	if err != nil {
		_ = ln.Close()
		return err
	}
	if dataStore != nil {
		defer func() {
			if err := dataStore.Close(); err != nil {
				log.Error().Err(err).Msg("error closing persistence store")
			}
		}()
	}
	ui := newAnnouncer(cfg, opts, logPath, configWarnings)

	// DEMO MODE - Skip phases 5-6 and run a lightweight frontend-only server.
	//
	// In demo mode the backend serves the embedded frontend with a flag that
	// activates the client-side demo-data layer (1 300+ lines of realistic
	// mock Kubernetes resources). No cluster connection is needed. All
	// mutating API routes are disabled.
	//
	// This path exists so that `brew install kubeglass/tap/kubeglass` and then
	// `kubeglass --demo` give new users an instant, zero-dependency preview of
	// the UI.
	if cfg.DemoMode {
		return runDemoMode(ctx, cfg, ln, ui, drainTimeout, startTime)
	}

	// PHASE 5 - Kubernetes Client (Hybrid Authentication)
	//
	// KubeManager performs the hybrid detection strategy:
	//
	//   1. Try rest.InClusterConfig()
	//      Succeeds when the binary runs inside a Kubernetes pod with a
	//      service-account token mounted at the well-known path
	//      /var/run/secrets/kubernetes.io/serviceaccount.
	log.Info().Msg("initializing Kubernetes client")

	kubeManager, err := k8s.NewKubeManager()
	if err != nil {
		// No usable kubeconfig: serve a setup screen until there is one.
		kubeManager, err = waitForCluster(ctx, cfg, ln, ui, err)
		if errors.Is(err, context.Canceled) {
			return nil // stopped with Ctrl+C before a cluster appeared
		}
		if err != nil {
			return err
		}
		// The setup server closed the listener; take the same port again.
		if ln, err = new(net.ListenConfig).Listen(ctx, "tcp", cfg.ListenAddr()); err != nil {
			return err
		}
	}

	// --context: start on that cluster, so new sessions open there.
	if want := opts.target.Context; want != "" && want != kubeManager.CurrentContext() {
		if err := kubeManager.SwitchContext(want); err != nil {
			return fmt.Errorf("can't open context %q: %w", want, err)
		}
	}

	// Log which authentication mode was detected. This is critically useful
	// for debugging connectivity issues in production - operators can
	// immediately see whether the pod picked up in-cluster credentials or
	// fell back to a mounted kubeconfig.
	if kubeManager.IsInCluster() {
		log.Info().
			Str("context", kubeManager.CurrentContext()).
			Msg("kubernetes auth: in-cluster mode (service account credentials)")
	} else {
		log.Info().
			Str("context", kubeManager.CurrentContext()).
			Msg("kubernetes auth: kubeconfig mode (external cluster access)")
	}

	// PHASE 6 - API Resource Discovery
	//
	// The discovery subsystem queries the API server for all available
	// resource types (including CRDs) and caches the result. A background
	// goroutine refreshes the cache periodically (default: every 5 min)
	// so newly-installed CRDs appear in the UI without a restart.
	//
	// This powers:
	//   - The resource browser sidebar in the frontend.
	//   - "Kind" dropdowns and auto-complete in the command palette.
	//   - Automatic adaptation when switching between heterogeneous clusters
	//     (e.g. one with Istio CRDs, another without).
	log.Info().Msg("starting API resource discovery")

	discovery := k8s.NewResourceDiscovery(kubeManager.Clientset())
	discovery.SetCircuitBreaker(kubeManager.CircuitBreaker())
	discovery.Start(serving)
	defer func() {
		// Use a bounded context for discovery shutdown to prevent hanging
		// indefinitely if the background refresh goroutine is stuck on a
		// slow Kubernetes API call.
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()

		// discovery.Stop() cancels its internal context and waits for the
		// background goroutine via sync.WaitGroup. The stopCtx timeout is
		// a safety net in case the goroutine doesn't exit promptly.
		doneCh := make(chan struct{})
		util.SafeGoNamed("discovery-shutdown", func() {
			discovery.Stop()
			close(doneCh)
		})
		select {
		case <-doneCh:
			// Clean shutdown.
		case <-stopCtx.Done():
			log.Warn().Msg("discovery.Stop() timed out after 5s - proceeding with shutdown")
		}
	}()

	log.Info().
		Int("resources", len(discovery.Resources())).
		Int("groups", len(discovery.Groups())).
		Msg("initial resource discovery complete")

	// Register Prometheus metrics before the server starts accepting
	// requests. This ensures the /metrics endpoint returns meaningful data
	// from the very first scrape.
	if cfg.MetricsEnabled {
		metrics.RegisterMetrics()
		log.Info().Msg("prometheus metrics registered")
	}

	// Health-Check Goroutine
	//
	// A background goroutine that periodically validates cluster connectivity
	// by issuing a lightweight server-version request to the API server.
	//
	// Purposes:
	//   - Surface stale / broken connections in logs before users notice.
	//   - Provide a "last successful probe" timestamp for the readiness
	//     endpoint to reference.
	//   - Ensure connection pooling stays warm (avoids cold-start latency
	//     on the first real request after a long idle period).
	//
	// The goroutine respects the parent context and exits cleanly on
	// shutdown.
	util.SafeGoNamed("health-check", func() {
		runHealthCheck(serving, kubeManager, healthInterval)
	})

	// Informers behind lists and watches; idle ones are stopped.
	util.SafeGoNamed("list-cache", func() { kubeManager.ListCache().Run(serving) })
	// Clients follow the kubeconfig as it changes, on a goroutine of their
	// own: no request waits on the files.
	util.SafeGoNamed("kubeconfig-follow", func() { kubeManager.FollowKubeconfigUntil(serving) })
	// On your own machine there is one identity, so start the informers the
	// first page needs now rather than when it asks.
	if cfg.AuthMode == "local" {
		util.SafeGoNamed("list-cache-warm", func() {
			if c, err := kubeManager.ClientsFor("", "", nil); err == nil {
				kubeManager.ListCache().Warm(c, k8s.WarmResources...)
			}
		})
	}

	// PHASE 6b - pprof Debug Listener (optional)
	//
	// When enabled via KUBEGLASS_ENABLE_PPROF=true, a separate HTTP listener
	// is started on localhost:6060 exclusively for pprof profiling endpoints.
	// Binding to localhost prevents accidental exposure of sensitive runtime
	// data (heap dumps, goroutine stacks, CPU profiles) on the public interface.
	if cfg.EnablePprof {
		pprofSrv := startPprofServer(ctx)
		defer func() {
			pprofCtx, pprofCancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer pprofCancel()
			if err := pprofSrv.Shutdown(pprofCtx); err != nil {
				log.Error().Err(err).Msg("pprof listener shutdown error")
			}
		}()
	}

	// PHASE 6c - Persistence Store (bbolt)
	//
	// The embedded bbolt database (drift scan results, drift policies and
	// the change log) was opened right after the port was bound
	// (claimDataDir). Closing is handled by defer - it runs after
	// srv.Shutdown(), ensuring the server stops using the store before the
	// database is closed.

	// Helm downloads charts and keeps repositories under its home, which a
	// read-only root filesystem doesn't let it write: then it lives in the
	// data directory.
	set, keptRepos := api.UseHelmHomeIn(cfg.DataDir)
	if len(set) > 0 {
		log.Info().Interface("env", set).Msg("Helm's home can't be written; Helm keeps its files in the data directory")
	}
	if keptRepos != "" {
		log.Info().Str("file", keptRepos).Msg("Helm's configuration home can't be written but has a repositories file, so Helm keeps reading it there; adding repositories fails until it can be written")
	}
	// What an update downloaded when KubeGlass stopped is still in Helm's cache.
	api.SweepStaleHelmUpdates()

	// PHASE 7 - HTTP Server
	//
	// The server is started in a goroutine so the main goroutine can block
	// on shutdown signals. Any startup error (e.g. port conflict) is
	// immediately forwarded to the select{} below.
	log.Info().Msg("initializing HTTP server")

	srv, err := server.NewServer(cfg, kubeManager, discovery, dataStore, server.WithSettings(settings), server.WithShutdownDelay(shutdownDelay), server.WithOnStopServing(stopServing))
	if err != nil {
		return fmt.Errorf("failed to create server: %w", err)
	}
	srv.RegisterRoutes()

	// Buffered channel (cap 1) so the goroutine never blocks on send even
	// if the select{} hasn't reached the receive yet.
	serverErr := make(chan error, 1)
	util.SafeGoNamed("http-server", func() {
		serverErr <- srv.Serve(ctx, ln)
	})
	shellOn, shellWhy := srv.LocalShell()
	ui.ready(kubeManager, shellOn, shellWhy)
	defer ui.stopped()

	// Report total startup time. This helps quantify cold-start performance,
	// which is important for Kubernetes rolling deployments where startup
	// latency directly affects deployment velocity.
	log.Info().
		Int("port", cfg.Port).
		Dur("startup_time", time.Since(startTime)).
		Msg("KubeGlass is ready to serve requests")

	// PHASE 8 - Graceful Shutdown
	//
	// This is the main blocking point. The process stays parked here until:
	//   a) A termination signal is received (SIGINT / SIGTERM).
	//   b) The HTTP server encounters a fatal listener error.
	//
	// Graceful shutdown sequence:
	//   1. Stop accepting new TCP connections.
	//   2. Wait up to drainTimeout (KUBEGLASS_DRAIN_TIMEOUT) for the requests
	//      in flight; a second signal ends the wait.
	//   3. Return, and the deferred calls above stop the rest and close the
	//      store.
	select {
	case <-ctx.Done():
		// Normal path: a termination signal was received.
		log.Info().
			Dur("drain_timeout", drainTimeout).
			Msg("shutdown signal received - initiating graceful shutdown")

	case err := <-serverErr:
		// Abnormal path: the listener died (port conflict, TLS error, etc.).
		if err != nil {
			toTerminal(log.Error()).
				Err(err).
				Msg("HTTP server error - initiating emergency shutdown")
		}
	}

	// Create a deadline-bound context for the shutdown process itself. If
	// active connections don't close within the drain timeout, the server
	// force-closes them.
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), drainTimeout)
	defer shutdownCancel()

	// A second signal, as Ctrl-C again, ends the wait: shutdown stops
	// what still runs, logs it, and exits. A third one ends the process.
	again := make(chan os.Signal, 1)
	signal.Notify(again, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(again)
	stop()
	util.SafeGoNamed("second-signal", func() {
		cancelOnSignal(shutdownCtx, again, shutdownCancel, func() { signal.Stop(again) })
	})

	if err := srv.Shutdown(shutdownCtx); err != nil {
		toTerminal(log.Error()).
			Err(err).
			Msg("error during server shutdown - connections may have been dropped")
	}

	log.Info().
		Dur("uptime", time.Since(startTime)).
		Msg("KubeGlass shut down successfully - goodbye!")

	return nil
}

// runMCPServer runs "kubeglass mcp": an MCP server over stdio that reads
// the cluster through a running KubeGlass.
func runMCPServer() error {
	fs := flag.NewFlagSet("mcp", flag.ContinueOnError)
	fs.Usage = func() { fmt.Fprint(os.Stderr, mcpUsage) }
	url := fs.String("url", envOr("KUBEGLASS_URL", recordedURLOr(defaultMCPURL)), "KubeGlass URL")
	token := fs.String("token", os.Getenv("KUBEGLASS_TOKEN"), "bearer token for a KubeGlass in oidc or token auth mode")
	if err := fs.Parse(os.Args[2:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}

	// Without an address given, follow the KubeGlass on this computer: one
	// that starts later, or moves to another port, records where it is.
	given := os.Getenv("KUBEGLASS_URL") != ""
	fs.Visit(func(f *flag.Flag) { given = given || f.Name == "url" })
	var locate func() string
	if !given {
		locate = func() string { return recordedURLOr(defaultMCPURL) }
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	return mcpserver.Run(ctx, *url, *token, locate)
}

// defaultMCPURL is where kubeglass mcp looks when no KubeGlass recorded
// its address.
const defaultMCPURL = "http://localhost:8090"

// recordedURLOr is the address a running KubeGlass recorded, else def.
func recordedURLOr(def string) string {
	if recorded := recordedURL(); recorded != "" {
		return recorded
	}
	return def
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

// usageHead is what kubeglass --help says before the flags.
const usageHead = "Usage:\n  kubeglass [KIND[/NAME]] [flags]\n  kubeglass mcp [--url URL] [--token TOKEN]\n\n" +
	"Starts a web console for the clusters in your kubeconfig and opens it in your browser.\n" +
	"KIND opens that list, as k9s does: kubeglass pods, kubeglass deploy -n shop, kubeglass po/web-1 -n shop.\n" +
	"Configuration is read from KUBEGLASS_* environment variables and an optional config file: the one --config names,\n" +
	"else kubeglass.yaml in ~/.kubeglass, else /etc/kubeglass. A kubeglass.yaml in the working directory isn't read.\n\nFlags:\n"

const mcpUsage = `Usage: kubeglass mcp [--url URL] [--token TOKEN]

Serves the Model Context Protocol over stdio, so AI assistants such as
Claude Code, Codex or VS Code can read your cluster through KubeGlass.
The tools change nothing (the two previews are dry runs); they act with
the permissions of the KubeGlass user.

KubeGlass doesn't have to be running yet. Without --url, each call looks
where KubeGlass records its address, so it finds one started later or
moved to another port.

  --url URL      KubeGlass address (env KUBEGLASS_URL; default: the running
                 KubeGlass on this machine, the one with KUBEGLASS_DATA_DIR's
                 data directory when that is set, or http://localhost:8090)
  --token TOKEN  Bearer token (env KUBEGLASS_TOKEN): in oidc auth mode a JWT
                 from the identity provider, in token mode a Kubernetes token

Example client configuration:

  {
    "mcpServers": {
      "kubeglass": { "command": "kubeglass", "args": ["mcp"] }
    }
  }
`

// initLogger configures the global zerolog logger. Normally it writes to
// stdout: colored at a terminal, JSON otherwise. In quiet mode the terminal
// only gets the lines meant for the person there (toTerminal), and the
// full log goes to the returned fileLog, which holds it in memory until
// fileLog.openFile is called.
func initLogger(cfg *config.AppConfig, quiet bool) *fileLog {
	zLevel, err := config.ParseLogLevel(cfg.LogLevel)
	if err != nil {
		fmt.Fprintf(os.Stderr, "WARN: %v, defaulting to info\n", err)
	}
	zerolog.SetGlobalLevel(zLevel)

	switch {
	case quiet:
		logs := &fileLog{}
		log.Logger = quietLogger(os.Stderr, logs)
		return logs
	case isTerminal():
		// Human-readable colored console output for local development.
		log.Logger = zerolog.New(zerolog.ConsoleWriter{Out: os.Stdout, TimeFormat: time.RFC3339}).
			With().Timestamp().Caller().Logger()
	default:
		// JSON output for production. Every line is a self-contained JSON
		// object that log aggregators (Loki, ELK, CloudWatch, Datadog) can
		// ingest directly without parsing regexes.
		log.Logger = zerolog.New(os.Stdout).
			With().Timestamp().Logger()
	}
	return nil
}

// fileLog is the quiet-mode log destination. It keeps what is written in
// memory until openFile, then writes that and everything after to the file,
// which it rotates by size. The file stays open until the process exits;
// goroutines that are still stopping may write to it.
type fileLog struct {
	mu   sync.Mutex
	buf  bytes.Buffer
	file *os.File
	// maxSize is the most the file may hold before it is rotated, 0 for
	// defaultMaxLogSize.
	maxSize int64
	path    string
	size    int64
	// stuck is set when the file couldn't be renamed: it isn't rotated
	// again until the next start. gone is set when it couldn't be opened
	// again: the log is dropped then, not held in memory.
	stuck, gone bool
}

func (l *fileLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.gone {
		return len(p), nil
	}
	if l.file == nil {
		return l.buf.Write(p)
	}
	if !l.stuck && l.size > 0 && l.size+int64(len(p)) > l.limit() {
		if l.rotate(); l.gone {
			return len(p), nil
		}
	}
	n, err := l.file.Write(p)
	l.size += int64(n)
	return n, err
}

func (l *fileLog) limit() int64 {
	if l.maxSize > 0 {
		return l.maxSize
	}
	return defaultMaxLogSize
}

// renameLog is os.Rename and openLog os.OpenFile; tests make them fail.
// logNotice is where rotation says it gave up, when the log can't.
var (
	renameLog           = os.Rename
	openLog             = os.OpenFile
	logNotice io.Writer = os.Stderr
)

// rotate moves the file to path.1, replacing the older part, and starts
// a new one. The file is closed first: Windows doesn't rename a file that
// is open. When the rename fails anyway (another program has the file
// open), it goes on in the same file, says so in it once, and doesn't try
// again until the next start.
func (l *fileLog) rotate() {
	_ = l.file.Close()
	renameErr := renameLog(l.path, l.path+".1")
	flags := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
	if renameErr != nil {
		l.stuck = true
		flags = os.O_CREATE | os.O_WRONLY | os.O_APPEND
	}
	file, err := openLog(l.path, flags, 0o600)
	if err != nil {
		// The log can't say it: the terminal's error output does, once.
		l.gone = true
		fmt.Fprintf(logNotice, "kubeglass: can't open %s again after rotating it (%v); KubeGlass logs nothing more until it starts again\n", l.path, err)
		return
	}
	l.file = file
	if renameErr != nil {
		// Straight to the file: the logger is waiting on this write.
		direct := zerolog.New(file)
		direct.Warn().Timestamp().Err(renameErr).
			Msgf("%s can't be rotated, so it grows until KubeGlass starts again", filepath.Base(l.path))
		return
	}
	l.size = 0
}

// claimDataDir opens the data directory's store, and then the log in it
// (fileLog.openFile), and returns them. A KubeGlass that holds the store,
// as one running on another port does, makes it fail before the log is
// touched; the error says which one. The demo, which has no store,
// starts beside it and logs to kubeglass-demo.log.
func claimDataDir(cfg *config.AppConfig, logs *fileLog, opts ...store.Option) (*store.Store, string, error) {
	if cfg.DemoMode {
		return nil, logs.openFile(cfg.DataDir, "kubeglass-demo.log"), nil
	}
	log.Info().Str("data_dir", cfg.DataDir).Msg("opening persistence store")
	s, err := store.Open(cfg.DataDir, append([]store.Option{
		store.WithRetentionTTL(cfg.DriftResultRetention),
		store.WithPruneInterval(cfg.DriftPruneInterval),
		store.WithLogger(log.With().Str("component", "store").Logger()),
	}, opts...)...)
	if errors.Is(err, store.ErrInUse) {
		return nil, "", dataDirInUse(cfg.DataDir)
	}
	if err != nil {
		return nil, "", fmt.Errorf("failed to open persistence store: %w", err)
	}
	log.Info().Str("path", s.Path()).Msg("persistence store ready")
	return s, logs.openFile(cfg.DataDir, "kubeglass.log"), nil
}

// dataDirInUse says who holds the data directory's store: the KubeGlass
// that recorded its address there and answers, or else one that is still
// stopping, which holds it for up to its drain timeout. One with TLS
// answers when the handshake completes, whatever its certificate names.
func dataDirInUse(dataDir string) error {
	if url := readURLFile(dataDirURLFile(dataDir)); url != "" && (kubeGlassAt(url) || tlsAnswersAt(url)) {
		return fmt.Errorf("another KubeGlass, at %s/, uses %s: stop it, or give this one a data directory of its own with KUBEGLASS_DATA_DIR", url, tildePath(dataDir))
	}
	return fmt.Errorf("the KubeGlass that used %s is still stopping: try again in a moment, or give this one a data directory of its own with KUBEGLASS_DATA_DIR", tildePath(dataDir))
}

// openFile opens dataDir/name, keeping the previous run's log as name.1,
// and returns its path. It returns "" for a nil fileLog (not in quiet
// mode) or when the file can't be opened; the log then stays off disk.
func (l *fileLog) openFile(dataDir, name string) string {
	if l == nil {
		return ""
	}
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return ""
	}
	path := filepath.Join(dataDir, name)
	_ = os.Rename(path, path+".1")
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return ""
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	n, _ := l.buf.WriteTo(file)
	l.file, l.path, l.size = file, path, n
	return path
}

// setLogLevel changes the global log level. Invalid levels were rejected when
// the setting was saved, so errors are ignored here.
func setLogLevel(level string) {
	if zLevel, err := config.ParseLogLevel(level); err == nil {
		zerolog.SetGlobalLevel(zLevel)
	}
}

// runHealthCheck runs a periodic cluster-connectivity probe in a background
// goroutine. It issues a lightweight /version request to the Kubernetes API
// server on each tick and logs the result.
//
//	operators can quickly spot connectivity gaps in log timelines.
//	rules can trigger on error-level messages.
//
// The function blocks until ctx is canceled (i.e. shutdown signal received).
func runHealthCheck(ctx context.Context, km *k8s.KubeManager, interval time.Duration) {
	hcLogger := log.With().Str("component", "health-check").Logger()
	hcLogger.Info().
		Dur("interval", interval).
		Msg("cluster health-check goroutine started")

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	cb := km.CircuitBreaker()

	// Consecutive failures of the cluster asked, to escalate the log's
	// severity and say at the terminal when it stops or starts answering.
	var watch answerWatch

	for {
		select {
		case <-ctx.Done():
			hcLogger.Info().Msg("cluster health-check goroutine stopping")
			return

		case <-ticker.C:
			// Issue a lightweight request: ServerVersion() calls /version on
			// the API server, which requires no RBAC and returns quickly.
			// The context and its clients together: a switch between
			// reading the two would credit the answer to the wrong cluster.
			clients := km.Request(ctx)
			cluster := clients.Context
			probeStart := time.Now()
			sv, err := clients.Clientset.Discovery().ServerVersion()
			probeDuration := time.Since(probeStart)
			previousFailures := watch.failures
			if watch.context != cluster {
				previousFailures = 0
			}
			say := watch.observe(cluster, err)

			if err != nil {
				consecutiveFailures := watch.failures

				cb.RecordFailure()

				// After healthCheckEscalationThreshold consecutive failures,
				// escalate from warn -> error so that Prometheus alerting rules
				// or log-based alerts fire.
				// Log the error once; repeating it every interval only
				// fills the log while the cluster stays down.
				var event *zerolog.Event
				if consecutiveFailures == healthCheckEscalationThreshold {
					event = hcLogger.Error()
				} else {
					event = hcLogger.Warn()
				}

				event.
					Err(err).
					Int("consecutive_failures", consecutiveFailures).
					Dur("probe_duration", probeDuration).
					Msg("cluster health-check FAILED")
				if say != "" {
					toTerminal(hcLogger.Warn()).Err(err).Msg(say)
				}
				continue
			}

			// Probe succeeded - update the circuit breaker and reset counter.
			cb.RecordSuccess()

			if previousFailures > 0 {
				hcLogger.Info().
					Int("previous_failures", previousFailures).
					Msg("cluster connectivity restored")
			}
			if say != "" {
				toTerminal(hcLogger.Info()).Msg(say)
			}

			hcLogger.Debug().
				Str("server_version", sv.GitVersion).
				Dur("probe_duration", probeDuration).
				Msg("cluster health-check OK")
		}
	}
}

// isTerminal reports whether stdout is connected to an interactive terminal
// (TTY). This drives the text-vs-JSON log output decision.
//
// Implementation note: os.Stdout.Stat() returns the file mode, and
// ModeCharDevice is set for character devices (i.e. terminals). If Stat()
// fails for any reason we conservatively assume non-terminal (JSON output)
// since that is the safer default for production environments.
func isTerminal() bool {
	fi, err := os.Stdout.Stat()
	if err != nil {
		return false
	}
	return (fi.Mode() & os.ModeCharDevice) != 0
}

// startPprofServer starts a localhost-only HTTP listener on port 6060 for
// pprof profiling endpoints. The listener is intentionally bound to 127.0.0.1
// to prevent accidental exposure of sensitive runtime data (heap dumps,
// goroutine stacks, CPU profiles) on the public network interface.
//
// goroutine. It logs a warning on startup and an error if the listener
// fails (e.g. port 6060 already in use).
func startPprofServer(ctx context.Context) *http.Server {
	const pprofAddr = "localhost:6060"

	pprofMux := http.NewServeMux()
	pprofMux.HandleFunc("/debug/pprof/", pprof.Index)
	pprofMux.HandleFunc("/debug/pprof/cmdline", pprof.Cmdline)
	pprofMux.HandleFunc("/debug/pprof/profile", pprof.Profile)
	pprofMux.HandleFunc("/debug/pprof/symbol", pprof.Symbol)
	pprofMux.HandleFunc("/debug/pprof/trace", pprof.Trace)

	srv := &http.Server{
		Addr:              pprofAddr,
		Handler:           pprofMux,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	log.Warn().
		Str("addr", pprofAddr).
		Msg("pprof debug listener starting - do NOT expose this in production")

	util.SafeGoNamed("pprof-listener", func() {
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Error().Err(err).Str("addr", pprofAddr).Msg("pprof listener failed")
		}
	})

	return srv
}

// cancelOnSignal calls cancel when a signal arrives on sigs before ctx
// ends: a second signal during shutdown stops the waiting. It calls
// release first, which stops sigs getting signals, so the next one does
// what it would without KubeGlass: Ctrl-C a third time ends the process.
func cancelOnSignal(ctx context.Context, sigs <-chan os.Signal, cancel context.CancelFunc, release func()) {
	select {
	case sig := <-sigs:
		release()
		log.Warn().Str("signal", sig.String()).
			Msg("Second signal: not waiting any longer; requests and Helm operations still running are stopped, and each Helm operation left is logged")
		cancel()
	case <-ctx.Done():
	}
}

// lifecycleDurations reads the drain timeout, the shutdown delay and the
// health-check interval from the environment. The drain timeout and the
// interval are a second at least: a drain of zero would cut every request
// at once, and an interval of zero would make the health check's ticker
// panic. The delay may be zero, which is its default.
func lifecycleDurations() (drain, delay, health time.Duration) {
	drain = envDuration(envKeyDrainTimeout, defaultShutdownTimeout, time.Second)
	delay = envDuration(envKeyShutdownDelay, 0, 0)
	health = envDuration(envKeyHealthInterval, defaultHealthCheckInterval, time.Second)
	return drain, delay, health
}

// maxEnvSeconds is the most whole seconds a time.Duration holds.
const maxEnvSeconds = math.MaxInt64 / int64(time.Second)

// envDuration reads an environment variable as a Go duration ("30s", "1m30s")
// or a whole number of seconds ("30"). Unset or empty, it is fallback. A
// value that is neither, or is less than atLeast, logs a warning and is
// fallback too.
func envDuration(key string, fallback, atLeast time.Duration) time.Duration {
	raw := os.Getenv(key)
	if raw == "" {
		return fallback
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		secs, serr := strconv.ParseInt(raw, 10, 64)
		if serr != nil || secs > maxEnvSeconds || secs < -maxEnvSeconds {
			log.Warn().
				Str("env", key).
				Str("value", raw).
				Dur("default", fallback).
				Msg("invalid duration value, using default")
			return fallback
		}
		d = time.Duration(secs) * time.Second
	}
	if d < atLeast {
		log.Warn().
			Str("env", key).
			Str("value", raw).
			Dur("least", atLeast).
			Dur("default", fallback).
			Msg("duration is too short, using default")
		return fallback
	}
	return d
}

// runDockerHealthCheck asks the local server's /healthz, for the container
// image's HEALTHCHECK in Docker, Compose and the like (Kubernetes uses the
// chart's probes), which runs without the server's arguments. A port given
// to the check (--healthcheck --port, KUBEGLASS_PORT) is the one it asks.
// Without one it asks the port and scheme the server recorded in its data
// directory (recordURL), which cover a port given in its arguments or one
// it moved to, else those the configuration gives (kubeglass.yaml,
// KUBEGLASS_*), on localhost unless bind_address names an address.
func runDockerHealthCheck() error {
	portGiven := os.Getenv("KUBEGLASS_PORT") != ""
	cfg, _, err := config.LoadConfig()
	if err != nil {
		// kubeglass.yaml may have changed since the server read it: a
		// server that answers where it recorded is still healthy.
		if !portGiven {
			recorded := recordedHealthURL(defaultDataDir(), os.Getenv("KUBEGLASS_BIND_ADDRESS"))
			if recorded != nil && probeHealth(recorded, os.Getenv("KUBEGLASS_TLS_CERT")) == nil {
				return nil
			}
		}
		return fmt.Errorf("reading the configuration: %w", err)
	}
	target := healthCheckURL(cfg)
	if recorded := recordedHealthURL(cfg.DataDir, cfg.BindAddress); recorded != nil && !portGiven {
		target = recorded
	}
	return probeHealth(target, cfg.TLSCert)
}

// probeHealth asks target and wants 200. Over TLS it trusts the
// certificate in certFile (healthCheckTLS).
func probeHealth(target *url.URL, certFile string) error {
	client := &http.Client{}
	if target.Scheme == "https" {
		tlsCfg, err := healthCheckTLS(certFile)
		if err != nil {
			return err
		}
		client.Transport = &http.Transport{TLSClientConfig: tlsCfg}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return fmt.Errorf("building health probe request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("HTTP request failed: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body) // drain for connection reuse
		resp.Body.Close()
	}()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected status %d", resp.StatusCode)
	}
	return nil
}

// healthCheckURL is the /healthz the configuration gives, at the root,
// where it answers whatever the base path.
func healthCheckURL(cfg *config.AppConfig) *url.URL {
	scheme := "http"
	if cfg.TLSEnabled {
		scheme = "https"
	}
	return &url.URL{Scheme: scheme, Host: net.JoinHostPort(healthCheckHost(cfg.BindAddress), strconv.Itoa(cfg.Port)), Path: "/healthz"}
}

// recordedHealthURL is the /healthz at the port and scheme the server
// recorded in dataDir, or nil.
func recordedHealthURL(dataDir, bindAddress string) *url.URL {
	recorded, err := url.Parse(readURLFile(dataDirURLFile(dataDir)))
	if err != nil || recorded.Port() == "" || (recorded.Scheme != "http" && recorded.Scheme != "https") {
		return nil
	}
	return &url.URL{Scheme: recorded.Scheme, Host: net.JoinHostPort(healthCheckHost(bindAddress), recorded.Port()), Path: "/healthz"}
}

// healthCheckHost is the host the server answers on: localhost, unless it
// is bound to one address.
func healthCheckHost(bindAddress string) string {
	if ip := net.ParseIP(bindAddress); bindAddress != "" && (ip == nil || !ip.IsUnspecified()) {
		return bindAddress
	}
	return "localhost"
}

// healthCheckTLS trusts the server when it presents the certificate in
// certFile, the one it is configured with, whatever names that has: the
// check dials localhost, which a certificate for the server's own name
// doesn't cover. Without a certificate file it checks the usual way,
// for localhost.
func healthCheckTLS(certFile string) (*tls.Config, error) {
	if certFile == "" {
		return &tls.Config{MinVersion: tls.VersionTLS12, ServerName: "localhost"}, nil
	}
	pemBytes, err := os.ReadFile(certFile) //nolint:gosec // the server's own certificate, from its configuration
	if err != nil {
		return nil, fmt.Errorf("reading TLS cert for health probe: %w", err)
	}
	var leaf []byte
	for rest := pemBytes; leaf == nil; {
		var block *pem.Block
		if block, rest = pem.Decode(rest); block == nil {
			return nil, fmt.Errorf("failed to parse TLS cert for health probe: no certificate in %s", certFile)
		}
		if block.Type == "CERTIFICATE" {
			leaf = block.Bytes
		}
	}
	return &tls.Config{
		MinVersion: tls.VersionTLS12,
		// Only the name check is skipped: VerifyConnection takes the
		// configured certificate and no other.
		InsecureSkipVerify: true, //nolint:gosec // G402: see VerifyConnection
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.PeerCertificates) == 0 || !bytes.Equal(cs.PeerCertificates[0].Raw, leaf) {
				return fmt.Errorf("the server's certificate isn't the one in %s; KubeGlass serves a replaced one within 30 seconds", certFile)
			}
			return nil
		},
	}, nil
}
