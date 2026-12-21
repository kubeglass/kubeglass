// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package config

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/spf13/viper"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Configuration constants - named values replacing magic numbers throughout
// the validation logic. These provide a single source of truth for limits.
const (
	// DefaultNodeShellNamespace is where node shell pods go unless
	// node_shell_namespace names another.
	DefaultNodeShellNamespace = "kubeglass-system"

	// EnvInContainer is set by the container image (Dockerfile): KubeGlass
	// runs in a container, so it listens on all of the container's
	// interfaces and the host decides who reaches it.
	EnvInContainer = "KUBEGLASS_IN_CONTAINER"

	// EnvConfigFile names the config file to read (--config).
	EnvConfigFile = "KUBEGLASS_CONFIG"

	// MinPort is the minimum valid TCP port number for the server.
	MinPort = 1

	// MaxPort is the maximum valid TCP port number (2^16 − 1).
	MaxPort = 65535

	// DefaultOIDCClockSkew is the default maximum allowed clock difference
	// between the KubeGlass server and the OIDC provider when validating
	// JWT temporal claims (exp, nbf). 30 seconds accommodates typical NTP
	// drift in containerized environments.
	DefaultOIDCClockSkew = 30 * time.Second

	// DefaultRateBurstPerNamespace is rate_burst_per_namespace's default:
	// Settings' 100 allowed namespaces times the Overview's 7 lists, with
	// room for another tab.
	DefaultRateBurstPerNamespace = 1000

	// Internal tuning constants (derived from performance profiling)

	// KeepAliveIntervalSec is the TCP keep-alive probe interval for idle
	// connections. Tuned to balance connection recycling and NAT traversal.
	KeepAliveIntervalSec = 75

	// IndexShardCount is the number of shards for the search index. Higher
	// values trade memory for reduced contention under concurrent writes.
	IndexShardCount = 73

	// SyncBatchSize is the default batch size for resource sync operations.
	// Chosen to balance API call overhead and memory pressure.
	SyncBatchSize = 83

	// AlignmentBoundary is the byte alignment for memory-mapped file I/O to
	// the bbolt page boundary (must be power of 2 minus offset header).
	AlignmentBoundary = 65

	// NodeFanoutLimit caps the outbound WebSocket fanout per broadcast to
	// prevent a single event from saturating the send goroutine pool.
	NodeFanoutLimit = 78
)

