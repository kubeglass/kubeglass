// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

// Unified GitOps data model consumed by the API layer.

import (
	"context"
	"net/url"
	"strings"
	"time"
)

// Provider - the contract every GitOps backend must satisfy.

// ProviderKind identifies the GitOps controller type.
type ProviderKind string

const (
	// ProviderArgoCD represents Argo CD (argoproj.io).
	ProviderArgoCD ProviderKind = "argocd"

	// ProviderFlux represents Flux CD (fluxcd.io).
	ProviderFlux ProviderKind = "flux"
)

// Provider abstracts a GitOps controller installed on the cluster.
//
// Implementations are expected to use the Kubernetes dynamic client to query
// the controller's CRDs directly - no external server or port-forward is
// required. This makes the feature work automatically in any cluster that has
// the CRDs installed, whether or not the controller UI is exposed.
type Provider interface {
	// Kind returns the provider identifier (e.g. ProviderArgoCD).
	Kind() ProviderKind

	// InstanceID returns a cluster-unique identifier for this controller
	// installation. Format: "{kind}/{controller-namespace}"
	// (e.g. "argocd/argocd", "flux/flux-system", "argocd/team-platform").
	InstanceID() string

	// Name returns a human-friendly display name (e.g. "Argo CD").
	Name() string

	// Version returns the detected controller version, or "" if unknown.
	Version() string

	// Healthy returns true if the controller pods are running and responsive.
	Healthy(ctx context.Context) bool

	// ListApplications returns all GitOps-managed applications across all
	// namespaces, normalized into the common Application model. When it
	// could list some of its kinds and not others, it returns those it
	// listed with the error of the others.
	ListApplications(ctx context.Context) ([]Application, error)

	// The methods below act on one application, namespace/name of kind:
	// its RawKind, which tells a Flux Kustomization from a HelmRelease of
	// the same name. An empty kind is any of the provider's kinds; a
	// provider has no application of a kind it doesn't serve.

	// GetApplication returns a single application.
	GetApplication(ctx context.Context, namespace, name, kind string) (*Application, error)

	// ListSources returns all configured source repositories, and as
	// ListApplications those it listed with the error of the others.
	ListSources(ctx context.Context) ([]Source, error)

	// GetApplicationTree returns the live resource tree for an application.
	GetApplicationTree(ctx context.Context, namespace, name, kind string) ([]ResourceNode, error)

	// GetApplicationEvents returns recent events for an application.
	GetApplicationEvents(ctx context.Context, namespace, name, kind string) ([]AppEvent, error)

	// --- Write operations ---

	// SyncApplication triggers a sync operation on the application.
	// opts controls prune, force, dry-run, and revision override behavior.
	SyncApplication(ctx context.Context, namespace, name, kind string, opts SyncOptions) (*SyncResult, error)

	// RefreshApplication forces the controller to re-read the application's
	// source and recompute desired state. "hard" also invalidates the repo cache.
	RefreshApplication(ctx context.Context, namespace, name, kind string, hard bool) error

	// TerminateSync cancels an in-progress sync operation.
	TerminateSync(ctx context.Context, namespace, name, kind string) error

	// RollbackApplication syncs the application to an entry of its sync history.
	RollbackApplication(ctx context.Context, namespace, name, kind string, opts RollbackOptions) (*SyncResult, error)

	// GetSyncHistory returns the sync history for an application.
	GetSyncHistory(ctx context.Context, namespace, name, kind string) ([]SyncHistoryEntry, error)
}

// Normalized data model - shared across all providers.

// SyncStatus represents the synchronization state of an application.
type SyncStatus string

// Sync states reported by Argo CD and Flux.
const (
	SyncStatusSynced    SyncStatus = "Synced"
	SyncStatusOutOfSync SyncStatus = "OutOfSync"
	SyncStatusUnknown   SyncStatus = "Unknown"
)

// HealthStatus represents the health state of an application.
type HealthStatus string

// Health states reported by Argo CD and Flux.
const (
	HealthStatusHealthy    HealthStatus = "Healthy"
	HealthStatusDegraded   HealthStatus = "Degraded"
	HealthStatusProgessing HealthStatus = "Progressing"
	HealthStatusSuspended  HealthStatus = "Suspended"
	HealthStatusMissing    HealthStatus = "Missing"
	HealthStatusUnknown    HealthStatus = "Unknown"
)

