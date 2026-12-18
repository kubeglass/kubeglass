// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

//
// Flux's model differs from Argo CD: sources and applications are separate
// custom resources. We query both and merge them into the normalized
// Application model.
//
// Thread safety: All methods are safe for concurrent use.

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
)

var (
	fluxKustomizationGVR = schema.GroupVersionResource{
		Group:    "kustomize.toolkit.fluxcd.io",
		Version:  "v1",
		Resource: "kustomizations",
	}

	fluxHelmReleaseGVR = schema.GroupVersionResource{
		Group:    "helm.toolkit.fluxcd.io",
		Version:  "v2",
		Resource: "helmreleases",
	}

	fluxHelmReleaseV2Beta1GVR = schema.GroupVersionResource{
		Group:    "helm.toolkit.fluxcd.io",
		Version:  "v2beta1",
		Resource: "helmreleases",
	}

	fluxGitRepoGVR = schema.GroupVersionResource{
		Group:    "source.toolkit.fluxcd.io",
		Version:  "v1",
		Resource: "gitrepositories",
	}

	fluxHelmRepoGVR = schema.GroupVersionResource{
		Group:    "source.toolkit.fluxcd.io",
		Version:  "v1",
		Resource: "helmrepositories",
	}

	fluxOCIRepoGVR = schema.GroupVersionResource{
		Group:    "source.toolkit.fluxcd.io",
		Version:  "v1",
		Resource: "ocirepositories",
	}

	// Flux serves HelmRepository at v1 since 2.3 and OCIRepository since
	// 2.6; 2.8 removed v1beta2. Older ones are read at v1beta2.
	fluxHelmRepoV1Beta2GVR = schema.GroupVersionResource{
		Group:    "source.toolkit.fluxcd.io",
		Version:  "v1beta2",
		Resource: "helmrepositories",
	}

	fluxOCIRepoV1Beta2GVR = schema.GroupVersionResource{
		Group:    "source.toolkit.fluxcd.io",
		Version:  "v1beta2",
		Resource: "ocirepositories",
	}
)

// FluxProvider

// FluxProvider implements Provider for Flux CD clusters.
type FluxProvider struct {
	dynamicClient dynamic.Interface
	clientset     kubernetes.Interface
	version       string
	namespace     string // namespace where flux controllers are installed
	instanceID    string // unique instance ID: "flux/{namespace}"
	logger        zerolog.Logger
}

// NewFluxProvider sets up Flux CD integration.
// The namespace parameter is the namespace where the Flux controllers run
// (typically "flux-system"). If empty, resources are queried across all namespaces.
func NewFluxProvider(dc dynamic.Interface, cs kubernetes.Interface, namespace string) *FluxProvider {
	ns := namespace
	if ns == "" {
		ns = "flux-system"
	}
	return &FluxProvider{
		dynamicClient: dc,
		clientset:     cs,
		namespace:     namespace,
		instanceID:    string(ProviderFlux) + "/" + ns,
		logger:        log.With().Str("component", "gitops-flux").Str("instance", string(ProviderFlux)+"/"+ns).Logger(),
	}
}

// Kind implements [Provider].
func (p *FluxProvider) Kind() ProviderKind { return ProviderFlux }

// InstanceID implements [Provider].
func (p *FluxProvider) InstanceID() string { return p.instanceID }

// Name implements [Provider].
func (p *FluxProvider) Name() string { return "Flux CD" }

// Version implements [Provider].
func (p *FluxProvider) Version() string { return p.version }