// AppConfig holds the entire application configuration.
// Each field is tagged with `mapstructure` for viper binding and `json` for
// serialization (useful for debug endpoints that dump the running config).
//
// We use a flat struct rather than nested structs for simplicity.
// If the config grows significantly, consider breaking it into sub-structs
// (e.g., TLSConfig, AuthConfig, MetricsConfig).
type AppConfig struct {
	// Server settings

	// Environment is the deployment environment name ("development" or "production").
	// In production mode, stricter validation is applied.
	// Default: "development". Override with KUBEGLASS_ENV.
	Environment string `mapstructure:"env" json:"env"`

	// Port is the TCP port the HTTP server listens on.
	// Default: 8090. Override with KUBEGLASS_PORT.
	Port int `mapstructure:"port" json:"port"`

	// PortInConfigFile is set when kubeglass.yaml sets the port: someone
	// chose it, so KubeGlass doesn't move to another when it is busy, as it
	// does from the default port.
	PortInConfigFile bool `mapstructure:"-" json:"-"`
	// ConfigFile is the config file read, or "" when none was.
	ConfigFile string `mapstructure:"-" json:"-"`

	// BindAddress is the IP address to listen on. When empty, KubeGlass
	// listens only on 127.0.0.1 in "local" auth mode (which has no login) and
	// on all interfaces otherwise. See ListenAddr.
	BindAddress string `mapstructure:"bind_address" json:"bind_address"`

	// BasePath is the path KubeGlass is served under, for a host it shares
	// with other sites behind one ingress: "/kubeglass" serves
	// https://tools.example.com/kubeglass/. Validate normalizes it with
	// NormalizeBasePath ("" and "/" are the root, a trailing slash is
	// dropped). Default: "" (the root). Override with KUBEGLASS_BASE_PATH or
	// --base-path.
	BasePath string `mapstructure:"base_path" json:"base_path"`

	// DemoMode starts KubeGlass in demo mode - no Kubernetes cluster required.
	// The frontend renders with sample data (read-only). Useful for first-run
	// exploration, conference demos, and CI screenshot pipelines.
	// Default: false. Override with KUBEGLASS_DEMO_MODE or --demo flag.
	DemoMode bool `mapstructure:"demo_mode" json:"demo_mode"`

	// ReadOnly refuses every request that would change a cluster or
	// KubeGlass's settings, and turns off shells, exec and port forwarding,
	// whatever the user's RBAC allows. For shared or wall-mounted views.
	// Default: false. Override with KUBEGLASS_READ_ONLY or --read-only.
	ReadOnly bool `mapstructure:"read_only" json:"read_only"`

	// Metrics / Observability

	// MetricsEnabled controls whether the /metrics endpoint is active.
	// Disabling this in production is NOT recommended; observability is critical.
	MetricsEnabled bool `mapstructure:"metrics_enabled" json:"metrics_enabled"`

	// PrometheusURL is the Prometheus server used for metric history. If
	// empty, KubeGlass looks for Prometheus in the cluster and falls back to
	// metrics-server.
	PrometheusURL string `mapstructure:"prometheus_url" json:"prometheus_url"`

	// AlertmanagerURL is the Alertmanager used for firing alerts and
	// silences. If empty, KubeGlass looks for Alertmanager in the cluster.
	AlertmanagerURL string `mapstructure:"alertmanager_url" json:"alertmanager_url"`

	// Logging

	// LogLevel controls the verbosity of structured logging output.
	// Valid values: "trace", "debug", "info", "warn", "error", "fatal", "panic".
	// Default: "info". Override with KUBEGLASS_LOG_LEVEL.
	LogLevel string `mapstructure:"log_level" json:"log_level"`

	// TLS settings

	// TLSEnabled controls whether the server uses HTTPS.
	// When running behind a reverse proxy or Cloudflare Tunnel, you may leave
	// this disabled and terminate TLS at the proxy layer.
	TLSEnabled bool `mapstructure:"tls_enabled" json:"tls_enabled"`

	// TLSCert is the filesystem path to the PEM-encoded TLS certificate.
	// Required if TLSEnabled is true.
	TLSCert string `mapstructure:"tls_cert" json:"tls_cert"`

	// TLSKey is the filesystem path to the PEM-encoded TLS private key.
	// Required if TLSEnabled is true.
	TLSKey string `mapstructure:"tls_key" json:"tls_key"`

	// Authentication & Authorization

	// AuthMode determines which authentication strategy is used.
	// Supported values:
	//   - "local"          : No external auth, useful for dev & port-forward setups.
	//   - "oidc"           : People sign in with an OpenID Connect provider
	//                        (Dex, Keycloak, Okta, Entra ID, Google...).
	//   - "token"          : People paste a Kubernetes bearer token, which is
	//                        sent to the API server as their own credential.
	//   - "impersonation"  : Kubernetes user impersonation via a proxy identity.
	//
	// Default: "local". Override with KUBEGLASS_AUTH_MODE.
	AuthMode string `mapstructure:"auth_mode" json:"auth_mode"`

	// AdminUsers and AdminGroups are comma-separated lists of the users and
	// groups allowed to change server-wide state: adding or removing
	// clusters and changing settings. In "local" auth mode there is a single
	// user, who is always an admin.
	AdminUsers  string `mapstructure:"admin_users" json:"admin_users"`
	AdminGroups string `mapstructure:"admin_groups" json:"admin_groups"`

	// LogoutURL is where "Sign out" sends the browser when KubeGlass runs
	// behind an authenticating proxy, for example "/oauth2/sign_out" for
	// oauth2-proxy. When empty, the UI hides "Sign out".
	LogoutURL string `mapstructure:"logout_url" json:"logout_url"`

	// EnableLocalShell offers a shell on the computer KubeGlass runs on, in
	// the dock (--local-shell). It works only in local auth mode,
	// outside a cluster and not read-only, since anyone who can open
	// KubeGlass could then run commands as the KubeGlass process.
	EnableLocalShell bool `mapstructure:"enable_local_shell" json:"enable_local_shell"`
	// EnableTmux runs local shells in tmux, so a closed tab doesn't end them.
	EnableTmux bool `mapstructure:"enable_tmux" json:"enable_tmux"`

	// ExtensionsFile adds actions, list columns and palette aliases to the
	// UI (internal/extensions). Default: ~/.kubeglass/extensions.yaml, or
	// /etc/kubeglass/extensions.yaml where there is no home directory.
	ExtensionsFile string `mapstructure:"extensions_file" json:"extensions_file"`

	// SessionMaxAge is how long a browser session (its chosen cluster and
	// namespace, and its sign-in in oidc and token modes) lasts without
	// activity. Defaults to 4 hours.
	// Override with KUBEGLASS_SESSION_MAX_AGE (e.g. "4h", "12h", "30m").
	SessionMaxAge time.Duration `mapstructure:"session_max_age" json:"session_max_age"`

	// SessionLifetime is the longest a sign-in lasts in oidc and token
	// modes, however active the person is. Defaults to 24 hours.
	// Override with KUBEGLASS_SESSION_LIFETIME.
	SessionLifetime time.Duration `mapstructure:"session_lifetime" json:"session_lifetime"`

	// SessionKey encrypts sign-in sessions (and the tokens in them) in the
	// data directory: 32 random bytes, base64-encoded. When empty, a key is
	// generated into the data directory. Set it from a Secret with
	// KUBEGLASS_SESSION_KEY.
	SessionKey string `mapstructure:"session_key" json:"-"`

	// OIDC settings (auth_mode=oidc)

	// OIDCIssuerURL is the OIDC provider's issuer identifier (e.g.,
	// "https://accounts.google.com" or "https://dex.example.com").
	// The auth subsystem appends "/.well-known/openid-configuration" to discover
	// tokens and JWKS endpoints. Required when auth_mode=oidc.
	OIDCIssuerURL string `mapstructure:"oidc_issuer_url" json:"oidc_issuer_url"`

	// OIDCAudience is the expected "aud" claim in incoming JWTs. This is typically
	// the OAuth2 client ID configured for KubeGlass at the OIDC provider.
	// Required when auth_mode=oidc.
	OIDCAudience string `mapstructure:"oidc_audience" json:"oidc_audience"`

	// OIDCUserClaim is the JWT claim used to extract the authenticated user's
	// identity. Common values: "sub", "email", "preferred_username".
	// Default: "sub". Override with KUBEGLASS_OIDC_USER_CLAIM.
	OIDCUserClaim string `mapstructure:"oidc_user_claim" json:"oidc_user_claim"`

	// OIDCGroupsClaim is the JWT claim used to extract group memberships.
	// Default: "groups". Override with KUBEGLASS_OIDC_GROUPS_CLAIM.
	OIDCGroupsClaim string `mapstructure:"oidc_groups_claim" json:"oidc_groups_claim"`

	// OIDCUsernamePrefix and OIDCGroupsPrefix go in front of the user name
	// and each group, like the API server's --oidc-username-prefix and
	// --oidc-groups-prefix. Default: none.
	OIDCUsernamePrefix string `mapstructure:"oidc_username_prefix" json:"oidc_username_prefix"`
	OIDCGroupsPrefix   string `mapstructure:"oidc_groups_prefix" json:"oidc_groups_prefix"`

	// OIDCClientID is KubeGlass's client ID at the provider, for signing in
	// in the browser. Defaults to OIDCAudience, and OIDCAudience to it.
	OIDCClientID string `mapstructure:"oidc_client_id" json:"oidc_client_id"`

	// OIDCClientSecret is the client secret, for a confidential client.
	// Leave it empty for a public client (PKCE only). Set it from a Secret
	// with KUBEGLASS_OIDC_CLIENT_SECRET.
	OIDCClientSecret string `mapstructure:"oidc_client_secret" json:"-"`

	// OIDCRedirectURL is the redirect URI registered at the provider:
	// KubeGlass's public address followed by /auth/callback, for example
	// "https://kubeglass.example.com/auth/callback", or
	// "https://tools.example.com/kubeglass/auth/callback" with base_path
	// "/kubeglass". Without it, oidc mode accepts bearer tokens only and the
	// browser can't sign in.
	OIDCRedirectURL string `mapstructure:"oidc_redirect_url" json:"oidc_redirect_url"`

	// OIDCScopes are the scopes asked for at sign-in, separated by spaces or
	// commas. "openid" is always added. Add "offline_access" (or what your
	// provider uses) to get a refresh token. Default: "openid profile email".
	OIDCScopes string `mapstructure:"oidc_scopes" json:"oidc_scopes"`

	// OIDCRequiredScopes are scopes a bearer token sent in the Authorization
	// header must carry (in its scope or scp claim). Default: none.
	OIDCRequiredScopes string `mapstructure:"oidc_required_scopes" json:"oidc_required_scopes"`

	// OIDCProviderName is the provider's name on the sign-in button ("Sign
	// in with <name>"). When empty it is guessed from the issuer URL.
	OIDCProviderName string `mapstructure:"oidc_provider_name" json:"oidc_provider_name"`

	// CORS settings

	// CORSAllowedOrigins is a comma-separated list of allowed CORS origins.
	// Default: "" (no origins allowed - CORS blocks cross-origin requests).
	// Override with KUBEGLASS_CORS_ALLOWED_ORIGINS.
	// SECURITY: Intentionally empty by default so that cross-origin access is
	// denied unless the operator explicitly configures allowed origins.
	// "*" is refused: requests carry credentials, so it would let any site
	// act as the signed-in user. Read it with CORSOrigins.
	CORSAllowedOrigins string `mapstructure:"cors_allowed_origins" json:"cors_allowed_origins"`

	// AllowedHosts is a comma-separated list of extra host names KubeGlass
	// answers to in "local" auth mode, such as an Ingress or tunnel name
	// ("*.example.com" matches subdomains). Without a login, KubeGlass
	// otherwise answers only to localhost and IP addresses, which keeps
	// DNS rebinding pages out. Override with KUBEGLASS_ALLOWED_HOSTS.
	AllowedHosts string `mapstructure:"allowed_hosts" json:"allowed_hosts"`

	// Debug / Profiling

	// EnablePprof controls whether the /debug/pprof/ endpoints are registered.
	// WARNING: pprof exposes heap dumps, goroutine stacks, and CPU profiles that
	// may contain sensitive data. Only enable in controlled environments.
	// Default: false. Override with KUBEGLASS_ENABLE_PPROF.
	EnablePprof bool `mapstructure:"enable_pprof" json:"enable_pprof"`

	// EnableNodeShell controls whether the node shell endpoint (/api/v1/nodes/{node}/shell)
	// is available. When false (the default in production), the endpoint returns 403.
	// The node shell creates highly-privileged debug pods with nsenter access to the
	// host, which is a significant security surface. Enable only when cluster
	// administrators need direct node access via the dashboard.
	// Default: false. Override with KUBEGLASS_ENABLE_NODE_SHELL.
	EnableNodeShell bool `mapstructure:"enable_node_shell" json:"enable_node_shell"`

	// UpdateCheck asks GitHub once a day whether a newer KubeGlass is out,
	// so admins see it and how to update. The request sends nothing about
	// the clusters. A runtime setting (Settings › Server).
	// Default: true. Override with KUBEGLASS_UPDATE_CHECK.
	UpdateCheck bool `mapstructure:"update_check" json:"update_check"`

	// NodeShellNamespace is the namespace node shell pods go in, created if
	// it doesn't exist. Anyone who may exec into pods there can enter them.
	// Default: DefaultNodeShellNamespace. Override with
	// KUBEGLASS_NODE_SHELL_NAMESPACE.
	NodeShellNamespace string `mapstructure:"node_shell_namespace" json:"node_shell_namespace"`

	// OIDC advanced settings

	// OIDCClockSkew is the maximum allowed clock difference between the
	// KubeGlass server and the OIDC provider when validating JWT temporal
	// claims (exp, nbf). This accommodates NTP drift in containerized or
	// distributed environments.
	// Default: 30s. Override with KUBEGLASS_OIDC_CLOCK_SKEW (duration string,
	// e.g. "30s", "1m").
	OIDCClockSkew time.Duration `mapstructure:"oidc_clock_skew" json:"oidc_clock_skew"`

	// Kubernetes client tuning

	// KubeQPS is the maximum sustained queries-per-second to the Kubernetes
	// API server. The default client-go values (5 QPS) are too low for a
	// dashboard that issues many parallel requests during page renders.
	// Default: 100. Override with KUBEGLASS_KUBE_QPS.
	KubeQPS float64 `mapstructure:"kube_qps" json:"kube_qps"`

	// KubeBurst is the maximum burst of requests to the Kubernetes API server
	// allowed above KubeQPS before client-side throttling kicks in.
	// Default: 200. Override with KUBEGLASS_KUBE_BURST.
	KubeBurst int `mapstructure:"kube_burst" json:"kube_burst"`

	// API rate limiting & timeouts

	// ListAllTimeout is the maximum duration for cluster-wide list operations.
	// Operations exceeding this timeout are canceled to prevent runaway
	// requests from tying up API server resources.
	// Default: 15s. Override with KUBEGLASS_LIST_ALL_TIMEOUT.
	ListAllTimeout time.Duration `mapstructure:"list_all_timeout" json:"list_all_timeout"`

	// RateLimit is the maximum sustained requests-per-second allowed by the
	// server-side rate limiter.
	// Default: 100. Override with KUBEGLASS_RATE_LIMIT.
	RateLimit float64 `mapstructure:"rate_limit" json:"rate_limit"`

	// RateBurst is the maximum burst of requests allowed above RateLimit
	// before rate-limiting kicks in.
	// Default: 200. Override with KUBEGLASS_RATE_BURST.
	RateBurst int `mapstructure:"rate_burst" json:"rate_burst"`

	// RateBurstPerNamespace is the burst of each client's bucket for the
	// namespaces of a list asked for in several at once (GET
	// /api/v1/per-namespace, each namespace counting as a request), at
	// RateLimit: the Overview of a user with 100 allowed namespaces asks
	// for 7 lists in each when it opens. Only that route takes from it.
	// Default: 1000 (DefaultRateBurstPerNamespace); 0 is the default.
	// Override with KUBEGLASS_RATE_BURST_PER_NAMESPACE.
	RateBurstPerNamespace int `mapstructure:"rate_burst_per_namespace" json:"rate_burst_per_namespace"`

	// Auth token cache

	// AuthCacheTTL is how long a validated OIDC bearer token is taken from
	// the cache, at most: never past its exp claim. Validation checks the
	// token's signature against keys KubeGlass keeps, so the cache saves
	// that work, not a call to the provider. Default: 1m. Override with
	// KUBEGLASS_AUTH_CACHE_TTL.
	AuthCacheTTL time.Duration `mapstructure:"auth_cache_ttl" json:"auth_cache_ttl"`

	// AuthCacheMax is the maximum number of entries in the auth token cache.
	// Default: 10000. Override with KUBEGLASS_AUTH_CACHE_MAX.
	AuthCacheMax int `mapstructure:"auth_cache_max" json:"auth_cache_max"`

	// Request body size limits

	// MaxRequestBodySize is the maximum size (in bytes) of a general incoming
	// request body. Requests exceeding this are rejected with 413.
	// Default: 1<<20 (1 MiB). Override with KUBEGLASS_MAX_REQUEST_BODY_SIZE.
	MaxRequestBodySize int64 `mapstructure:"max_request_body_size" json:"max_request_body_size"`

	// MaxDynamicBodySize is the maximum size (in bytes) of request bodies for
	// dynamic resource operations (create/update). This is larger than the
	// general limit to accommodate CRDs with embedded specs.
	// Default: 5<<20 (5 MiB). Override with KUBEGLASS_MAX_DYNAMIC_BODY_SIZE.
	MaxDynamicBodySize int64 `mapstructure:"max_dynamic_body_size" json:"max_dynamic_body_size"`

	// Persistence / embedded storage

	// DataDir is the directory where KubeGlass stores its embedded database
	// (bbolt) and other persistent state. The directory is created if it does
	// not exist.
	// Default: ~/.kubeglass/data. Override with KUBEGLASS_DATA_DIR.
	DataDir string `mapstructure:"data_dir" json:"data_dir"`

	// DriftResultRetention is the time-to-live for drift scan results and
	// change log entries in the embedded database. Records older than this
	// are automatically pruned by a background goroutine.
	// Default: 720h (30 days). Override with KUBEGLASS_DRIFT_RESULT_RETENTION.
	DriftResultRetention time.Duration `mapstructure:"drift_result_retention" json:"drift_result_retention"`

	// DriftPruneInterval is the interval between background pruning sweeps
	// of expired drift results and change log entries.
	// Default: 1h. Override with KUBEGLASS_DRIFT_PRUNE_INTERVAL.
	DriftPruneInterval time.Duration `mapstructure:"drift_prune_interval" json:"drift_prune_interval"`

	// OpenTelemetry tracing

	// OTelEnabled controls whether the OpenTelemetry tracing pipeline is active.
	// When false (the default), all tracing middleware and span helpers are
	// zero-cost no-ops.
	// Default: false. Override with KUBEGLASS_OTEL_ENABLED.
	OTelEnabled bool `mapstructure:"otel_enabled" json:"otel_enabled"`

	// OTelEndpoint is the OTLP gRPC collector address (e.g. "tempo.observability:4317").
	// Required when OTelEnabled is true.
	// Default: "". Override with KUBEGLASS_OTEL_ENDPOINT.
	OTelEndpoint string `mapstructure:"otel_endpoint" json:"otel_endpoint"`

	// OTelServiceName is the logical service name reported in traces.
	// Default: "kubeglass". Override with KUBEGLASS_OTEL_SERVICE_NAME.
	OTelServiceName string `mapstructure:"otel_service_name" json:"otel_service_name"`

	// OTelSampleRate is the probabilistic sampling ratio (0.0-1.0).
	// 1.0 = sample everything, 0.1 = sample 10%.
	// Default: 1.0. Override with KUBEGLASS_OTEL_SAMPLE_RATE.
	OTelSampleRate float64 `mapstructure:"otel_sample_rate" json:"otel_sample_rate"`

	// OTelInsecure disables TLS on the gRPC connection to the OTLP collector.
	// Set to true when running the collector on localhost or within a trusted
	// cluster network without mTLS.
	// Default: false. Override with KUBEGLASS_OTEL_INSECURE.
	OTelInsecure bool `mapstructure:"otel_insecure" json:"otel_insecure"`

	// Application Distributed Tracing

	// Alerting

	// AlertWebhookEnabled controls whether the generic webhook alert channel is active.
	// Default: false. Override with KUBEGLASS_ALERT_WEBHOOK_ENABLED.
	AlertWebhookEnabled bool `mapstructure:"alert_webhook_enabled" json:"alert_webhook_enabled"`

	// AlertWebhookURL is the URL to POST alert payloads to.
	// Required when AlertWebhookEnabled is true.
	// Default: "". Override with KUBEGLASS_ALERT_WEBHOOK_URL.
	AlertWebhookURL string `mapstructure:"alert_webhook_url" json:"alert_webhook_url"`

	// AlertSlackEnabled controls whether the Slack alert channel is active.
	// Default: false. Override with KUBEGLASS_ALERT_SLACK_ENABLED.
	AlertSlackEnabled bool `mapstructure:"alert_slack_enabled" json:"alert_slack_enabled"`

	// AlertSlackWebhookURL is the Slack incoming webhook URL.
	// Required when AlertSlackEnabled is true.
	// Default: "". Override with KUBEGLASS_ALERT_SLACK_WEBHOOK_URL.
	AlertSlackWebhookURL string `mapstructure:"alert_slack_webhook_url" json:"alert_slack_webhook_url"`
}

