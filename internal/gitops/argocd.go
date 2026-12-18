// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

//
// Queries the Argo CD CRDs (argoproj.io/v1alpha1) using the Kubernetes dynamic
// client. No direct connection to the Argo CD API server is needed - everything
// is read from the CRD status fields stored in etcd.
//
// Thread safety: All methods are safe for concurrent use.

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/dlclark/regexp2"
	"github.com/gobwas/glob"
	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
)

var patchTypeMergePatch = types.MergePatchType

var (
	argoAppGVR = schema.GroupVersionResource{
		Group:    "argoproj.io",
		Version:  "v1alpha1",
		Resource: "applications",
	}

	argoAppProjectGVR = schema.GroupVersionResource{
		Group:    "argoproj.io",
		Version:  "v1alpha1",
		Resource: "appprojects",
	}
)

// ArgoCDProvider

// ArgoCDProvider implements Provider for Argo CD clusters.
type ArgoCDProvider struct {
	dynamicClient dynamic.Interface
	clientset     kubernetes.Interface
	version       string
	namespace     string // namespace where argocd is installed (e.g. "argocd")
	instanceID    string // unique instance ID: "argocd/{namespace}"
	// appNamespaces are the other namespaces it manages Applications in
	// (application.namespaces), read when there are several installations.
	appNamespaces []appNamespacePattern
	logger        zerolog.Logger
}

// NewArgoCDProvider sets up Argo CD integration for the given namespace.
// The namespace parameter is the namespace where Argo CD is installed
// (typically "argocd"). If empty, applications are queried across all namespaces.
func NewArgoCDProvider(dc dynamic.Interface, cs kubernetes.Interface, namespace string) *ArgoCDProvider {
	ns := namespace
	if ns == "" {
		ns = "argocd"
	}
	return &ArgoCDProvider{
		dynamicClient: dc,
		clientset:     cs,
		namespace:     namespace,
		instanceID:    string(ProviderArgoCD) + "/" + ns,
		logger:        log.With().Str("component", "gitops-argocd").Str("instance", string(ProviderArgoCD)+"/"+ns).Logger(),
	}
}

// Kind implements [Provider].
func (p *ArgoCDProvider) Kind() ProviderKind { return ProviderArgoCD }

// InstanceID implements [Provider].
func (p *ArgoCDProvider) InstanceID() string { return p.instanceID }

// Name implements [Provider].
func (p *ArgoCDProvider) Name() string { return "Argo CD" }

// Version implements [Provider].
func (p *ArgoCDProvider) Version() string { return p.version }

// Healthy checks if the argocd-server deployment is available.
func (p *ArgoCDProvider) Healthy(ctx context.Context) bool {
	ns := p.controllerNamespace()
	// Check for argocd-server or argocd-application-controller deployment.
	for _, name := range []string{"argocd-server", "argocd-application-controller"} {
		dep, err := p.clientset.AppsV1().Deployments(ns).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			continue
		}
		if dep.Status.AvailableReplicas > 0 {
			return true
		}
	}
	return false
}

// ListApplications queries all Argo CD Application CRs across namespaces.
// There are none where the cluster serves argoproj.io for Argo Rollouts or
// Workflows only.
func (p *ArgoCDProvider) ListApplications(ctx context.Context) ([]Application, error) {
	list, err := p.dynamicClient.Resource(argoAppGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list argocd applications: %w", err)
	}

	apps := make([]Application, 0, len(list.Items))
	for i := range list.Items {
		app := p.parseArgoApp(&list.Items[i])
		apps = append(apps, app)
	}

	return apps, nil
}

// argoAppKind is the one kind of application Argo CD has.
const argoAppKind = "Application"

// notArgoKind refuses an application of a kind other than Argo CD's, such
// as a Flux Kustomization of the same name.
func notArgoKind(namespace, name, kind string) error {
	if kind == "" || kind == argoAppKind {
		return nil
	}
	return fmt.Errorf("argo cd has no %s %s/%s, only Applications", kind, namespace, name)
}

