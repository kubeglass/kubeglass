// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Cluster connection hub: unified auth flow for all K8s distributions.

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	authenticationv1 "k8s.io/api/authentication/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

const (
	// connectValidateTimeout is the timeout for validating a new cluster
	// connection. We probe the API server with a lightweight call.
	connectValidateTimeout = 10 * time.Second

	// connectMaxKubeconfigSize is the maximum accepted kubeconfig size (1 MiB).
	// This prevents abuse via excessively large uploads.
	connectMaxKubeconfigSize = 1 << 20

	// connectMaxTokenLength is the maximum accepted bearer token length.
	// OpenShift tokens can be long (sha256~...) but should never exceed 16 KiB.
	connectMaxTokenLength = 16384

	// connectBulkMaxServers is the maximum number of servers in a single bulk
	// connect request. 10K fits the largest fleet size we target.
	connectBulkMaxServers = 10000

	// connectBulkConcurrency limits parallel validation probes during bulk
	// connect to avoid overwhelming the network or source API servers.
	connectBulkConcurrency = 50

	// connectBulkProbeTimeout is the per-server timeout during bulk connect.
	// Shorter than single-connect because we want fast feedback at scale.
	connectBulkProbeTimeout = 8 * time.Second

	// connectDirectoryMaxFiles is the maximum number of kubeconfig files to
	// import from a single directory scan.
	connectDirectoryMaxFiles = 5000

	// connectDirectoryMaxFileSize is the maximum size of a single kubeconfig
	// file during directory scan (2 MiB).
	connectDirectoryMaxFileSize = 2 << 20

	// bootstrapNamespace is the namespace where KubeGlass creates its
	// ServiceAccount in each cluster.
	bootstrapNamespace = "kubeglass-system"

	// bootstrapSAName is the ServiceAccount name created during bootstrap.
	bootstrapSAName = "kubeglass-agent"

	// bootstrapClusterRoleName is the ClusterRole name for read access.
	bootstrapClusterRoleName = "kubeglass-agent-viewer"

	// bootstrapTokenWait is how long to wait for the SA token secret to be
	// populated by the token controller, which takes well under a second.
	bootstrapTokenWait = 15 * time.Second

	// bootstrapClusterTimeout is the most one cluster's bootstrap takes:
	// its API calls and the token wait, then the check with the new token.
	bootstrapClusterTimeout = bootstrapTokenWait + 10*time.Second + connectValidateTimeout
)

// probeTimeout is the most a check of one cluster (validateAndProbe)
// takes: its version request has connectValidateTimeout, and the
// namespace list what is left of it.
const probeTimeout = connectValidateTimeout + time.Second

// checkWait is how long checkClusters waits for one check: client-go runs
// a credential plugin with no deadline (exec.Command without a context),
// so a plugin that hangs would hold the import until it ended.
var checkWait = probeTimeout

// notCheckedLate is the status message of a cluster added unchecked
// because its check couldn't end before the request's deadline.
const notCheckedLate = "not checked: there was no time left in the request"

// notCheckedPlugin is the message of an imported context whose credential
// plugin didn't answer in checkWait (in seconds): it is added unchecked.
const notCheckedPlugin = "not checked: the kubeconfig's credential plugin didn't answer in %d s"

// notCheckedSignIn is the message of an imported context whose credential
// plugin may start a login, as kubelogin opens a browser: an import doesn't
// run it, and opening the context does.
const notCheckedSignIn = "not checked: it signs in when you open it"

// The status codes of ConnectedCluster besides probeFailure's, each with
// its English message.
const (
	rowNotCheckedLate      = "not_checked_late"      // notCheckedLate
	rowNotCheckedPlugin    = "not_checked_plugin"    // notCheckedPlugin, StatusSeconds
	rowNotCheckedSignIn    = "not_checked_sign_in"   // notCheckedSignIn
	rowInvalidContext      = "invalid_context"       // a context no client can be made for; StatusDetail
	rowNotBootstrappedLate = "not_bootstrapped_late" // a bootstrap with no time left for it
	rowBootstrapFailed     = "bootstrap_failed"      // a bootstrap that couldn't set up its account
	rowBootstrapUnchecked  = "bootstrap_unchecked"   // an account set up whose token didn't pass the check
)

// setStatus gives c its status, its code and the English message.
func (c *ConnectedCluster) setStatus(status, code, message string) {
	c.Status, c.StatusCode, c.StatusMessage = status, code, message
}

// notCheckedLate marks c added unchecked for lack of time.
func (c *ConnectedCluster) notCheckedLate() {
	c.setStatus("unknown", rowNotCheckedLate, notCheckedLate)
}

// failedCheck marks c as one whose check failed with err.
func (c *ConnectedCluster) failedCheck(err error) {
	f := whyProbeFailed(err, c.Server)
	c.setStatus("error", f.code, f.message)
	c.StatusDetail = f.detail
}

// uncheckedNote is what an import's message adds for n clusters added
// unchecked, as notCheckedLate says.
func uncheckedNote(n int) string {
	switch n {
	case 0:
		return ""
	case 1:
		return "; 1 wasn't checked in time, and is checked when you open it"
	}
	return fmt.Sprintf("; %d weren't checked in time, and are checked when you open them", n)
}

// probeResult is what one check found.
type probeResult struct {
	cluster *ConnectedCluster
	err     error
}

// clusterCheck is a cluster an import checks before it answers:
// clusters[at] of checkClusters takes what the check finds.
type clusterCheck struct {
	at                      int
	config                  *rest.Config
	name, server, namespace string
}

// checkClusters checks the clusters of checks with validateAndProbe,
// connectBulkConcurrency at a time, and starts none that couldn't end
// before the request answers: those are left "unknown", with
// notCheckedLate as their message. Each check is waited for checkWait at
// most: one that takes longer, as a credential plugin that doesn't answer,
// is left "unknown" too and goes on alone, its result dropped. A cluster
// that answers takes the check's result, keeping its method and display
// name. It returns each check's error; the caller says how a failed one
// shows.
func (ch *ConnectHandler) checkClusters(r *http.Request, clusters []ConnectedCluster, checks []clusterCheck) []error {
	errs := make([]error, len(checks))
	by := startBy(r, probeTimeout)
	var wg sync.WaitGroup
	sem := make(chan struct{}, connectBulkConcurrency)
	for i, c := range checks {
		wg.Add(1)
		util.SafeGoNamed("connect-check", func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			cc := &clusters[c.at]
			if tooLate(by) {
				cc.notCheckedLate()
				return
			}
			res, ok := ch.probeWithin(r.Context(), c, checkWait)
			if !ok {
				cc.notCheckedLate()
				if c.config != nil && c.config.ExecProvider != nil {
					seconds := int(checkWait / time.Second)
					cc.setStatus("unknown", rowNotCheckedPlugin, fmt.Sprintf(notCheckedPlugin, seconds))
					cc.StatusSeconds = seconds
				}
				return
			}
			if res.err != nil {
				errs[i] = res.err
				return
			}
			method, label := cc.Method, cc.DisplayName
			*cc = *res.cluster
			cc.Method, cc.DisplayName = method, label
		})
	}
	wg.Wait()
	return errs
}

// probeWithin runs the check c and waits for it for wait at most. ok is
// false when it didn't end in time; the check then ends on its own and
// what it finds goes nowhere.
func (ch *ConnectHandler) probeWithin(ctx context.Context, c clusterCheck, wait time.Duration) (res probeResult, ok bool) {
	done := make(chan probeResult, 1)
	util.SafeGoNamed("connect-probe", func() {
		cluster, err := ch.validateAndProbe(ctx, c.config, c.name, c.server, c.namespace)
		done <- probeResult{cluster: cluster, err: err}
	})
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case res = <-done:
		return res, true
	case <-timer.C:
		return probeResult{}, false
	}
}

// countUnchecked is how many of clusters were added unchecked for lack of
// time, theirs or their credential plugin's.
func countUnchecked(clusters []ConnectedCluster) int {
	n := 0
	for _, c := range clusters {
		if c.Status == "unknown" && (c.StatusCode == rowNotCheckedLate || c.StatusCode == rowNotCheckedPlugin) {
			n++
		}
	}
	return n
}

// ConnectHandler - the handler struct for cluster connect operations.

// ConnectHandler manages cluster connection operations. It is a standalone
// handler (like FleetHandler and HelmHandler) registered on the API router.
type ConnectHandler struct {
	kubeManager     *k8s.KubeManager
	sessionRegistry *session.Registry
	logger          zerolog.Logger

	// ssoHTTPClient is a shared HTTP client for OIDC discovery and token
	// exchange requests during SSO flows. Reusing a single client enables
	// TCP/TLS connection pooling to identity providers, avoiding a fresh
	// TCP handshake + TLS negotiation on every login attempt.
	ssoHTTPClient *http.Client

	// ssoSessions stores pending SSO authentication flows, keyed by the
	// state parameter. Each entry has a TTL and is cleaned up on use.
	ssoMu       sync.Mutex
	ssoSessions map[string]*ssoSessionState

	// basePath is the path KubeGlass is served under ("" for the root),
	// which the SSO redirect URI starts with (SetBasePath).
	basePath string
}

// ssoSessionState stores the parameters for an in-flight SSO auth flow.
type ssoSessionState struct {
	IssuerURL     string
	ClientID      string
	ClientSecret  string
	Scopes        []string
	Clusters      []SSOClusterEntry
	SkipTLSVerify bool
	NamePrefix    string
	DefaultNs     string
	// AskedNs is the namespace the sign-in asked for, "" for none: a
	// context whose tokens are replaced keeps its own then.
	AskedNs     string
	RedirectURI string
	CreatedAt   time.Time

	// CodeVerifier is the PKCE (RFC 7636) verifier whose S256 challenge
	// went to the provider: only this server, which keeps it, can redeem
	// the code, wherever the code ends up.
	CodeVerifier string

	// Code is populated by the GET callback when the IdP redirects back.
	// The frontend polls /connect/sso/status to detect when this is set.
	Code string
}

// NewConnectHandler prepares a ConnectHandler.
func NewConnectHandler(km *k8s.KubeManager, sr *session.Registry) *ConnectHandler {
	return &ConnectHandler{
		kubeManager:     km,
		sessionRegistry: sr,
		logger:          log.With().Str("component", "connect").Logger(),
		ssoHTTPClient: &http.Client{
			Timeout: 10 * time.Second,
			Transport: &http.Transport{
				MaxIdleConns:        10,
				MaxIdleConnsPerHost: 5,
				IdleConnTimeout:     90 * time.Second,
			},
		},
		ssoSessions: make(map[string]*ssoSessionState),
	}
}

// SetBasePath sets the path KubeGlass is served under
// (config.AppConfig.BasePath), for the SSO redirect URI. Call it before
// serving requests.
func (ch *ConnectHandler) SetBasePath(path string) { ch.basePath = path }

// StartSSOCleanup runs a background goroutine that periodically purges
// expired SSO sessions (> 10 minutes). This prevents unbounded growth of
// the ssoSessions map when SSO inits are abandoned without completing the
// callback flow. The goroutine exits when ctx is canceled.
func (ch *ConnectHandler) StartSSOCleanup(ctx context.Context) {
	util.SafeGoNamed("sso-cleanup", func() {
		ticker := time.NewTicker(2 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				ch.ssoMu.Lock()
				for k, v := range ch.ssoSessions {
					if time.Since(v.CreatedAt) > 10*time.Minute {
						delete(ch.ssoSessions, k)
					}
				}
				ch.ssoMu.Unlock()
			}
		}
	})
}

// RegisterRoutes mounts the connect endpoints onto the given router.
func (ch *ConnectHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/connect/methods", ch.handleGetMethods)
	r.HandleFunc("POST /api/v1/connect/token", ch.handleConnectToken)
	r.HandleFunc("POST /api/v1/connect/kubeconfig", ch.handleConnectKubeconfig)
	r.HandleFunc("POST /api/v1/connect/serviceaccount", ch.handleConnectServiceAccount)
	r.HandleFunc("DELETE /api/v1/connect/clusters/{name}", ch.handleDisconnect)

	// Bulk fleet-scale connect endpoints.
	r.HandleFunc("POST /api/v1/connect/bulk", ch.handleBulkConnect)
	r.HandleFunc("POST /api/v1/connect/bootstrap", ch.handleBootstrapConnect)
	r.HandleFunc("POST /api/v1/connect/sso", ch.handleSSOInit)
	r.HandleFunc("GET /api/v1/connect/sso/callback", ch.handleSSOCallbackGET)
	r.HandleFunc("POST /api/v1/connect/sso/callback", ch.handleSSOCallback)
	r.HandleFunc("GET /api/v1/connect/sso/status", ch.handleSSOStatus)
	r.HandleFunc("POST /api/v1/connect/directory", ch.handleDirectoryScan)
	r.HandleFunc("POST /api/v1/connect/multi-kubeconfig", ch.handleMultiKubeconfig)

	ch.logger.Info().Msg("Connect routes registered")
}

// ConnectMethod describes an available authentication method.
type ConnectMethod struct {
	// ID is the machine-readable method identifier.
	ID string `json:"id"`

	// Name is the human-friendly display name.
	Name string `json:"name"`

	// Description explains when/why to use this method.
	Description string `json:"description"`

	// Icon is a frontend icon identifier (e.g., "key", "file", "cloud").
	Icon string `json:"icon"`

	// Provider indicates which K8s distribution this method is best for.
	// "all" means it works everywhere.
	Provider string `json:"provider"`

	// Fields describes the required input fields for the frontend to render.
	Fields []ConnectField `json:"fields"`

	// Recommended is true if this method is the best choice for the detected
	// cluster provider (e.g., "token" for OpenShift, "kubeconfig" for EKS).
	Recommended bool `json:"recommended,omitempty"`

	// HelpURL is an optional link to provider-specific documentation on
	// obtaining credentials.
	HelpURL string `json:"helpUrl,omitempty"`

	// HelpText is short inline guidance (e.g., "In OpenShift console, click
	// your username -> Copy login command -> Display Token").
	HelpText string `json:"helpText,omitempty"`
}

// ConnectField describes an input field for a connection method.
type ConnectField struct {
	// Name is the field identifier (used as the JSON key in the request body).
	Name string `json:"name"`

	// Label is the display label for the field.
	Label string `json:"label"`

	// Type is the field type: "text", "password", "textarea", "url", "file", "checkbox".
	Type string `json:"type"`

	// Placeholder is optional placeholder text.
	Placeholder string `json:"placeholder,omitempty"`

	// Required indicates whether the field must be filled.
	Required bool `json:"required"`

	// HelpText holds inline guidance for this field.
	HelpText string `json:"helpText,omitempty"`
}

// ConnectedCluster represents a single connected cluster with its status.
type ConnectedCluster struct {
	// Name is the kubeconfig context name.
	Name string `json:"name"`

	// DisplayName is a human-friendly name (derived from context or user input).
	DisplayName string `json:"displayName"`

	// Server is the API server URL.
	Server string `json:"server"`

	// Provider is the detected K8s distribution (openshift, eks, gke, etc.).
	Provider string `json:"provider"`

	// Status is the connection status: "connected", "error", "validating".
	Status string `json:"status"`

	// StatusMessage says in English why a cluster isn't "connected".
	StatusMessage string `json:"statusMessage,omitempty"`
	// StatusCode says the same as a code, for the page to word in the
	// user's language: one of probeFailure's (token_refused, unreachable
	// and the rest) or of the row* constants. StatusDetail holds the
	// cluster's, the plugin's or the network's own words it quotes, and
	// StatusSeconds the wait of not_checked_plugin.
	StatusCode    string `json:"statusCode,omitempty"`
	StatusDetail  string `json:"statusDetail,omitempty"`
	StatusSeconds int    `json:"statusSeconds,omitempty"`

	// User is the authenticated identity (from token claims or kubeconfig).
	User string `json:"user,omitempty"`

	// Namespace is the default namespace for this context.
	Namespace string `json:"namespace,omitempty"`

	// IsCurrent is true if this is the currently active context.
	IsCurrent bool `json:"isCurrent"`

	// ConnectedAt is when this connection was established.
	ConnectedAt *time.Time `json:"connectedAt,omitempty"`

	// KubernetesVersion is the server's K8s version (if known).
	KubernetesVersion string `json:"kubernetesVersion,omitempty"`

	// Method is the connection method used (token, kubeconfig, serviceaccount).
	Method string `json:"method,omitempty"`
}