// Application is the normalized representation of a GitOps-managed application.
// It captures the essential fields from both Argo CD Applications and Flux
// Kustomizations / HelmReleases plus multi-cluster / hierarchy metadata.
type Application struct {
	// Identity
	Name       string       `json:"name"`
	Namespace  string       `json:"namespace"`
	Provider   ProviderKind `json:"provider"`
	InstanceID string       `json:"instanceId"` // provider instance that manages this app

	// Source. For an Argo CD application with several sources
	// (spec.sources) these are its first source's, and Sources lists them all.
	RepoURL    string `json:"repoURL"`
	Path       string `json:"path,omitempty"`
	TargetRef  string `json:"targetRef"` // branch, tag, or semver
	Chart      string `json:"chart,omitempty"`
	SourceType string `json:"sourceType"`        // "git", "helm", "oci"
	RepoOrg    string `json:"repoOrg,omitempty"` // parsed org/owner from repoURL
	// Sources are a multi-source Argo CD application's sources, in order;
	// empty for an application with one.
	Sources []AppSource `json:"sources,omitempty"`

	// Destination / multi-cluster
	DestServer    string `json:"destServer,omitempty"`
	DestCluster   string `json:"destCluster,omitempty"` // friendly cluster name (ArgoCD spec.destination.name)
	DestNamespace string `json:"destNamespace"`

	// Hierarchy - app-of-apps / ApplicationSet
	ManagedBy  string `json:"managedBy,omitempty"`  // parent app ("namespace/name") for app-of-apps
	ChildCount int    `json:"childCount,omitempty"` // number of child apps this app manages

	// Status
	SyncStatus   SyncStatus   `json:"syncStatus"`
	HealthStatus HealthStatus `json:"healthStatus"`
	Message      string       `json:"message,omitempty"`

	// Sync details
	LastSyncedAt   *time.Time `json:"lastSyncedAt,omitempty"`
	LastSyncCommit string     `json:"lastSyncCommit,omitempty"`
	Revision       string     `json:"revision,omitempty"`
	// AutoSync is true when Argo CD syncs the application by itself
	// (spec.syncPolicy.automated), which rules out a rollback.
	AutoSync bool `json:"autoSync,omitempty"`
	// OperationPhase is the phase of Argo CD's current or last operation:
	// Running, Terminating, Succeeded, Failed or Error.
	OperationPhase string `json:"operationPhase,omitempty"`

	// Metadata
	Project     string            `json:"project,omitempty"` // Argo CD AppProject
	Labels      map[string]string `json:"labels,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
	CreatedAt   time.Time         `json:"createdAt"`

	// Resource summary
	ResourceCount  int `json:"resourceCount"`
	SyncedCount    int `json:"syncedCount"`
	OutOfSyncCount int `json:"outOfSyncCount"`

	// Conditions / recent errors
	Conditions []AppCondition `json:"conditions,omitempty"`

	// Raw kind for provider-specific UI hints
	RawKind string `json:"rawKind"` // e.g. "Application", "Kustomization", "HelmRelease"
}

// AppSource is one source of a multi-source Argo CD application.
type AppSource struct {
	RepoURL    string `json:"repoURL"`
	Path       string `json:"path,omitempty"`
	Chart      string `json:"chart,omitempty"`
	TargetRef  string `json:"targetRef,omitempty"`
	SourceType string `json:"sourceType"`
	// Ref names a source others take files from ($ref/values.yaml).
	Ref string `json:"ref,omitempty"`
	// Revision is the one Argo CD last synced it to (status.sync.revisions).
	Revision string `json:"revision,omitempty"`
}

// AppCondition represents a condition on a GitOps application.
type AppCondition struct {
	Type    string    `json:"type"`
	Status  string    `json:"status"`
	Reason  string    `json:"reason,omitempty"`
	Message string    `json:"message,omitempty"`
	LastAt  time.Time `json:"lastAt"`
}

// Source represents a configured source repository.
type Source struct {
	Name       string       `json:"name"`
	Namespace  string       `json:"namespace"`
	Provider   ProviderKind `json:"provider"`
	InstanceID string       `json:"instanceId,omitempty"` // owning provider instance
	Kind       string       `json:"kind"`                 // "GitRepository", "HelmRepository", "OCIRepository"
	URL        string       `json:"url"`
	Ref        string       `json:"ref,omitempty"`
	RepoOrg    string       `json:"repoOrg,omitempty"` // parsed org/owner from URL
	Ready      bool         `json:"ready"`
	Message    string       `json:"message,omitempty"`
	LastFetch  *time.Time   `json:"lastFetch,omitempty"`
}

// ResourceNode represents a single resource in an application's live tree.
type ResourceNode struct {
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Version   string `json:"version"`
	Status    string `json:"status"`
	Health    string `json:"health,omitempty"`
	Message   string `json:"message,omitempty"`
	ParentRef string `json:"parentRef,omitempty"` // "group/kind/namespace/name"
	CreatedAt string `json:"createdAt,omitempty"`
}

// AppEvent represents a discrete event in an application's history.
type AppEvent struct {
	Type      string    `json:"type"` // "sync", "health", "error", "info"
	Reason    string    `json:"reason"`
	Message   string    `json:"message"`
	Timestamp time.Time `json:"timestamp"`
	Component string    `json:"component,omitempty"`
}

// ProviderInfo summarizes a detected GitOps provider for the discovery endpoint.
type ProviderInfo struct {
	Kind       ProviderKind `json:"kind"`
	InstanceID string       `json:"instanceId"` // unique per installation
	Name       string       `json:"name"`
	Version    string       `json:"version,omitempty"`
	Healthy    bool         `json:"healthy"`
	Namespace  string       `json:"namespace,omitempty"` // controller namespace
	AppCount   int          `json:"appCount"`
}

// ResourceOwnerRef maps a cluster resource back to its owning GitOps application.
// Used to build a reverse index so any resource detail page can show GitOps
// management status inline without a separate lookup.
type ResourceOwnerRef struct {
	// Resource identity (the managed resource)
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`

	// Owning GitOps application
	AppName      string       `json:"appName"`
	AppNamespace string       `json:"appNamespace"`
	AppKind      string       `json:"appKind,omitempty"` // the application's RawKind
	Provider     ProviderKind `json:"provider"`
	InstanceID   string       `json:"instanceId,omitempty"` // which provider instance manages this

	// Current status of the owning app
	SyncStatus   SyncStatus   `json:"syncStatus"`
	HealthStatus HealthStatus `json:"healthStatus"`

	// Additional context
	LastSyncedAt   string `json:"lastSyncedAt,omitempty"`
	LastSyncCommit string `json:"lastSyncCommit,omitempty"`
}