// GetApplication returns a single Argo CD Application by namespace/name.
func (p *ArgoCDProvider) GetApplication(ctx context.Context, namespace, name, kind string) (*Application, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get argocd application %s/%s: %w", namespace, name, err)
	}

	app := p.parseArgoApp(obj)
	return &app, nil
}

// ListSources returns Argo CD AppProjects as source configurations.
// Argo CD doesn't have dedicated "source" CRDs like Flux - the source is
// embedded in each Application spec. We return AppProjects as a proxy.
func (p *ArgoCDProvider) ListSources(ctx context.Context) ([]Source, error) {
	list, err := p.dynamicClient.Resource(argoAppProjectGVR).Namespace("").List(ctx, metav1.ListOptions{})
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("list argocd appprojects: %w", err)
	}

	sources := make([]Source, 0, len(list.Items))
	for i := range list.Items {
		proj := &list.Items[i]
		// Extract source repos from the project spec.
		sourceRepos := nestedStringSlice(proj.Object, "spec", "sourceRepos")
		for _, repo := range sourceRepos {
			sources = append(sources, Source{
				Name:       proj.GetName(),
				Namespace:  proj.GetNamespace(),
				Provider:   ProviderArgoCD,
				InstanceID: p.instanceID,
				Kind:       "AppProject",
				URL:        repo,
				RepoOrg:    ParseRepoOrg(repo),
				Ready:      true,
			})
		}
	}

	return sources, nil
}

// GetApplicationTree reports the managed resources for an Argo CD Application
// by reading the .status.resources array from the Application CR.
func (p *ArgoCDProvider) GetApplicationTree(ctx context.Context, namespace, name, kind string) ([]ResourceNode, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get argocd application %s/%s for tree: %w", namespace, name, err)
	}

	resources, _, _ := unstructured.NestedSlice(obj.Object, "status", "resources")
	nodes := make([]ResourceNode, 0, len(resources))

	for _, r := range resources {
		rm, ok := r.(map[string]any)
		if !ok {
			continue
		}
		node := ResourceNode{
			Group:     stringFromMap(rm, "group"),
			Kind:      stringFromMap(rm, "kind"),
			Namespace: stringFromMap(rm, "namespace"),
			Name:      stringFromMap(rm, "name"),
			Version:   stringFromMap(rm, "version"),
			Status:    stringFromMap(rm, "status"),
			Health:    nestedString(rm, "health", "status"),
			Message:   nestedString(rm, "health", "message"),
		}
		nodes = append(nodes, node)
	}

	return nodes, nil
}

// GetApplicationEvents returns Kubernetes events associated with an Argo CD Application.
func (p *ArgoCDProvider) GetApplicationEvents(ctx context.Context, namespace, name, kind string) ([]AppEvent, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	// Query events for the Application resource itself.
	events, err := p.clientset.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{
		FieldSelector: fields.Set{"involvedObject.name": name, "involvedObject.kind": argoAppKind}.AsSelector().String(),
	})
	if err != nil {
		return nil, fmt.Errorf("list events for argocd app %s/%s: %w", namespace, name, err)
	}

	result := make([]AppEvent, 0, len(events.Items))
	for _, ev := range events.Items {
		ts := ev.LastTimestamp.Time
		if ts.IsZero() {
			ts = ev.EventTime.Time
		}
		result = append(result, AppEvent{
			Type:      strings.ToLower(ev.Type),
			Reason:    ev.Reason,
			Message:   ev.Message,
			Timestamp: ts,
			Component: ev.Source.Component,
		})
	}

	return result, nil
}

// managesAppsIn reports whether the installation manages Applications in
// namespace besides its own: application.namespaces names it, as a name,
// a glob or a regular expression between slashes, as Argo CD reads them.
func (p *ArgoCDProvider) managesAppsIn(namespace string) bool {
	return slices.ContainsFunc(p.appNamespaces, func(pattern appNamespacePattern) bool { return pattern.matches(namespace) })
}