// TokenConnectRequest is the request body for POST /connect/token.
type TokenConnectRequest struct {
	// Token is the bearer token (e.g., OpenShift sha256~... or any JWT).
	Token string `json:"token"`

	// Server is the API server URL (e.g., "https://api.cluster.example.com:6443").
	Server string `json:"server"`

	// Name is an optional friendly name for this connection. If empty, one is
	// derived from the server URL.
	Name string `json:"name,omitempty"`

	// Namespace is the default namespace. Defaults to "default".
	Namespace string `json:"namespace,omitempty"`

	// SkipTLSVerify disables TLS certificate verification. Use for self-signed
	// certs in dev/lab environments.
	SkipTLSVerify bool `json:"skipTLSVerify,omitempty"`

	// CACert is an optional PEM-encoded CA certificate for the API server.
	CACert string `json:"caCert,omitempty"`
}

// KubeconfigConnectRequest is the request body for POST /connect/kubeconfig.
type KubeconfigConnectRequest struct {
	// Kubeconfig is the raw kubeconfig YAML content.
	Kubeconfig string `json:"kubeconfig"`

	// SelectedContexts optionally limits which contexts are imported. If empty,
	// all contexts in the kubeconfig are imported.
	SelectedContexts []string `json:"selectedContexts,omitempty"`
}

// ServiceAccountConnectRequest is the request body for POST /connect/serviceaccount.
type ServiceAccountConnectRequest struct {
	// Name is the ServiceAccount name.
	Name string `json:"name"`

	// Namespace is the ServiceAccount namespace.
	Namespace string `json:"namespace"`

	// ClusterName is an optional friendly name for the connection.
	ClusterName string `json:"clusterName,omitempty"`
}

// ClusterEntry represents a single cluster with its own credentials for bulk
// import. Each cluster typically has a unique token (even when using the same
// ServiceAccount name, tokens are per-cluster).
type ClusterEntry struct {
	// Server is the API server URL.
	Server string `json:"server"`

	// Token is the bearer token for this specific cluster.
	Token string `json:"token"`

	// Name is an optional display name for the cluster.
	Name string `json:"name,omitempty"`

	// CACert is an optional PEM-encoded CA certificate for this cluster.
	CACert string `json:"caCert,omitempty"`

	// SkipTLSVerify disables TLS verification for this cluster only.
	SkipTLSVerify bool `json:"skipTLSVerify,omitempty"`
}

// BulkConnectRequest is the request body for POST /connect/bulk.
// Each cluster has its own URL + token because tokens are always per-cluster
// (even with a shared ServiceAccount name, the issued token differs).
//
// Supports two input formats:
//   - Structured: JSON array of ClusterEntry objects in "clusters".
//   - Flat text: Newline-separated "URL TOKEN [NAME]" lines in "clusterList".
//     The backend parses either tab, comma, or whitespace as delimiters.
type BulkConnectRequest struct {
	// Clusters is a structured list of cluster entries with per-cluster creds.
	Clusters []ClusterEntry `json:"clusters,omitempty"`

	// ClusterList is the flat-text alternative: one line per cluster.
	// Format per line: URL<sep>TOKEN[<sep>NAME]
	// Separator: tab, comma, or 2+ spaces.
	// Lines starting with # are comments; blank lines are skipped.
	ClusterList string `json:"clusterList,omitempty"`

	// SkipTLSVerify disables TLS verification for all clusters (can be
	// overridden per-cluster in ClusterEntry).
	SkipTLSVerify bool `json:"skipTLSVerify,omitempty"`

	// NamePrefix is an optional prefix for generated context names.
	NamePrefix string `json:"namePrefix,omitempty"`

	// SkipValidation skips the per-cluster API probe during import.
	SkipValidation bool `json:"skipValidation,omitempty"`

	// DefaultNamespace is the default namespace for all contexts.
	DefaultNamespace string `json:"defaultNamespace,omitempty"`
}

// DirectoryScanRequest is the request body for POST /connect/directory.
// It scans a server-side directory for kubeconfig files and imports them.
type DirectoryScanRequest struct {
	// Path is the absolute directory path on the server to scan for kubeconfig
	// files. Supports nested directories (recursive scan).
	Path string `json:"path"`

	// Recursive turns on recursive directory scanning.
	Recursive bool `json:"recursive,omitempty"`

	// SkipValidation skips the per-cluster API probe during import.
	SkipValidation bool `json:"skipValidation,omitempty"`
}

// MultiKubeconfigRequest is the request body for POST /connect/multi-kubeconfig.
// It accepts multiple kubeconfig YAML strings in one request.
type MultiKubeconfigRequest struct {
	// Kubeconfigs is a list of kubeconfig YAML strings to import.
	Kubeconfigs []string `json:"kubeconfigs"`

	// SkipValidation skips the per-cluster API probe during import.
	SkipValidation bool `json:"skipValidation,omitempty"`
}

// BulkConnectProgress tracks progress of a bulk connect operation.
type BulkConnectProgress struct {
	// Total is the total number of clusters to connect.
	Total int `json:"total"`

	// Succeeded is the number of clusters that connected successfully.
	Succeeded int `json:"succeeded"`

	// Failed is the number of clusters that failed to connect.
	Failed int `json:"failed"`

	// Skipped is the number of clusters skipped (validation disabled).
	Skipped int `json:"skipped"`

	// Errors lists the per-cluster errors (limited to first 100).
	Errors []string `json:"errors,omitempty"`
}

// BootstrapConnectRequest is the request body for POST /connect/bootstrap.
// It uses short-lived tokens (e.g. OpenShift console tokens) to set up a
// persistent kubeglass-agent ServiceAccount with a non-expiring token in
// each cluster. After bootstrap, KubeGlass connects using the long-lived
// SA token - the short-lived tokens are discarded.
type BootstrapConnectRequest struct {
	// Clusters is a structured list of cluster entries with short-lived tokens.
	Clusters []ClusterEntry `json:"clusters,omitempty"`

	// ClusterList is the flat-text alternative (same format as bulk connect).
	ClusterList string `json:"clusterList,omitempty"`

	// ClusterRole is the ClusterRole to bind: "view" (default), "edit",
	// "admin", "cluster-admin", or a custom ClusterRole name.
	ClusterRole string `json:"clusterRole,omitempty"`

	// SkipTLSVerify disables TLS verification for all clusters.
	SkipTLSVerify bool `json:"skipTLSVerify,omitempty"`

	// NamePrefix is an optional prefix for generated context names.
	NamePrefix string `json:"namePrefix,omitempty"`

	// DefaultNamespace is the default namespace for all contexts.
	DefaultNamespace string `json:"defaultNamespace,omitempty"`
}

// SSOConnectRequest is the request body for POST /connect/sso.
// It initiates OIDC authentication against the given identity provider and
// uses the resulting ID token to connect to clusters that trust that IdP.
type SSOConnectRequest struct {
	// IssuerURL is the OIDC provider's issuer URL (e.g.,
	// "https://login.microsoftonline.com/<tenant>/v2.0" for Entra ID).
	IssuerURL string `json:"issuerURL"`

	// ClientID is the OAuth2 client (application) ID registered in the IdP.
	ClientID string `json:"clientID"`

	// ClientSecret is optional - not needed for PKCE-capable IdPs.
	ClientSecret string `json:"clientSecret,omitempty"`

	// Scopes is a comma-separated list of OAuth2 scopes. Default: "openid".
	Scopes string `json:"scopes,omitempty"`

	// ClusterList is the flat-text alternative: one line per cluster.
	// Format: URL [NAME] (no token needed - the OIDC token is used).
	ClusterList string `json:"clusterList,omitempty"`

	// Clusters is the structured alternative.
	Clusters []SSOClusterEntry `json:"clusters,omitempty"`

	// SkipTLSVerify disables TLS verification for all clusters.
	SkipTLSVerify bool `json:"skipTLSVerify,omitempty"`

	// NamePrefix is an optional prefix for generated context names.
	NamePrefix string `json:"namePrefix,omitempty"`

	// DefaultNamespace is the default namespace for all contexts.
	DefaultNamespace string `json:"defaultNamespace,omitempty"`
}

// SSOClusterEntry is a cluster entry for SSO connect (no per-cluster token).
type SSOClusterEntry struct {
	Server string `json:"server"`
	Name   string `json:"name,omitempty"`
}

// SSOInitResponse is returned by POST /connect/sso to tell the frontend
// where to redirect the user for OIDC authentication.
type SSOInitResponse struct {
	// AuthURL is the URL the frontend should redirect the user to for
	// authentication with the identity provider.
	AuthURL string `json:"authURL"`

	// State is the CSRF-protection state parameter that the frontend must
	// verify when the IdP redirects back.
	State string `json:"state"`

	// Message holds user-facing guidance.
	Message string `json:"message"`
}

// ConnectResult is the response for a successful connection.
type ConnectResult struct {
	// Clusters lists the connected clusters with their status.
	Clusters []ConnectedCluster `json:"clusters"`

	// Message is a human-readable success message.
	Message string `json:"message"`

	// Token is the session token for the frontend to store (for SA-token
	// connections). Omitted for kubeconfig-based connections.
	Token string `json:"token,omitempty"`

	// Renamed lists the contexts, clusters and users saved under another
	// name than their own, because the kubeconfig has a different entry by
	// that name.
	Renamed []k8s.RenamedEntry `json:"renamed,omitempty"`

	// Warnings says what an import left out and why: a file that isn't a
	// kubeconfig, with the parser's words, or a context that names a
	// cluster or user neither its file nor the kubeconfig has.
	Warnings []ImportWarning `json:"warnings,omitempty"`

	// Unchecked counts the clusters added unchecked for lack of time,
	// theirs or their credential plugin's.
	Unchecked int `json:"unchecked,omitempty"`

	// Replaced lists the contexts KubeGlass had made for the same user at
	// the same server, whose credentials were replaced in place.
	Replaced []string `json:"replaced,omitempty"`
}

// ImportWarning is a context or file an import left out, and why, as a
// code with what the page needs to say it in the user's language. Message
// says it in English.
type ImportWarning struct {
	// Code is warnMissingCluster or warnMissingUser (Context names Name,
	// which neither its file nor the kubeconfig has), warnKubeconfigUser or
	// warnKubeconfigCluster (Context pairs an entry of its file with Name,
	// which only the kubeconfig has), warnUnreadable (the
	// file isn't a kubeconfig KubeGlass can read; Detail has the parser's
	// words), warnTooLarge or warnReadFailed.
	Code string `json:"code"`
	// File is the file's name, in a folder; FileIndex its number from 1,
	// among several pasted.
	File      string `json:"file,omitempty"`
	FileIndex int    `json:"fileIndex,omitempty"`
	Context   string `json:"context,omitempty"`
	Name      string `json:"name,omitempty"`
	Detail    string `json:"detail,omitempty"`
	Message   string `json:"message"`
}

// The codes of ImportWarning.
const (
	warnMissingCluster = "missing_cluster"
	warnMissingUser    = "missing_user"
	warnUnreadable     = "unreadable"
	warnTooLarge       = "too_large"
	warnReadFailed     = "read_failed"
	// A context that pairs its file's cluster with a user only the
	// kubeconfig has (Name), or a cluster only the kubeconfig has (Name)
	// with its file's user: resolveImport.
	warnKubeconfigUser    = "kubeconfig_user"
	warnKubeconfigCluster = "kubeconfig_cluster"
)

// inFile is w as it applies to a file of a folder (name) or of several
// pasted (index from 1), its message saying which.
func (w ImportWarning) inFile(name string, index int) ImportWarning {
	w.File, w.FileIndex = name, index
	switch {
	case name != "":
		w.Message = name + ": " + w.Message
	case index > 0:
		w.Message = fmt.Sprintf("file %d: %s", index, w.Message)
	}
	return w
}

// handleGetMethods returns the available connection methods, tailored to the
// detected cluster provider. For example, if we detect OpenShift, the "token"
// method is marked as recommended with OpenShift-specific help text.
func (ch *ConnectHandler) handleGetMethods(w http.ResponseWriter, r *http.Request) {
	methods := ch.buildAvailableMethods()
	writeJSON(w, http.StatusOK, Response{Data: methods})
}