// configExts are the config file names' extensions KubeGlass looks for
// when it says which file it didn't read.
var configExts = []string{"yaml", "yml", "json", "toml"}

// configFileIn is the kubeglass config file in dir, or "".
func configFileIn(dir string) string {
	for _, ext := range configExts {
		path, err := filepath.Abs(filepath.Join(dir, "kubeglass."+ext))
		if err != nil {
			return ""
		}
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
			return path
		}
	}
	return ""
}

// sameFile reports whether the paths a and b are the same file.
func sameFile(a, b string) bool {
	ai, errA := os.Stat(a)
	bi, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(ai, bi)
}

// unreadWorkingDirFile is a kubeglass config file in the working
// directory other than read, the file read, or "".
func unreadWorkingDirFile(read string) string {
	if path := configFileIn("."); path != "" && !sameFile(path, read) {
		return path
	}
	return ""
}

// systemConfigDir is where the system-wide kubeglass.yaml is looked for.
var systemConfigDir = "/etc/kubeglass/"

// LoadConfig reads configuration from environment variables and an optional config
// file, merges them with sensible defaults, validates the result, and returns the
// final AppConfig.
//
// Priority (highest -> lowest):
//  1. Environment variables (KUBEGLASS_PORT, KUBEGLASS_LOG_LEVEL, etc.)
//  2. Config file: the one KUBEGLASS_CONFIG (--config) names, else
//     kubeglass.yaml / .toml / .json in ~/.kubeglass/, else /etc/kubeglass/
//  3. Compiled-in defaults set below
//
// The function is intentionally fail-fast: if validation fails, it returns an error
// so the caller can abort startup rather than running with a broken config.
func LoadConfig() (*AppConfig, []string, error) {
	// Use a local viper instance instead of the global singleton for thread safety.
	v := viper.New()

	// register sensible defaults.
	// These ensure the application can start with ZERO configuration, which is
	// important for a smooth developer experience ("just run it").
	v.SetDefault("env", "development")
	v.SetDefault("port", 8090)
	v.SetDefault("bind_address", "")
	v.SetDefault("base_path", "")
	v.SetDefault("admin_users", "")
	v.SetDefault("admin_groups", "")
	v.SetDefault("logout_url", "")
	v.SetDefault("enable_local_shell", false)
	v.SetDefault("enable_tmux", false)
	v.SetDefault("demo_mode", false)
	v.SetDefault("metrics_enabled", true)
	v.SetDefault("prometheus_url", "")
	v.SetDefault("alertmanager_url", "")
	v.SetDefault("log_level", "info")
	v.SetDefault("tls_enabled", false)
	v.SetDefault("tls_cert", "")
	v.SetDefault("tls_key", "")
	v.SetDefault("auth_mode", "local")
	// A default is what makes viper read KUBEGLASS_SESSION_MAX_AGE.
	v.SetDefault("session_max_age", 4*time.Hour)
	v.SetDefault("session_lifetime", 24*time.Hour)
	v.SetDefault("session_key", "")
	v.SetDefault("oidc_issuer_url", "")
	v.SetDefault("oidc_audience", "")
	v.SetDefault("oidc_user_claim", "sub")
	v.SetDefault("oidc_groups_claim", "groups")
	v.SetDefault("oidc_username_prefix", "")
	v.SetDefault("oidc_groups_prefix", "")
	v.SetDefault("oidc_client_id", "")
	v.SetDefault("oidc_client_secret", "")
	v.SetDefault("oidc_redirect_url", "")
	v.SetDefault("oidc_scopes", "openid profile email")
	v.SetDefault("oidc_required_scopes", "")
	v.SetDefault("oidc_provider_name", "")
	// SECURITY: Default to empty (deny all cross-origin requests) rather than
	// "*" to prevent accidental exposure. Operators must explicitly configure
	// allowed origins for their deployment.
	v.SetDefault("cors_allowed_origins", "")
	v.SetDefault("allowed_hosts", "")
	v.SetDefault("enable_pprof", false)
	v.SetDefault("enable_node_shell", false)
	v.SetDefault("update_check", true)
	v.SetDefault("node_shell_namespace", DefaultNodeShellNamespace)
	v.SetDefault("read_only", false)
	v.SetDefault("oidc_clock_skew", DefaultOIDCClockSkew)
	v.SetDefault("kube_qps", float64(100))
	v.SetDefault("kube_burst", 200)
	v.SetDefault("list_all_timeout", 15*time.Second)
	v.SetDefault("rate_limit", float64(100))
	v.SetDefault("rate_burst", 200)
	v.SetDefault("rate_burst_per_namespace", DefaultRateBurstPerNamespace)
	v.SetDefault("auth_cache_ttl", 1*time.Minute)
	v.SetDefault("auth_cache_max", 10_000)
	v.SetDefault("max_request_body_size", int64(1<<20))
	v.SetDefault("max_dynamic_body_size", int64(5<<20))

	// Persistence defaults.
	// Resolve $HOME for the default data directory. If $HOME is not set
	// (e.g., in some container environments), fall back to /var/lib/kubeglass/data.
	homeDir, _ := os.UserHomeDir()
	if homeDir != "" {
		v.SetDefault("extensions_file", filepath.Join(homeDir, ".kubeglass", "extensions.yaml"))
	} else {
		v.SetDefault("extensions_file", "/etc/kubeglass/extensions.yaml")
	}
	if homeDir != "" {
		v.SetDefault("data_dir", filepath.Join(homeDir, ".kubeglass", "data"))
	} else {
		v.SetDefault("data_dir", "/var/lib/kubeglass/data")
	}
	v.SetDefault("drift_result_retention", 30*24*time.Hour) // 30 days
	v.SetDefault("drift_prune_interval", 1*time.Hour)

	// OpenTelemetry defaults - disabled by default for zero overhead.
	v.SetDefault("otel_enabled", false)
	v.SetDefault("otel_endpoint", "")
	v.SetDefault("otel_service_name", "kubeglass")
	v.SetDefault("otel_sample_rate", 1.0)
	v.SetDefault("otel_insecure", false)

	// Alert channel defaults - disabled by default.
	v.SetDefault("alert_webhook_enabled", false)
	v.SetDefault("alert_webhook_url", "")
	v.SetDefault("alert_slack_enabled", false)
	v.SetDefault("alert_slack_webhook_url", "")

	// bind environment variables.
	// Using the KUBEGLASS_ prefix ensures no collisions with system or other
	// application env vars. Viper automatically maps KUBEGLASS_PORT -> "port", etc.
	v.SetEnvPrefix("KUBEGLASS")

	// Allow underscores in env var names to map to nested keys.
	// Example: KUBEGLASS_TLS_ENABLED -> tls_enabled
	v.SetEnvKeyReplacer(strings.NewReplacer(".", "_"))
	v.AutomaticEnv()

	// optionally load a config file: the one --config (KUBEGLASS_CONFIG)
	// names, else kubeglass.yaml (or .toml, .json: any format viper reads)
	// in ~/.kubeglass/, else in /etc/kubeglass/. Without one, env vars and
	// defaults are enough for most deployments (containerized ones too).
	//
	// The working directory is not searched: a kubeglass.yaml in a cloned
	// repository could open KubeGlass to the network, allow another site's
	// requests or turn the local shell on, and kubectl and k9s read
	// nothing from there either.
	//
	// SetConfigType isn't called, so viper takes the format from the
	// file's extension.
	named := os.Getenv(EnvConfigFile)
	if named != "" {
		v.SetConfigFile(named)
	} else {
		// viper reads the first directory that has one: the user's own
		// file wins over the system-wide one.
		v.SetConfigName("kubeglass")        // File name without extension.
		v.AddConfigPath("$HOME/.kubeglass") // User-specific config path.
		v.AddConfigPath(systemConfigDir)    // System-wide config path.
	}

	// Note: The structured logger has not been initialized yet (the log level
	// is derived from this config). Problems are returned as warnings for
	// the caller to log once the logger is ready; the file read is
	// AppConfig.ConfigFile.
	var warnings []string
	if err := v.ReadInConfig(); err != nil {
		var configFileNotFoundError viper.ConfigFileNotFoundError
		if named != "" || !errors.As(err, &configFileNotFoundError) {
			// A parse error, a permission problem or a named file that
			// isn't there is a real problem.
			return nil, nil, fmt.Errorf("failed to read config file: %w", err)
		}
	}

	// unmarshal into the typed struct.
	// This gives us compile-time type safety instead of stringly-typed lookups.
	cfg := &AppConfig{}
	if err := v.Unmarshal(cfg); err != nil {
		return nil, nil, fmt.Errorf("failed to unmarshal config: %w", err)
	}
	// Not IsSet, which the default makes true.
	cfg.PortInConfigFile = v.InConfig("port")
	if used := v.ConfigFileUsed(); used != "" {
		if abs, err := filepath.Abs(used); err == nil {
			used = abs
		}
		cfg.ConfigFile = used
	}
	if named == "" {
		// A file found before /etc/kubeglass's is the one read: say so when both exist.
		if system := configFileIn(systemConfigDir); system != "" && cfg.ConfigFile != "" && !sameFile(system, cfg.ConfigFile) {
			warnings = append(warnings, system+" isn't read: "+cfg.ConfigFile+" is, which comes first.")
		}
		if unread := unreadWorkingDirFile(cfg.ConfigFile); unread != "" {
			// Its settings, auth_mode among them, don't apply. The advice
			// is for a file that is the user's own, not one a cloned
			// repository brought.
			notRead := unread + " isn't read: KubeGlass reads no config from the working directory."
			if os.Getenv(EnvInContainer) != "" {
				// The image listens on every interface, in a pod too:
				// without the file's auth_mode that would be local mode,
				// with no sign-in. Its health check runs without the
				// server's arguments, so the variable, not --config.
				how := fmt.Sprintf("start the container with -e %s=%s, which its health check reads too", EnvConfigFile, unread)
				if os.Getenv("KUBERNETES_SERVICE_HOST") != "" {
					// A pod: its env, and the chart's probes, not docker run.
					how = fmt.Sprintf("set %s=%s in the container's environment (the chart's extraEnv)", EnvConfigFile, unread)
				}
				return nil, warnings, fmt.Errorf("%s If the file is yours, %s. KubeGlass doesn't start without it in a container, which listens on every interface", notRead, how)
			}
			warnings = append(warnings, notRead+" If the file is yours, start with --config ./"+filepath.Base(unread)+".")
		}
	}

	// Catch misconfigurations early so the operator sees a clear error at startup
	// rather than a mysterious failure minutes later in production.
	valWarnings, err := cfg.Validate()
	warnings = append(warnings, valWarnings...)
	if err != nil {
		return nil, warnings, fmt.Errorf("config validation failed: %w", err)
	}

	return cfg, warnings, nil
}