// ManagedCluster represents a destination cluster discovered from GitOps
// application specs (ArgoCD spec.destination) or cluster secrets.
type ManagedCluster struct {
	Name       string       `json:"name"`             // friendly name (ArgoCD destination.name or derived)
	Server     string       `json:"server,omitempty"` // API server URL
	Provider   ProviderKind `json:"provider"`         // which provider kind targets this cluster
	InstanceID string       `json:"instanceId"`       // which provider instance targets this cluster
	AppCount   int          `json:"appCount"`         // number of apps targeting this cluster
	Healthy    int          `json:"healthy"`          // healthy apps
	Degraded   int          `json:"degraded"`         // degraded apps
	OutOfSync  int          `json:"outOfSync"`        // out-of-sync apps
	IsLocal    bool         `json:"isLocal"`          // true if this is the local cluster
}

// TopologyNode represents a node in the management hierarchy graph.
// This powers the topology visualization showing how controllers and apps
// relate to each other (hub-spoke, app-of-apps, cascading).
type TopologyNode struct {
	ID         string       `json:"id"`                   // unique node ID
	Kind       string       `json:"kind"`                 // "controller" | "app" | "cluster"
	Label      string       `json:"label"`                // display label
	Provider   ProviderKind `json:"provider,omitempty"`   // argocd / flux
	InstanceID string       `json:"instanceId,omitempty"` // for controller/app nodes
	Namespace  string       `json:"namespace,omitempty"`
	ParentID   string       `json:"parentId,omitempty"` // the parent node in the hierarchy
	Health     string       `json:"health,omitempty"`   // Healthy / Degraded / …
	AppCount   int          `json:"appCount,omitempty"` // for cluster/controller nodes
}

// --- Write operation types ---

// SyncOptions controls the behavior of a sync operation.
type SyncOptions struct {
	Prune    bool   `json:"prune"`              // delete resources not in Git
	Force    bool   `json:"force"`              // force apply (recreate resources)
	DryRun   bool   `json:"dryRun"`             // dry-run only, don't apply
	Revision string `json:"revision,omitempty"` // specific commit/tag to sync to (empty = HEAD)
	Strategy string `json:"strategy,omitempty"` // "apply" (default) or "hook"
	// Resources limits the sync to specific resources rather than the full app.
	Resources []SyncResource `json:"resources,omitempty"`
	// InitiatedBy names who asked for the sync, for Argo CD's record of
	// the operation. The API sets it from the request, never the body.
	InitiatedBy string `json:"-"`
}