// buildAvailableMethods returns the connection methods available for this
// server, with provider-specific recommendations and help text.
func (ch *ConnectHandler) buildAvailableMethods() []ConnectMethod {
	methods := []ConnectMethod{
		{
			ID:          "token",
			Name:        "Bearer Token",
			Description: "Connect using a bearer token from your cluster. Works with all distributions - fastest way to connect.",
			Icon:        "key",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "server", Label: "API Server URL", Type: "url", Placeholder: "https://api.cluster.example.com:6443", Required: true, HelpText: "The Kubernetes API server endpoint."},
				{Name: "token", Label: "Bearer Token", Type: "password", Placeholder: "sha256~... or eyJ...", Required: true, HelpText: "Your authentication token."},
				{Name: "name", Label: "Connection Name", Type: "text", Placeholder: "my-cluster (optional)", Required: false, HelpText: "A friendly name for this cluster."},
				{Name: "namespace", Label: "Default Namespace", Type: "text", Placeholder: "default", Required: false},
				{Name: "skipTLSVerify", Label: "Skip TLS Verification", Type: "checkbox", Required: false, HelpText: "Enable for self-signed certificates."},
			},
			HelpText: "Paste your bearer token and API server URL to connect instantly.",
		},
		{
			ID:          "kubeconfig",
			Name:        "Kubeconfig",
			Description: "Import a kubeconfig file to add one or more clusters. Supports all auth mechanisms including exec plugins.",
			Icon:        "file",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "kubeconfig", Label: "Kubeconfig YAML", Type: "textarea", Placeholder: "Paste your kubeconfig YAML here, or drag & drop the file...", Required: true, HelpText: "The contents of your ~/.kube/config or a downloaded kubeconfig file."},
			},
			HelpText: "Paste or drag-drop your kubeconfig file. All contexts will be imported.",
		},
		{
			ID:          "serviceaccount",
			Name:        "Service Account",
			Description: "Generate a short-lived token from an existing ServiceAccount in the current cluster.",
			Icon:        "robot",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "namespace", Label: "Namespace", Type: "text", Placeholder: "default", Required: true},
				{Name: "name", Label: "ServiceAccount Name", Type: "text", Placeholder: "my-sa", Required: true},
			},
			HelpText: "Creates a 1-hour token for the specified ServiceAccount via the TokenRequest API.",
		},
		{
			ID:          "bulk",
			Name:        "Bulk Connect",
			Description: "Paste a list of clusters - one per line - with each cluster's own URL and token. Handles hundreds to thousands of clusters at once.",
			Icon:        "list",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "clusterList", Label: "Cluster List (one per line)", Type: "textarea", Placeholder: "# URL  TOKEN  [NAME]\nhttps://api.cluster1.example.com:6443  sha256~abc123  prod-east\nhttps://api.cluster2.example.com:6443  eyJhbGciOi...  prod-west\nhttps://10.0.1.50:6443,dGVzdC10b2tlbg==,staging-1", Required: true, HelpText: "One cluster per line. Format: URL TOKEN [NAME]. Separate with spaces, tab, or comma. Lines starting with # are comments."},
				{Name: "namePrefix", Label: "Name Prefix", Type: "text", Placeholder: "prod-", Required: false, HelpText: "Optional prefix for generated cluster names."},
				{Name: "skipTLSVerify", Label: "Skip TLS Verification", Type: "checkbox", Required: false},
				{Name: "skipValidation", Label: "Skip Validation (import without probing)", Type: "checkbox", Required: false, HelpText: "Add clusters without checking reachability. Use when some are behind VPN."},
			},
			HelpText: "Connect to your entire fleet at once. Each cluster has its own URL + token.",
		},
		{
			ID:          "bootstrap",
			Name:        "Bootstrap Agent (optional)",
			Description: "Creates a kubeglass-agent ServiceAccount in each cluster using your short-lived token. The agent has a non-expiring token so you don't need to re-authenticate. Requires permissions to create namespaces, SAs, and RBAC.",
			Icon:        "shield-check",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "clusterList", Label: "Cluster List (one per line)", Type: "textarea", Placeholder: "# URL  TOKEN  [NAME]\nhttps://api.cluster1.example.com:6443  sha256~abc123  prod-east\nhttps://api.cluster2.example.com:6443  sha256~def456  prod-west", Required: true, HelpText: "One cluster per line: URL TOKEN [NAME]. Use your short-lived console tokens - KubeGlass will create a persistent ServiceAccount in each cluster."},
				{Name: "clusterRole", Label: "Cluster Access Level", Type: "text", Placeholder: "view", Required: false, HelpText: "ClusterRole to bind: 'view' (read-only, default), 'edit', 'admin', or 'cluster-admin'. You can also specify a custom ClusterRole name."},
				{Name: "namePrefix", Label: "Name Prefix", Type: "text", Placeholder: "prod-", Required: false, HelpText: "Optional prefix for generated cluster names."},
				{Name: "skipTLSVerify", Label: "Skip TLS Verification", Type: "checkbox", Required: false},
			},
			HelpText: "⚠ This creates resources (Namespace, ServiceAccount, ClusterRole, ClusterRoleBinding, Secret) in each cluster. Your token needs permissions to create these. Use when you want non-expiring access and your team approves.",
		},
		{
			ID:          "sso",
			Name:        "SSO / OIDC",
			Description: "Sign in once with your identity provider (Entra ID, Okta, Google, Keycloak, Dex) and connect to all clusters that trust it. No console or token copy-paste needed.",
			Icon:        "log-in",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "issuerURL", Label: "OIDC Issuer URL", Type: "url", Placeholder: "https://login.microsoftonline.com/<tenant-id>/v2.0", Required: true, HelpText: "Your identity provider's OpenID Connect issuer URL. For Entra ID: https://login.microsoftonline.com/<tenant-id>/v2.0"},
				{Name: "clientID", Label: "Client ID", Type: "text", Placeholder: "12345678-abcd-...", Required: true, HelpText: "The OAuth2 client (application) ID registered in your IdP for KubeGlass."},
				{Name: "clientSecret", Label: "Client Secret", Type: "password", Placeholder: "", Required: false, HelpText: "Client secret (if your IdP requires it). Not needed for PKCE-capable IdPs."},
				{Name: "clusterList", Label: "Cluster API Servers (one per line)", Type: "textarea", Placeholder: "# URL [NAME]\nhttps://api.cluster1.example.com:6443  prod-east\nhttps://api.cluster2.example.com:6443  prod-west", Required: true, HelpText: "List of cluster API server URLs to connect to. These clusters must trust the same OIDC issuer. Format: URL [NAME], one per line."},
				{Name: "scopes", Label: "Extra Scopes", Type: "text", Placeholder: "openid,email,profile", Required: false, HelpText: "Comma-separated OAuth2 scopes. Default: openid. Add 'email' or 'profile' if your clusters use those claims."},
				{Name: "skipTLSVerify", Label: "Skip TLS Verification", Type: "checkbox", Required: false},
			},
			HelpText: "If your clusters are configured to trust an OIDC provider (Entra ID, Okta, Google, etc.), KubeGlass can authenticate you via SSO. You sign in once - no need to visit any console.",
		},
		{
			ID:          "directory",
			Name:        "Scan Directory",
			Description: "Point to a directory on the server containing kubeconfig files. KubeGlass will scan and import all of them automatically.",
			Icon:        "folder",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "path", Label: "Directory Path", Type: "text", Placeholder: "/home/user/.kube/configs/", Required: true, HelpText: "Absolute path on the server to scan for kubeconfig files (*.yaml, *.yml, *.conf, config)."},
				{Name: "recursive", Label: "Scan Subdirectories", Type: "checkbox", Required: false, HelpText: "Recursively scan nested directories."},
				{Name: "skipValidation", Label: "Skip Validation", Type: "checkbox", Required: false, HelpText: "Import without probing each cluster."},
			},
			HelpText: "Scan a directory for kubeconfig files generated by Terraform, Ansible, or your provisioning tool.",
		},
		{
			ID:          "multikubeconfig",
			Name:        "Multi-Kubeconfig",
			Description: "Upload or paste multiple kubeconfig files at once. Each file can contain multiple contexts - all will be imported.",
			Icon:        "files",
			Provider:    "all",
			Fields: []ConnectField{
				{Name: "kubeconfigs", Label: "Kubeconfig Files (paste all, separated by ---)", Type: "textarea", Placeholder: "# Paste kubeconfig YAML files separated by ---\\napiVersion: v1\\nkind: Config\\n...", Required: true, HelpText: "Paste one or more kubeconfig YAML files, separated by '---' on its own line."},
				{Name: "skipValidation", Label: "Skip Validation", Type: "checkbox", Required: false},
			},
			HelpText: "Import multiple kubeconfig files in one go. Separate files with '---'.",
		},
	}

	// Add provider-specific methods and recommendations.
	ch.annotateWithProviderHints(methods)

	return methods
}

// annotateWithProviderHints enriches the methods list with provider-specific
// recommendations and help text based on detected cluster providers.
func (ch *ConnectHandler) annotateWithProviderHints(methods []ConnectMethod) {
	// Check existing contexts for provider hints.
	contexts, err := ch.kubeManager.ListContexts()
	if err != nil {
		return // leave methods unannotated if we can't list contexts
	}
	hasOpenShift := false
	hasEKS := false
	hasGKE := false
	hasAKS := false

	for _, ctx := range contexts {
		server := strings.ToLower(ctx.ServerURL)
		name := strings.ToLower(ctx.Name)
		cluster := strings.ToLower(ctx.Cluster)
		combined := server + " " + name + " " + cluster
		switch {
		case strings.Contains(combined, "openshift") || strings.Contains(combined, "ocp"):
			hasOpenShift = true
		case strings.Contains(combined, "eks") || strings.Contains(combined, "amazonaws"):
			hasEKS = true
		case strings.Contains(combined, "gke") || strings.Contains(combined, "googleapis"):
			hasGKE = true
		case strings.Contains(combined, "aks") || strings.Contains(combined, "azmk8s"):
			hasAKS = true
		}
	}

	for i := range methods {
		switch methods[i].ID {
		case "token":
			if hasOpenShift {
				methods[i].Recommended = true
				methods[i].HelpText = "OpenShift detected! In your OpenShift console: click your username (top-right) -> 'Copy login command' -> 'Display Token'. Copy the token that starts with 'sha256~'."
				methods[i].HelpURL = "https://docs.openshift.com/container-platform/latest/cli_reference/openshift_cli/getting-started-cli.html"
			}
		case "kubeconfig":
			if hasEKS {
				methods[i].Recommended = true
				methods[i].HelpText = "EKS detected! Run: aws eks update-kubeconfig --name <cluster> --region <region>\nThen paste the contents of ~/.kube/config here."
				methods[i].HelpURL = "https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html"
			} else if hasGKE {
				methods[i].Recommended = true
				methods[i].HelpText = "GKE detected! Run: gcloud container clusters get-credentials <cluster> --region <region>\nThen paste the contents of ~/.kube/config here."
				methods[i].HelpURL = "https://cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl"
			} else if hasAKS {
				methods[i].Recommended = true
				methods[i].HelpText = "AKS detected! Run: az aks get-credentials --name <cluster> --resource-group <rg>\nThen paste the contents of ~/.kube/config here."
				methods[i].HelpURL = "https://learn.microsoft.com/en-us/azure/aks/learn/quick-kubernetes-deploy-cli"
			}
		}
	}
}

// POST /api/v1/connect/token - connect via bearer token

// handleConnectToken validates a bearer token against the specified API server
// and, on success, creates a new kubeconfig context for it.
func (ch *ConnectHandler) handleConnectToken(w http.ResponseWriter, r *http.Request) {
	var req TokenConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	// Validate required fields.
	if req.Server == "" {
		writeError(w, r, http.StatusBadRequest, "missing_server", "API server URL is required")
		return
	}
	if req.Token == "" {
		writeError(w, r, http.StatusBadRequest, "missing_token", "bearer token is required")
		return
	}
	if len(req.Token) > connectMaxTokenLength {
		writeError(w, r, http.StatusBadRequest, "token_too_long", "bearer token exceeds maximum length")
		return
	}

	// Sanitize server URL.
	server := strings.TrimSpace(req.Server)
	if !strings.HasPrefix(server, "https://") && !strings.HasPrefix(server, "http://") {
		server = "https://" + server
	}
	server = strings.TrimRight(server, "/")

	// Derive a context name if not provided.
	contextName := strings.TrimSpace(req.Name)
	if contextName == "" {
		contextName = deriveContextName(server)
	}

	// Sanitize context name.
	if !isValidContextName(contextName) {
		writeError(w, r, http.StatusBadRequest, "invalid_name", "connection name contains invalid characters")
		return
	}

	// Default namespace; a context added again keeps its own unless one
	// is asked for.
	asked := strings.TrimSpace(req.Namespace)
	namespace := asked
	if namespace == "" {
		namespace = "default"
	}

	// Build a REST config from the token.
	restConfig := &rest.Config{
		Host:        server,
		BearerToken: req.Token,
		TLSClientConfig: rest.TLSClientConfig{
			Insecure: req.SkipTLSVerify,
		},
	}
	if req.CACert != "" {
		restConfig.CAData = []byte(req.CACert)
	}

	cluster, err := ch.validateAndProbe(r.Context(), restConfig, contextName, server, namespace)
	if err != nil {
		ch.logger.Warn().Err(err).Str("server", server).Msg("Token validation failed")
		status, code, message := probeFailure(err, server)
		writeError(w, r, status, code, message)
		return
	}
	cluster.Method = "token"

	// Add to kubeconfig and cluster registry.
	imported, err := ch.addToKubeconfig(contextName, server, req.Token, namespace, req.SkipTLSVerify, req.CACert, k8s.Checked{User: knownUser(cluster.User), Namespace: asked})
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save to kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "save_failed",
			"Connection validated but failed to save to kubeconfig")
		return
	}
	contextName = imported.SavedName(0, contextName)
	cluster.Name, cluster.DisplayName = contextName, contextName
	if ns, ok := imported.Namespaces[contextName]; ok {
		cluster.Namespace = namespaceOrDefault(ns)
	}

	ch.logger.Info().
		Str("context", contextName).
		Str("server", server).
		Str("user", cluster.User).
		Msg("Cluster connected via token")

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters: []ConnectedCluster{*cluster},
			Replaced: imported.Replaced,
			Message:  fmt.Sprintf("Connected to %s as %s", cluster.DisplayName, cluster.User),
			Renamed:  imported.Renamed,
		},
	})
}

// POST /api/v1/connect/kubeconfig - connect via kubeconfig YAML

// handleConnectKubeconfig parses a kubeconfig YAML, validates the contexts,
// and merges them into the server's kubeconfig.
func (ch *ConnectHandler) handleConnectKubeconfig(w http.ResponseWriter, r *http.Request) {
	var req KubeconfigConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if req.Kubeconfig == "" {
		writeError(w, r, http.StatusBadRequest, "missing_kubeconfig", "kubeconfig YAML is required")
		return
	}
	if len(req.Kubeconfig) > connectMaxKubeconfigSize {
		writeError(w, r, http.StatusBadRequest, "kubeconfig_too_large", "kubeconfig exceeds maximum size (1 MiB)")
		return
	}

	kubeconfigBytes := []byte(req.Kubeconfig)
	parsedConfig, err := clientcmd.Load(kubeconfigBytes)
	if err != nil {
		ch.logger.Warn().Err(err).Msg("Failed to parse kubeconfig")
		// The parser names the line and the field, not values, and the
		// one who pasted the file reads it.
		writeError(w, r, http.StatusBadRequest, "invalid_kubeconfig",
			"Couldn't read the kubeconfig: "+err.Error())
		return
	}

	if len(parsedConfig.Contexts) == 0 {
		writeError(w, r, http.StatusBadRequest, "no_contexts", "kubeconfig contains no contexts")
		return
	}

	// Filter to selected contexts if specified.
	selectedSet := make(map[string]bool, len(req.SelectedContexts))
	for _, name := range req.SelectedContexts {
		selectedSet[name] = true
	}

	var connected []ConnectedCluster
	var checks []clusterCheck
	var validationErrors []string

	// A context may name a cluster or user of the kubeconfig rather than of
	// its own file; one that names one neither has is left out.
	probeConfig, missing := ch.resolveImport(parsedConfig)
	var warnings []ImportWarning
	for _, name := range slices.Sorted(maps.Keys(missing)) {
		delete(parsedConfig.Contexts, name)
		if len(selectedSet) == 0 || selectedSet[name] {
			validationErrors = append(validationErrors, missing[name].Message)
			warnings = append(warnings, missing[name])
		}
	}

	// In name order, so the answer lists them so.
	for _, ctxName := range slices.Sorted(maps.Keys(parsedConfig.Contexts)) {
		ctxDef := parsedConfig.Contexts[ctxName]
		if len(selectedSet) > 0 && !selectedSet[ctxName] {
			continue
		}
		clusterDef := probeConfig.Clusters[ctxDef.Cluster]

		namespace := ctxDef.Namespace
		if namespace == "" {
			namespace = "default"
		}
		cc := ConnectedCluster{
			Name:        ctxName,
			DisplayName: kubeconfigLabel(ctxName, ctxDef),
			Server:      clusterDef.Server,
			Namespace:   namespace,
			Method:      "kubeconfig",
		}

		// Checked as opening it will connect.
		restConfig, interactive, err := k8s.ProbeConfig(probeConfig, ctxName)
		switch {
		case err != nil:
			cc.setStatus("error", rowInvalidContext, err.Error())
			cc.StatusDetail = err.Error()
			validationErrors = append(validationErrors, fmt.Sprintf("context %q: %v", ctxName, err))
		case interactive:
			cc.setStatus("unknown", rowNotCheckedSignIn, notCheckedSignIn)
		default:
			checks = append(checks, clusterCheck{at: len(connected), config: restConfig, name: ctxName, server: clusterDef.Server, namespace: namespace})
		}
		connected = append(connected, cc)
	}

	// At the same time: one after the other, a few unreachable servers
	// outlasted the request, which then said the import failed though the
	// contexts were merged.
	for i, err := range ch.checkClusters(r, connected, checks) {
		if err == nil {
			continue
		}
		// Still add it but mark as error - the user might fix it later.
		c := &connected[checks[i].at]
		ch.logger.Warn().Err(err).Str("context", c.Name).Str("server", c.Server).Msg("Kubeconfig context validation failed")
		c.failedCheck(err)
		validationErrors = append(validationErrors, fmt.Sprintf("context %q: %s", c.Name, c.StatusMessage))
	}

	// Merge the kubeconfig into the server's kubeconfig file.
	imported, err := ch.mergeKubeconfig(parsedConfig, selectedSet)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to merge kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "merge_failed",
			"Contexts validated but failed to merge into kubeconfig")
		return
	}
	renameSaved(connected, imported, nil)

	message := fmt.Sprintf("Imported %d cluster(s)", len(connected))
	if len(validationErrors) > 0 {
		message += fmt.Sprintf(" (%d warnings)", len(validationErrors))
	}
	unchecked := countUnchecked(connected)
	message += uncheckedNote(unchecked)

	ch.logger.Info().
		Int("imported", len(connected)).
		Int("errors", len(validationErrors)).
		Msg("Kubeconfig imported")

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters:  connected,
			Message:   message,
			Renamed:   imported.Renamed,
			Warnings:  warnings,
			Unchecked: unchecked,
		},
	})
}

// POST /api/v1/connect/serviceaccount - connect via SA token