// appNamespacePattern is an entry of application.namespaces, compiled as
// Argo CD matches it (IsNamespaceEnabled in its util/security): between
// slashes, a regular expression in regexp2's syntax, found anywhere in the
// name; else, or when that doesn't match, a gobwas glob. A pattern that
// doesn't compile matches nothing. instanceID, pattern and logger say
// where to log a match that timed out.
type appNamespacePattern struct {
	instanceID, pattern string
	logger              zerolog.Logger
	re                  *regexp2.Regexp
	glob                glob.Glob
}

// matchRegexp runs p's regular expression on namespace; tests replace it.
var matchRegexp = func(p appNamespacePattern, namespace string) (bool, error) { return p.re.MatchString(namespace) }

// appNamespaceMatchTimeout bounds the match of a regular expression, which
// regexp2 may backtrack for a long time on. regexp2 notices it up to a
// tick of its clock (100 ms) late.
const appNamespaceMatchTimeout = 100 * time.Millisecond

// unparsedAppNamespaces and slowAppNamespaces hold the patterns logged as
// ones that don't compile and as ones whose match timed out, so that each
// is logged once.
var unparsedAppNamespaces, slowAppNamespaces sync.Map

// compileAppNamespace compiles pattern, an entry of the application.namespaces
// of the Argo CD installation instanceID, and logs it once with logger when
// it doesn't compile in the form it is written in.
func compileAppNamespace(logger zerolog.Logger, instanceID, pattern string) appNamespacePattern {
	out := appNamespacePattern{instanceID: instanceID, pattern: pattern, logger: logger}
	var err error
	if len(pattern) >= 2 && strings.HasPrefix(pattern, "/") && strings.HasSuffix(pattern, "/") {
		if out.re, err = regexp2.Compile(pattern[1:len(pattern)-1], regexp2.None); err == nil {
			out.re.MatchTimeout = appNamespaceMatchTimeout
		}
		out.glob, _ = glob.Compile(pattern)
	} else {
		out.glob, err = glob.Compile(pattern)
	}
	if _, logged := unparsedAppNamespaces.LoadOrStore(instanceID+"\x00"+pattern, true); err != nil && !logged {
		logger.Warn().Err(err).Str("instanceId", instanceID).Str("pattern", pattern).
			Msg("An application.namespaces pattern of Argo CD doesn't compile; it matches no namespace")
	}
	return out
}

// matches reports whether namespace matches p. A regular expression whose
// match times out doesn't match, and is logged once, as Argo CD logs a
// match that fails.
func (p appNamespacePattern) matches(namespace string) bool {
	if p.re != nil {
		switch ok, err := matchRegexp(p, namespace); {
		case err != nil:
			if _, logged := slowAppNamespaces.LoadOrStore(p.instanceID+"\x00"+p.pattern, true); !logged {
				p.logger.Warn().Err(err).Str("instanceId", p.instanceID).Str("pattern", p.pattern).Str("namespace", namespace).
					Msg("An application.namespaces pattern of Argo CD took too long to match a namespace; it is taken not to match")
			}
		case ok:
			return true
		}
	}
	return p.glob != nil && p.glob.Match(namespace)
}

// controllerNamespace returns the namespace where Argo CD is installed.
func (p *ArgoCDProvider) controllerNamespace() string {
	if p.namespace != "" {
		return p.namespace
	}
	return "argocd"
}

// --- Write operations ---