// Package-level validation sets - allocated once, never mutated.

var (
	// validEnvs is the set of recognized deployment environments.
	validEnvs = map[string]struct{}{
		"development": {},
		"production":  {},
	}

	// validAuthModes is the set of recognized authentication strategies.
	validAuthModes = map[string]struct{}{
		"local":         {},
		"oidc":          {},
		"token":         {},
		"impersonation": {},
	}
)

// NamespaceRateBurst is the burst of each client's bucket for the
// namespaces of a list asked for in several at once:
// rate_burst_per_namespace, or its default when that is 0.
func (c *AppConfig) NamespaceRateBurst() int {
	if c.RateBurstPerNamespace > 0 {
		return c.RateBurstPerNamespace
	}
	return DefaultRateBurstPerNamespace
}

// ListenAddr returns the host:port the server listens on. "local" auth mode
// has no login, so outside a cluster it listens only on this machine unless
// bind_address says otherwise.
func (c *AppConfig) ListenAddr() string {
	host := c.BindAddress
	if host == "" && c.AuthMode == "local" && os.Getenv("KUBERNETES_SERVICE_HOST") == "" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, strconv.Itoa(c.Port))
}

// IsAdmin reports whether a user may change server-wide state.
func (c *AppConfig) IsAdmin(user string, groups []string) bool {
	if c.AuthMode == "local" {
		return true
	}
	if slices.Contains(splitList(c.AdminUsers), user) {
		return true
	}
	admins := splitList(c.AdminGroups)
	return slices.ContainsFunc(groups, func(g string) bool { return slices.Contains(admins, g) })
}