// handleConnectServiceAccount generates a short-lived token for an existing
// ServiceAccount and returns it. This uses the TokenRequest API (K8s 1.22+),
// which creates a time-bound, audience-scoped token without requiring a
// long-lived secret.
func (ch *ConnectHandler) handleConnectServiceAccount(w http.ResponseWriter, r *http.Request) {
	var req ServiceAccountConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if req.Name == "" || req.Namespace == "" {
		writeError(w, r, http.StatusBadRequest, "missing_fields", "name and namespace are required")
		return
	}

	// Use the global kubeManager's clientset for SA token creation.
	clientset := ch.kubeManager.Request(r.Context()).Clientset

	// Verify the ServiceAccount exists.
	ctx, cancel := context.WithTimeout(r.Context(), connectValidateTimeout)
	defer cancel()

	_, saErr := clientset.CoreV1().ServiceAccounts(req.Namespace).Get(ctx, req.Name, metav1.GetOptions{})
	if saErr != nil {
		ch.logger.Error().Err(saErr).Str("namespace", req.Namespace).Str("name", req.Name).Msg("ServiceAccount not found")
		writeError(w, r, http.StatusNotFound, "sa_not_found",
			fmt.Sprintf("ServiceAccount %s/%s not found", req.Namespace, req.Name))
		return
	}

	// Create a short-lived token via the TokenRequest API (1 hour).
	expirationSeconds := int64(3600)
	tokenReq, tokenErr := clientset.CoreV1().ServiceAccounts(req.Namespace).CreateToken(
		ctx,
		req.Name,
		&authenticationv1.TokenRequest{Spec: authenticationv1.TokenRequestSpec{ExpirationSeconds: &expirationSeconds}},
		metav1.CreateOptions{},
	)
	if tokenErr != nil {
		ch.logger.Error().Err(tokenErr).Str("namespace", req.Namespace).Str("name", req.Name).Msg("Failed to create ServiceAccount token")
		writeError(w, r, http.StatusInternalServerError, "token_create_failed",
			fmt.Sprintf("Failed to create token for ServiceAccount %s/%s", req.Namespace, req.Name))
		return
	}

	token := tokenReq.Status.Token
	server := ch.kubeManager.Request(r.Context()).Config.Host

	contextName := req.ClusterName
	if contextName == "" {
		contextName = fmt.Sprintf("sa-%s-%s", req.Namespace, req.Name)
	}

	ch.logger.Info().
		Str("sa", fmt.Sprintf("%s/%s", req.Namespace, req.Name)).
		Str("context", contextName).
		Msg("ServiceAccount token created")

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters: []ConnectedCluster{{
				Name:        contextName,
				DisplayName: fmt.Sprintf("SA: %s/%s", req.Namespace, req.Name),
				Server:      server,
				Status:      "connected",
				User:        fmt.Sprintf("system:serviceaccount:%s:%s", req.Namespace, req.Name),
				Namespace:   req.Namespace,
				Method:      "serviceaccount",
			}},
			Message: fmt.Sprintf("Token created for %s/%s (expires in 1 hour)", req.Namespace, req.Name),
			Token:   token,
		},
	})
}

// DELETE /api/v1/connect/clusters/{name} - disconnect a cluster

// handleDisconnect removes a kubeconfig context and its associated cluster/user
// entries. Cannot remove the currently active context.
func (ch *ConnectHandler) handleDisconnect(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if name == "" {
		writeError(w, r, http.StatusBadRequest, "missing_name", "context name is required")
		return
	}

	if name == ch.kubeManager.CurrentContext() {
		writeError(w, r, http.StatusConflict, "active_context",
			"Cannot disconnect the currently active context. Switch to another context first.")
		return
	}

	if err := ch.kubeManager.RemoveContext(name); err != nil {
		ch.logger.Error().Err(err).Str("context", name).Msg("Context not found for disconnect")
		writeError(w, r, http.StatusNotFound, "context_not_found",
			fmt.Sprintf("Context %q not found", name))
		return
	}

	ch.logger.Info().Str("context", name).Msg("Cluster disconnected")
	writeJSON(w, http.StatusOK, Response{
		Data: map[string]string{
			"message": fmt.Sprintf("Disconnected from %s", name),
		},
	})
}

// POST /api/v1/connect/bulk - bulk connect via URL list + shared token

// bulkLineSplitter splits a line of the bulk cluster list.
var bulkLineSplitter = regexp.MustCompile(`[\t,]|\s{2,}`)

// parseBulkClusterList parses the flat-text cluster list format.
// Each line: URL<sep>TOKEN[<sep>NAME]
// Separators: tab, comma, or 2+ consecutive spaces.
// Lines starting with # or empty are skipped.
func parseBulkClusterList(text string) ([]ClusterEntry, error) {
	lines := strings.Split(text, "\n")
	var entries []ClusterEntry
	for lineNo, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}

		parts := bulkLineSplitter.Split(line, -1)
		// Filter out empty parts from consecutive delimiters.
		var fields []string
		for _, p := range parts {
			p = strings.TrimSpace(p)
			if p != "" {
				fields = append(fields, p)
			}
		}

		if len(fields) < 2 {
			return nil, fmt.Errorf("line %d: expected at least URL and TOKEN (got %d field(s)): %q", lineNo+1, len(fields), line)
		}

		entry := ClusterEntry{
			Server: fields[0],
			Token:  fields[1],
		}
		if len(fields) >= 3 {
			entry.Name = fields[2]
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// handleBulkConnect connects to many clusters at once - each with its own
// URL + token pair. Accepts up to 10,000 clusters. Uses bounded concurrency
// for parallel validation probes. Clusters that fail validation are still
// added to kubeconfig (marked as unreachable) so they can be retried later
// without re-entering credentials.
func (ch *ConnectHandler) handleBulkConnect(w http.ResponseWriter, r *http.Request) {
	var req BulkConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	// Resolve entries: prefer ClusterList text, fall back to Clusters array.
	var entries []ClusterEntry
	if req.ClusterList != "" {
		parsed, err := parseBulkClusterList(req.ClusterList)
		if err != nil {
			ch.logger.Error().Err(err).Msg("Failed to parse bulk cluster list")
			writeError(w, r, http.StatusBadRequest, "parse_error", "failed to parse request")
			return
		}
		entries = parsed
	} else if len(req.Clusters) > 0 {
		entries = req.Clusters
	} else {
		writeError(w, r, http.StatusBadRequest, "missing_clusters",
			"provide cluster list (clusterList text or clusters array)")
		return
	}

	if len(entries) > connectBulkMaxServers {
		writeError(w, r, http.StatusBadRequest, "too_many_clusters",
			fmt.Sprintf("maximum %d clusters per request (got %d)", connectBulkMaxServers, len(entries)))
		return
	}

	// Validate each entry has at least server + token.
	for i, e := range entries {
		if e.Server == "" {
			writeError(w, r, http.StatusBadRequest, "missing_server",
				fmt.Sprintf("cluster %d: server URL is required", i+1))
			return
		}
		if e.Token == "" {
			writeError(w, r, http.StatusBadRequest, "missing_token",
				fmt.Sprintf("cluster %d (%s): bearer token is required", i+1, e.Server))
			return
		}
		if len(e.Token) > connectMaxTokenLength {
			writeError(w, r, http.StatusBadRequest, "token_too_long",
				fmt.Sprintf("cluster %d (%s): token exceeds maximum length", i+1, e.Server))
			return
		}
	}

	defaultNs := req.DefaultNamespace
	if defaultNs == "" {
		defaultNs = "default"
	}

	// Normalize server URLs and deduplicate.
	seen := make(map[string]bool, len(entries))
	var unique []ClusterEntry
	for _, e := range entries {
		srv := strings.TrimSpace(e.Server)
		if !strings.HasPrefix(srv, "https://") && !strings.HasPrefix(srv, "http://") {
			srv = "https://" + srv
		}
		srv = strings.TrimRight(srv, "/")
		if seen[srv] {
			continue
		}
		seen[srv] = true
		e.Server = srv
		unique = append(unique, e)
	}

	if len(unique) == 0 {
		writeError(w, r, http.StatusBadRequest, "no_valid_clusters",
			"no valid clusters found after filtering")
		return
	}

	ch.logger.Info().
		Int("total", len(unique)).
		Bool("skip_validation", req.SkipValidation).
		Msg("Bulk connect started")

	// Process all clusters with bounded concurrency.
	type bulkResult struct {
		index    int
		cluster  ConnectedCluster
		token    string // keep per-cluster token for kubeconfig
		caCert   string
		insecure bool
		err      error
	}

	results := make([]bulkResult, len(unique))
	var wg sync.WaitGroup
	sem := make(chan struct{}, connectBulkConcurrency)
	// A server whose check can't end before the request's deadline is
	// added unchecked, as with skipValidation, so the request answers in time.
	probeBy := startBy(r, probeTimeout)

	for i, entry := range unique {
		wg.Add(1)
		util.SafeGoNamed("connect-bulk", func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			// Determine context name.
			contextName := entry.Name
			if contextName == "" {
				contextName = deriveContextName(entry.Server)
			}
			if req.NamePrefix != "" {
				contextName = req.NamePrefix + contextName
			}
			if !isValidContextName(contextName) {
				contextName = fmt.Sprintf("cluster-%d", i)
			}

			// Per-cluster TLS: entry-level override > request-level default.
			insecure := req.SkipTLSVerify || entry.SkipTLSVerify
			caCert := entry.CACert

			restConfig := &rest.Config{
				Host:        entry.Server,
				BearerToken: entry.Token,
				Timeout:     connectBulkProbeTimeout,
				TLSClientConfig: rest.TLSClientConfig{
					Insecure: insecure,
				},
			}
			if caCert != "" {
				restConfig.CAData = []byte(caCert)
			}

			var cluster ConnectedCluster
			late := !req.SkipValidation && tooLate(probeBy)
			if req.SkipValidation || late {
				cluster = ConnectedCluster{
					Name:        contextName,
					DisplayName: contextName,
					Server:      entry.Server,
					Status:      "unknown",
					Namespace:   defaultNs,
					Method:      "bulk",
				}
				if late {
					cluster.notCheckedLate()
				}
			} else {
				probed, err := ch.validateAndProbe(r.Context(), restConfig, contextName, entry.Server, defaultNs)
				if err != nil {
					cluster = ConnectedCluster{
						Name:        contextName,
						DisplayName: contextName,
						Server:      entry.Server,
						Namespace:   defaultNs,
						Method:      "bulk",
					}
					cluster.failedCheck(err)
					results[i] = bulkResult{index: i, cluster: cluster, token: entry.Token, caCert: caCert, insecure: insecure, err: err}
					return
				}
				cluster = *probed
				cluster.Method = "bulk"
			}

			results[i] = bulkResult{index: i, cluster: cluster, token: entry.Token, caCert: caCert, insecure: insecure}
		})
	}
	wg.Wait()

	// Save all to kubeconfig (batch operation).
	// Only the new entries; ImportKubeconfigs adds them to the file.
	added := api.NewConfig()

	var clusters []ConnectedCluster
	progress := BulkConnectProgress{Total: len(unique)}
	unchecked := 0
	for _, res := range results {
		clusters = append(clusters, res.cluster)
		if res.cluster.StatusMessage != "" && res.cluster.Status == "unknown" {
			unchecked++
		}

		// Add to kubeconfig regardless of validation status.
		clusterName := res.cluster.Name + "-cluster"
		userName := res.cluster.Name + "-user"
		added.Clusters[clusterName] = &api.Cluster{
			Server:                res.cluster.Server,
			InsecureSkipTLSVerify: res.insecure,
		}
		if res.caCert != "" {
			added.Clusters[clusterName].CertificateAuthorityData = []byte(res.caCert)
			added.Clusters[clusterName].InsecureSkipTLSVerify = false
		}
		added.AuthInfos[userName] = &api.AuthInfo{
			Token: res.token, // per-cluster token
		}
		added.Contexts[res.cluster.Name] = &api.Context{
			Cluster:   clusterName,
			AuthInfo:  userName,
			Namespace: defaultNs,
		}

		switch {
		case res.err != nil:
			progress.Failed++
			ch.logger.Warn().Err(res.err).Str("server", res.cluster.Server).Msg("Bulk connect cluster failed")
			if len(progress.Errors) < 100 {
				progress.Errors = append(progress.Errors, fmt.Sprintf("%s: connection failed", res.cluster.Server))
			}
		case res.cluster.Status == "unknown":
			progress.Skipped++
		default:
			progress.Succeeded++
		}
	}

	imported, err := k8s.ImportKubeconfigs(added)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save bulk kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "kubeconfig_save_failed",
			"clusters validated but failed to save to kubeconfig")
		return
	}
	renameSaved(clusters, imported, nil)

	ch.logger.Info().
		Int("total", progress.Total).
		Int("succeeded", progress.Succeeded).
		Int("failed", progress.Failed).
		Int("skipped", progress.Skipped).
		Msg("Bulk connect completed")

	message := fmt.Sprintf("Imported %d cluster(s)", progress.Total)
	if progress.Failed > 0 {
		message += fmt.Sprintf(" (%d connected, %d failed, %d skipped validation)", progress.Succeeded, progress.Failed, progress.Skipped)
	} else if progress.Skipped > 0 {
		message += fmt.Sprintf(" (%d connected, %d skipped validation)", progress.Succeeded, progress.Skipped)
	}
	message += uncheckedNote(unchecked)

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters: clusters,
			Message:  message,
			Renamed:  imported.Renamed,
		},
	})
}

// POST /api/v1/connect/bootstrap - bootstrap persistent ServiceAccount access