// SyncApplication triggers a sync on an ArgoCD Application by setting the
// spec.operation.sync field on the Application CR. The ArgoCD application
// controller picks this up and drives the sync to completion. Like Argo
// CD's own server it refuses while another operation runs, whose request
// the patch would otherwise merge into.
func (p *ArgoCDProvider) SyncApplication(ctx context.Context, namespace, name, kind string, opts SyncOptions) (*SyncResult, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get argocd application %s/%s for sync: %w", namespace, name, err)
	}
	if err := refuseWhileOperationRuns(obj, "sync"); err != nil {
		return nil, err
	}

	// Build the operation patch.
	syncOp := map[string]any{
		"prune": opts.Prune,
	}
	if opts.Revision != "" {
		syncOp["revision"] = opts.Revision
	}
	if opts.DryRun {
		syncOp["dryRun"] = true
	}

	syncOptions := []any{}
	if opts.Force {
		syncOptions = append(syncOptions, "Replace=true")
	}
	if opts.Strategy == "hook" {
		syncOptions = append(syncOptions, "ApplyStrategy=hook")
	}
	if len(syncOptions) > 0 {
		syncOp["syncOptions"] = syncOptions
	}

	// Selective resource sync.
	if len(opts.Resources) > 0 {
		resources := make([]any, 0, len(opts.Resources))
		for _, r := range opts.Resources {
			resources = append(resources, map[string]any{
				"group":     r.Group,
				"kind":      r.Kind,
				"name":      r.Name,
				"namespace": r.Namespace,
			})
		}
		syncOp["resources"] = resources
	}

	operation := map[string]any{
		"initiatedBy": map[string]any{
			"username":  initiator(opts.InitiatedBy),
			"automated": false,
		},
		"sync": syncOp,
	}

	// The resource version makes the patch fail if an operation started
	// since the application was read.
	patchData := map[string]any{
		"operation": operation,
	}
	if rv := obj.GetResourceVersion(); rv != "" {
		patchData["metadata"] = map[string]any{"resourceVersion": rv}
	}

	patchBytes, err := marshalMergePatch(patchData)
	if err != nil {
		return nil, fmt.Errorf("marshal sync patch for %s/%s: %w", namespace, name, err)
	}

	_, err = p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Patch(
		ctx, name, patchTypeMergePatch, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		return nil, fmt.Errorf("sync argocd application %s/%s: %w", namespace, name, err)
	}

	p.logger.Info().
		Str("namespace", namespace).
		Str("name", name).
		Bool("prune", opts.Prune).
		Bool("force", opts.Force).
		Bool("dryRun", opts.DryRun).
		Str("revision", opts.Revision).
		Msg("triggered ArgoCD sync")

	return &SyncResult{
		Status:   "Syncing",
		Message:  "Sync operation initiated",
		Revision: opts.Revision,
	}, nil
}

// RefreshApplication annotates the Application CR to force ArgoCD to
// re-read from the Git source. hard=true also clears the manifest cache.
func (p *ArgoCDProvider) RefreshApplication(ctx context.Context, namespace, name, kind string, hard bool) error {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return err
	}
	refreshType := "normal"
	if hard {
		refreshType = "hard"
	}

	patchData := map[string]any{
		"metadata": map[string]any{
			"annotations": map[string]any{
				"argocd.argoproj.io/refresh": refreshType,
			},
		},
	}

	patchBytes, err := marshalMergePatch(patchData)
	if err != nil {
		return fmt.Errorf("marshal refresh patch for %s/%s: %w", namespace, name, err)
	}

	_, err = p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Patch(
		ctx, name, patchTypeMergePatch, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		return fmt.Errorf("refresh argocd application %s/%s: %w", namespace, name, err)
	}

	p.logger.Info().
		Str("namespace", namespace).
		Str("name", name).
		Str("refreshType", refreshType).
		Msg("triggered ArgoCD refresh")

	return nil
}

// initiator is who an operation is recorded as initiated by: the user
// that asked, or KubeGlass itself.
func initiator(user string) string {
	if user == "" {
		return "kubeglass"
	}
	return user
}