// RollbackOptions says which history entry a rollback goes back to and how.
type RollbackOptions struct {
	// ID is the history entry's id.
	ID int64
	// Prune deletes what the entry's revision doesn't have. Off unless
	// asked, as with argocd app rollback.
	Prune bool
	// InitiatedBy names who asked for the rollback.
	InitiatedBy string
}

// InstanceError is the error an installation's list failed with: the API
// server refused it (a 403 when the user may not list the kind) or didn't
// answer. Partial means it listed its other kinds, as a Flux installation
// that may list Kustomizations and not HelmReleases does.
type InstanceError struct {
	InstanceID string
	Provider   ProviderKind
	Err        error
	Partial    bool
}

func (e InstanceError) Error() string { return e.InstanceID + ": " + e.Err.Error() }

func (e InstanceError) Unwrap() error { return e.Err }

// PartialError is a list that failed for some of an installation's kinds
// and listed the others, even if they have no objects.
type PartialError struct{ Err error }

func (e *PartialError) Error() string { return e.Err.Error() }

func (e *PartialError) Unwrap() error { return e.Err }

// RefusedError is an action the controller's own rules, or the state the
// application is in, rule out: a rollback while Argo CD syncs the
// application itself, stopping a Flux reconcile. Reason says why and what
// to do instead.
type RefusedError struct {
	Reason string
}

func (e *RefusedError) Error() string { return e.Reason }

// SyncResource identifies a single resource for selective sync.
type SyncResource struct {
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"`
}

// SyncResult reports the outcome of a sync or rollback operation.
type SyncResult struct {
	Status    string               `json:"status"`              // "Syncing", "Succeeded", "Failed"
	Message   string               `json:"message,omitempty"`   // human-readable summary
	Revision  string               `json:"revision,omitempty"`  // the revision that was synced
	Resources []SyncResourceResult `json:"resources,omitempty"` // per-resource results
}

// SyncResourceResult is the sync outcome for a single resource.
type SyncResourceResult struct {
	Group     string `json:"group"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Status    string `json:"status"`  // "Synced", "SyncFailed", "Pruned", etc.
	Message   string `json:"message"` // reason or error text
}

// SyncHistoryEntry records a single past sync operation.
type SyncHistoryEntry struct {
	Revision string `json:"revision"`
	// Revisions are a multi-source application's, one per source; Revision
	// is empty then.
	Revisions   []string  `json:"revisions,omitempty"`
	DeployedAt  time.Time `json:"deployedAt"`
	ID          int64     `json:"id"`
	Source      string    `json:"source,omitempty"` // repoURL or chart
	Message     string    `json:"message,omitempty"`
	InitiatedBy string    `json:"initiatedBy,omitempty"` // "automated" or user identity
}

// ParseRepoOrg extracts the organization or owner from a Git repository URL.
// Supports GitHub, GitLab, Bitbucket-style URLs.
//
//	"https://github.com/myorg/myrepo.git" -> "myorg"
//	"git@github.com:myorg/myrepo.git"     -> "myorg"
//	"oci://ghcr.io/myorg/charts"          -> "myorg"
func ParseRepoOrg(repoURL string) string {
	if repoURL == "" {
		return ""
	}

	// Handle SSH-style URLs: git@host:org/repo.git
	if strings.Contains(repoURL, "@") && strings.Contains(repoURL, ":") && !strings.Contains(repoURL, "://") {
		parts := strings.SplitN(repoURL, ":", 2)
		if len(parts) == 2 {
			pathParts := strings.SplitN(parts[1], "/", 3)
			if len(pathParts) >= 1 {
				return pathParts[0]
			}
		}
		return ""
	}

	// Handle standard URLs
	u, err := url.Parse(repoURL)
	if err != nil {
		return ""
	}
	path := strings.Trim(u.Path, "/")
	path = strings.TrimSuffix(path, ".git")
	parts := strings.SplitN(path, "/", 3)
	if len(parts) >= 1 {
		return parts[0]
	}
	return ""
}

// ClusterNameFromServer derives a short cluster name from an API server URL.
//
//	"https://kubernetes.default.svc" -> "in-cluster"
//	"https://api.prod.example.com"   -> "prod.example.com"
func ClusterNameFromServer(server string) string {
	if server == "" || server == "https://kubernetes.default.svc" || server == "https://kubernetes.default.svc.cluster.local" {
		return "in-cluster"
	}
	u, err := url.Parse(server)
	if err != nil {
		return server
	}
	host := u.Hostname()
	// Strip common prefixes
	host = strings.TrimPrefix(host, "api.")
	host = strings.TrimPrefix(host, "k8s.")
	return host
}