// handleBootstrapConnect uses short-lived tokens (from OpenShift console,
// cloud provider CLI, etc.) to create a persistent kubeglass-agent
// ServiceAccount with a non-expiring token in each cluster. This is the
// recommended approach for large fleets: do it once, never re-authenticate.
//
// For each cluster it:
//  1. Connects using the provided short-lived token
//  2. Sets up the kubeglass-agent ServiceAccount in kubeglass-system, its
//     ClusterRoleBinding and a non-expiring token Secret (bootstrapCluster)
//  3. Saves the cluster to the kubeconfig with that long-lived token
func (ch *ConnectHandler) handleBootstrapConnect(w http.ResponseWriter, r *http.Request) {
	var req BootstrapConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	// Resolve entries (same as bulk connect).
	var entries []ClusterEntry
	if req.ClusterList != "" {
		parsed, err := parseBulkClusterList(req.ClusterList)
		if err != nil {
			ch.logger.Error().Err(err).Msg("Failed to parse bootstrap cluster list")
			writeError(w, r, http.StatusBadRequest, "parse_error", "failed to parse request")
			return
		}
		entries = parsed
	} else if len(req.Clusters) > 0 {
		entries = req.Clusters
	} else {
		writeError(w, r, http.StatusBadRequest, "missing_clusters",
			"provide cluster list (clusterList text or clusters array)")
		return
	}

	if len(entries) > connectBulkMaxServers {
		writeError(w, r, http.StatusBadRequest, "too_many_clusters",
			fmt.Sprintf("maximum %d clusters per request (got %d)", connectBulkMaxServers, len(entries)))
		return
	}

	// Validate entries.
	for i, e := range entries {
		if e.Server == "" {
			writeError(w, r, http.StatusBadRequest, "missing_server",
				fmt.Sprintf("cluster %d: server URL is required", i+1))
			return
		}
		if e.Token == "" {
			writeError(w, r, http.StatusBadRequest, "missing_token",
				fmt.Sprintf("cluster %d (%s): token is required (use your short-lived console token)", i+1, e.Server))
			return
		}
	}

	// Determine which ClusterRole to bind.
	clusterRole := req.ClusterRole
	if clusterRole == "" {
		clusterRole = "view"
	}
	// Validate against common built-in roles.
	builtinRoles := map[string]bool{"view": true, "edit": true, "admin": true, "cluster-admin": true}
	customRole := !builtinRoles[clusterRole]

	defaultNs := req.DefaultNamespace
	if defaultNs == "" {
		defaultNs = "default"
	}

	// Normalize server URLs and deduplicate.
	seen := make(map[string]bool, len(entries))
	var unique []ClusterEntry
	for _, e := range entries {
		srv := strings.TrimSpace(e.Server)
		if !strings.HasPrefix(srv, "https://") && !strings.HasPrefix(srv, "http://") {
			srv = "https://" + srv
		}
		srv = strings.TrimRight(srv, "/")
		if seen[srv] {
			continue
		}
		seen[srv] = true
		e.Server = srv
		unique = append(unique, e)
	}

	ch.logger.Info().
		Int("total", len(unique)).
		Str("clusterRole", clusterRole).
		Msg("Bootstrap connect started")

	// Process clusters with bounded concurrency.
	type bootstrapResult struct {
		index    int
		cluster  ConnectedCluster
		saToken  string // the long-lived SA token (replaces short-lived one)
		insecure bool
		err      error
		late     bool // not started: the request had no time left
	}

	results := make([]bootstrapResult, len(unique))
	var wg sync.WaitGroup
	sem := make(chan struct{}, connectBulkConcurrency)
	// A cluster's bootstrap runs to its end once started, apart from the
	// request, so a request that ends early never leaves a ServiceAccount,
	// binding or token Secret half made. One that can't end before the
	// request's deadline isn't started, and the answer says so.
	bootstrapCtx := context.WithoutCancel(r.Context())
	bootstrapBy := startBy(r, bootstrapClusterTimeout)

	for i, entry := range unique {
		wg.Add(1)
		util.SafeGoNamed("connect-bootstrap", func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			contextName := entry.Name
			if contextName == "" {
				contextName = deriveContextName(entry.Server)
			}
			if req.NamePrefix != "" {
				contextName = req.NamePrefix + contextName
			}
			if !isValidContextName(contextName) {
				contextName = fmt.Sprintf("cluster-%d", i)
			}

			insecure := req.SkipTLSVerify || entry.SkipTLSVerify

			if tooLate(bootstrapBy) {
				results[i] = bootstrapResult{
					index: i,
					cluster: ConnectedCluster{
						Name:          contextName,
						DisplayName:   contextName,
						Server:        entry.Server,
						Status:        "unknown",
						StatusCode:    rowNotBootstrappedLate,
						StatusMessage: "not bootstrapped: there was no time left in the request; run the bootstrap again for it",
						Namespace:     defaultNs,
						Method:        "bootstrap",
					},
					insecure: insecure,
					late:     true,
				}
				return
			}

			restConfig := &rest.Config{
				Host:        entry.Server,
				BearerToken: entry.Token,
				Timeout:     connectBulkProbeTimeout,
				TLSClientConfig: rest.TLSClientConfig{
					Insecure: insecure,
				},
			}
			if entry.CACert != "" {
				restConfig.CAData = []byte(entry.CACert)
			}

			saToken, err := ch.bootstrapCluster(bootstrapCtx, restConfig, clusterRole, customRole)
			if err != nil {
				ch.logger.Warn().Err(err).Str("server", entry.Server).Msg("Bootstrap failed")
				results[i] = bootstrapResult{
					index: i,
					cluster: ConnectedCluster{
						Name:          contextName,
						DisplayName:   contextName,
						Server:        entry.Server,
						Status:        "error",
						StatusCode:    rowBootstrapFailed,
						StatusMessage: "connection failed",
						Namespace:     defaultNs,
						Method:        "bootstrap",
					},
					insecure: insecure,
					err:      err,
				}
				return
			}

			// Now validate with the new long-lived SA token.
			saConfig := &rest.Config{
				Host:        entry.Server,
				BearerToken: saToken,
				Timeout:     connectBulkProbeTimeout,
				TLSClientConfig: rest.TLSClientConfig{
					Insecure: insecure,
				},
			}
			if entry.CACert != "" {
				saConfig.CAData = []byte(entry.CACert)
			}

			probed, probeErr := ch.validateAndProbe(bootstrapCtx, saConfig, contextName, entry.Server, defaultNs)
			if probeErr != nil {
				// SA was created but probe failed - unusual, log it.
				ch.logger.Warn().Err(probeErr).Str("server", entry.Server).Msg("Bootstrap SA created but probe failed")
				results[i] = bootstrapResult{
					index: i,
					cluster: ConnectedCluster{
						Name:          contextName,
						DisplayName:   contextName,
						Server:        entry.Server,
						Status:        "warning",
						StatusCode:    rowBootstrapUnchecked,
						StatusMessage: "SA created but validation failed",
						Namespace:     defaultNs,
						Method:        "bootstrap",
					},
					saToken:  saToken,
					insecure: insecure,
				}
				return
			}

			probed.Method = "bootstrap"
			probed.User = fmt.Sprintf("system:serviceaccount:%s:%s", bootstrapNamespace, bootstrapSAName)
			results[i] = bootstrapResult{
				index:    i,
				cluster:  *probed,
				saToken:  saToken,
				insecure: insecure,
			}
		})
	}
	wg.Wait()

	// Save to kubeconfig using the long-lived SA tokens.
	added := api.NewConfig()

	var clusters []ConnectedCluster
	progress := BulkConnectProgress{Total: len(unique)}
	late := 0
	for _, res := range results {
		clusters = append(clusters, res.cluster)
		if res.late {
			late++
			continue
		}

		// Use the SA token, not the short-lived one.
		token := res.saToken
		if token == "" && res.err != nil {
			// Bootstrap failed - skip kubeconfig entry.
			progress.Failed++
			if len(progress.Errors) < 100 {
				progress.Errors = append(progress.Errors, fmt.Sprintf("%s: connection failed", res.cluster.Server))
			}
			continue
		}

		clusterName := res.cluster.Name + "-cluster"
		userName := res.cluster.Name + "-user"
		added.Clusters[clusterName] = &api.Cluster{
			Server:                res.cluster.Server,
			InsecureSkipTLSVerify: res.insecure,
		}
		added.AuthInfos[userName] = &api.AuthInfo{
			Token: token,
		}
		added.Contexts[res.cluster.Name] = &api.Context{
			Cluster:   clusterName,
			AuthInfo:  userName,
			Namespace: defaultNs,
		}

		// A "warning" status still counts as success: the ServiceAccount was
		// created and only the follow-up probe had issues.
		if res.err != nil {
			progress.Failed++
		} else {
			progress.Succeeded++
		}
	}

	imported, err := k8s.ImportKubeconfigs(added)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save bootstrap kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "kubeconfig_save_failed",
			"bootstrap completed but failed to save to kubeconfig")
		return
	}
	renameSaved(clusters, imported, nil)

	ch.logger.Info().
		Int("total", progress.Total).
		Int("succeeded", progress.Succeeded).
		Int("failed", progress.Failed).
		Msg("Bootstrap connect completed")

	message := fmt.Sprintf("Bootstrapped %d cluster(s) with persistent kubeglass-agent ServiceAccount", progress.Total-late)
	if progress.Failed > 0 {
		message += fmt.Sprintf(" (%d succeeded, %d failed)", progress.Succeeded, progress.Failed)
	}
	if late > 0 {
		message += fmt.Sprintf("; %d weren't started, for lack of time: run the bootstrap again for them", late)
	}

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters: clusters,
			Message:  message,
			Renamed:  imported.Renamed,
		},
	})
}

// bootstrapCluster creates the kubeglass-agent ServiceAccount with a
// non-expiring token in a single cluster. It uses the provided (short-lived)
// restConfig to set up persistent access.
//
// Steps:
//  1. Create kubeglass-system namespace (idempotent)
//  2. Create kubeglass-agent ServiceAccount (idempotent)
//  3. Create or verify ClusterRole (skip for built-in roles like "view")
//  4. Create ClusterRoleBinding (idempotent)
//  5. Create a Secret of type kubernetes.io/service-account-token (non-expiring)
//  6. Wait for the token controller to populate the token in the Secret
//  7. Return the long-lived token string
func (ch *ConnectHandler) bootstrapCluster(ctx context.Context, restConfig *rest.Config, clusterRole string, isCustomRole bool) (string, error) {
	clientset, err := kubernetes.NewForConfig(restConfig)
	if err != nil {
		return "", fmt.Errorf("create client: %w", err)
	}

	bCtx, cancel := context.WithTimeout(ctx, bootstrapTokenWait+10*time.Second)
	defer cancel()

	// 1. Create namespace.
	ns := &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{
			Name: bootstrapNamespace,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
			},
		},
	}
	if _, err := clientset.CoreV1().Namespaces().Create(bCtx, ns, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		return "", fmt.Errorf("create namespace %s: %w", bootstrapNamespace, err)
	}

	// 2. Create ServiceAccount.
	sa := &corev1.ServiceAccount{
		ObjectMeta: metav1.ObjectMeta{
			Name:      bootstrapSAName,
			Namespace: bootstrapNamespace,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
				"app.kubernetes.io/component":  "agent",
			},
		},
	}
	if _, err := clientset.CoreV1().ServiceAccounts(bootstrapNamespace).Create(bCtx, sa, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		return "", fmt.Errorf("create ServiceAccount %s/%s: %w", bootstrapNamespace, bootstrapSAName, err)
	}

	// 3. Ensure ClusterRole exists (skip for built-in roles).
	if isCustomRole {
		// Check if the custom role exists. If not, create a read-only one.
		_, err := clientset.RbacV1().ClusterRoles().Get(bCtx, clusterRole, metav1.GetOptions{})
		if k8serrors.IsNotFound(err) {
			return "", fmt.Errorf("custom ClusterRole %q not found - create it first or use a built-in role (view, edit, admin, cluster-admin)", clusterRole)
		} else if err != nil {
			return "", fmt.Errorf("check ClusterRole %q: %w", clusterRole, err)
		}
	}

	// Also create a KubeGlass-specific viewer role for our features.
	kgRole := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{
			Name: bootstrapClusterRoleName,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
			},
		},
		Rules: []rbacv1.PolicyRule{
			{
				APIGroups: []string{""},
				Resources: []string{"namespaces", "pods", "services", "configmaps", "secrets", "events", "nodes", "persistentvolumeclaims", "replicationcontrollers", "serviceaccounts"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"apps"},
				Resources: []string{"deployments", "daemonsets", "replicasets", "statefulsets"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"batch"},
				Resources: []string{"jobs", "cronjobs"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"networking.k8s.io"},
				Resources: []string{"ingresses", "networkpolicies"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"rbac.authorization.k8s.io"},
				Resources: []string{"roles", "rolebindings", "clusterroles", "clusterrolebindings"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"storage.k8s.io"},
				Resources: []string{"storageclasses", "persistentvolumes"},
				Verbs:     []string{"get", "list", "watch"},
			},
			{
				APIGroups: []string{"metrics.k8s.io"},
				Resources: []string{"nodes", "pods"},
				Verbs:     []string{"get", "list"},
			},
		},
	}
	if _, err := clientset.RbacV1().ClusterRoles().Create(bCtx, kgRole, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		// Non-fatal - the built-in "view" role is sufficient.
		ch.logger.Debug().Err(err).Msg("Failed to create kubeglass-agent-viewer ClusterRole (non-fatal)")
	}

	// 4. Create ClusterRoleBinding for the requested role.
	crbName := fmt.Sprintf("%s-%s", bootstrapSAName, clusterRole)
	crb := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name: crbName,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
			},
		},
		Subjects: []rbacv1.Subject{
			{
				Kind:      "ServiceAccount",
				Name:      bootstrapSAName,
				Namespace: bootstrapNamespace,
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: "rbac.authorization.k8s.io",
			Kind:     "ClusterRole",
			Name:     clusterRole,
		},
	}
	if _, err := clientset.RbacV1().ClusterRoleBindings().Create(bCtx, crb, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		return "", fmt.Errorf("create ClusterRoleBinding %s: %w", crbName, err)
	}

	// Also bind the KubeGlass viewer role.
	kgCRBName := fmt.Sprintf("%s-%s", bootstrapSAName, bootstrapClusterRoleName)
	kgCRB := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name: kgCRBName,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
			},
		},
		Subjects: []rbacv1.Subject{
			{
				Kind:      "ServiceAccount",
				Name:      bootstrapSAName,
				Namespace: bootstrapNamespace,
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: "rbac.authorization.k8s.io",
			Kind:     "ClusterRole",
			Name:     bootstrapClusterRoleName,
		},
	}
	if _, err := clientset.RbacV1().ClusterRoleBindings().Create(bCtx, kgCRB, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		ch.logger.Debug().Err(err).Msg("Failed to create kubeglass-agent-viewer CRB (non-fatal)")
	}

	// 5. Create a non-expiring token Secret for the SA.
	// This is the pre-1.24 pattern that still works on all K8s versions.
	// The token controller will populate .data.token automatically.
	secretName := bootstrapSAName + "-token"
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      secretName,
			Namespace: bootstrapNamespace,
			Labels: map[string]string{
				"app.kubernetes.io/managed-by": "kubeglass",
			},
			Annotations: map[string]string{
				"kubernetes.io/service-account.name": bootstrapSAName,
			},
		},
		Type: corev1.SecretTypeServiceAccountToken,
	}
	if _, err := clientset.CoreV1().Secrets(bootstrapNamespace).Create(bCtx, secret, metav1.CreateOptions{}); err != nil && !k8serrors.IsAlreadyExists(err) {
		return "", fmt.Errorf("create token Secret %s/%s: %w", bootstrapNamespace, secretName, err)
	}

	// 6. Wait for the token controller to populate the token.
	var token string
	deadline := time.Now().Add(bootstrapTokenWait)
	for time.Now().Before(deadline) {
		s, err := clientset.CoreV1().Secrets(bootstrapNamespace).Get(bCtx, secretName, metav1.GetOptions{})
		if err != nil {
			time.Sleep(500 * time.Millisecond)
			continue
		}
		if t, ok := s.Data["token"]; ok && len(t) > 0 {
			token = string(t)
			break
		}
		time.Sleep(500 * time.Millisecond)
	}

	if token == "" {
		return "", fmt.Errorf("timeout waiting for token in Secret %s/%s - the token controller may be slow or the SA creation might need elevated permissions", bootstrapNamespace, secretName)
	}

	return token, nil
}

// POST /api/v1/connect/sso - initiate SSO/OIDC authentication flow