// TerminateSync stops the running sync as Argo CD's own terminate does
// (argocd app terminate-op): it sets the operation's phase to Terminating,
// and the application controller stops the sync and marks it failed.
// Clearing spec.operation would not stop it, since the controller follows
// status.operationState.
func (p *ArgoCDProvider) TerminateSync(ctx context.Context, namespace, name, kind string) error {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return fmt.Errorf("get argocd application %s/%s: %w", namespace, name, err)
	}

	switch phase := nestedString(obj.Object, "status", "operationState", "phase"); phase {
	case "Running":
	case "Terminating":
		// Already stopping.
		return nil
	default:
		return &RefusedError{Reason: fmt.Sprintf("No sync is running on %s, so there is nothing to stop.", name)}
	}

	// The resource version makes the patch fail, rather than mark a
	// finished operation, if the sync ended since it was read. The
	// Application CRD has no status subresource, so the patch reaches status.
	patch := map[string]any{
		"status": map[string]any{"operationState": map[string]any{"phase": "Terminating"}},
	}
	if rv := obj.GetResourceVersion(); rv != "" {
		patch["metadata"] = map[string]any{"resourceVersion": rv}
	}
	patchBytes, err := marshalMergePatch(patch)
	if err != nil {
		return fmt.Errorf("marshal terminate patch for %s/%s: %w", namespace, name, err)
	}

	_, err = p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Patch(
		ctx, name, patchTypeMergePatch, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		return fmt.Errorf("terminate sync for argocd application %s/%s: %w", namespace, name, err)
	}

	p.logger.Info().Str("namespace", namespace).Str("name", name).Msg("terminating ArgoCD sync")
	return nil
}

// RollbackApplication syncs the application to an entry of its history as
// Argo CD's own rollback does (argocd app rollback): with the entry's
// source or sources and revision or revisions, the application's sync
// options and the apply strategy, and pruning only when asked. Like Argo
// CD it refuses while auto-sync is on, which would sync the application
// straight back, and while another operation runs.
func (p *ArgoCDProvider) RollbackApplication(ctx context.Context, namespace, name, kind string, opts RollbackOptions) (*SyncResult, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get argocd application %s/%s for rollback: %w", namespace, name, err)
	}
	if obj.GetDeletionTimestamp() != nil {
		return nil, &RefusedError{Reason: fmt.Sprintf("%s is being deleted.", name)}
	}
	if argoAutoSync(obj.Object) {
		return nil, &RefusedError{Reason: fmt.Sprintf(
			"Auto-sync is on for %s, so Argo CD would sync it straight back to %s. Turn off auto-sync (spec.syncPolicy.automated) and roll back again.",
			name, argoTargetRevision(obj.Object))}
	}
	if err := refuseWhileOperationRuns(obj, "roll back"); err != nil {
		return nil, err
	}

	var entry map[string]any
	history, _, _ := unstructured.NestedSlice(obj.Object, "status", "history")
	for _, item := range history {
		h, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if id, found, _ := unstructured.NestedInt64(h, "id"); found && id == opts.ID {
			entry = h
			break
		}
	}
	if entry == nil {
		return nil, &RefusedError{Reason: fmt.Sprintf("%s has no deploy %d in its history. Argo CD keeps the last few; reload the history and pick another.", name, opts.ID)}
	}

	syncOp := map[string]any{
		"syncStrategy": map[string]any{"apply": map[string]any{}},
	}
	if opts.Prune {
		syncOp["prune"] = true
	}
	revision := stringFromMap(entry, "revision")
	if revision != "" {
		syncOp["revision"] = revision
	}
	if revs, ok := entry["revisions"].([]any); ok && len(revs) > 0 {
		syncOp["revisions"] = revs
	}
	if src := mapFromPath(entry, "source"); len(src) > 0 {
		syncOp["source"] = src
	}
	if srcs, ok := entry["sources"].([]any); ok && len(srcs) > 0 {
		syncOp["sources"] = srcs
	}
	if syncOp["source"] == nil && syncOp["sources"] == nil {
		return nil, &RefusedError{Reason: fmt.Sprintf("Deploy %d of %s doesn't record its source (Argo CD 0.11 or older did that). Sync to its revision instead.", opts.ID, name)}
	}
	if syncOptions, found, _ := unstructured.NestedSlice(obj.Object, "spec", "syncPolicy", "syncOptions"); found && len(syncOptions) > 0 {
		syncOp["syncOptions"] = syncOptions
	}

	// The resource version makes the patch fail if an operation started
	// since the application was read.
	patch := map[string]any{
		"operation": map[string]any{
			"initiatedBy": map[string]any{"username": initiator(opts.InitiatedBy)},
			"sync":        syncOp,
		},
	}
	if rv := obj.GetResourceVersion(); rv != "" {
		patch["metadata"] = map[string]any{"resourceVersion": rv}
	}
	patchBytes, err := marshalMergePatch(patch)
	if err != nil {
		return nil, fmt.Errorf("marshal rollback patch for %s/%s: %w", namespace, name, err)
	}
	if _, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Patch(
		ctx, name, patchTypeMergePatch, patchBytes, metav1.PatchOptions{},
	); err != nil {
		return nil, fmt.Errorf("roll back argocd application %s/%s: %w", namespace, name, err)
	}

	p.logger.Info().
		Str("namespace", namespace).
		Str("name", name).
		Int64("historyID", opts.ID).
		Str("targetRevision", revision).
		Bool("prune", opts.Prune).
		Msg("rolling back ArgoCD application")

	return &SyncResult{
		Status:   "Syncing",
		Message:  "Rollback started",
		Revision: revision,
	}, nil
}