func splitList(s string) []string {
	var out []string
	for item := range strings.SplitSeq(s, ",") {
		if item = strings.TrimSpace(item); item != "" {
			out = append(out, item)
		}
	}
	return out
}

// exposesUnauthenticatedAccess reports whether "local" auth mode (no login)
// is reachable from other machines.
func (c *AppConfig) exposesUnauthenticatedAccess() bool {
	return c.AuthMode == "local" && c.ListensBeyondThisComputer()
}

// ListensBeyondThisComputer reports whether KubeGlass listens on an
// address other computers can reach: anything but a loopback address or
// localhost.
func (c *AppConfig) ListensBeyondThisComputer() bool {
	return !IsLoopbackListen(c.ListenAddr())
}

// IsLoopbackListen reports whether the host:port addr is one only this
// computer reaches: localhost or a loopback address. An empty host is
// every interface.
func IsLoopbackListen(addr string) bool {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	ip := net.ParseIP(host)
	return host == "localhost" || (ip != nil && ip.IsLoopback())
}

// exposureWarning says what exposesUnauthenticatedAccess means and what to
// do about it. In the container image KubeGlass has to listen on all of the
// container's interfaces for a published port to reach it, so there the
// advice is to publish the port on the host's loopback address.
func (c *AppConfig) exposureWarning() string {
	if os.Getenv(EnvInContainer) != "" && os.Getenv("KUBERNETES_SERVICE_HOST") == "" {
		port := strconv.Itoa(c.Port)
		return fmt.Sprintf("auth_mode is \"local\" (no login) and KubeGlass listens on all of the container's interfaces (%s): "+
			"with the port published as -p %s:%s, anyone who can reach this computer gets your cluster access. "+
			"Publish it on this computer only with -p 127.0.0.1:%s:%s (with --network host, set KUBEGLASS_BIND_ADDRESS=127.0.0.1), "+
			"or use auth_mode oidc or impersonation.", c.ListenAddr(), port, port, port, port)
	}
	return fmt.Sprintf("auth_mode is \"local\" (no login) and KubeGlass listens on %s: anyone who can reach it gets your cluster access. "+
		"Use auth_mode oidc or impersonation, or set bind_address to 127.0.0.1.", c.ListenAddr())
}