// handleSSOInit starts the OIDC authorization code flow. It discovers the
// IdP's authorize endpoint, builds the auth URL with PKCE, and returns it
// to the frontend for redirection. The user authenticates with their IdP
// (Entra ID, Okta, Google, Keycloak, etc.) and the IdP redirects back to
// KubeGlass with an authorization code.
//
// This is the flow for teams that already have SSO configured on their
// clusters - they sign in once via the browser and all trusted clusters
// are connected immediately.
func (ch *ConnectHandler) handleSSOInit(w http.ResponseWriter, r *http.Request) {
	var req SSOConnectRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if req.IssuerURL == "" {
		writeError(w, r, http.StatusBadRequest, "missing_issuer", "OIDC issuer URL is required")
		return
	}
	if req.ClientID == "" {
		writeError(w, r, http.StatusBadRequest, "missing_client_id", "OAuth2 client ID is required")
		return
	}

	// Parse cluster list.
	var clusters []SSOClusterEntry
	if req.ClusterList != "" {
		lines := strings.Split(req.ClusterList, "\n")
		for _, line := range lines {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			parts := bulkLineSplitter.Split(line, -1)
			var fields []string
			for _, p := range parts {
				p = strings.TrimSpace(p)
				if p != "" {
					fields = append(fields, p)
				}
			}
			if len(fields) == 0 {
				continue
			}
			entry := SSOClusterEntry{Server: fields[0]}
			if len(fields) >= 2 {
				entry.Name = fields[1]
			}
			clusters = append(clusters, entry)
		}
	} else if len(req.Clusters) > 0 {
		clusters = req.Clusters
	}

	if len(clusters) == 0 {
		writeError(w, r, http.StatusBadRequest, "missing_clusters", "at least one cluster API server URL is required")
		return
	}

	// Normalize server URLs.
	for i, c := range clusters {
		srv := strings.TrimSpace(c.Server)
		if !strings.HasPrefix(srv, "https://") && !strings.HasPrefix(srv, "http://") {
			srv = "https://" + srv
		}
		clusters[i].Server = strings.TrimRight(srv, "/")
	}

	// Discover the authorization endpoint from the IdP.
	issuerURL := strings.TrimRight(req.IssuerURL, "/")
	discoveryURL := issuerURL + "/.well-known/openid-configuration"

	discoveryReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, discoveryURL, nil)
	if err != nil {
		ch.logger.Error().Err(err).Str("url", discoveryURL).Msg("Failed to build OIDC discovery request")
		writeError(w, r, http.StatusBadGateway, "discovery_failed",
			"Failed to build OIDC discovery request")
		return
	}
	discoveryResp, err := ch.ssoHTTPClient.Do(discoveryReq)
	if err != nil {
		ch.logger.Error().Err(err).Str("url", discoveryURL).Msg("Failed to reach OIDC discovery endpoint")
		writeError(w, r, http.StatusBadGateway, "discovery_failed",
			"Failed to reach OIDC discovery endpoint")
		return
	}
	defer func() {
		_, _ = io.Copy(io.Discard, discoveryResp.Body)
		discoveryResp.Body.Close()
	}()

	if discoveryResp.StatusCode != http.StatusOK {
		writeError(w, r, http.StatusBadGateway, "discovery_failed",
			fmt.Sprintf("OIDC discovery returned HTTP %d", discoveryResp.StatusCode))
		return
	}

	var discovery struct {
		AuthorizationEndpoint string `json:"authorization_endpoint"`
		TokenEndpoint         string `json:"token_endpoint"`
		Issuer                string `json:"issuer"`
	}
	if err := json.NewDecoder(io.LimitReader(discoveryResp.Body, 64<<10)).Decode(&discovery); err != nil {
		ch.logger.Error().Err(err).Msg("Failed to parse OIDC discovery document")
		writeError(w, r, http.StatusBadGateway, "discovery_parse_failed",
			"Failed to parse OIDC discovery document")
		return
	}

	if discovery.AuthorizationEndpoint == "" {
		writeError(w, r, http.StatusBadGateway, "missing_auth_endpoint",
			"OIDC discovery document does not contain an authorization_endpoint")
		return
	}

	// Generate state for CSRF protection.
	stateBytes := make([]byte, 32)
	if _, err := rand.Read(stateBytes); err != nil {
		writeError(w, r, http.StatusInternalServerError, "state_gen_failed", "failed to generate state parameter")
		return
	}
	state := hex.EncodeToString(stateBytes)

	// PKCE (RFC 7636), as the sign-in does: the provider redeems the code
	// only with the verifier, which stays here.
	verifierBytes := make([]byte, 32)
	if _, err := rand.Read(verifierBytes); err != nil {
		writeError(w, r, http.StatusInternalServerError, "state_gen_failed", "failed to generate the PKCE code verifier")
		return
	}
	verifier := base64.RawURLEncoding.EncodeToString(verifierBytes)
	challenge := sha256.Sum256([]byte(verifier))

	// Parse scopes.
	scopes := []string{"openid"}
	if req.Scopes != "" {
		for _, s := range strings.Split(req.Scopes, ",") {
			s = strings.TrimSpace(s)
			if s != "" && s != "openid" {
				scopes = append(scopes, s)
			}
		}
	}

	// Build the redirect URI - the frontend will handle the callback.
	// Only trust X-Forwarded-* headers with safe, expected values to prevent
	// an attacker from redirecting the OAuth callback to an external host.
	scheme := "https"
	if r.TLS == nil {
		scheme = "http"
	}
	if fwd := r.Header.Get("X-Forwarded-Proto"); fwd == "https" || fwd == "http" {
		scheme = fwd
	}
	host := r.Host
	if fwd := r.Header.Get("X-Forwarded-Host"); fwd != "" {
		// Only accept the forwarded host if it looks like a valid hostname
		// (no path separators, no whitespace). This mitigates header injection.
		// Additionally, reject hosts containing '@' or '%' to prevent user-info
		// injection and percent-encoding tricks.
		if !strings.ContainsAny(fwd, "/ \t\r\n@%") && len(fwd) <= 253 {
			host = fwd
		}
	}
	redirectURI := fmt.Sprintf("%s://%s%s/api/v1/connect/sso/callback", scheme, host, ch.basePath)

	defaultNs := req.DefaultNamespace
	if defaultNs == "" {
		defaultNs = "default"
	}

	// Store session state.
	ch.ssoMu.Lock()
	// Clean up old sessions (> 10 minutes).
	for k, v := range ch.ssoSessions {
		if time.Since(v.CreatedAt) > 10*time.Minute {
			delete(ch.ssoSessions, k)
		}
	}
	// Hard cap: reject new SSO flows when there are too many pending sessions
	// to prevent memory exhaustion from repeated unauthenticated SSO inits.
	if len(ch.ssoSessions) >= 1000 {
		ch.ssoMu.Unlock()
		writeError(w, r, http.StatusTooManyRequests, "sso_session_limit",
			"too many pending SSO sessions - please try again later")
		return
	}
	ch.ssoSessions[state] = &ssoSessionState{
		IssuerURL:     issuerURL,
		ClientID:      req.ClientID,
		ClientSecret:  req.ClientSecret,
		Scopes:        scopes,
		Clusters:      clusters,
		SkipTLSVerify: req.SkipTLSVerify,
		NamePrefix:    req.NamePrefix,
		DefaultNs:     defaultNs,
		AskedNs:       strings.TrimSpace(req.DefaultNamespace),
		RedirectURI:   redirectURI,
		CreatedAt:     time.Now(),
		CodeVerifier:  verifier,
	}
	ch.ssoMu.Unlock()

	// Build the authorization URL.
	authURL, err := url.Parse(discovery.AuthorizationEndpoint)
	if err != nil {
		ch.logger.Error().Err(err).Str("endpoint", discovery.AuthorizationEndpoint).Msg("Invalid authorization endpoint")
		writeError(w, r, http.StatusBadGateway, "auth_url_invalid",
			"Invalid authorization endpoint")
		return
	}

	q := authURL.Query()
	q.Set("response_type", "code")
	q.Set("client_id", req.ClientID)
	q.Set("redirect_uri", redirectURI)
	q.Set("scope", strings.Join(scopes, " "))
	q.Set("state", state)
	q.Set("code_challenge", base64.RawURLEncoding.EncodeToString(challenge[:]))
	q.Set("code_challenge_method", "S256")
	q.Set("access_type", "offline") // request refresh token if supported
	authURL.RawQuery = q.Encode()

	ch.logger.Info().
		Str("issuer", issuerURL).
		Int("clusters", len(clusters)).
		Msg("SSO connect initiated")

	writeJSON(w, http.StatusOK, Response{
		Data: SSOInitResponse{
			AuthURL: authURL.String(),
			State:   state,
			Message: fmt.Sprintf("Redirect to your identity provider to authenticate. %d cluster(s) will be connected after sign-in.", len(clusters)),
		},
	})
}

// GET /api/v1/connect/sso/callback - IdP redirect target (browser tab)

// handleSSOCallbackGET is the target of the IdP redirect. The IdP opens this
// URL in whatever browser the user authenticated in (could be incognito, a
// different profile, etc.). We capture the authorization code and store it in
// the session state. The frontend polls /connect/sso/status to detect this.
// The tab is then sent to the app's page that says how it went, in the
// user's language (web/src/components/auth/SSODoneScreen.tsx).
func (ch *ConnectHandler) handleSSOCallbackGET(w http.ResponseWriter, r *http.Request) {
	code := r.URL.Query().Get("code")
	state := r.URL.Query().Get("state")
	errParam := r.URL.Query().Get("error")
	errDesc := r.URL.Query().Get("error_description")

	if errParam != "" {
		ssoDone(w, r, "failed", url.Values{"error": {errParam}, "detail": {errDesc}})
		return
	}

	if code == "" || state == "" {
		ssoDone(w, r, "invalid", nil)
		return
	}

	// Store the code in the session state so the frontend can pick it up.
	ch.ssoMu.Lock()
	sess, ok := ch.ssoSessions[state]
	if ok {
		sess.Code = code
	}
	ch.ssoMu.Unlock()

	if !ok {
		ssoDone(w, r, "expired", nil)
		return
	}

	ch.logger.Info().Str("state", state[:8]+"...").Msg("SSO callback received code")
	ssoDone(w, r, "ok", nil)
}

// ssoDonePath is the app's page for the identity provider's tab; the base
// path middleware puts the base path in front of the redirect to it.
const ssoDonePath = "/connect/sso-done"

// ssoDone sends the identity provider's tab to the page that says how the
// sign-in went: result is "ok", "failed" (with the provider's error and
// detail), "invalid" or "expired".
func ssoDone(w http.ResponseWriter, r *http.Request, result string, more url.Values) {
	q := url.Values{"result": {result}}
	for k, v := range more {
		if len(v) > 0 && v[0] != "" {
			q[k] = v
		}
	}
	http.Redirect(w, r, ssoDonePath+"?"+q.Encode(), http.StatusSeeOther)
}

// GET /api/v1/connect/sso/status - poll for callback completion

// handleSSOStatus lets the frontend poll to check if the IdP has redirected
// back with an authorization code. Once the code is detected, it is returned
// and the frontend can POST it to /connect/sso/callback to complete the flow.
func (ch *ConnectHandler) handleSSOStatus(w http.ResponseWriter, r *http.Request) {
	state := r.URL.Query().Get("state")
	if state == "" {
		writeError(w, r, http.StatusBadRequest, "missing_state", "state query parameter is required")
		return
	}

	ch.ssoMu.Lock()
	sess, ok := ch.ssoSessions[state]
	var code string
	if ok {
		code = sess.Code
	}
	ch.ssoMu.Unlock()

	if !ok {
		writeJSON(w, http.StatusOK, Response{
			Data: map[string]interface{}{
				"status":  "unknown",
				"message": "No SSO session found for this state - it may have expired or already been used.",
			},
		})
		return
	}

	if code == "" {
		writeJSON(w, http.StatusOK, Response{
			Data: map[string]interface{}{
				"status":  "pending",
				"message": "Waiting for authentication...",
			},
		})
		return
	}

	writeJSON(w, http.StatusOK, Response{
		Data: map[string]interface{}{
			"status":  "ready",
			"code":    code,
			"message": "Authentication received. Connecting clusters...",
		},
	})
}

// POST /api/v1/connect/sso/callback - exchange code and connect clusters

// SSOCallbackRequest is posted by the frontend after the IdP redirects back.
type SSOCallbackRequest struct {
	Code  string `json:"code"`
	State string `json:"state"`
}

// handleSSOCallback exchanges the authorization code for tokens, then uses
// the ID token to connect to all the clusters that were specified during
// the SSO init phase.
func (ch *ConnectHandler) handleSSOCallback(w http.ResponseWriter, r *http.Request) {
	var req SSOCallbackRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if req.Code == "" || req.State == "" {
		writeError(w, r, http.StatusBadRequest, "missing_fields", "code and state are required")
		return
	}

	// Look up and consume the session state.
	ch.ssoMu.Lock()
	sess, ok := ch.ssoSessions[req.State]
	if ok {
		delete(ch.ssoSessions, req.State)
	}
	ch.ssoMu.Unlock()

	if !ok {
		writeError(w, r, http.StatusBadRequest, "invalid_state",
			"unknown or expired SSO state - the session may have timed out. Please try again.")
		return
	}

	if time.Since(sess.CreatedAt) > 10*time.Minute {
		writeError(w, r, http.StatusBadRequest, "session_expired",
			"SSO session expired (10-minute limit). Please try again.")
		return
	}

	// Discover the token endpoint.
	discoveryURL := sess.IssuerURL + "/.well-known/openid-configuration"
	discoveryReq, err := http.NewRequestWithContext(r.Context(), http.MethodGet, discoveryURL, nil)
	if err != nil {
		ch.logger.Error().Err(err).Str("url", discoveryURL).Msg("Failed to build OIDC discovery request")
		writeError(w, r, http.StatusBadGateway, "discovery_failed",
			"Failed to build OIDC discovery request")
		return
	}
	discoveryResp, err := ch.ssoHTTPClient.Do(discoveryReq)
	if err != nil {
		ch.logger.Error().Err(err).Str("url", discoveryURL).Msg("Failed to reach OIDC discovery endpoint")
		writeError(w, r, http.StatusBadGateway, "discovery_failed",
			"Failed to reach OIDC discovery endpoint")
		return
	}
	defer func() {
		_, _ = io.Copy(io.Discard, discoveryResp.Body)
		discoveryResp.Body.Close()
	}()

	var discovery struct {
		TokenEndpoint string `json:"token_endpoint"`
	}
	if err := json.NewDecoder(io.LimitReader(discoveryResp.Body, 64<<10)).Decode(&discovery); err != nil || discovery.TokenEndpoint == "" {
		if err != nil {
			ch.logger.Error().Err(err).Msg("Failed to parse OIDC discovery for token endpoint")
		}
		writeError(w, r, http.StatusBadGateway, "discovery_parse_failed", "failed to find token endpoint in OIDC discovery")
		return
	}

	// Exchange authorization code for tokens.
	tokenParams := url.Values{
		"grant_type":   {"authorization_code"},
		"code":         {req.Code},
		"redirect_uri": {sess.RedirectURI},
		"client_id":    {sess.ClientID},
	}
	if sess.ClientSecret != "" {
		tokenParams.Set("client_secret", sess.ClientSecret)
	}
	if sess.CodeVerifier != "" {
		tokenParams.Set("code_verifier", sess.CodeVerifier)
	}

	tokenReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, discovery.TokenEndpoint, strings.NewReader(tokenParams.Encode()))
	if err != nil {
		writeError(w, r, http.StatusBadGateway, "token_exchange_failed", "Invalid token endpoint")
		return
	}
	tokenReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	tokenResp, err := ch.ssoHTTPClient.Do(tokenReq)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to exchange authorization code")
		writeError(w, r, http.StatusBadGateway, "token_exchange_failed",
			"Failed to exchange authorization code")
		return
	}
	defer tokenResp.Body.Close()

	var tokenResult struct {
		IDToken      string `json:"id_token"`
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int    `json:"expires_in"`
		TokenType    string `json:"token_type"`
		Error        string `json:"error"`
		ErrorDesc    string `json:"error_description"`
	}
	if err := json.NewDecoder(io.LimitReader(tokenResp.Body, 64<<10)).Decode(&tokenResult); err != nil {
		ch.logger.Error().Err(err).Msg("Failed to parse token response")
		writeError(w, r, http.StatusBadGateway, "token_parse_failed",
			"Failed to parse token response")
		return
	}

	if tokenResult.Error != "" {
		writeError(w, r, http.StatusBadGateway, "token_error",
			fmt.Sprintf("IdP returned error: %s - %s", tokenResult.Error, tokenResult.ErrorDesc))
		return
	}

	// Use the ID token for K8s API auth (K8s OIDC integration uses ID tokens).
	// Fall back to access token if no ID token (some providers work this way).
	bearerToken := tokenResult.IDToken
	if bearerToken == "" {
		bearerToken = tokenResult.AccessToken
	}
	if bearerToken == "" {
		writeError(w, r, http.StatusBadGateway, "no_token", "IdP returned neither an ID token nor an access token")
		return
	}

	ch.logger.Info().
		Str("issuer", sess.IssuerURL).
		Int("clusters", len(sess.Clusters)).
		Bool("has_refresh_token", tokenResult.RefreshToken != "").
		Msg("SSO token exchange succeeded")

	// Now connect to all clusters using the OIDC token. Same pattern as bulk
	// connect but with the OIDC token and OIDC auth info in kubeconfig.
	type ssoResult struct {
		index   int
		cluster ConnectedCluster
		err     error
	}

	results := make([]ssoResult, len(sess.Clusters))
	var wg sync.WaitGroup
	sem := make(chan struct{}, connectBulkConcurrency)
	// As in a bulk connect, a cluster whose check can't end before the
	// request's deadline is added unchecked.
	probeBy := startBy(r, probeTimeout)

	for i, entry := range sess.Clusters {
		wg.Add(1)
		util.SafeGoNamed("connect-sso", func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			contextName := entry.Name
			if contextName == "" {
				contextName = deriveContextName(entry.Server)
			}
			if sess.NamePrefix != "" {
				contextName = sess.NamePrefix + contextName
			}
			if !isValidContextName(contextName) {
				contextName = fmt.Sprintf("sso-cluster-%d", i)
			}

			restConfig := &rest.Config{
				Host:        entry.Server,
				BearerToken: bearerToken,
				Timeout:     connectBulkProbeTimeout,
				TLSClientConfig: rest.TLSClientConfig{
					Insecure: sess.SkipTLSVerify,
				},
			}

			if tooLate(probeBy) {
				results[i] = ssoResult{index: i, cluster: ConnectedCluster{
					Name: contextName, DisplayName: contextName, Server: entry.Server,
					Status: "unknown", StatusCode: rowNotCheckedLate, StatusMessage: notCheckedLate, Namespace: sess.DefaultNs, Method: "sso",
				}}
				return
			}
			probed, err := ch.validateAndProbe(r.Context(), restConfig, contextName, entry.Server, sess.DefaultNs)
			if err != nil {
				failed := ConnectedCluster{Name: contextName, DisplayName: contextName, Server: entry.Server, Namespace: sess.DefaultNs, Method: "sso"}
				failed.failedCheck(err)
				results[i] = ssoResult{index: i, cluster: failed, err: err}
				return
			}
			probed.Method = "sso"
			results[i] = ssoResult{index: i, cluster: *probed}
		})
	}
	wg.Wait()

	// Save to kubeconfig with OIDC auth provider config (not just bearer token)
	// so that kubectl can refresh the token using the refresh token.
	added := api.NewConfig()
	// Whom each cluster's check found the token to be: signing in again
	// for the same user replaces the tokens.
	users := map[string]k8s.Checked{}

	var clusters []ConnectedCluster
	progress := BulkConnectProgress{Total: len(sess.Clusters)}
	for _, res := range results {
		clusters = append(clusters, res.cluster)

		clusterName := res.cluster.Name + "-cluster"
		userName := res.cluster.Name + "-sso"

		added.Clusters[clusterName] = &api.Cluster{
			Server:                res.cluster.Server,
			InsecureSkipTLSVerify: sess.SkipTLSVerify,
		}

		// Store OIDC auth provider config in kubeconfig so token refresh works
		// with kubectl and other tools.
		authInfo := &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"idp-issuer-url": sess.IssuerURL,
					"client-id":      sess.ClientID,
					"id-token":       bearerToken,
				},
			},
		}
		if sess.ClientSecret != "" {
			authInfo.AuthProvider.Config["client-secret"] = sess.ClientSecret
		}
		if tokenResult.RefreshToken != "" {
			authInfo.AuthProvider.Config["refresh-token"] = tokenResult.RefreshToken
		}
		added.AuthInfos[userName] = authInfo

		added.Contexts[res.cluster.Name] = &api.Context{
			Cluster:   clusterName,
			AuthInfo:  userName,
			Namespace: sess.DefaultNs,
		}
		if res.err == nil {
			users[res.cluster.Name] = k8s.Checked{User: knownUser(res.cluster.User), Namespace: sess.AskedNs}
		}

		switch {
		case res.err != nil:
			progress.Failed++
			ch.logger.Warn().Err(res.err).Str("server", res.cluster.Server).Msg("SSO connect cluster failed")
			if len(progress.Errors) < 100 {
				progress.Errors = append(progress.Errors, fmt.Sprintf("%s: connection failed", res.cluster.Server))
			}
		case res.cluster.Status == "unknown":
			progress.Skipped++
		default:
			progress.Succeeded++
		}
	}

	imported, err := k8s.ImportConnected(added, users)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save SSO kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "kubeconfig_save_failed",
			"SSO authentication succeeded but failed to save kubeconfig")
		return
	}
	renameSaved(clusters, imported, nil)
	keptNamespaces(clusters, imported)

	ch.logger.Info().
		Int("total", progress.Total).
		Int("succeeded", progress.Succeeded).
		Int("failed", progress.Failed).
		Msg("SSO connect completed")

	message := fmt.Sprintf("Connected %d cluster(s) via SSO (%s)", progress.Succeeded, sess.IssuerURL)
	if progress.Failed > 0 {
		message += fmt.Sprintf(" - %d failed (clusters may not trust this IdP)", progress.Failed)
	}
	message += uncheckedNote(countUnchecked(clusters))
	if tokenResult.RefreshToken != "" {
		message += ". Refresh token saved - sessions will auto-renew."
	}

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters: clusters,
			Message:  message,
			Renamed:  imported.Renamed,
			Replaced: imported.Replaced,
		},
	})
}