// refuseWhileOperationRuns refuses a new operation while the application
// has one (spec operation set until the controller finishes it), as Argo
// CD's server does ("another operation is already in progress"). then is
// what to do once it has finished: "sync" or "roll back".
func refuseWhileOperationRuns(obj *unstructured.Unstructured, then string) error {
	if op, ok := obj.Object["operation"]; ok && op != nil {
		return &RefusedError{Reason: fmt.Sprintf("Another operation is running on %s. Wait for it to finish, or stop it, and %s again.", obj.GetName(), then)}
	}
	return nil
}

// argoAutoSync reports whether Argo CD syncs the application by itself:
// spec.syncPolicy.automated is set and not turned off with enabled: false.
func argoAutoSync(obj map[string]any) bool {
	automated, found, _ := unstructured.NestedMap(obj, "spec", "syncPolicy", "automated")
	if !found || automated == nil {
		return false
	}
	enabled, ok := automated["enabled"].(bool)
	return !ok || enabled
}

// argoTargetRevision is what the application tracks: its source's (or
// first source's) targetRevision, HEAD when that is empty.
func argoTargetRevision(obj map[string]any) string {
	rev := nestedString(obj, "spec", "source", "targetRevision")
	if sources, _, _ := unstructured.NestedSlice(obj, "spec", "sources"); len(sources) > 0 {
		first, _ := sources[0].(map[string]any)
		rev = stringFromMap(first, "targetRevision")
	}
	if rev == "" {
		return "HEAD"
	}
	return rev
}

// GetSyncHistory returns the sync history from the Application CR's status.history.
func (p *ArgoCDProvider) GetSyncHistory(ctx context.Context, namespace, name, kind string) ([]SyncHistoryEntry, error) {
	if err := notArgoKind(namespace, name, kind); err != nil {
		return nil, err
	}
	obj, err := p.dynamicClient.Resource(argoAppGVR).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("get argocd application %s/%s for history: %w", namespace, name, err)
	}

	historySlice, _, _ := unstructured.NestedSlice(obj.Object, "status", "history")
	entries := make([]SyncHistoryEntry, 0, len(historySlice))

	for _, item := range historySlice {
		h, ok := item.(map[string]any)
		if !ok {
			continue
		}

		entry := SyncHistoryEntry{
			Revision:  stringFromMap(h, "revision"),
			Revisions: nestedStringSlice(h, "revisions"),
			Source:    nestedString(h, "source", "repoURL"),
		}
		if entry.Source == "" {
			if sources, _, _ := unstructured.NestedSlice(h, "sources"); len(sources) > 0 {
				if first, ok := sources[0].(map[string]any); ok {
					entry.Source = stringFromMap(first, "repoURL")
				}
			}
		}

		// The dynamic client decodes JSON integers as int64.
		if id, found, _ := unstructured.NestedInt64(h, "id"); found {
			entry.ID = id
		}

		if ts := stringFromMap(h, "deployedAt"); ts != "" {
			if t, parseErr := time.Parse(time.RFC3339, ts); parseErr == nil {
				entry.DeployedAt = t
			}
		}

		if initiatedBy := mapFromPath(h, "initiatedBy"); initiatedBy != nil {
			if automated, ok := initiatedBy["automated"].(bool); ok && automated {
				entry.InitiatedBy = "automated"
			} else {
				entry.InitiatedBy = stringFromMap(initiatedBy, "username")
			}
		}

		entries = append(entries, entry)
	}

	return entries, nil
}