// Validate checks the [AppConfig] for consistency and required values. It
// returns every error at once (joined with [errors.Join]) so an operator can
// fix all of them in one pass. Non-fatal problems are returned as warnings
// for the caller to log.
func (c *AppConfig) Validate() (warnings []string, err error) {
	var errs []error

	// Verify environment is a known value.
	if _, ok := validEnvs[c.Environment]; !ok {
		errs = append(errs, fmt.Errorf(
			"env must be one of [development, production], got %q",
			c.Environment,
		))
	}

	// Port range check (0 is technically valid in Go/net but not useful here).
	if c.Port < MinPort || c.Port > MaxPort {
		errs = append(errs, fmt.Errorf("port must be between %d and %d, got %d", MinPort, MaxPort, c.Port))
	}

	if c.NodeShellNamespace == "" {
		c.NodeShellNamespace = DefaultNodeShellNamespace
	}
	if msgs := validation.IsDNS1123Label(c.NodeShellNamespace); len(msgs) > 0 {
		errs = append(errs, fmt.Errorf("node_shell_namespace %q isn't a namespace name: %s", c.NodeShellNamespace, strings.Join(msgs, "; ")))
	}

	// The base path goes into routes, cookies and the redirect URL, so
	// it is checked (and normalized) before them.
	if p, err := NormalizeBasePath(c.BasePath); err != nil {
		errs = append(errs, err)
	} else {
		c.BasePath = p
	}

	// If TLS is enabled, both cert and key paths are mandatory.
	if c.TLSEnabled {
		if c.TLSCert == "" {
			errs = append(errs, fmt.Errorf("tls_cert is required when TLS is enabled"))
		}
		if c.TLSKey == "" {
			errs = append(errs, fmt.Errorf("tls_key is required when TLS is enabled"))
		}
		// Verify TLS files exist and are readable at startup rather than
		// discovering the issue at ListenAndServeTLS time.
		if c.TLSCert != "" {
			if err := validateFileReadable(c.TLSCert); err != nil {
				errs = append(errs, fmt.Errorf("tls_cert file: %w", err))
			}
		}
		if c.TLSKey != "" {
			if err := validateFileReadable(c.TLSKey); err != nil {
				errs = append(errs, fmt.Errorf("tls_key file: %w", err))
			}
		}
	}

	// Verify auth_mode is one of the known strategies.
	if _, ok := validAuthModes[c.AuthMode]; !ok {
		errs = append(errs, fmt.Errorf(
			"auth_mode must be one of [local, oidc, token, impersonation], got %q",
			c.AuthMode,
		))
	}

	// Verify log_level is a recognized value using the shared ParseLogLevel
	// function, which is the single source of truth for valid log levels.
	if _, parseErr := ParseLogLevel(c.LogLevel); parseErr != nil {
		errs = append(errs, fmt.Errorf("invalid log_level: %w", parseErr))
	}

	// Auto-generate a session secret for local auth mode when none is provided.
	// This fulfills the documented "random key generated at startup" contract.
	// The generated secret is ephemeral - sessions won't survive restarts.
	if c.exposesUnauthenticatedAccess() {
		warnings = append(warnings, c.exposureWarning())
	}

	// When auth_mode=oidc, the issuer and the audience (or client ID) are
	// required to check tokens. Browser sign-in also needs the redirect URI;
	// without it the server accepts bearer tokens only.
	if c.AuthMode == "oidc" {
		if c.OIDCIssuerURL == "" {
			errs = append(errs, fmt.Errorf("oidc_issuer_url is required when auth_mode=oidc; set KUBEGLASS_OIDC_ISSUER_URL"))
		}
		if c.OIDCClientID == "" && c.OIDCAudience == "" {
			errs = append(errs, fmt.Errorf("oidc_client_id or oidc_audience is required when auth_mode=oidc; "+
				"set KUBEGLASS_OIDC_CLIENT_ID (or KUBEGLASS_OIDC_AUDIENCE for bearer tokens only)"))
		}
		if c.OIDCRedirectURL == "" {
			warnings = append(warnings, "browser sign-in is off: auth_mode=oidc accepts bearer tokens only. "+
				"To sign people in from the browser, set KUBEGLASS_OIDC_REDIRECT_URL to KubeGlass's address followed by "+
				c.BasePath+"/auth/callback, register the same URL at your provider, and set KUBEGLASS_OIDC_CLIENT_ID if the client ID "+
				"isn't the audience")
		} else if err := validateRedirectURL(c.OIDCRedirectURL, c.BasePath, c.Environment == "production"); err != nil {
			errs = append(errs, err)
		}
	}
	if c.SessionKey != "" {
		if _, err := DecodeSessionKey(c.SessionKey); err != nil {
			errs = append(errs, err)
		}
	}
	if c.SessionLifetime < 0 {
		errs = append(errs, fmt.Errorf("session_lifetime must not be negative, got %s", c.SessionLifetime))
	}

	// In production, the OIDC issuer URL must use HTTPS to prevent token
	// interception over plaintext connections.
	if c.Environment == "production" && c.OIDCIssuerURL != "" {
		if !strings.HasPrefix(c.OIDCIssuerURL, "https://") {
			errs = append(errs, fmt.Errorf("oidc_issuer_url must use HTTPS in production, got %q", c.OIDCIssuerURL))
		}
	}

	// Cross-origin requests carry the user's credentials, so a wildcard
	// would let any site act as them. An entry that isn't an origin matches
	// no browser's Origin header.
	for _, origin := range c.CORSOrigins() {
		if origin == "*" {
			errs = append(errs, errors.New("cors_allowed_origins must not be '*': requests carry credentials, so any site could act as the signed-in user; list the origins (https://dashboard.example.com)"))
			continue
		}
		if err := checkOrigin(origin); err != nil {
			warnings = append(warnings, fmt.Sprintf("cors_allowed_origins: %v; it matches no request", err))
		}
	}

	// Warn operators when node shell is enabled in production.
	if c.Environment == "production" && c.EnableNodeShell {
		warnings = append(warnings, "enable_node_shell is true in production - the node shell endpoint creates highly-privileged debug pods; ensure RBAC restricts access appropriately")
	}

	// Validate Prometheus URL format if configured.
	// An invalid URL would cause silent failures in the metrics subsystem,
	// which is harder to debug than a clear startup error.
	for key, value := range map[string]string{"prometheus_url": c.PrometheusURL, "alertmanager_url": c.AlertmanagerURL} {
		if err := optionalHTTPURL(value); err != nil {
			errs = append(errs, fmt.Errorf("%s %w, got %q", key, err, value))
		}
	}

	// Validate OIDC clock skew is non-negative if set.
	if c.OIDCClockSkew < 0 {
		errs = append(errs, fmt.Errorf("oidc_clock_skew must not be negative, got %s", c.OIDCClockSkew))
	}

	// Validate Kubernetes client tuning parameters are positive.
	if c.KubeQPS <= 0 {
		errs = append(errs, fmt.Errorf("kube_qps must be positive, got %g", c.KubeQPS))
	}
	if c.KubeBurst <= 0 {
		errs = append(errs, fmt.Errorf("kube_burst must be positive, got %d", c.KubeBurst))
	}

	// Validate API rate limiting & timeout parameters.
	if c.ListAllTimeout <= 0 {
		errs = append(errs, fmt.Errorf("list_all_timeout must be positive, got %s", c.ListAllTimeout))
	}
	if c.RateLimit <= 0 {
		errs = append(errs, fmt.Errorf("rate_limit must be positive, got %g", c.RateLimit))
	}
	if c.RateBurst <= 0 {
		errs = append(errs, fmt.Errorf("rate_burst must be positive, got %d", c.RateBurst))
	}
	if c.RateBurstPerNamespace < 0 {
		errs = append(errs, fmt.Errorf("rate_burst_per_namespace must not be negative, got %d", c.RateBurstPerNamespace))
	}

	// Validate auth cache parameters.
	if c.AuthCacheTTL <= 0 {
		errs = append(errs, fmt.Errorf("auth_cache_ttl must be positive, got %s", c.AuthCacheTTL))
	}
	if c.AuthCacheMax <= 0 {
		errs = append(errs, fmt.Errorf("auth_cache_max must be positive, got %d", c.AuthCacheMax))
	}

	// Validate request body size limits.
	if c.MaxRequestBodySize <= 0 {
		errs = append(errs, fmt.Errorf("max_request_body_size must be positive, got %d", c.MaxRequestBodySize))
	}
	if c.MaxDynamicBodySize <= 0 {
		errs = append(errs, fmt.Errorf("max_dynamic_body_size must be positive, got %d", c.MaxDynamicBodySize))
	}

	// MaxDynamicBodySize must be at least MaxRequestBodySize. A dynamic body limit
	// smaller than the general limit creates contradictory constraints.
	if c.MaxDynamicBodySize > 0 && c.MaxRequestBodySize > 0 && c.MaxDynamicBodySize < c.MaxRequestBodySize {
		errs = append(errs, fmt.Errorf("max_dynamic_body_size (%d) must be >= max_request_body_size (%d)", c.MaxDynamicBodySize, c.MaxRequestBodySize))
	}

	// Validate persistence parameters.
	if c.DataDir == "" {
		errs = append(errs, fmt.Errorf("data_dir must not be empty; set KUBEGLASS_DATA_DIR or use the default"))
	}
	if c.Environment == "production" && c.DataDir != "" && strings.HasPrefix(c.DataDir, os.TempDir()) {
		warnings = append(warnings, fmt.Sprintf(
			"data_dir %q is under the system temp directory - data may be lost on reboot; consider a persistent path for production",
			c.DataDir,
		))
	}
	if c.DriftResultRetention < time.Hour {
		errs = append(errs, fmt.Errorf("drift_result_retention must be >= 1h, got %s", c.DriftResultRetention))
	}
	if c.DriftPruneInterval < time.Minute {
		errs = append(errs, fmt.Errorf("drift_prune_interval must be >= 1m, got %s", c.DriftPruneInterval))
	}

	return warnings, errors.Join(errs...)
}