// Healthy checks if the Flux source-controller and kustomize-controller are running.
func (p *FluxProvider) Healthy(ctx context.Context) bool {
	ns := p.controllerNamespace()
	for _, name := range []string{"source-controller", "kustomize-controller", "helm-controller"} {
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

// ListApplications returns all Flux Kustomizations and HelmReleases as
// normalized Applications. A kind the cluster doesn't serve (Flux without
// helm-controller) is none; one the API server refused or didn't list is
// in the error, beside the other's.
func (p *FluxProvider) ListApplications(ctx context.Context) ([]Application, error) {
	var apps []Application
	var errs []error
	listed := false

	ksList, err := p.listServed(ctx, fluxKustomizationGVR)
	switch {
	case err == nil:
		listed = true
		for i := range ksList.Items {
			apps = append(apps, p.parseFluxKustomization(&ksList.Items[i]))
		}
	case !apierrors.IsNotFound(err):
		errs = append(errs, fmt.Errorf("list flux kustomizations: %w", err))
	}

	// HelmReleases at v2, or v2beta1 on a Flux before 2.3.
	hrList, err := p.listServed(ctx, fluxHelmReleaseGVR, fluxHelmReleaseV2Beta1GVR)
	switch {
	case err == nil:
		listed = true
		for i := range hrList.Items {
			apps = append(apps, p.parseFluxHelmRelease(&hrList.Items[i]))
		}
	case !apierrors.IsNotFound(err):
		errs = append(errs, fmt.Errorf("list flux helmreleases: %w", err))
	}

	return apps, listError(errs, listed)
}

// GetApplication returns a single Flux Kustomization or HelmRelease by
// namespace/name: of kind, or else the Kustomization if there is one.
func (p *FluxProvider) GetApplication(ctx context.Context, namespace, name, kind string) (*Application, error) {
	obj, gvr, err := p.getApp(ctx, namespace, name, kind)
	if err != nil {
		return nil, err
	}
	var app Application
	if gvr.Resource == fluxKustomizationGVR.Resource {
		app = p.parseFluxKustomization(obj)
	} else {
		app = p.parseFluxHelmRelease(obj)
	}
	return &app, nil
}

// ListSources returns all Flux source CRDs (GitRepository, HelmRepository,
// OCIRepository), with the error of a kind it couldn't list, as
// ListApplications does.
func (p *FluxProvider) ListSources(ctx context.Context) ([]Source, error) {
	var sources []Source
	var errs []error
	listed := false
	for _, kind := range []struct {
		name string
		gvrs []schema.GroupVersionResource
	}{
		{"GitRepository", []schema.GroupVersionResource{fluxGitRepoGVR}},
		{"HelmRepository", []schema.GroupVersionResource{fluxHelmRepoGVR, fluxHelmRepoV1Beta2GVR}},
		{"OCIRepository", []schema.GroupVersionResource{fluxOCIRepoGVR, fluxOCIRepoV1Beta2GVR}},
	} {
		list, err := p.listServed(ctx, kind.gvrs...)
		switch {
		case apierrors.IsNotFound(err):
			p.logger.Debug().Err(err).Str("kind", kind.name).Msg("Flux source kind not served - skipping")
			continue
		case err != nil:
			errs = append(errs, fmt.Errorf("list flux %ss: %w", strings.ToLower(kind.name), err))
			continue
		}
		listed = true
		for i := range list.Items {
			sources = append(sources, p.parseFluxSource(&list.Items[i], kind.name))
		}
	}
	return sources, listError(errs, listed)
}

// listError joins the errors of the kinds whose list failed, as a
// PartialError when another kind was listed.
func listError(errs []error, listed bool) error {
	err := errors.Join(errs...)
	if err != nil && listed {
		return &PartialError{Err: err}
	}
	return err
}

// listServed lists the objects of the first of gvrs, versions of one kind
// newest first, that the API server serves: it answers 404 for a version it
// doesn't.
func (p *FluxProvider) listServed(ctx context.Context, gvrs ...schema.GroupVersionResource) (*unstructured.UnstructuredList, error) {
	var err error
	for _, gvr := range gvrs {
		var list *unstructured.UnstructuredList
		list, err = p.dynamicClient.Resource(gvr).Namespace("").List(ctx, metav1.ListOptions{})
		if !apierrors.IsNotFound(err) {
			return list, err
		}
	}
	return nil, err
}

// GetApplicationTree reports the inventory of managed resources from a Flux
// Kustomization's .status.inventory.entries.
func (p *FluxProvider) GetApplicationTree(ctx context.Context, namespace, name, kind string) ([]ResourceNode, error) {
	obj, _, err := p.getApp(ctx, namespace, name, kind)
	if err != nil {
		return nil, fmt.Errorf("get flux app %s/%s for tree: %w", namespace, name, err)
	}

	entries, _, _ := unstructured.NestedSlice(obj.Object, "status", "inventory", "entries")
	nodes := make([]ResourceNode, 0, len(entries))

	for _, e := range entries {
		em, ok := e.(map[string]any)
		if !ok {
			continue
		}
		// Flux inventory entries have an "id" field: "<namespace>_<name>_<group>_<kind>"
		id := stringFromMap(em, "id")
		version := stringFromMap(em, "v")

		parts := strings.SplitN(id, "_", 4)
		if len(parts) < 4 {
			continue
		}
		node := ResourceNode{
			Namespace: parts[0],
			Name:      parts[1],
			Group:     parts[2],
			Kind:      parts[3],
			Version:   version,
			Status:    "Current",
		}
		nodes = append(nodes, node)
	}

	return nodes, nil
}

// GetApplicationEvents returns the Kubernetes events about a Flux
// Kustomization or HelmRelease, and not those about the objects it
// applies, which often share its name.
func (p *FluxProvider) GetApplicationEvents(ctx context.Context, namespace, name, kind string) ([]AppEvent, error) {
	switch kind {
	case "Kustomization", "HelmRelease":
	case "":
		_, gvr, err := p.getApp(ctx, namespace, name, "")
		if err != nil {
			return nil, err
		}
		kind = fluxKind(gvr)
	default:
		return nil, fmt.Errorf("flux has no %s %s/%s", kind, namespace, name)
	}
	events, err := p.clientset.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{
		FieldSelector: fields.Set{"involvedObject.name": name, "involvedObject.kind": kind}.AsSelector().String(),
	})
	if err != nil {
		return nil, fmt.Errorf("list events for flux app %s/%s: %w", namespace, name, err)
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

func (p *FluxProvider) controllerNamespace() string {
	if p.namespace != "" {
		return p.namespace
	}
	return "flux-system"
}

// parseFluxKustomization converts a Flux Kustomization into a normalized Application.
func (p *FluxProvider) parseFluxKustomization(obj *unstructured.Unstructured) Application {
	spec := mapFromPath(obj.Object, "spec")
	status := mapFromPath(obj.Object, "status")
	sourceRef := mapFromPath(spec, "sourceRef")

	app := Application{
		Name:       obj.GetName(),
		Namespace:  obj.GetNamespace(),
		Provider:   ProviderFlux,
		InstanceID: p.instanceID,
		RawKind:    "Kustomization",

		// Source - resolved from sourceRef
		Path:       stringFromMap(spec, "path"),
		TargetRef:  stringFromMap(sourceRef, "name"),
		SourceType: "git",

		// Destination
		DestNamespace: stringFromMap(spec, "targetNamespace"),

		// Status
		SyncStatus:   p.fluxReadyToSync(status),
		HealthStatus: p.fluxConditionHealth(status),
		Message:      p.fluxReadyMessage(status),

		// Metadata
		Labels:      obj.GetLabels(),
		Annotations: obj.GetAnnotations(),
		CreatedAt:   obj.GetCreationTimestamp().Time,
	}

	// Mark as cross-cluster if kubeConfig ref is set.
	if kubeConfig := mapFromPath(spec, "kubeConfig"); kubeConfig != nil {
		secretRef := mapFromPath(kubeConfig, "secretRef")
		if secretName := stringFromMap(secretRef, "name"); secretName != "" {
			app.DestCluster = secretName // use the secret name as a cluster identifier
		}
	}

	// Last applied revision
	if rev := stringFromMap(status, "lastAppliedRevision"); rev != "" {
		app.Revision = rev
		app.LastSyncCommit = extractCommitFromRevision(rev)
		app.LastSyncedAt = fluxLastSyncedAt(status)
	}

	// A revision Flux tried and didn't apply; one it is applying now isn't
	// out of sync yet.
	if attempted := stringFromMap(status, "lastAttemptedRevision"); attempted != "" && attempted != stringFromMap(status, "lastAppliedRevision") && !fluxReconciling(status) {
		app.SyncStatus = SyncStatusOutOfSync
	}

	// Suspended
	if suspended, ok := spec["suspend"]; ok {
		if b, ok := suspended.(bool); ok && b {
			app.HealthStatus = HealthStatusSuspended
		}
	}

	// Resource inventory count
	entries, _, _ := unstructured.NestedSlice(obj.Object, "status", "inventory", "entries")
	app.ResourceCount = len(entries)

	// Conditions
	app.Conditions = p.parseFluxConditions(status)

	return app
}

// parseFluxHelmRelease converts a Flux HelmRelease into a normalized Application.
func (p *FluxProvider) parseFluxHelmRelease(obj *unstructured.Unstructured) Application {
	spec := mapFromPath(obj.Object, "spec")
	status := mapFromPath(obj.Object, "status")
	chartSpec := mapFromPath(spec, "chart")
	chartTemplate := mapFromPath(chartSpec, "spec")
	sourceRef := mapFromPath(chartTemplate, "sourceRef")

	app := Application{
		Name:       obj.GetName(),
		Namespace:  obj.GetNamespace(),
		Provider:   ProviderFlux,
		InstanceID: p.instanceID,
		RawKind:    "HelmRelease",

		// Source
		Chart:      stringFromMap(chartTemplate, "chart"),
		TargetRef:  stringFromMap(chartTemplate, "version"),
		SourceType: "helm",

		// Source ref name
		RepoURL: stringFromMap(sourceRef, "name"),

		// Destination
		DestNamespace: stringFromMap(spec, "targetNamespace"),

		// Status
		SyncStatus:   p.fluxReadyToSync(status),
		HealthStatus: p.fluxConditionHealth(status),
		Message:      p.fluxReadyMessage(status),

		// Metadata
		Labels:      obj.GetLabels(),
		Annotations: obj.GetAnnotations(),
		CreatedAt:   obj.GetCreationTimestamp().Time,
	}

	// Mark as cross-cluster if kubeConfig ref is set.
	if kubeConfig := mapFromPath(spec, "kubeConfig"); kubeConfig != nil {
		secretRef := mapFromPath(kubeConfig, "secretRef")
		if secretName := stringFromMap(secretRef, "name"); secretName != "" {
			app.DestCluster = secretName
		}
	}

	// The revision applied: v2beta1 says it in lastAppliedRevision, v2
	// keeps the releases in status.history. lastAttemptedRevision is only
	// what was tried, for a release that was never applied.
	switch applied := fluxAppliedRelease(status); {
	case stringFromMap(status, "lastAppliedRevision") != "":
		app.Revision = stringFromMap(status, "lastAppliedRevision")
	case applied != nil:
		app.Revision = stringFromMap(applied, "chartVersion")
	default:
		app.Revision = stringFromMap(status, "lastAttemptedRevision")
	}
	app.LastSyncedAt = fluxLastSyncedAt(status)

	// Suspended
	if suspended, ok := spec["suspend"]; ok {
		if b, ok := suspended.(bool); ok && b {
			app.HealthStatus = HealthStatusSuspended
		}
	}

	// Conditions
	app.Conditions = p.parseFluxConditions(status)

	return app
}

// parseFluxSource converts a Flux source CR into a normalized Source.
func (p *FluxProvider) parseFluxSource(obj *unstructured.Unstructured, kind string) Source {
	spec := mapFromPath(obj.Object, "spec")
	status := mapFromPath(obj.Object, "status")

	src := Source{
		Name:       obj.GetName(),
		Namespace:  obj.GetNamespace(),
		Provider:   ProviderFlux,
		InstanceID: p.instanceID,
		Kind:       kind,
		URL:        stringFromMap(spec, "url"),
	}
	src.RepoOrg = ParseRepoOrg(src.URL)

	// Branch ref
	if ref := mapFromPath(spec, "ref"); ref != nil {
		src.Ref = stringFromMap(ref, "branch")
		if src.Ref == "" {
			src.Ref = stringFromMap(ref, "tag")
		}
		if src.Ref == "" {
			src.Ref = stringFromMap(ref, "semver")
		}
	}

	// Ready condition
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, c := range conditions {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if stringFromMap(cm, "type") == "Ready" {
			src.Ready = stringFromMap(cm, "status") == "True"
			src.Message = stringFromMap(cm, "message")
			break
		}
	}

	// Last fetch timestamp from artifact
	artifact := mapFromPath(status, "artifact")
	if ts := stringFromMap(artifact, "lastUpdateTime"); ts != "" {
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			src.LastFetch = &t
		}
	}

	return src
}

// fluxCondition returns the status and reason of the condition of type
// typ, and whether there is one.
func fluxCondition(status map[string]any, typ string) (state, reason string, ok bool) {
	conditions, _, _ := unstructured.NestedSlice(status, "conditions")
	for _, c := range conditions {
		cm, isMap := c.(map[string]any)
		if isMap && stringFromMap(cm, "type") == typ {
			return stringFromMap(cm, "status"), stringFromMap(cm, "reason"), true
		}
	}
	return "", "", false
}

// fluxReconciling reports whether Flux is reconciling the object now. Its
// controllers mark Reconciling True, and Ready Unknown with reason
// Progressing, for the whole of a reconcile (a HelmRelease's install or
// upgrade waits for its resources up to its timeout). A Ready False with
// another reason is a failed attempt, also one Flux will retry.
func fluxReconciling(status map[string]any) bool {
	ready, reason, _ := fluxCondition(status, "Ready")
	if ready == "False" {
		return reason == "Progressing"
	}
	if reconciling, _, _ := fluxCondition(status, "Reconciling"); reconciling == "True" {
		return true
	}
	return ready == "Unknown" && (reason == "Progressing" || reason == "ProgressingWithRetry")
}

// fluxReadyToSync maps the Flux "Ready" condition to our SyncStatus. While
// Flux reconciles the object it is Unknown, as Ready is: what it applies
// isn't out of sync before it has been applied.
func (p *FluxProvider) fluxReadyToSync(status map[string]any) SyncStatus {
	if fluxReconciling(status) {
		return SyncStatusUnknown
	}
	switch ready, _, _ := fluxCondition(status, "Ready"); ready {
	case "True":
		return SyncStatusSynced
	case "False":
		return SyncStatusOutOfSync
	}
	return SyncStatusUnknown
}

// fluxConditionHealth maps Flux conditions to a HealthStatus: Progressing
// while Flux reconciles the object. The callers set Suspended over it.
func (p *FluxProvider) fluxConditionHealth(status map[string]any) HealthStatus {
	if fluxReconciling(status) {
		return HealthStatusProgessing
	}
	switch ready, reason, _ := fluxCondition(status, "Ready"); ready {
	case "True":
		return HealthStatusHealthy
	case "False":
		if reason == "ArtifactFailed" {
			return HealthStatusProgessing
		}
		return HealthStatusDegraded
	}
	return HealthStatusUnknown
}

// fluxReadyMessage extracts the message from the Ready condition.
func (p *FluxProvider) fluxReadyMessage(status map[string]any) string {
	conditions, _, _ := unstructured.NestedSlice(status, "conditions")
	for _, c := range conditions {
		cm, ok := c.(map[string]any)
		if !ok {
			continue
		}
		if stringFromMap(cm, "type") == "Ready" {
			return stringFromMap(cm, "message")
		}
	}
	return ""
}

// parseFluxConditions converts Flux conditions to our AppCondition model.
func (p *FluxProvider) parseFluxConditions(status map[string]any) []AppCondition {
	conditions, _, _ := unstructured.NestedSlice(status, "conditions")
	result := make([]AppCondition, 0, len(conditions))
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
		result = append(result, cond)
	}
	return result
}

// fluxAppliedRelease returns the most recent release in a HelmRelease's
// status.history (helm-controller v2) that Helm applied: status deployed,
// or superseded by a later one. The history lists releases newest first,
// back to the last one that succeeded, so failed ones can come first. It
// returns nil when there is none.
func fluxAppliedRelease(status map[string]any) map[string]any {
	var latest map[string]any
	var latestVersion int64 = -1
	history, _, _ := unstructured.NestedSlice(status, "history")
	for _, item := range history {
		snapshot, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if st := stringFromMap(snapshot, "status"); st != "deployed" && st != "superseded" {
			continue
		}
		if version, _, _ := unstructured.NestedInt64(snapshot, "version"); version > latestVersion {
			latest, latestVersion = snapshot, version
		}
	}
	return latest
}

// fluxLastSyncedAt returns when Flux last applied the object, from its
// status: for a HelmRelease its latest applied release (lastDeployed),
// otherwise when its Ready condition last changed while True. The
// controllers rewrite that condition's message ("Applied revision:
// main@sha1:...") with each revision they apply, so its time moves with
// each new one. It is nil when the object isn't Ready and has no applied
// release.
func fluxLastSyncedAt(status map[string]any) *time.Time {
	if release := fluxAppliedRelease(status); release != nil {
		if t, err := time.Parse(time.RFC3339, stringFromMap(release, "lastDeployed")); err == nil {
			return &t
		}
	}

	conditions, _, _ := unstructured.NestedSlice(status, "conditions")
	for _, c := range conditions {
		cm, ok := c.(map[string]any)
		if !ok || stringFromMap(cm, "type") != "Ready" {
			continue
		}
		if stringFromMap(cm, "status") != "True" {
			return nil
		}
		if t, err := time.Parse(time.RFC3339, stringFromMap(cm, "lastTransitionTime")); err == nil {
			return &t
		}
		return nil
	}
	return nil
}

// fluxReleaseHistory returns a HelmRelease's releases from status.history
// (helm-controller v2) as history entries, oldest first as Argo CD's are:
// the chart version, when it was deployed, Helm's release number as the id
// and the release's status (deployed, superseded, failed) as the message.
func fluxReleaseHistory(status map[string]any) []SyncHistoryEntry {
	history, _, _ := unstructured.NestedSlice(status, "history")
	entries := make([]SyncHistoryEntry, 0, len(history))
	for _, item := range history {
		snapshot, ok := item.(map[string]any)
		if !ok {
			continue
		}
		entry := SyncHistoryEntry{
			Revision: stringFromMap(snapshot, "chartVersion"),
			Source:   stringFromMap(snapshot, "chartName"),
			Message:  stringFromMap(snapshot, "status"),
		}
		entry.ID, _, _ = unstructured.NestedInt64(snapshot, "version")
		if t, err := time.Parse(time.RFC3339, stringFromMap(snapshot, "lastDeployed")); err == nil {
			entry.DeployedAt = t
		}
		entries = append(entries, entry)
	}
	slices.SortFunc(entries, func(a, b SyncHistoryEntry) int { return cmp.Compare(a.ID, b.ID) })
	return entries
}

// extractCommitFromRevision extracts the commit SHA from a Flux revision string.
// Flux revisions are formatted as "branch@sha1:abc123" or just "abc123".
func extractCommitFromRevision(rev string) string {
	if idx := strings.LastIndex(rev, ":"); idx != -1 && idx < len(rev)-1 {
		return rev[idx+1:]
	}
	if len(rev) >= 7 && len(rev) <= 40 {
		return rev
	}
	return ""
}

// --- Write operations ---

// SyncApplication asks Flux to reconcile the object now, as flux reconcile
// does: it sets reconcile.fluxcd.io/requestedAt. Force, for a HelmRelease,
// also sets reconcile.fluxcd.io/forceAt to the same value, which makes
// helm-controller install or upgrade even when nothing changed (flux
// reconcile helmrelease --force). A Kustomization has no one-off force:
// spec.force is a setting, so force is refused for one. A suspended object
// is refused too, as flux reconcile refuses it: Flux's controllers leave
// it alone until it is resumed.
func (p *FluxProvider) SyncApplication(ctx context.Context, namespace, name, kind string, opts SyncOptions) (*SyncResult, error) {
	obj, gvr, err := p.getApp(ctx, namespace, name, kind)
	if err != nil {
		return nil, err
	}

	token := time.Now().UTC().Format(time.RFC3339Nano)
	annotations := map[string]any{"reconcile.fluxcd.io/requestedAt": token}
	if opts.Force {
		if gvr.Resource != fluxHelmReleaseGVR.Resource {
			return nil, &RefusedError{Reason: fmt.Sprintf(
				"Flux has no one-off force for a Kustomization. To have it recreate the objects it can't patch, set spec.force: true on %s.", name)}
		}
		annotations["reconcile.fluxcd.io/forceAt"] = token
	}
	if suspended, _, _ := unstructured.NestedBool(obj.Object, "spec", "suspend"); suspended {
		return nil, &RefusedError{Reason: fmt.Sprintf(
			"%s is suspended, so Flux won't reconcile it. Resume it first: flux resume %s %s -n %s",
			name, fluxCLIKind(gvr), name, namespace)}
	}

	patchBytes, err := marshalMergePatch(map[string]any{
		"metadata": map[string]any{"annotations": annotations},
	})
	if err != nil {
		return nil, fmt.Errorf("marshal reconcile patch for %s/%s: %w", namespace, name, err)
	}

	_, err = p.dynamicClient.Resource(gvr).Namespace(namespace).Patch(
		ctx, name, patchTypeMergePatch, patchBytes, metav1.PatchOptions{},
	)
	if err != nil {
		return nil, fmt.Errorf("reconcile flux resource %s/%s: %w", namespace, name, err)
	}

	p.logger.Info().
		Str("namespace", namespace).
		Str("name", name).
		Bool("force", opts.Force).
		Msg("triggered Flux reconciliation")

	return &SyncResult{
		Status:  "Syncing",
		Message: "Reconciliation requested",
	}, nil
}

// RefreshApplication forces Flux to re-read the source. For Flux this is the
// same as reconciling the source object, and is refused as a sync is.
func (p *FluxProvider) RefreshApplication(ctx context.Context, namespace, name, kind string, hard bool) error {
	// Trigger reconciliation which fetches the latest source.
	_, err := p.SyncApplication(ctx, namespace, name, kind, SyncOptions{})
	return err
}

// TerminateSync refuses: Flux has no way to stop a reconcile that has
// started. Suspending the object (spec.suspend) only keeps it from
// starting the next one.
func (p *FluxProvider) TerminateSync(ctx context.Context, namespace, name, kind string) error {
	_, gvr, err := p.getApp(ctx, namespace, name, kind)
	if err != nil {
		return err
	}
	return &RefusedError{Reason: fmt.Sprintf(
		"Flux can't stop a reconcile that has started. To keep it from reconciling %s again, suspend it: flux suspend %s %s -n %s",
		name, fluxCLIKind(gvr), name, namespace)}
}

// fluxKind is the kind of the Flux application resource gvr.
func fluxKind(gvr schema.GroupVersionResource) string {
	if gvr.Resource == fluxHelmReleaseGVR.Resource {
		return "HelmRelease"
	}
	return "Kustomization"
}

// fluxCLIKind is how the flux command names the kind of gvr.
func fluxCLIKind(gvr schema.GroupVersionResource) string {
	return strings.ToLower(fluxKind(gvr))
}

// RollbackApplication is not natively supported by Flux. Returns an error.
func (p *FluxProvider) RollbackApplication(ctx context.Context, namespace, name, kind string, opts RollbackOptions) (*SyncResult, error) {
	return nil, &RefusedError{Reason: "Flux has no rollback: revert the commit in Git and Flux applies it."}
}

// GetSyncHistory returns a HelmRelease's Helm releases from status.history
// (v2). Otherwise Flux keeps only the last applied revision, which is the
// one entry.
func (p *FluxProvider) GetSyncHistory(ctx context.Context, namespace, name, kind string) ([]SyncHistoryEntry, error) {
	obj, _, err := p.getApp(ctx, namespace, name, kind)
	if err != nil {
		return nil, err
	}

	status := mapFromPath(obj.Object, "status")
	if releases := fluxReleaseHistory(status); len(releases) > 0 {
		return releases, nil
	}
	revision := nestedString(status, "lastAppliedRevision")

	entries := []SyncHistoryEntry{}
	if revision != "" {
		var deployedAt time.Time
		if t := fluxLastSyncedAt(status); t != nil {
			deployedAt = *t
		}
		entries = append(entries, SyncHistoryEntry{
			Revision:   revision,
			DeployedAt: deployedAt,
			ID:         1,
			Source:     nestedString(obj.Object, "spec", "sourceRef", "name"),
		})
	}

	return entries, nil
}

// fluxAppGVRs are the resources a Flux application of kind (its RawKind)
// can be, in the order they are looked for: a Kustomization, a
// HelmRelease at v2, then at v2beta1. Without a kind it may be any of them.
func fluxAppGVRs(kind string) []schema.GroupVersionResource {
	switch kind {
	case "":
		return []schema.GroupVersionResource{fluxKustomizationGVR, fluxHelmReleaseGVR, fluxHelmReleaseV2Beta1GVR}
	case "Kustomization":
		return []schema.GroupVersionResource{fluxKustomizationGVR}
	case "HelmRelease":
		return []schema.GroupVersionResource{fluxHelmReleaseGVR, fluxHelmReleaseV2Beta1GVR}
	}
	return nil
}

// getApp gets the Flux application namespace/name of kind, and the
// resource it is. A Kustomization and a HelmRelease often share a name,
// so without a kind it is the Kustomization.
func (p *FluxProvider) getApp(ctx context.Context, namespace, name, kind string) (*unstructured.Unstructured, schema.GroupVersionResource, error) {
	err := fmt.Errorf("flux has no %s", kind)
	for _, gvr := range fluxAppGVRs(kind) {
		var obj *unstructured.Unstructured
		if obj, err = p.dynamicClient.Resource(gvr).Namespace(namespace).Get(ctx, name, metav1.GetOptions{}); err == nil {
			return obj, gvr, nil
		}
	}
	what := kind
	if what == "" {
		what = "Kustomization or HelmRelease"
	}
	return nil, schema.GroupVersionResource{}, fmt.Errorf("flux application %s/%s not found as %s: %w", namespace, name, what, err)
}