// parseArgoApp converts an unstructured Argo CD Application into a normalized Application.
func (p *ArgoCDProvider) parseArgoApp(obj *unstructured.Unstructured) Application {
	spec := mapFromPath(obj.Object, "spec")
	status := mapFromPath(obj.Object, "status")
	source := mapFromPath(spec, "source")
	// A multi-source application has spec.sources, which Argo CD uses
	// over spec.source; where one value is wanted, its first source's.
	multi, _, _ := unstructured.NestedSlice(obj.Object, "spec", "sources")
	if len(multi) > 0 {
		source, _ = multi[0].(map[string]any)
	}
	dest := mapFromPath(spec, "destination")
	syncStatus := mapFromPath(status, "sync")
	healthStatus := mapFromPath(status, "health")
	operationState := mapFromPath(status, "operationState")

	repoURL := stringFromMap(source, "repoURL")
	destServer := stringFromMap(dest, "server")
	destName := stringFromMap(dest, "name")

	// Derive cluster name: prefer explicit name, fall back to deriving from server URL.
	destCluster := destName
	if destCluster == "" && destServer != "" {
		destCluster = ClusterNameFromServer(destServer)
	}

	app := Application{
		Name:       obj.GetName(),
		Namespace:  obj.GetNamespace(),
		Provider:   ProviderArgoCD,
		InstanceID: p.instanceID,
		RawKind:    "Application",

		// Source
		RepoURL:    repoURL,
		Path:       stringFromMap(source, "path"),
		TargetRef:  stringFromMap(source, "targetRevision"),
		Chart:      stringFromMap(source, "chart"),
		SourceType: detectSourceType(source),
		RepoOrg:    ParseRepoOrg(repoURL),

		// Destination
		DestServer:    destServer,
		DestCluster:   destCluster,
		DestNamespace: stringFromMap(dest, "namespace"),

		// Status
		SyncStatus:   parseSyncStatus(stringFromMap(syncStatus, "status")),
		HealthStatus: parseHealthStatus(stringFromMap(healthStatus, "status")),
		Message:      stringFromMap(healthStatus, "message"),

		// Revision
		Revision:       stringFromMap(syncStatus, "revision"),
		LastSyncCommit: stringFromMap(syncStatus, "revision"),

		AutoSync:       argoAutoSync(obj.Object),
		OperationPhase: stringFromMap(operationState, "phase"),

		// Metadata
		Project:     stringFromMap(spec, "project"),
		Labels:      obj.GetLabels(),
		Annotations: obj.GetAnnotations(),
		CreatedAt:   obj.GetCreationTimestamp().Time,
	}

	// A multi-source application's sources, each with the revision Argo
	// CD synced it to; its revision, where one is wanted, is the first's.
	if len(multi) > 0 {
		revisions := nestedStringSlice(syncStatus, "revisions")
		for i, item := range multi {
			sm, ok := item.(map[string]any)
			if !ok {
				continue
			}
			src := AppSource{
				RepoURL:    stringFromMap(sm, "repoURL"),
				Path:       stringFromMap(sm, "path"),
				Chart:      stringFromMap(sm, "chart"),
				TargetRef:  stringFromMap(sm, "targetRevision"),
				SourceType: detectSourceType(sm),
				Ref:        stringFromMap(sm, "ref"),
			}
			if i < len(revisions) {
				src.Revision = revisions[i]
			}
			app.Sources = append(app.Sources, src)
		}
		if app.Revision == "" && len(revisions) > 0 {
			app.Revision, app.LastSyncCommit = revisions[0], revisions[0]
		}
	}

	// Last synced timestamp from operation state.
	if finAt := stringFromMap(operationState, "finishedAt"); finAt != "" {
		if t, err := time.Parse(time.RFC3339, finAt); err == nil {
			app.LastSyncedAt = &t
		}
	}

	// Resource summary from status.
	resources, _, _ := unstructured.NestedSlice(obj.Object, "status", "resources")
	app.ResourceCount = len(resources)
	for _, r := range resources {
		rm, ok := r.(map[string]any)
		if !ok {
			continue
		}
		st := stringFromMap(rm, "status")
		switch st {
		case "Synced":
			app.SyncedCount++
		case "OutOfSync":
			app.OutOfSyncCount++
		}
		// Detect app-of-apps: if a managed resource is itself an ArgoCD Application,
		// this app is a parent in the hierarchy.
		if stringFromMap(rm, "group") == "argoproj.io" && stringFromMap(rm, "kind") == "Application" {
			app.ChildCount++
		}
	}

	// Check if this application is owned by an ApplicationSet (generator pattern).
	if ownerRefs := obj.GetOwnerReferences(); len(ownerRefs) > 0 {
		for _, ref := range ownerRefs {
			if ref.Kind == "ApplicationSet" {
				app.ManagedBy = obj.GetNamespace() + "/" + ref.Name
				break
			}
		}
	}

	// Also check annotation hint for app-of-apps parentage.
	if annos := obj.GetAnnotations(); annos != nil {
		if parent := annos["argocd.argoproj.io/managed-by"]; parent != "" {
			if app.ManagedBy == "" {
				app.ManagedBy = parent
			}
		}
	}

	// Conditions.
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, c := range conditions {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		cond := AppCondition{
			Type:    stringFromMap(cm, "type"),
			Status:  stringFromMap(cm, "status"),
			Reason:  stringFromMap(cm, "reason"),
			Message: stringFromMap(cm, "message"),
		}
		if ts := stringFromMap(cm, "lastTransitionTime"); ts != "" {
			if t, err := time.Parse(time.RFC3339, ts); err == nil {
				cond.LastAt = t
			}
		}
		app.Conditions = append(app.Conditions, cond)
	}

	return app
}