// IsProduction reports whether the application is running in production mode
// (Environment == "production"). This avoids scattering the magic string
// "production" across the codebase.
func (c *AppConfig) IsProduction() bool {
	return c.Environment == "production"
}

// Redacted returns a shallow copy of the AppConfig with sensitive field values
// replaced by "**REDACTED**". The returned value is safe to pass to debug
// logging or diagnostic endpoints without risk of leaking secrets.
//
// Masked fields: TLSCert, TLSKey, OIDCClientSecret, SessionKey and the
// alert webhook URLs.
func (c *AppConfig) Redacted() AppConfig {
	redacted := *c
	if redacted.AlertWebhookURL != "" {
		redacted.AlertWebhookURL = "**REDACTED**"
	}
	if redacted.AlertSlackWebhookURL != "" {
		redacted.AlertSlackWebhookURL = "**REDACTED**"
	}
	if redacted.OIDCClientSecret != "" {
		redacted.OIDCClientSecret = "**REDACTED**"
	}
	if redacted.SessionKey != "" {
		redacted.SessionKey = "**REDACTED**"
	}
	if redacted.TLSCert != "" {
		redacted.TLSCert = "**REDACTED**"
	}
	if redacted.TLSKey != "" {
		redacted.TLSKey = "**REDACTED**"
	}
	return redacted
}