// POST /api/v1/connect/directory - scan directory for kubeconfig files

// handleDirectoryScan scans a server-side directory for kubeconfig files and
// imports all contexts found. This is the primary method for fleet-scale
// import when provisioning tools (Terraform, Ansible, etc.) drop kubeconfig
// files into a known directory.
//
// Recognized file patterns: *.yaml, *.yml, *.conf, *.kubeconfig, and files
// named exactly "config" (the kubectl default).
func (ch *ConnectHandler) handleDirectoryScan(w http.ResponseWriter, r *http.Request) {
	var req DirectoryScanRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if req.Path == "" {
		writeError(w, r, http.StatusBadRequest, "missing_path", "directory path is required")
		return
	}

	// Security: only allow absolute paths and prevent path traversal.
	cleanPath := filepath.Clean(req.Path)
	if !filepath.IsAbs(cleanPath) {
		writeError(w, r, http.StatusBadRequest, "relative_path", "directory path must be absolute")
		return
	}

	// Verify the directory exists and is readable.
	info, err := os.Stat(cleanPath)
	if err != nil {
		ch.logger.Error().Err(err).Str("path", cleanPath).Msg("Directory not found")
		writeError(w, r, http.StatusBadRequest, "path_not_found",
			"directory not found")
		return
	}
	if !info.IsDir() {
		writeError(w, r, http.StatusBadRequest, "not_a_directory",
			fmt.Sprintf("%q is not a directory", cleanPath))
		return
	}

	ch.logger.Info().
		Str("path", cleanPath).
		Bool("recursive", req.Recursive).
		Msg("Directory scan started")

	// Scan for kubeconfig-looking files.
	var kubeconfigFiles []string
	walkFn := func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return nil //nolint:nilerr // skip unreadable entries and keep walking
		}
		if d.IsDir() {
			if path != cleanPath && !req.Recursive {
				return filepath.SkipDir
			}
			return nil
		}
		if len(kubeconfigFiles) >= connectDirectoryMaxFiles {
			return fmt.Errorf("directory contains more than %d files, aborting", connectDirectoryMaxFiles)
		}

		name := d.Name()
		lower := strings.ToLower(name)
		isKubeconfig := name == "config" ||
			strings.HasSuffix(lower, ".yaml") ||
			strings.HasSuffix(lower, ".yml") ||
			strings.HasSuffix(lower, ".conf") ||
			strings.HasSuffix(lower, ".kubeconfig")

		if isKubeconfig {
			// Check file size.
			if info, err := d.Info(); err == nil && info.Size() <= int64(connectDirectoryMaxFileSize) {
				kubeconfigFiles = append(kubeconfigFiles, path)
			}
		}
		return nil
	}

	if err := filepath.WalkDir(cleanPath, walkFn); err != nil {
		ch.logger.Error().Err(err).Str("path", cleanPath).Msg("Directory scan failed")
		writeError(w, r, http.StatusInternalServerError, "scan_failed",
			"directory scan failed")
		return
	}

	if len(kubeconfigFiles) == 0 {
		writeError(w, r, http.StatusNotFound, "no_files",
			"no kubeconfig files found in the specified directory")
		return
	}

	ch.logger.Info().
		Int("files_found", len(kubeconfigFiles)).
		Msg("Kubeconfig files discovered")

	// Parse and merge all kubeconfig files, each with its own entries.
	var files []*api.Config
	var fileOf []int // the file of each of allClusters

	var allClusters []ConnectedCluster
	var checks []clusterCheck
	var parseErrors []ImportWarning
	totalContexts := 0

	for _, filePath := range kubeconfigFiles {
		data, err := os.ReadFile(filePath)
		if err != nil {
			ch.logger.Error().Err(err).Str("file", filePath).Msg("Failed to read kubeconfig file")
			parseErrors = append(parseErrors, ImportWarning{Code: warnReadFailed, Message: "failed to read file"}.inFile(filepath.Base(filePath), 0))
			continue
		}

		parsedConfig, err := clientcmd.Load(data)
		if err != nil {
			// Not a valid kubeconfig - skip silently (could be a random YAML file).
			continue
		}

		if len(parsedConfig.Contexts) == 0 {
			continue
		}
		probeConfig, missing := ch.resolveImport(parsedConfig)
		for _, name := range slices.Sorted(maps.Keys(missing)) {
			delete(parsedConfig.Contexts, name)
			parseErrors = append(parseErrors, missing[name].inFile(filepath.Base(filePath), 0))
		}

		// Merge all contexts from this file.
		added := api.NewConfig()
		files = append(files, added)
		for _, ctxName := range slices.Sorted(maps.Keys(parsedConfig.Contexts)) {
			ctxDef := parsedConfig.Contexts[ctxName]
			totalContexts++
			addContext(added, parsedConfig, ctxName, ctxDef)
			fileOf = append(fileOf, len(files)-1)

			server := ""
			if clusterDef, ok := probeConfig.Clusters[ctxDef.Cluster]; ok {
				server = clusterDef.Server
			}

			cc := ConnectedCluster{
				Name:        ctxName,
				DisplayName: kubeconfigLabel(ctxName, ctxDef),
				Server:      server,
				Namespace:   ctxDef.Namespace,
				Method:      "directory",
			}

			if !req.SkipValidation && server != "" {
				ch.addCheck(&cc, &checks, len(allClusters), probeConfig, ctxName, ctxDef, server)
			} else {
				cc.Status = "unknown"
			}

			allClusters = append(allClusters, cc)
		}
	}

	// All at once, so a few unreachable servers don't outlast the request.
	for i, err := range ch.checkClusters(r, allClusters, checks) {
		if err != nil {
			cc := &allClusters[checks[i].at]
			ch.logger.Warn().Err(err).Str("context", cc.Name).Str("server", cc.Server).Msg("Directory scan context validation failed")
			cc.failedCheck(err)
		}
	}

	// Save the merged kubeconfig.
	imported, err := k8s.ImportKubeconfigs(files...)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save directory-scanned kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "kubeconfig_save_failed",
			"contexts discovered but failed to save to kubeconfig")
		return
	}
	renameSaved(allClusters, imported, fileOf)

	message := fmt.Sprintf("Scanned %d files, imported %d context(s)", len(kubeconfigFiles), totalContexts)
	if len(parseErrors) > 0 {
		message += fmt.Sprintf(" (%d left out)", len(parseErrors))
	}
	unchecked := countUnchecked(allClusters)
	message += uncheckedNote(unchecked)

	ch.logger.Info().
		Int("files", len(kubeconfigFiles)).
		Int("contexts", totalContexts).
		Int("errors", len(parseErrors)).
		Msg("Directory scan completed")

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters:  allClusters,
			Message:   message,
			Renamed:   imported.Renamed,
			Warnings:  parseErrors,
			Unchecked: unchecked,
		},
	})
}

// POST /api/v1/connect/multi-kubeconfig - import multiple kubeconfigs at once

// handleMultiKubeconfig accepts multiple kubeconfig YAML strings (separated
// by `---` in a single field, or as an array) and merges all of them.
func (ch *ConnectHandler) handleMultiKubeconfig(w http.ResponseWriter, r *http.Request) {
	var req MultiKubeconfigRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidRequest, "invalid JSON request body")
		return
	}

	if len(req.Kubeconfigs) == 0 {
		writeError(w, r, http.StatusBadRequest, "missing_kubeconfigs", "at least one kubeconfig is required")
		return
	}

	ch.logger.Info().
		Int("count", len(req.Kubeconfigs)).
		Msg("Multi-kubeconfig import started")

	// Each file with its own entries.
	var files []*api.Config
	var fileOf []int // the file of each of allClusters

	var allClusters []ConnectedCluster
	var checks []clusterCheck
	var parseErrors []ImportWarning
	totalContexts := 0

	for fileIdx, kubeconfigYAML := range req.Kubeconfigs {
		kubeconfigYAML = strings.TrimSpace(kubeconfigYAML)
		if kubeconfigYAML == "" {
			continue
		}
		if len(kubeconfigYAML) > connectMaxKubeconfigSize {
			parseErrors = append(parseErrors, ImportWarning{Code: warnTooLarge, Message: "exceeds maximum size"}.inFile("", fileIdx+1))
			continue
		}

		parsedConfig, err := clientcmd.Load([]byte(kubeconfigYAML))
		if err != nil {
			ch.logger.Warn().Err(err).Int("file_index", fileIdx+1).Msg("Failed to parse kubeconfig in multi-import")
			parseErrors = append(parseErrors, ImportWarning{Code: warnUnreadable, Detail: err.Error(), Message: "it isn't a kubeconfig KubeGlass can read: " + err.Error()}.inFile("", fileIdx+1))
			continue
		}
		probeConfig, missing := ch.resolveImport(parsedConfig)
		for _, name := range slices.Sorted(maps.Keys(missing)) {
			delete(parsedConfig.Contexts, name)
			parseErrors = append(parseErrors, missing[name].inFile("", fileIdx+1))
		}

		added := api.NewConfig()
		files = append(files, added)
		for _, ctxName := range slices.Sorted(maps.Keys(parsedConfig.Contexts)) {
			ctxDef := parsedConfig.Contexts[ctxName]
			totalContexts++
			addContext(added, parsedConfig, ctxName, ctxDef)
			fileOf = append(fileOf, len(files)-1)

			server := ""
			if clusterDef, ok := probeConfig.Clusters[ctxDef.Cluster]; ok {
				server = clusterDef.Server
			}

			cc := ConnectedCluster{
				Name:        ctxName,
				DisplayName: kubeconfigLabel(ctxName, ctxDef),
				Server:      server,
				Namespace:   ctxDef.Namespace,
				Method:      "multi-kubeconfig",
			}

			if !req.SkipValidation && server != "" {
				ch.addCheck(&cc, &checks, len(allClusters), probeConfig, ctxName, ctxDef, server)
			} else {
				cc.Status = "unknown"
			}

			allClusters = append(allClusters, cc)
		}
	}

	// All at once, so a few unreachable servers don't outlast the request.
	for i, err := range ch.checkClusters(r, allClusters, checks) {
		if err != nil {
			cc := &allClusters[checks[i].at]
			ch.logger.Warn().Err(err).Str("context", cc.Name).Str("server", cc.Server).Msg("Multi-kubeconfig context validation failed")
			cc.failedCheck(err)
		}
	}

	// Save the merged kubeconfig.
	imported, err := k8s.ImportKubeconfigs(files...)
	if err != nil {
		ch.logger.Error().Err(err).Msg("Failed to save multi-kubeconfig")
		writeError(w, r, http.StatusInternalServerError, "kubeconfig_save_failed",
			"contexts parsed but failed to save to kubeconfig")
		return
	}
	renameSaved(allClusters, imported, fileOf)

	message := fmt.Sprintf("Imported %d context(s) from %d file(s)", totalContexts, len(req.Kubeconfigs))
	if len(parseErrors) > 0 {
		message += fmt.Sprintf(" (%d left out)", len(parseErrors))
	}
	unchecked := countUnchecked(allClusters)
	message += uncheckedNote(unchecked)

	ch.logger.Info().
		Int("files", len(req.Kubeconfigs)).
		Int("contexts", totalContexts).
		Int("errors", len(parseErrors)).
		Msg("Multi-kubeconfig import completed")

	writeJSON(w, http.StatusOK, Response{
		Data: ConnectResult{
			Clusters:  allClusters,
			Message:   message,
			Renamed:   imported.Renamed,
			Warnings:  parseErrors,
			Unchecked: unchecked,
		},
	})
}

// validateAndProbe attempts to connect to a Kubernetes API server and returns
// information about the connection. This makes a real API call (ServerVersion)
// to verify both network connectivity and authentication.
func (ch *ConnectHandler) validateAndProbe(ctx context.Context, restConfig *rest.Config, name, server, namespace string) (*ConnectedCluster, error) {
	probeCtx, cancel := context.WithTimeout(ctx, connectValidateTimeout)
	defer cancel()

	// Set reasonable timeouts on the REST config.
	probeCfg := rest.CopyConfig(restConfig)
	probeCfg.Timeout = connectValidateTimeout

	clientset, err := kubernetes.NewForConfig(probeCfg)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errConnectionSettings, err)
	}

	// Probe 1: Server version (validates connectivity + basic auth),
	// before probeCtx ends, as the namespace list below.
	sv, err := clientset.ServerVersionWithContext(probeCtx)
	if err != nil {
		return nil, fmt.Errorf("cannot reach API server: %w", err)
	}

	// Probe 2: Try a namespace list to validate RBAC. Limited RBAC still
	// connects; refused credentials don't, though /version may be open to
	// anonymous requests and have answered without them.
	user := "authenticated"
	if !sendsCredentials(probeCfg) {
		user = "anonymous"
	}
	_, nsErr := clientset.CoreV1().Namespaces().List(probeCtx, metav1.ListOptions{Limit: 1})
	if k8serrors.IsUnauthorized(nsErr) {
		return nil, fmt.Errorf("list namespaces: %w", nsErr)
	}
	if nsErr != nil {
		ch.logger.Debug().Err(nsErr).Str("context", name).Msg("Namespace list failed (limited RBAC)")
	}
	// Who the cluster knows the credentials as (Kubernetes 1.28 and later):
	// adding the cluster again for the same user replaces the credentials.
	if user != "anonymous" {
		if ssr, err := clientset.AuthenticationV1().SelfSubjectReviews().Create(probeCtx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{}); err == nil && ssr.Status.UserInfo.Username != "" {
			user = ssr.Status.UserInfo.Username
		}
	}

	// Try to detect provider from version string.
	provider := detectProviderFromVersion(sv.GitVersion)

	now := time.Now()
	return &ConnectedCluster{
		Name:              name,
		DisplayName:       name,
		Server:            server,
		Provider:          provider,
		Status:            "connected",
		User:              user,
		Namespace:         namespace,
		ConnectedAt:       &now,
		KubernetesVersion: sv.GitVersion,
	}, nil
}