// Unstructured field helpers.

func mapFromPath(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	v, ok := m[key]
	if !ok {
		return nil
	}
	sub, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	return sub
}

func stringFromMap(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, ok := m[key]
	if !ok {
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return s
}

func nestedString(m map[string]any, keys ...string) string {
	current := m
	for i, k := range keys {
		if i == len(keys)-1 {
			return stringFromMap(current, k)
		}
		current = mapFromPath(current, k)
		if current == nil {
			return ""
		}
	}
	return ""
}

func nestedStringSlice(obj map[string]any, fields ...string) []string {
	val, found, err := unstructured.NestedStringSlice(obj, fields...)
	if err != nil || !found {
		return nil
	}
	return val
}

func parseSyncStatus(s string) SyncStatus {
	switch s {
	case "Synced":
		return SyncStatusSynced
	case "OutOfSync":
		return SyncStatusOutOfSync
	default:
		return SyncStatusUnknown
	}
}

func parseHealthStatus(s string) HealthStatus {
	switch s {
	case "Healthy":
		return HealthStatusHealthy
	case "Degraded":
		return HealthStatusDegraded
	case "Progressing":
		return HealthStatusProgessing
	case "Suspended":
		return HealthStatusSuspended
	case "Missing":
		return HealthStatusMissing
	default:
		return HealthStatusUnknown
	}
}

func detectSourceType(source map[string]any) string {
	if stringFromMap(source, "chart") != "" {
		return "helm"
	}
	repoURL := stringFromMap(source, "repoURL")
	if strings.HasPrefix(repoURL, "oci://") {
		return "oci"
	}
	return "git"
}

// --- Patch / serialization helpers ---

func marshalMergePatch(data map[string]any) ([]byte, error) {
	return json.Marshal(data)
}