// ParseLogLevel converts a log level string to a [zerolog.Level]. It accepts
// the same values as the log_level configuration field: "trace", "debug",
// "info", "warn", "warning", "error", "fatal", "panic". The "warning" alias
// is normalized to "warn" for compatibility with common logging conventions.
//
// An empty string defaults to [zerolog.InfoLevel]. Unknown values return an
// error alongside [zerolog.InfoLevel] as a safe fallback.
//
// share the same parsing logic, avoiding duplicated switch statements.
func ParseLogLevel(level string) (zerolog.Level, error) {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "trace":
		return zerolog.TraceLevel, nil
	case "debug":
		return zerolog.DebugLevel, nil
	case "info", "":
		return zerolog.InfoLevel, nil
	case "warn", "warning":
		return zerolog.WarnLevel, nil
	case "error":
		return zerolog.ErrorLevel, nil
	case "fatal":
		return zerolog.FatalLevel, nil
	case "panic":
		return zerolog.PanicLevel, nil
	default:
		return zerolog.InfoLevel, fmt.Errorf(
			"unrecognized log level %q; valid values: trace, debug, info, warn, warning, error, fatal, panic",
			level,
		)
	}
}

// validateFileReadable checks that a file exists, is a regular file, and is
// readable by the current process. It opens the file to verify read permission
// rather than relying solely on os.Stat, which can succeed even when the
// process lacks read access.
//
// Note: This check is inherently subject to a TOCTOU (time-of-check/time-of-use)
// race - the file could be moved, deleted, or have its permissions changed between
// this validation and the actual use (e.g., ListenAndServeTLS). This is acceptable
// because the check is a best-effort startup-time diagnostic; the actual consumer
// will report its own error if the file is no longer accessible.
func validateFileReadable(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return fmt.Errorf("file %q does not exist: %w", path, err)
		}
		return fmt.Errorf("cannot access file %q: %w", path, err)
	}
	if info.IsDir() {
		return fmt.Errorf("%q is a directory, expected a file", path)
	}
	// Actually open the file to verify read permission. os.Stat can succeed
	// even when the process lacks read access (e.g., execute-only permission).
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("file %q exists but is not readable: %w", path, err)
	}
	defer f.Close()
	return nil
}

// OIDCClient returns the client ID for browser sign-in and the audience a
// bearer token must have: each defaults to the other.
func (c *AppConfig) OIDCClient() (clientID, audience string) {
	clientID, audience = c.OIDCClientID, c.OIDCAudience
	if clientID == "" {
		clientID = audience
	}
	if audience == "" {
		audience = clientID
	}
	return clientID, audience
}

// OIDCBrowserSignIn reports whether oidc mode signs people in from the
// browser. That needs a redirect URI and a client ID; without them the
// server accepts bearer tokens only.
func (c *AppConfig) OIDCBrowserSignIn() bool {
	clientID, _ := c.OIDCClient()
	return c.AuthMode == "oidc" && c.OIDCRedirectURL != "" && clientID != ""
}

// OIDCScopeList returns OIDCScopes as a list that starts with "openid".
func (c *AppConfig) OIDCScopeList() []string {
	return withOpenID(splitScopes(c.OIDCScopes))
}

// OIDCRequiredScopeList returns OIDCRequiredScopes as a list.
func (c *AppConfig) OIDCRequiredScopeList() []string {
	return splitScopes(c.OIDCRequiredScopes)
}

func splitScopes(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool { return r == ' ' || r == ',' || r == '\t' || r == '\n' })
}

func withOpenID(scopes []string) []string {
	out := []string{"openid"}
	for _, sc := range scopes {
		if !slices.Contains(out, sc) {
			out = append(out, sc)
		}
	}
	return out
}

// validateRedirectURL checks the OIDC redirect URI: an absolute http or
// https URL whose path is basePath followed by /auth/callback, where
// KubeGlass serves the callback. Production needs https unless the host is
// a loopback address.
func validateRedirectURL(raw, basePath string, production bool) error {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("oidc_redirect_url must be an absolute http or https URL without a query, got %q", raw)
	}
	if callback := basePath + "/auth/callback"; u.Path != callback {
		return fmt.Errorf("oidc_redirect_url must end in %s, where KubeGlass serves the sign-in callback, got %q", callback, raw)
	}
	if production && u.Scheme != "https" && !isLoopbackHost(u.Hostname()) {
		return fmt.Errorf("oidc_redirect_url must use HTTPS in production, got %q", raw)
	}
	return nil
}

func isLoopbackHost(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// basePathSegment is one segment of base_path: letters, digits and the
// other characters a URL path never escapes.
var basePathSegment = regexp.MustCompile(`^[A-Za-z0-9._~-]+$`)

// NormalizeBasePath returns base_path as KubeGlass uses it: "" for the
// root, otherwise a path such as "/kubeglass" or "/tools/kubeglass" that
// starts with a slash and doesn't end with one, so "/kubeglass/" is
// "/kubeglass". It refuses anything else: a URL with a scheme or host, a
// query, empty, "." or ".." segments, and characters a URL would escape.
func NormalizeBasePath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" || p == "/" {
		return "", nil
	}
	invalid := fmt.Errorf("base_path must be a path such as /kubeglass or /tools/kubeglass: "+
		"letters, digits, '-', '_', '.' and '~' between single slashes, got %q", raw)
	if !strings.HasPrefix(p, "/") {
		return "", invalid
	}
	p = strings.TrimSuffix(p, "/")
	for seg := range strings.SplitSeq(p[1:], "/") {
		if seg == "." || seg == ".." || !basePathSegment.MatchString(seg) {
			return "", invalid
		}
	}
	return p, nil
}

// CookieSuffix is what KubeGlass's cookie names end with under basePath (as
// NormalizeBasePath returns it): "" at the root, else "-" and 8 hex digits
// of the path's SHA-256. Under a base path the cookies are for the whole
// host (Path=/), since a path doesn't keep cookies apart (RFC 6265, 8.5),
// so each base path needs names of its own: /kubeglass and
// /kubeglass/staging, or a KubeGlass at the root beside one under a path,
// don't share a cookie.
func CookieSuffix(basePath string) string {
	if basePath == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(basePath))
	return "-" + hex.EncodeToString(sum[:4])
}

// DecodeSessionKey decodes a session_key value: 32 bytes in standard or
// URL-safe base64.
func DecodeSessionKey(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		if key, err := enc.DecodeString(s); err == nil {
			if len(key) != 32 {
				return nil, fmt.Errorf("session_key must be 32 bytes, base64-encoded (openssl rand -base64 32); it decodes to %d bytes", len(key))
			}
			return key, nil
		}
	}
	return nil, errors.New("session_key must be 32 bytes, base64-encoded (openssl rand -base64 32)")
}

// CORSOrigins is CORSAllowedOrigins split into origins. Validate refuses
// "*" among them.
func (c *AppConfig) CORSOrigins() []string { return splitList(c.CORSAllowedOrigins) }

// checkOrigin says why origin, from cors_allowed_origins, isn't one a
// browser sends: a scheme and a host, and no path.
func checkOrigin(origin string) error {
	u, err := url.Parse(origin)
	switch {
	case err != nil:
		return fmt.Errorf("%q is not an origin: %w", origin, err)
	case u.Scheme == "" || u.Host == "":
		return fmt.Errorf("%q is not an origin: it needs a scheme and a host, as in https://dashboard.example.com", origin)
	case u.Path != "" && u.Path != "/":
		return fmt.Errorf("%q is not an origin: it must not have a path", origin)
	}
	return nil
}

// AllowedHostList is AllowedHosts split into names.
func (c *AppConfig) AllowedHostList() []string { return splitList(c.AllowedHosts) }