// sendsCredentials reports whether requests with cfg carry credentials.
func sendsCredentials(cfg *rest.Config) bool {
	return cfg.BearerToken != "" || cfg.BearerTokenFile != "" || len(cfg.CertData) > 0 || cfg.CertFile != "" ||
		cfg.ExecProvider != nil || cfg.AuthProvider != nil || cfg.Username != "" || cfg.WrapTransport != nil
}

// errConnectionSettings wraps a probe's error from settings no client can
// be made with, such as a CA certificate that isn't one.
var errConnectionSettings = errors.New("the connection settings can't be used")

// probeFailure says why the check of a cluster to connect failed, as an
// answer to the request: a certificate that isn't trusted, refused
// credentials, or nothing answering at server. Never 401 or 403, which the
// browser takes for its own sign-in having ended or for the current
// cluster refusing KubeGlass.
func probeFailure(err error, server string) (status int, code, message string) {
	f := whyProbeFailed(err, server)
	return f.status, f.code, f.message
}

// probeFailed is why a check failed (probeFailure), with detail, the
// cluster's, the plugin's or the network's own words its message quotes.
type probeFailed struct {
	status                int
	code, message, detail string
}

func whyProbeFailed(err error, server string) probeFailed {
	var apiStatus k8serrors.APIStatus
	switch {
	case errors.Is(err, errConnectionSettings):
		return probeFailed{http.StatusBadRequest, "invalid_connection", err.Error(), strings.TrimPrefix(err.Error(), errConnectionSettings.Error()+": ")}
	case k8serrors.IsUnauthorized(err):
		return probeFailed{http.StatusBadRequest, "token_refused", "The cluster refused the credentials: they are wrong, have expired or are for another cluster.", ""}
	case k8serrors.IsForbidden(err):
		return probeFailed{http.StatusBadRequest, "token_forbidden", "The cluster took the credentials, but they may not read the cluster's version.", ""}
	case certUntrusted(err):
		return probeFailed{http.StatusBadRequest, "cert_untrusted", "The cluster's certificate isn't trusted: paste its CA certificate, or turn on not checking the server's certificate.", ""}
	case errors.As(err, &apiStatus):
		detail := apiStatus.Status().Message
		return probeFailed{http.StatusBadGateway, "connect_failed", "The cluster answered with an error: " + detail, detail}
	}
	if why, ok := credentialsFailed(err); ok {
		return probeFailed{http.StatusBadGateway, ErrCodeCredentialsFailed, "The kubeconfig's credential plugin failed: " + why, why}
	}
	reason := err.Error()
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		reason = urlErr.Err.Error()
	}
	return probeFailed{http.StatusBadGateway, "unreachable", fmt.Sprintf("Nothing answered at %s: %s", server, reason), reason}
}

// certUntrusted reports whether err is a TLS certificate the client didn't
// trust: from an unknown authority, for another name, or invalid. Only an
// error without an answer is read for one.
func certUntrusted(err error) bool {
	var unknownAuthority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	var verification *tls.CertificateVerificationError
	return errors.As(err, &unknownAuthority) || errors.As(err, &hostname) || errors.As(err, &invalid) || errors.As(err, &verification) ||
		strings.Contains(err.Error(), "x509:")
}

// addToKubeconfig creates a new context in the kubeconfig file for a token-based
// connection. This follows the same pattern as `kubectl config set-credentials`
// + `kubectl config set-cluster` + `kubectl config set-context`.
func (ch *ConnectHandler) addToKubeconfig(contextName, server, token, namespace string, skipTLS bool, caCert string, checked k8s.Checked) (*k8s.KubeconfigImport, error) {
	added := api.NewConfig()

	// Create the cluster entry.
	clusterName := contextName + "-cluster"
	added.Clusters[clusterName] = &api.Cluster{
		Server:                server,
		InsecureSkipTLSVerify: skipTLS,
	}
	if caCert != "" {
		added.Clusters[clusterName].CertificateAuthorityData = []byte(caCert)
		added.Clusters[clusterName].InsecureSkipTLSVerify = false
	}

	// Create the user entry.
	userName := contextName + "-user"
	added.AuthInfos[userName] = &api.AuthInfo{
		Token: token,
	}

	// Create the context entry, marked as KubeGlass's for the user the
	// check found: adding the cluster again for them replaces the token.
	added.Contexts[contextName] = &api.Context{
		Cluster:   clusterName,
		AuthInfo:  userName,
		Namespace: namespace,
	}

	return k8s.ImportConnected(added, map[string]k8s.Checked{contextName: checked})
}

// keptNamespaces gives each replaced cluster the namespace its context
// kept (k8s.KubeconfigImport.Namespaces).
func keptNamespaces(clusters []ConnectedCluster, imported *k8s.KubeconfigImport) {
	for i := range clusters {
		if ns, ok := imported.Namespaces[clusters[i].Name]; ok {
			clusters[i].Namespace = namespaceOrDefault(ns)
		}
	}
}

// namespaceOrDefault is ns, or default for a context that names none.
func namespaceOrDefault(ns string) string {
	if ns == "" {
		return "default"
	}
	return ns
}

// knownUser is the user a probe found, or "" when the cluster didn't say
// who the credentials are (before Kubernetes 1.28, or no credentials).
func knownUser(user string) string {
	if user == "authenticated" || user == "anonymous" {
		return ""
	}
	return user
}

// mergeKubeconfig merges the given kubeconfig into the server's kubeconfig
// file. Only contexts in selectedSet are merged (or all if selectedSet is empty).
func (ch *ConnectHandler) mergeKubeconfig(newConfig *api.Config, selectedSet map[string]bool) (*k8s.KubeconfigImport, error) {
	added := api.NewConfig()

	for ctxName, ctxDef := range newConfig.Contexts {
		if len(selectedSet) > 0 && !selectedSet[ctxName] {
			continue
		}
		addContext(added, newConfig, ctxName, ctxDef)
	}

	return k8s.ImportKubeconfigs(added)
}

// resolveImport works out what each context of file stands for: the
// cluster and user of its name in file, or else in the kubeconfig, as a
// fragment of contexts names those already there. It returns the config to
// check the contexts with, and the contexts an import leaves out, with
// why: those that name a cluster or user neither has, and those that take
// one from file and the other from the kubeconfig. A kubeconfig user's
// credentials go only to the kubeconfig's clusters, so a pasted file can't
// have them sent to a server of its own (or have a quiet exec plugin such
// as aws run for it), nor point a kubeconfig cluster at a user of its own.
func (ch *ConnectHandler) resolveImport(file *api.Config) (*api.Config, map[string]ImportWarning) {
	current, err := k8s.LoadKubeconfig()
	if err != nil {
		ch.logger.Debug().Err(err).Msg("Kubeconfig not read to resolve an import")
		current = api.NewConfig()
	}
	probe := api.NewConfig()
	maps.Copy(probe.Clusters, current.Clusters)
	maps.Copy(probe.AuthInfos, current.AuthInfos)
	// A file's copy of the kubeconfig's entry leaves the kubeconfig's in
	// place, as the import keeps it: the check then tests what is saved,
	// extensions and all (a credential plugin with provideClusterInfo gets
	// the cluster's).
	keepCopies(probe.Clusters, file.Clusters, k8s.SameCluster)
	keepCopies(probe.AuthInfos, file.AuthInfos, k8s.SameUser)
	maps.Copy(probe.Contexts, file.Contexts)
	missing := map[string]ImportWarning{}
	for name, ctx := range file.Contexts {
		if _, ok := probe.Clusters[ctx.Cluster]; !ok {
			missing[name] = ImportWarning{
				Code: warnMissingCluster, Context: name, Name: ctx.Cluster,
				Message: fmt.Sprintf("context %q names cluster %q, which neither the file nor the kubeconfig has, so it wasn't imported", name, ctx.Cluster),
			}
		} else if _, ok := probe.AuthInfos[ctx.AuthInfo]; ctx.AuthInfo != "" && !ok {
			missing[name] = ImportWarning{
				Code: warnMissingUser, Context: name, Name: ctx.AuthInfo,
				Message: fmt.Sprintf("context %q names user %q, which neither the file nor the kubeconfig has, so it wasn't imported", name, ctx.AuthInfo),
			}
		} else if w, mixed := mixesEntries(file, current, name, ctx); mixed {
			missing[name] = w
		}
	}
	return probe, missing
}

// keepCopies copies file's entries into probe, apart from those that are
// a copy of probe's entry of their name.
func keepCopies[T any](probe, file map[string]T, same func(a, b T) bool) {
	for name, entry := range file {
		if cur, ok := probe[name]; ok && same(cur, entry) {
			continue
		}
		probe[name] = entry
	}
}

// ownEntry says whether file brings an entry of its own called name: one
// the kubeconfig (current) hasn't, or one other than the kubeconfig's of
// that name. A copy of the kubeconfig's entry, as in a fragment cut from
// it, is the kubeconfig's.
func ownEntry[T any](file, current map[string]T, name string, same func(a, b T) bool) bool {
	mine, ok := file[name]
	if !ok {
		return false
	}
	theirs, ok := current[name]
	return !ok || !same(theirs, mine)
}

// mixesEntries says whether context name of file takes its cluster from
// file and its user from the kubeconfig, or the other way round, and the
// warning that leaves it out. A context with no user takes nothing. A
// file's copy of the kubeconfig's entry is the kubeconfig's (ownEntry), so
// a fragment may repeat the cluster a kubeconfig user goes to, or the
// user a kubeconfig cluster gets; a file that repeats a cluster and brings
// a user of its own, as a kubeconfig downloaded again with a new token,
// takes both from the file.
func mixesEntries(file, current *api.Config, name string, ctx *api.Context) (ImportWarning, bool) {
	if ctx.AuthInfo == "" {
		return ImportWarning{}, false
	}
	_, hasCluster := file.Clusters[ctx.Cluster]
	_, hasUser := file.AuthInfos[ctx.AuthInfo]
	ownCluster := ownEntry(file.Clusters, current.Clusters, ctx.Cluster, k8s.SameCluster)
	ownUser := ownEntry(file.AuthInfos, current.AuthInfos, ctx.AuthInfo, k8s.SameUser)
	switch {
	case ownCluster && !hasUser:
		return ImportWarning{
			Code: warnKubeconfigUser, Context: name, Name: ctx.AuthInfo,
			Message: fmt.Sprintf("context %q pairs its file's cluster %q with user %q, which only the kubeconfig has, so it wasn't imported: a kubeconfig user's credentials go only to the kubeconfig's clusters", name, ctx.Cluster, ctx.AuthInfo),
		}, true
	case !hasCluster && ownUser:
		return ImportWarning{
			Code: warnKubeconfigCluster, Context: name, Name: ctx.Cluster,
			Message: fmt.Sprintf("context %q pairs cluster %q, which only the kubeconfig has, with its file's user %q, so it wasn't imported: a context takes its cluster and user both from its file or both from the kubeconfig", name, ctx.Cluster, ctx.AuthInfo),
		}, true
	}
	return ImportWarning{}, false
}

// addContext copies a context of from into to, with the cluster and user it
// names when from has them.
func addContext(to, from *api.Config, name string, ctx *api.Context) {
	if clusterDef, ok := from.Clusters[ctx.Cluster]; ok {
		to.Clusters[ctx.Cluster] = clusterDef
	}
	if authDef, ok := from.AuthInfos[ctx.AuthInfo]; ok {
		to.AuthInfos[ctx.AuthInfo] = authDef
	}
	to.Contexts[name] = ctx
}

// renameSaved gives each cluster the name its context is saved under.
// fileOf holds the imported file of each cluster; nil means all are of one.
func renameSaved(clusters []ConnectedCluster, imported *k8s.KubeconfigImport, fileOf []int) {
	for i := range clusters {
		c := &clusters[i]
		file := 0
		if fileOf != nil {
			file = fileOf[i]
		}
		saved := imported.SavedName(file, c.Name)
		if c.DisplayName == c.Name {
			c.DisplayName = saved
		}
		c.Name = saved
	}
}

// kubeconfigLabel is the name to show for an imported context: the one
// Headlamp gave it in the kubeconfig, or its own.
func kubeconfigLabel(name string, ctx *api.Context) string {
	if display := k8s.KubeconfigDisplayName(ctx); display != "" {
		return display
	}
	return name
}

// addCheck has the import check cc, the context ctxName of cfg, as opening
// it will connect (k8s.ProbeConfig), cc being clusters[at] of checkClusters;
// or says on cc why it isn't checked.
func (ch *ConnectHandler) addCheck(cc *ConnectedCluster, checks *[]clusterCheck, at int, cfg *api.Config, ctxName string, ctxDef *api.Context, server string) {
	restCfg, interactive, err := k8s.ProbeConfig(cfg, ctxName)
	switch {
	case err != nil:
		cc.setStatus("error", rowInvalidContext, err.Error())
		cc.StatusDetail = err.Error()
	case interactive:
		cc.setStatus("unknown", rowNotCheckedSignIn, notCheckedSignIn)
	default:
		ns := ctxDef.Namespace
		if ns == "" {
			ns = "default"
		}
		*checks = append(*checks, clusterCheck{at: at, config: restCfg, name: ctxName, server: server, namespace: ns})
	}
}

// deriveContextName generates a friendly context name from an API server URL.
// Example: "https://api.prod.example.com:6443" -> "prod-example-com"
func deriveContextName(server string) string {
	// Strip protocol and port.
	name := strings.TrimPrefix(server, "https://")
	name = strings.TrimPrefix(name, "http://")
	if idx := strings.LastIndex(name, ":"); idx > 0 {
		name = name[:idx]
	}
	// Strip common prefixes.
	name = strings.TrimPrefix(name, "api.")
	name = strings.TrimPrefix(name, "kubernetes.")
	// Replace dots and special chars with hyphens.
	name = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			return r
		}
		if r >= 'A' && r <= 'Z' {
			return r + 32 // lowercase
		}
		return '-'
	}, name)
	// Trim leading/trailing hyphens and collapse runs.
	for strings.Contains(name, "--") {
		name = strings.ReplaceAll(name, "--", "-")
	}
	name = strings.Trim(name, "-")
	if name == "" {
		name = "cluster"
	}
	// Truncate if too long.
	if len(name) > 63 {
		name = name[:63]
	}
	return name
}

// connectContextNameRegex is the form of a context name isValidContextName
// takes.
var connectContextNameRegex = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._@:/-]{0,252}[a-zA-Z0-9]$`)

// isValidContextName checks that a context name is safe to use in kubeconfig
// and URL paths.
func isValidContextName(name string) bool {
	if len(name) < 1 || len(name) > 254 {
		return false
	}
	if len(name) == 1 {
		return (name[0] >= 'a' && name[0] <= 'z') || (name[0] >= 'A' && name[0] <= 'Z') || (name[0] >= '0' && name[0] <= '9')
	}
	return connectContextNameRegex.MatchString(name)
}

// detectProviderFromVersion inspects the server version string to guess the
// Kubernetes distribution. This is a quick heuristic; full detection is done
// by the ProviderDetector.
func detectProviderFromVersion(gitVersion string) string {
	v := strings.ToLower(gitVersion)
	switch {
	case strings.Contains(v, "eks"):
		return "eks"
	case strings.Contains(v, "gke"):
		return "gke"
	case strings.Contains(v, "aks"):
		return "aks"
	case strings.Contains(v, "+rke2"):
		return "rancher"
	case strings.Contains(v, "+k3s"):
		return "k3s"
	case strings.Contains(v, "+k0s"):
		return "k0s"
	case strings.Contains(v, "+minikube"):
		return "minikube"
	default:
		return "kubernetes"
	}
}
