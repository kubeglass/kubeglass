// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package problems lists what needs attention in a cluster: every object
// whose status summary (internal/status) has tone error or warn, rolled up
// to the controller at the top of its owners, so three crash-looping pods
// of one Deployment are one row with a count of three. Each object gets
// one row; its firing alerts, its other problems, the Services it leaves
// without endpoints and the change that came before go on that row.
package problems

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"sync"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/status"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Row is what needs attention about one object: its worst problem, or
// that of objects it owns (rolled up to the controller at the top of
// their owners), with the rest of what is wrong with it alongside.
type Row struct {
	Group     string         `json:"group"`
	Version   string         `json:"version"`
	Resource  string         `json:"resource"`
	Kind      string         `json:"kind"`
	Namespace string         `json:"namespace,omitempty"`
	Name      string         `json:"name"`
	UID       string         `json:"uid"`
	Summary   status.Summary `json:"summary"`
	// Owner is set when the summary is from objects the row's object
	// owns (Count of them have it).
	Owner *Owner `json:"owner,omitempty"`
	Count int    `json:"count"`
	// From is the owned object the summary is from, such as the pod whose
	// logs say why its Deployment's pods crash.
	From *Ref `json:"from,omitempty"`
	// Also lists the object's other problems, and the problems it causes
	// in other objects, such as a Service left without ready endpoints.
	Also []Also `json:"also,omitempty"`
	// Alerts are the firing alerts about the object or objects it owns,
	// other than the one the summary stands for.
	Alerts []RowAlert `json:"alerts,omitempty"`
	// Change is the last recorded change to the object, or to the
	// ConfigMaps and Secrets its pods read, before the problem began.
	Change *changes.Change `json:"change,omitempty"`
	// NodeNotReady names the node, not ready or unreachable, the problem
	// follows from: its pod is on it, or can't be scheduled for the taint
	// the node got. That node's row comes first.
	NodeNotReady string `json:"nodeNotReady,omitempty"`
	// LastRun is the pod and container whose log says why, where neither
	// the row's object nor From is that pod: the newest failed pod of a
	// failed Job, or of a CronJob's.
	LastRun *LastRun `json:"lastRun,omitempty"`
	// Alike is set when the row stands for Count objects of its kind with
	// the same problem and no owner in common (foldAlike).
	Alike *Alike `json:"alike,omitempty"`
}

// LastRun is a container of a failed pod, in the row's namespace. It
// stopped and won't run again, so its own log is its last run's.
type LastRun struct {
	Pod       string `json:"pod"`
	Container string `json:"container"`
}

// Owner names the controller a row was rolled up to.
type Owner struct {
	Group string `json:"group"`
	Kind  string `json:"kind"`
	Name  string `json:"name"`
}

// Ref names an object in the row's namespace.
type Ref struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// Also is another problem on a row.
type Also struct {
	Summary status.Summary `json:"summary"`
	Count   int            `json:"count"`
	// Object is set when the problem is another object's.
	Object *Ref `json:"object,omitempty"`
}

// RowAlert is a firing alert about a row's object.
type RowAlert struct {
	Name     string `json:"name"`
	Tone     string `json:"tone"`
	Severity string `json:"severity"`
	Summary  string `json:"summary,omitempty"`
	Since    string `json:"since,omitempty"`
}

// Lister lists the objects of gvr in namespace ("" for all), typed or
// unstructured. An error for which apierrors.IsForbidden is true marks the
// source unavailable; IsNotFound means the cluster doesn't serve the type.
type Lister func(ctx context.Context, gvr schema.GroupVersionResource, namespace string) ([]runtime.Object, error)

// KindResolver maps an owner's apiVersion and kind to its resource, for
// owners other than the built-in ones. It may return "".
type KindResolver func(ctx context.Context, apiVersion, kind string) string

// isAPIStatus reports whether err is an answer from the API server (a
// status such as 404 or 503), as against no answer at all.
func isAPIStatus(err error) bool {
	var status apierrors.APIStatus
	return errors.As(err, &status)
}

// ObjectKey names an object by resource, namespace and name.
type ObjectKey struct{ Resource, Namespace, Name string }

// ChangeFinder returns the latest recorded change to any of objects made
// after from and at or before to, or nil; with scales false, leaving out
// changes of the replica count alone.
type ChangeFinder func(objects []ObjectKey, from, to time.Time, scales bool) *changes.Change

// Options are what Collect needs besides a lister. All may be zero.
type Options struct {
	Resolve KindResolver
	// Namespace limits the problems to one namespace.
	Namespace string
	Now       time.Time
	// Alerts are the cluster's firing alerts.
	Alerts []Alert
	// Changes finds the change before each problem.
	Changes ChangeFinder
	// Events lists the events of reason in namespace ("" for every
	// namespace). Collect asks for the kubelet's BackOff events only when a
	// pod crash-loops or can't pull its image, to date that from the first.
	Events func(ctx context.Context, namespace, reason string) ([]corev1.Event, error)
}

// How far before a problem began Collect looks for the change that may
// have caused it, and how long after (the change is recorded when
// KubeGlass sees it, which can be a moment after it was made).
const (
	changeLookback = 24 * time.Hour
	changeSlack    = time.Minute
)

type source struct {
	gvr  schema.GroupVersionResource
	kind string
	// clusterWide sources are only read when no namespace is asked for.
	clusterWide bool
	// optional sources are custom resources that may not be installed.
	optional bool
	// helper sources are cluster-scoped kinds read, whatever the
	// namespace, to sum up others; what can't be read of them is done
	// without.
	helper bool
}

var storageClassesGVR = schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}

var sources = []source{
	// First, to tell the claims that wait for their first pod.
	{gvr: storageClassesGVR, kind: "StorageClass", helper: true},
	{gvr: schema.GroupVersionResource{Version: "v1", Resource: "pods"}, kind: "Pod"},
	{gvr: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, kind: "Deployment"},
	{gvr: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, kind: "StatefulSet"},
	{gvr: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, kind: "DaemonSet"},
	{gvr: schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, kind: "ReplicaSet"},
	{gvr: schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, kind: "Job"},
	{gvr: schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, kind: "CronJob"},
	{gvr: schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}, kind: "PersistentVolumeClaim"},
	{gvr: schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}, kind: "HorizontalPodAutoscaler"},
	{gvr: schema.GroupVersionResource{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}, kind: "PodDisruptionBudget"},
	// Services have no problems of their own here; they're read to tell
	// which ones a row's pods leave without ready endpoints.
	{gvr: schema.GroupVersionResource{Version: "v1", Resource: "services"}, kind: "Service"},
	{gvr: schema.GroupVersionResource{Version: "v1", Resource: "nodes"}, kind: "Node", clusterWide: true},
	{gvr: schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}, kind: "Namespace", clusterWide: true},
	{gvr: schema.GroupVersionResource{Group: "cert-manager.io", Version: "v1", Resource: "certificates"}, kind: "Certificate", optional: true},
	{gvr: schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "applications"}, kind: "Application", optional: true},
}

// Resources are the types Collect lists in namespace ("" for the whole
// cluster), so a caller can fetch them ahead, together. It lists the
// storage classes besides, for the whole cluster (StatusEnv).
func Resources(namespace string) []schema.GroupVersionResource {
	out := make([]schema.GroupVersionResource, 0, len(sources))
	for _, src := range sources {
		if !src.helper && (!src.clusterWide || namespace == "") {
			out = append(out, src.gvr)
		}
	}
	return out
}

// StatusEnv is what the status summaries of list's cluster need besides
// the objects: how its storage classes bind claims, and the Deployments'
// pods that aren't ready (NotReadyPods). Without the classes (an identity
// that may not list them) the summaries do without.
func StatusEnv(ctx context.Context, list Lister) status.Env {
	env := storageEnv(ctx, list)
	env.NotReadyPods = NotReadyPods(ctx, list)
	return env
}

// storageEnv is StatusEnv without the pods, for Collect's own summaries:
// Collect raises a shortfall itself (unavailable), unless a pod's own
// problem says why.
func storageEnv(ctx context.Context, list Lister) status.Env {
	objs, err := list(ctx, storageClassesGVR, "")
	if err != nil {
		return status.Env{}
	}
	return status.Env{WaitsForConsumer: bindingModes(objs)}
}

// builtinResources maps the owners KubeGlass knows to their resources.
var builtinResources = map[schema.GroupKind]string{
	{Group: "apps", Kind: "Deployment"}:  "deployments",
	{Group: "apps", Kind: "StatefulSet"}: "statefulsets",
	{Group: "apps", Kind: "DaemonSet"}:   "daemonsets",
	{Group: "apps", Kind: "ReplicaSet"}:  "replicasets",
	{Group: "batch", Kind: "Job"}:        "jobs",
	{Group: "batch", Kind: "CronJob"}:    "cronjobs",
	{Kind: "Node"}:                       "nodes",
}

// explainsOwner are owner kinds whose own problem says less than their
// pods': a Deployment is Unavailable because its pods crash. A Job's or
// CronJob's own failure says more than its failed pods.
var explainsOwner = map[string]bool{"Deployment": true, "StatefulSet": true, "DaemonSet": true, "ReplicaSet": true}

// Alert is a firing alert for Collect: its rule name, severity label,
// summary and labels.
type Alert struct {
	Name     string
	Severity string
	Summary  string
	Since    time.Time
	Labels   map[string]string
}

// AlertRow is a firing alert that names no object.
type AlertRow struct {
	Name      string            `json:"name"`
	Tone      string            `json:"tone"`
	Severity  string            `json:"severity"`
	Namespace string            `json:"namespace,omitempty"`
	Summary   string            `json:"summary,omitempty"`
	Since     string            `json:"since,omitempty"`
	Labels    map[string]string `json:"labels"`
}

// Result is what Collect found.
type Result struct {
	Rows []Row `json:"data"`
	// Alerts are the firing alerts that name no object; those that do are
	// on the object's row.
	Alerts []AlertRow `json:"alerts"`
	// Unavailable lists the sources the identity may not read.
	Unavailable []string `json:"unavailable"`
	// Unanswered lists the sources whose list got no answer while the
	// others did (a connection that broke off): their problems aren't in
	// Rows, and asking again may find them.
	Unanswered []string `json:"unanswered,omitempty"`
	// Unreachable is set when no list got an answer from the API server
	// (DNS, connection refused, TLS, credentials that couldn't be had), or
	// the pods list didn't: no rows then means nothing was checked, not
	// that nothing is wrong. The handler answers 502, with NoAnswer.
	Unreachable bool `json:"-"`
	// NoAnswer is the error of the first list that got no answer.
	NoAnswer error `json:"-"`
	// Nodes counts the cluster's nodes, when they were read: for the whole
	// cluster, by an identity that may list them.
	Nodes *NodeCounts `json:"nodes,omitempty"`
}

// NodeCounts counts nodes, and those whose Ready condition is True.
type NodeCounts struct {
	Ready int `json:"ready"`
	Total int `json:"total"`
}

type objectRef struct {
	gvr       schema.GroupVersionResource
	kind      string
	namespace string
	name      string
	uid       string
}

type objectKey struct{ resource, namespace, name string }

// finding is one thing wrong with an object, before rows are made.
type finding struct {
	obj     objectRef
	summary status.Summary
	alert   bool
}

// group is the findings about one row's object.
type group struct {
	// obj is the row's object: the top owner, or the object itself.
	obj   objectRef
	own   []finding // the object's own
	owned []finding // of objects it owns
}

// podInfo is what Collect keeps about each pod, to tell which Services
// its problem leaves without ready endpoints.
type podInfo struct {
	namespace string
	name      string
	uid       string
	labels    map[string]string
	ready     bool
	created   time.Time
	node      string
	// notReady is when the pod stopped being ready, for a shortfall
	// (status.NotReadySince); zero for one that is ready, finished or
	// being deleted.
	notReady time.Time
	// failed is the container whose run failed in a pod that failed, the
	// last to stop, and failedAt when; "" for a pod that hasn't failed.
	failed   string
	failedAt time.Time
	// claims are the claims it names.
	claims []string
}

type serviceInfo struct {
	namespace, name string
	selector        map[string]string
}

// Collect reads every source in opts.Namespace ("" for the whole cluster)
// with list and returns what needs attention, one row per object, errors
// first, then the newest. Firing alerts of severity critical or warning
// go on the row of the object their labels name, or in Alerts.
func Collect(ctx context.Context, list Lister, opts Options) Result {
	namespace, now := opts.Namespace, opts.Now
	res := Result{Rows: []Row{}, Alerts: []AlertRow{}, Unavailable: []string{}}
	owners := map[string][]metav1.OwnerReference{} // by UID
	listed := map[objectKey]objectRef{}
	specs := map[string]*corev1.PodSpec{} // pod templates of workloads and pods, by UID
	exits := map[string]int32{}           // how a problem pod's container last ended, by UID/container
	waits := map[string]string{}          // why a failing init container waits, by UID/container
	releases := map[string]ObjectKey{}    // the Helm releases objects belong to, by UID
	var found []finding
	var pods []podInfo
	var services []serviceInfo
	podStarts := map[string]time.Time{} // by UID
	var deleting []deletion             // listed objects being deleted
	var env status.Env
	short := map[string]shortfall{} // Deployments short of replicas after their rollout, by UID
	// What tells a Job's or CronJob's failure that is history: Jobs that
	// completed, and when CronJobs last succeeded, by UID.
	completed := map[string]bool{}
	succeeded := map[string]time.Time{}
	taintedNotReady := map[string]bool{} // nodes with the not-ready or unreachable taint, by name
	// Whether a built-in source's list got an answer, and those that got
	// none. A custom resource's "not installed" can come from discovery
	// KubeGlass holds, so it says nothing of the cluster's answering.
	answered := false
	var unanswered []string

	for _, src := range sources {
		if src.clusterWide && namespace != "" {
			continue
		}
		if src.helper {
			env = storageEnv(ctx, list)
			continue
		}
		objs, err := list(ctx, src.gvr, namespace)
		if err != nil && !isAPIStatus(err) {
			if ctx.Err() == nil {
				unanswered = append(unanswered, src.gvr.Resource)
				if res.NoAnswer == nil {
					res.NoAnswer = err
				}
			}
			continue
		}
		answered = answered || !src.optional
		if err != nil {
			if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
				res.Unavailable = append(res.Unavailable, src.gvr.Resource)
			}
			// Not installed, or the API server failed for this type: nothing to add.
			continue
		}
		if src.kind == "Node" {
			res.Nodes = &NodeCounts{}
		}
		for _, obj := range objs {
			m, err := meta.Accessor(obj)
			if err != nil {
				continue
			}
			if src.kind == "Service" {
				if sel := serviceSelector(obj); len(sel) > 0 {
					services = append(services, serviceInfo{namespace: m.GetNamespace(), name: m.GetName(), selector: sel})
				}
				continue
			}
			uid := string(m.GetUID())
			if refs := m.GetOwnerReferences(); len(refs) > 0 {
				owners[uid] = refs
			}
			ref := objectRef{gvr: src.gvr, kind: src.kind, namespace: m.GetNamespace(), name: m.GetName(), uid: uid}
			listed[objectKey{src.gvr.Resource, ref.namespace, ref.name}] = ref
			if ts := m.GetDeletionTimestamp(); ts != nil {
				deleting = append(deleting, deletion{obj: ref, at: ts.Time, finalizers: m.GetFinalizers()})
			}
			if spec := podSpecOf(obj); spec != nil {
				specs[uid] = spec
			}
			if rel, ok := helmRelease(m); ok {
				releases[uid] = rel
			}
			if src.kind == "Pod" {
				info := podInfo{
					namespace: ref.namespace, name: ref.name, uid: uid, labels: m.GetLabels(), ready: podReady(obj),
					created: m.GetCreationTimestamp().Time, node: podNode(obj),
				}
				if at, ok := status.NotReadySinceOf(obj); ok {
					info.notReady = at
				}
				info.failed, info.failedAt = failedRun(obj)
				// The spec read above, not converted again.
				info.claims = claimsOf(specs[uid])
				pods = append(pods, info)
				if start := podStartTime(obj); !start.IsZero() {
					podStarts[uid] = start
				}
			}
			s := status.OfIn(obj, now, env)
			if src.kind == "Pod" && exitProblems[podstatus.Problem(s.Problem)] {
				if code, ok := lastExitCode(obj, s.Container); ok {
					exits[uid+"/"+s.Container] = code
				}
			}
			if src.kind == "Pod" && podstatus.Problem(s.Problem) == podstatus.InitFailing {
				if reason := waitingReason(obj, s.Container); reason != "" {
					waits[uid+"/"+s.Container] = reason
				}
			}
			if src.kind == "Node" && notReadyTainted(obj) {
				taintedNotReady[ref.name] = true
			}
			if src.kind == "Node" {
				res.Nodes.Total++
				if s.Problem != status.NodeNotReady {
					res.Nodes.Ready++
				}
			}
			if src.kind == "Deployment" && status.ShortOfReplicas(obj) {
				short[uid] = shortfall{finding: finding{obj: ref, summary: s}, deadline: status.ProgressDeadlineOf(obj)}
			}
			if src.kind == "Job" && s.State == "Complete" {
				completed[uid] = true
			}
			if src.kind == "CronJob" {
				if t := lastSuccessfulTime(obj); !t.IsZero() {
					succeeded[uid] = t
				}
			}
			if s.Tone != status.ToneError && s.Tone != status.ToneWarn {
				continue
			}
			found = append(found, finding{obj: ref, summary: s})
		}
	}
	found = append(found, waitingDeletions(deleting, pods, owners, listed, now)...)
	if opts.Events != nil {
		dateFromBackOffs(ctx, opts.Events, namespace, found, podStarts)
	}
	found = append(found, unavailable(short, pods, found, owners, now)...)
	found = dropRecovered(found, owners, completed, succeeded)
	// A list that broke off (a dropped connection) on a cluster that
	// answers the others leaves the rows they give, and says which it
	// couldn't check.
	if len(unanswered) > 0 {
		if !answered || slices.Contains(unanswered, "pods") {
			res.Unreachable = true
		} else {
			res.Unanswered = unanswered
		}
	}

	for _, a := range opts.Alerts {
		tone := alertTone(a.Severity)
		if tone == "" || (namespace != "" && a.Labels["namespace"] != namespace) {
			continue
		}
		since := ""
		if !a.Since.IsZero() {
			since = a.Since.UTC().Format(time.RFC3339)
		}
		target, ok := alertTarget(a.Labels)
		if !ok {
			res.Alerts = append(res.Alerts, AlertRow{
				Name: a.Name, Tone: tone, Severity: a.Severity, Namespace: a.Labels["namespace"],
				Summary: a.Summary, Since: since, Labels: a.Labels,
			})
			continue
		}
		// The object as listed, with its UID, so it rolls up to its owner.
		if ref, ok := listed[objectKey{target.gvr.Resource, target.namespace, target.name}]; ok {
			target = ref
		}
		found = append(found, finding{obj: target, alert: true, summary: status.Summary{
			Tone: tone, State: a.Name, Problem: status.AlertFiring, Message: a.Summary, Since: since,
		}})
	}

	resources := map[string]string{} // apiVersion/kind -> resource, for owners
	resourceOf := func(apiVersion, kind string) string {
		gv, _ := schema.ParseGroupVersion(apiVersion)
		if r, ok := builtinResources[schema.GroupKind{Group: gv.Group, Kind: kind}]; ok {
			return r
		}
		key := apiVersion + "/" + kind
		if r, ok := resources[key]; ok {
			return r
		}
		r := ""
		if resolve := opts.Resolve; resolve != nil {
			r = resolve(ctx, apiVersion, kind)
		}
		resources[key] = r
		return r
	}

	found = dropExplained(found, owners)

	// Group the findings by the object their row is about: the controller
	// at the top of their owners, or the object itself. A controller's own
	// findings and its pods' land in the same group, keyed by its UID.
	groups := map[string]*group{}
	var order []string
	for _, f := range found {
		key, obj, owned := f.obj.uid, f.obj, false
		if top := topOwner(f.obj.uid, owners); top != nil {
			gv, _ := schema.ParseGroupVersion(top.APIVersion)
			key, owned = string(top.UID), true
			obj = objectRef{
				gvr:  schema.GroupVersionResource{Group: gv.Group, Version: gv.Version, Resource: resourceOf(top.APIVersion, top.Kind)},
				kind: top.Kind, namespace: f.obj.namespace, name: top.Name, uid: key,
			}
			if top.Kind == "Node" {
				// A static pod's mirror is owned by its node.
				obj.namespace = ""
			}
		} else if key == "" {
			// An alert's object that is gone has no UID.
			key = f.obj.gvr.Resource + "/" + f.obj.namespace + "/" + f.obj.name
		}
		g, ok := groups[key]
		if !ok {
			g = &group{obj: obj}
			groups[key] = g
			order = append(order, key)
		}
		if owned {
			g.owned = append(g.owned, f)
		} else {
			g.own = append(g.own, f)
		}
	}
	for _, key := range order {
		res.Rows = append(res.Rows, makeRow(groups[key]))
	}
	addLastRuns(res.Rows, pods, owners)

	addServiceImpact(res.Rows, pods, services, owners)
	if opts.Changes != nil {
		addChanges(res.Rows, specs, releases, opts.Changes)
	}

	sortRows(res.Rows)
	res.Rows = raiseNodes(res.Rows, pods, taintedNotReady)
	// Hundreds of bare pods with one problem for one reason (a batch
	// system's, a CI runner's) are one row, as a workload's pods are.
	if folded := foldAlike(res.Rows, podFacts{image: imageOf(specs), exit: exitOf(exits), waiting: waitingOf(waits)}); len(folded) < len(res.Rows) {
		sortRows(folded)
		res.Rows = raiseNodes(folded, pods, taintedNotReady)
	}
	return res
}

// imageOf gives the image of a container of the pod (or pod template)
// with uid, from specs; "" when it isn't known.
func imageOf(specs map[string]*corev1.PodSpec) func(uid, container string) string {
	return func(uid, container string) string {
		spec := specs[uid]
		if spec == nil {
			return ""
		}
		for _, list := range [][]corev1.Container{spec.Containers, spec.InitContainers} {
			for _, c := range list {
				if c.Name == container || container == "" {
					return c.Image
				}
			}
		}
		for _, c := range spec.EphemeralContainers {
			if c.Name == container {
				return c.Image
			}
		}
		return ""
	}
}

// exitOf gives a container's exit code from exits, by its pod's UID.
func exitOf(exits map[string]int32) func(uid, container string) (int32, bool) {
	return func(uid, container string) (int32, bool) {
		code, ok := exits[uid+"/"+container]
		return code, ok
	}
}

// waitingOf gives why a container waits, from waits, by its pod's UID.
func waitingOf(waits map[string]string) func(uid, container string) string {
	return func(uid, container string) string { return waits[uid+"/"+container] }
}

// waitingReason is why a pod's init container waits to start
// (ImagePullBackOff, CreateContainerConfigError), or "".
func waitingReason(obj runtime.Object, container string) string {
	if pod, ok := obj.(*corev1.Pod); ok {
		for _, cs := range pod.Status.InitContainerStatuses {
			if cs.Name == container && cs.State.Waiting != nil {
				return cs.State.Waiting.Reason
			}
		}
		return ""
	}
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return ""
	}
	list, _, _ := unstructured.NestedSlice(u.Object, "status", "initContainerStatuses")
	for _, item := range list {
		cs, _ := item.(map[string]any)
		if name, _, _ := unstructured.NestedString(cs, "name"); name == container {
			reason, _, _ := unstructured.NestedString(cs, "state", "waiting", "reason")
			return reason
		}
	}
	return ""
}

// lastExitCode is how a pod's container last ended: the exit code it
// stopped with now, or else in its last run.
func lastExitCode(obj runtime.Object, container string) (int32, bool) {
	if pod, ok := obj.(*corev1.Pod); ok {
		for _, cs := range slices.Concat(pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses) {
			if cs.Name != container {
				continue
			}
			if t := cs.State.Terminated; t != nil {
				return t.ExitCode, true
			}
			if t := cs.LastTerminationState.Terminated; t != nil {
				return t.ExitCode, true
			}
		}
		return 0, false
	}
	u, ok := obj.(*unstructured.Unstructured)
	if !ok {
		return 0, false
	}
	for _, field := range []string{"initContainerStatuses", "containerStatuses"} {
		list, _, _ := unstructured.NestedSlice(u.Object, "status", field)
		for _, item := range list {
			cs, _ := item.(map[string]any)
			if name, _, _ := unstructured.NestedString(cs, "name"); name != container {
				continue
			}
			for _, state := range []string{"state", "lastState"} {
				// An exit code is a byte, or a signal's 128 and more: it fits.
				if code, found, _ := unstructured.NestedInt64(cs, state, "terminated", "exitCode"); found && code >= math.MinInt32 && code <= math.MaxInt32 {
					return int32(code), true
				}
			}
		}
	}
	return 0, false
}

// sortRows puts errors first, then the newest, rows without a time last.
func sortRows(rows []Row) {
	slices.SortStableFunc(rows, func(a, b Row) int {
		if a.Summary.Tone != b.Summary.Tone {
			if a.Summary.Tone == status.ToneError {
				return -1
			}
			return 1
		}
		// Newest first, so what just broke isn't under what has been broken
		// for days; rows without a time last.
		switch {
		case a.Summary.Since == b.Summary.Since:
		case a.Summary.Since == "":
			return 1
		case b.Summary.Since == "":
			return -1
		default:
			return strings.Compare(b.Summary.Since, a.Summary.Since)
		}
		return strings.Compare(a.Namespace+"/"+a.Name, b.Namespace+"/"+b.Name)
	})
}

// raiseNodes puts the row of a node that isn't ready above the rows it
// explains, and names it on them: rows whose pod runs on it, and pods that
// can't be scheduled for a taint while it has the not-ready or unreachable
// one. Newest first stays the order otherwise, so a node down for a week
// doesn't sit above a crash of a minute ago it has nothing to do with.
func raiseNodes(rows []Row, pods []podInfo, tainted map[string]bool) []Row {
	down := map[string]bool{}
	for _, r := range rows {
		if r.Kind == "Node" && r.Summary.Problem == status.NodeNotReady {
			down[r.Name] = true
		}
	}
	if len(down) == 0 {
		return rows
	}
	nodeOf := map[string]string{} // by namespace/name
	for _, p := range pods {
		nodeOf[p.namespace+"/"+p.name] = p.node
	}
	var taintedDown []string
	for name := range down {
		if tainted[name] {
			taintedDown = append(taintedDown, name)
		}
	}
	slices.Sort(taintedDown)
	first := map[string]int{} // the first row each node explains
	for i := range rows {
		r := &rows[i]
		if r.Kind == "Node" {
			continue
		}
		pod := ""
		switch {
		case r.Kind == "Pod":
			pod = r.Name
		case r.From != nil && r.From.Kind == "Pod":
			pod = r.From.Name
		}
		node := nodeOf[r.Namespace+"/"+pod]
		if !down[node] {
			node = ""
		}
		if node == "" && r.Summary.Problem == string(podstatus.Unschedulable) {
			node = heldBy(r.Summary.Message, taintedDown)
		}
		if node == "" {
			continue
		}
		r.NodeNotReady = node
		if _, ok := first[node]; !ok {
			first[node] = i
		}
	}
	for _, name := range slices.SortedFunc(maps.Keys(first), func(a, b string) int { return first[a] - first[b] }) {
		at := slices.IndexFunc(rows, func(r Row) bool { return r.Kind == "Node" && r.Name == name })
		to := slices.IndexFunc(rows, func(r Row) bool { return r.NodeNotReady == name })
		if at > to {
			row := rows[at]
			rows = slices.Insert(slices.Delete(rows, at, at+1), to, row)
		}
	}
	return rows
}

// heldBy is the node of down, those not ready with the taint the node
// controller gives them, that the scheduler's message about a pod it
// can't place points at: one it names, or else the first when the message
// names that taint (node.kubernetes.io/not-ready or unreachable). Another
// taint, as a GPU node's, points at none.
func heldBy(message string, down []string) string {
	if len(down) == 0 {
		return ""
	}
	words := strings.FieldsFunc(message, func(r rune) bool {
		return (r < 'a' || r > 'z') && (r < '0' || r > '9') && r != '-' && r != '.'
	})
	for i, w := range words {
		words[i] = strings.Trim(w, ".-") // a sentence's period
	}
	for _, name := range down {
		if slices.Contains(words, name) {
			return name
		}
	}
	if strings.Contains(message, corev1.TaintNodeNotReady) || strings.Contains(message, corev1.TaintNodeUnreachable) {
		return down[0]
	}
	return ""
}

// podNode is the node a pod is bound to, or "".
func podNode(obj runtime.Object) string {
	switch o := obj.(type) {
	case *corev1.Pod:
		return o.Spec.NodeName
	case *unstructured.Unstructured:
		name, _, _ := unstructured.NestedString(o.Object, "spec", "nodeName")
		return name
	}
	return ""
}

// notReadyTainted reports whether a node has the taint the node controller
// gives one that isn't ready or doesn't answer.
func notReadyTainted(obj runtime.Object) bool {
	var keys []string
	switch o := obj.(type) {
	case *corev1.Node:
		for _, t := range o.Spec.Taints {
			keys = append(keys, t.Key)
		}
	case *unstructured.Unstructured:
		taints, _, _ := unstructured.NestedSlice(o.Object, "spec", "taints")
		for _, raw := range taints {
			if t, ok := raw.(map[string]any); ok {
				if k, ok := t["key"].(string); ok {
					keys = append(keys, k)
				}
			}
		}
	}
	return slices.Contains(keys, corev1.TaintNodeNotReady) || slices.Contains(keys, corev1.TaintNodeUnreachable)
}

// makeRow sums up a group: its worst problem, the others alongside, and
// its alerts.
func makeRow(g *group) Row {
	type problem struct {
		summary status.Summary
		count   int
		from    *Ref
		owned   bool
	}
	var list []*problem
	byKey := map[string]*problem{}
	var alerts []finding
	add := func(f finding, owned bool) {
		if f.alert {
			alerts = append(alerts, f)
			return
		}
		// By problem: one workload's crash-looping pods show
		// CrashLoopBackOff, Error or Running between restarts, and are
		// one problem, worded by it. A summary with no problem is told by
		// its state.
		key := fmt.Sprintf("%t/%s", owned, f.summary.Problem)
		if f.summary.Problem == "" {
			key += "/" + f.summary.State
		}
		p, ok := byKey[key]
		if !ok {
			p = &problem{summary: f.summary, owned: owned}
			byKey[key] = p
			list = append(list, p)
		}
		p.count++
		// The longest-standing one speaks for the rest.
		if p.count == 1 || (f.summary.Since != "" && (p.summary.Since == "" || f.summary.Since < p.summary.Since)) {
			p.summary = f.summary
			if owned {
				p.from = &Ref{Kind: f.obj.kind, Name: f.obj.name}
			}
		}
	}
	for _, f := range g.own {
		add(f, false)
	}
	for _, f := range g.owned {
		add(f, true)
	}
	slices.SortStableFunc(list, func(a, b *problem) int {
		return compareFindings(a.summary, b.summary, a.count, b.count)
	})

	// One entry per alert name: a pod alert fires for each pod.
	slices.SortStableFunc(alerts, func(a, b finding) int { return compareFindings(a.summary, b.summary, 0, 0) })
	var rowAlerts []RowAlert
	seen := map[string]bool{}
	var firstAlert *finding
	for i, a := range alerts {
		if seen[a.summary.State] {
			continue
		}
		seen[a.summary.State] = true
		if len(list) == 0 && firstAlert == nil {
			// The row is about the alert.
			firstAlert = &alerts[i]
			continue
		}
		rowAlerts = append(rowAlerts, RowAlert{
			Name: a.summary.State, Tone: a.summary.Tone, Severity: severityOf(a.summary.Tone),
			Summary: a.summary.Message, Since: a.summary.Since,
		})
	}

	row := Row{
		Group: g.obj.gvr.Group, Version: g.obj.gvr.Version, Resource: g.obj.gvr.Resource, Kind: g.obj.kind,
		Namespace: g.obj.namespace, Name: g.obj.name, UID: g.obj.uid, Count: 1, Alerts: rowAlerts,
	}
	owned := false
	if len(list) > 0 {
		first := list[0]
		row.Summary, row.Count, row.From, owned = first.summary, first.count, first.from, first.owned
		for _, p := range list[1:] {
			row.Also = append(row.Also, Also{Summary: p.summary, Count: p.count})
		}
	} else {
		row.Summary = firstAlert.summary
		owned = firstAlert.obj.uid != g.obj.uid
		row.Count = 0
		for _, a := range alerts {
			if a.summary.State == firstAlert.summary.State {
				row.Count++
			}
		}
	}
	if owned {
		row.Owner = &Owner{Group: g.obj.gvr.Group, Kind: g.obj.kind, Name: g.obj.name}
	}
	return row
}

// dropExplained leaves out findings that another on the same chain of
// owners explains better. A Deployment's or ReplicaSet's own problem
// (Unavailable) says less than its pods', which say why; a Job's or
// CronJob's own failure says more than its failed pods and jobs. Alerts
// are kept.
func dropExplained(found []finding, owners map[string][]metav1.OwnerReference) []finding {
	kindOf := map[string]string{} // UID -> kind, of objects with a problem
	for _, f := range found {
		if !f.alert && f.obj.uid != "" {
			kindOf[f.obj.uid] = f.obj.kind
		}
	}
	hasDescendant := map[string]bool{}
	for uid := range kindOf {
		for _, a := range ancestors(uid, owners) {
			hasDescendant[a] = true
		}
	}
	return slices.DeleteFunc(found, func(f finding) bool {
		if f.alert || f.obj.uid == "" {
			return false
		}
		if explainsOwner[f.obj.kind] && hasDescendant[f.obj.uid] {
			return true
		}
		for _, a := range ancestors(f.obj.uid, owners) {
			if k, ok := kindOf[a]; ok && !explainsOwner[k] {
				return true
			}
		}
		return false
	})
}

// ancestors are the UIDs of the controllers above uid, nearest first.
func ancestors(uid string, owners map[string][]metav1.OwnerReference) []string {
	var out []string
	seen := map[string]bool{uid: true}
	for {
		ref := controllerOf(owners[uid])
		if ref == nil || seen[string(ref.UID)] {
			return out
		}
		uid = string(ref.UID)
		seen[uid] = true
		out = append(out, uid)
	}
}

// compareFindings orders errors first, then the longest-standing (those
// without a time last), then those affecting more objects.
func compareFindings(a, b status.Summary, countA, countB int) int {
	if a.Tone != b.Tone {
		if a.Tone == status.ToneError {
			return -1
		}
		if b.Tone == status.ToneError {
			return 1
		}
	}
	switch {
	case a.Since == b.Since:
	case a.Since == "":
		return 1
	case b.Since == "":
		return -1
	default:
		return strings.Compare(a.Since, b.Since)
	}
	return countB - countA
}

// severityOf is the alert severity label a tone came from, near enough.
func severityOf(tone string) string {
	if tone == status.ToneError {
		return "critical"
	}
	return "warning"
}

// addServiceImpact notes on each row the Services it leaves without ready
// endpoints: those that select pods, none of them ready, all of them on
// rows. Requests to such a Service fail.
func addServiceImpact(rows []Row, pods []podInfo, services []serviceInfo, owners map[string][]metav1.OwnerReference) {
	if len(rows) == 0 || len(services) == 0 {
		return
	}
	rowIndex := map[string]int{}
	for i, r := range rows {
		if r.UID != "" {
			rowIndex[r.UID] = i
		}
	}
	for _, svc := range services {
		var hit []int
		matched, ready := 0, false
		for _, p := range pods {
			if p.namespace != svc.namespace || !podstatus.ServiceSelects(svc.selector, p.labels) {
				continue
			}
			matched++
			if p.ready {
				ready = true
				break
			}
			uid := p.uid
			if top := topOwner(uid, owners); top != nil {
				uid = string(top.UID)
			}
			if i, ok := rowIndex[uid]; ok && !slices.Contains(hit, i) {
				hit = append(hit, i)
			}
		}
		if ready || matched == 0 {
			continue
		}
		for _, i := range hit {
			rows[i].Also = append(rows[i].Also, Also{
				Summary: status.Summary{Tone: status.ToneError, State: status.NoReadyEndpoints, Problem: status.NoReadyEndpoints},
				Count:   1,
				Object:  &Ref{Kind: "Service", Name: svc.name},
			})
		}
	}
}

// startProblems are those of containers that crash or can't start: what
// they run broke, which a replica count doesn't change, so a scale isn't
// the change before them (and reverting it adds a pod that fails as well).
// A scale can be the change before a pod that can't be scheduled, or a
// workload short of ready pods.
var startProblems = map[string]bool{
	string(podstatus.CrashLoop): true, string(podstatus.InitFailing): true, string(podstatus.ImagePull): true,
	string(podstatus.ConfigError): true, string(podstatus.RuntimeError): true,
}

// addChanges finds, for each row with a start time, the last change to its
// object, to the ConfigMaps and Secrets its pods read, or to the Helm
// release it belongs to, before then.
func addChanges(rows []Row, specs map[string]*corev1.PodSpec, releases map[string]ObjectKey, find ChangeFinder) {
	for i := range rows {
		r := &rows[i]
		since, err := time.Parse(time.RFC3339, r.Summary.Since)
		if err != nil || r.Resource == "" {
			continue
		}
		objects := []ObjectKey{{Resource: r.Resource, Namespace: r.Namespace, Name: r.Name}}
		if spec := specs[r.UID]; spec != nil {
			objects = append(objects, configRefs(spec, r.Namespace)...)
		}
		if rel, ok := releases[r.UID]; ok {
			objects = append(objects, rel)
		}
		r.Change = find(objects, since.Add(-changeLookback), since.Add(changeSlack), !startProblems[r.Summary.Problem])
	}
}

// helmRelease is the Helm release an object was installed by: Helm notes
// it in the meta.helm.sh annotations, and older charts in the
// app.kubernetes.io labels.
func helmRelease(m metav1.Object) (ObjectKey, bool) {
	key := ObjectKey{Resource: changes.HelmResource, Namespace: m.GetNamespace()}
	if name := m.GetAnnotations()["meta.helm.sh/release-name"]; name != "" {
		key.Name = name
		if ns := m.GetAnnotations()["meta.helm.sh/release-namespace"]; ns != "" {
			key.Namespace = ns
		}
		return key, true
	}
	labels := m.GetLabels()
	if labels["app.kubernetes.io/managed-by"] == "Helm" && labels["app.kubernetes.io/instance"] != "" {
		key.Name = labels["app.kubernetes.io/instance"]
		return key, true
	}
	return ObjectKey{}, false
}

// configRefs are the ConfigMaps and Secrets a pod reads (changes.PodConfig).
func configRefs(spec *corev1.PodSpec, namespace string) []ObjectKey {
	var out []ObjectKey
	for _, r := range changes.PodConfig(spec) {
		out = append(out, ObjectKey{Resource: r.Resource, Namespace: namespace, Name: r.Name})
	}
	return out
}

// podSpecOf is the pod spec of a pod, or the pod template of a workload,
// typed or unstructured; nil for other kinds.
func podSpecOf(obj runtime.Object) *corev1.PodSpec {
	if u, ok := obj.(*unstructured.Unstructured); ok {
		var typed runtime.Object
		switch u.GetKind() {
		case "Pod":
			typed = &corev1.Pod{}
		case "Deployment":
			typed = &appsv1.Deployment{}
		case "StatefulSet":
			typed = &appsv1.StatefulSet{}
		case "DaemonSet":
			typed = &appsv1.DaemonSet{}
		case "ReplicaSet":
			typed = &appsv1.ReplicaSet{}
		case "Job":
			typed = &batchv1.Job{}
		case "CronJob":
			typed = &batchv1.CronJob{}
		default:
			return nil
		}
		if runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, typed) != nil {
			return nil
		}
		obj = typed
	}
	switch o := obj.(type) {
	case *corev1.Pod:
		return &o.Spec
	case *appsv1.Deployment:
		return &o.Spec.Template.Spec
	case *appsv1.StatefulSet:
		return &o.Spec.Template.Spec
	case *appsv1.DaemonSet:
		return &o.Spec.Template.Spec
	case *appsv1.ReplicaSet:
		return &o.Spec.Template.Spec
	case *batchv1.Job:
		return &o.Spec.Template.Spec
	case *batchv1.CronJob:
		return &o.Spec.JobTemplate.Spec.Template.Spec
	}
	return nil
}

// shortfall is a Deployment short of replicas after its rollout, with its
// progress deadline.
type shortfall struct {
	finding
	deadline time.Duration
}

// unavailable are the findings of the Deployments in short, those short of
// replicas after their rollout, whose shortfall has lasted: the last of
// their pods (their ReplicaSets') to stop being ready did so longer ago
// than their progress deadline, so it isn't a scale-up's pod starting (as
// status.OfIn says with the pods), and no pod of theirs has a problem that
// says why. Each is dated from the first of them to stop being ready
// (status.NotReadySince): a scale changes none of a Deployment's
// conditions, so theirs can be days old.
func unavailable(short map[string]shortfall, pods []podInfo, found []finding, owners map[string][]metav1.OwnerReference, now time.Time) []finding {
	if len(short) == 0 {
		return nil
	}
	explained := map[string]bool{}
	for _, f := range found {
		if f.obj.kind == "Pod" {
			if top := topOwner(f.obj.uid, owners); top != nil {
				explained[string(top.UID)] = true
			}
		}
	}
	var out []finding
	for uid, sf := range short {
		if explained[uid] {
			continue
		}
		f := sf.finding
		var newest, oldest time.Time
		for _, p := range pods {
			if p.notReady.IsZero() {
				continue
			}
			if top := topOwner(p.uid, owners); top == nil || string(top.UID) != uid {
				continue
			}
			if newest.IsZero() || p.notReady.After(newest) {
				newest = p.notReady
			}
			if oldest.IsZero() || p.notReady.Before(oldest) {
				oldest = p.notReady
			}
		}
		if newest.IsZero() || now.Sub(newest) <= sf.deadline {
			continue
		}
		f.summary.Tone, f.summary.State, f.summary.Problem = status.ToneError, "Degraded", status.Unavailable
		f.summary.Since = oldest.UTC().Format(time.RFC3339)
		out = append(out, f)
	}
	return out
}

// dropRecovered leaves out the failures their Job or CronJob has since
// recovered from: the failed pods of a Job that completed on a retry,
// which the Job keeps while it is kept, and the failure of a Job whose
// CronJob has succeeded since, which its failed-jobs history limit keeps.
// The Job's and the CronJob's pages still show them.
func dropRecovered(found []finding, owners map[string][]metav1.OwnerReference, completed map[string]bool, succeeded map[string]time.Time) []finding {
	if len(completed) == 0 && len(succeeded) == 0 {
		return found
	}
	// Jobs whose work is done: those that completed, and those that failed
	// before their CronJob last succeeded. Their pods' failures are too.
	done := maps.Clone(completed)
	for _, f := range found {
		owner := controllerOf(owners[f.obj.uid])
		if f.alert || f.obj.kind != "Job" || f.summary.Problem != status.JobFailed || owner == nil || owner.Kind != "CronJob" {
			continue
		}
		last, ok := succeeded[string(owner.UID)]
		failedAt, err := time.Parse(time.RFC3339, f.summary.Since)
		if ok && err == nil && last.After(failedAt) {
			done[f.obj.uid] = true
		}
	}
	return slices.DeleteFunc(found, func(f finding) bool {
		if f.alert {
			return false
		}
		if f.obj.kind == "Job" {
			return done[f.obj.uid]
		}
		owner := controllerOf(owners[f.obj.uid])
		return f.obj.kind == "Pod" && owner != nil && owner.Kind == "Job" && done[string(owner.UID)]
	})
}

// lastSuccessfulTime is a CronJob's status.lastSuccessfulTime, or the zero
// time.
func lastSuccessfulTime(obj runtime.Object) time.Time {
	switch o := obj.(type) {
	case *batchv1.CronJob:
		if o.Status.LastSuccessfulTime != nil {
			return o.Status.LastSuccessfulTime.Time
		}
	case *unstructured.Unstructured:
		if s, ok, _ := unstructured.NestedString(o.Object, "status", "lastSuccessfulTime"); ok {
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t
			}
		}
	}
	return time.Time{}
}

// bindingModes says of each storage class in objs whether it binds its
// claims once a pod that uses them is scheduled.
func bindingModes(objs []runtime.Object) func(class string) (waits, known bool) {
	modes := make(map[string]bool, len(objs))
	for _, obj := range objs {
		switch o := obj.(type) {
		case *storagev1.StorageClass:
			modes[o.Name] = o.VolumeBindingMode != nil && *o.VolumeBindingMode == storagev1.VolumeBindingWaitForFirstConsumer
		case *unstructured.Unstructured:
			mode, _, _ := unstructured.NestedString(o.Object, "volumeBindingMode")
			modes[o.GetName()] = mode == string(storagev1.VolumeBindingWaitForFirstConsumer)
		}
	}
	return func(class string) (bool, bool) {
		waits, known := modes[class]
		return waits, known
	}
}

// backOffProblems are the pod problems the kubelet backs off from, writing
// a BackOff event about the container: a crash loop, and an image it
// can't pull.
var backOffProblems = map[string]bool{
	string(podstatus.CrashLoop): true, string(podstatus.InitFailing): true, string(podstatus.ImagePull): true,
}

// backOffNamespaces is the most namespaces dateFromBackOffs lists BackOff
// events in one by one, for a user who may not list them across the
// cluster, as the other lists for such users go; backOffListsAtOnce is how
// many of those lists run at a time.
const (
	backOffNamespaces  = 25
	backOffListsAtOnce = 8
)

// dateFromBackOffs dates each pod finding the kubelet backs off from from
// the first BackOff event about its container: the pod's status alone
// can't tell when a crash loop late in a long life began. An event that
// starts before the pod is about an earlier pod of the same name, and the
// pod's start is the earlier bound. A container that never ran (neverRan)
// keeps the status's date when that is earlier. When the events may not
// be listed across the cluster, they are listed in the namespaces of
// those pods (backOffsByNamespace).
func dateFromBackOffs(ctx context.Context, events func(ctx context.Context, namespace, reason string) ([]corev1.Event, error), namespace string, found []finding, starts map[string]time.Time) {
	type key struct{ namespace, pod, container string }
	want := map[key][]int{}
	for i, f := range found {
		if f.obj.kind == "Pod" && !f.alert && backOffProblems[f.summary.Problem] && f.summary.Container != "" {
			k := key{f.obj.namespace, f.obj.name, f.summary.Container}
			want[k] = append(want[k], i)
		}
	}
	if len(want) == 0 {
		return
	}
	list, err := events(ctx, namespace, "BackOff")
	if namespace == "" && apierrors.IsForbidden(err) {
		var asked []string
		for k := range want {
			asked = append(asked, k.namespace)
		}
		list, err = backOffsByNamespace(ctx, events, asked)
	}
	if err != nil {
		return // without them the status's own bound stands
	}
	first := map[key]time.Time{}
	for i := range list {
		ev := &list[i]
		if ev.InvolvedObject.Kind != "Pod" {
			continue
		}
		k := key{ev.InvolvedObject.Namespace, ev.InvolvedObject.Name, fieldPathContainer(ev.InvolvedObject.FieldPath)}
		if _, ok := want[k]; !ok {
			continue
		}
		at := ev.FirstTimestamp.Time
		if at.IsZero() {
			at = ev.EventTime.Time
		}
		if at.IsZero() {
			continue
		}
		if cur, ok := first[k]; !ok || at.Before(cur) {
			first[k] = at
		}
	}
	for k, at := range first {
		for _, i := range want[k] {
			if start, ok := starts[found[i].obj.uid]; ok && at.Before(start) {
				at = start
			}
			// A container that never ran has had the problem since the pod
			// started, which the status says: the first BackOff, which can
			// come minutes after the first failures on a busy node, would
			// only date it later.
			if neverRan(found[i].summary) {
				if own, err := time.Parse(time.RFC3339, found[i].summary.Since); err == nil && own.Before(at) {
					continue
				}
			}
			found[i].summary.Since = at.UTC().Format(time.RFC3339)
		}
	}
}

// neverRan reports whether a pod's problem kept its container from ever
// running: an init container that fails (the app containers wait for it
// from the start), or an image never pulled in a pod none of whose
// containers restarted.
func neverRan(s status.Summary) bool {
	return s.Problem == string(podstatus.InitFailing) || (s.Problem == string(podstatus.ImagePull) && s.Restarts == 0)
}

// backOffsByNamespace lists the BackOff events of each of namespaces, the
// first backOffNamespaces of them in name order, backOffListsAtOnce at a
// time. A namespace whose list fails is done without; the error is the
// last one when every list failed.
func backOffsByNamespace(ctx context.Context, events func(ctx context.Context, namespace, reason string) ([]corev1.Event, error), namespaces []string) ([]corev1.Event, error) {
	slices.Sort(namespaces)
	namespaces = slices.Compact(namespaces)
	if len(namespaces) > backOffNamespaces {
		namespaces = namespaces[:backOffNamespaces]
	}
	var mu sync.Mutex
	var out []corev1.Event
	var lastErr error
	failed := 0
	slots := make(chan struct{}, backOffListsAtOnce)
	var wg sync.WaitGroup
	for _, ns := range namespaces {
		slots <- struct{}{}
		wg.Add(1)
		util.SafeGoNamed("problems-backoffs", func() {
			defer wg.Done()
			defer func() { <-slots }()
			list, err := events(ctx, ns, "BackOff")
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				failed++
				lastErr = err
				return
			}
			out = append(out, list...)
		})
	}
	wg.Wait()
	if failed == len(namespaces) {
		return nil, lastErr
	}
	return out, nil
}

// fieldPathContainer is the container an event's field path names, as in
// spec.containers{app} or spec.initContainers{migrate}.
func fieldPathContainer(path string) string {
	open := strings.IndexByte(path, '{')
	if open < 0 || !strings.HasSuffix(path, "}") {
		return ""
	}
	return path[open+1 : len(path)-1]
}

// addLastRuns names, on the row of a failed Job or of a CronJob whose
// Job failed, the newest failed pod under it and the container that
// failed: the Job's own failure names no pod, and that pod's log says why.
func addLastRuns(rows []Row, pods []podInfo, owners map[string][]metav1.OwnerReference) {
	for i := range rows {
		r := &rows[i]
		if (r.Summary.Problem != status.JobFailed && r.Summary.Problem != status.CronJobFailing) || r.UID == "" {
			continue
		}
		var newest *podInfo
		for j := range pods {
			p := &pods[j]
			if p.failed == "" || p.namespace != r.Namespace || (newest != nil && !p.failedAt.After(newest.failedAt)) {
				continue
			}
			if slices.Contains(ancestors(p.uid, owners), r.UID) {
				newest = p
			}
		}
		if newest != nil {
			r.LastRun = &LastRun{Pod: newest.name, Container: newest.failed}
		}
	}
}

// failedRun is the container of a failed pod whose run failed, the last
// to stop (init containers too), and when it stopped; "" for a pod that
// hasn't failed or whose containers didn't fail (an eviction).
func failedRun(obj runtime.Object) (string, time.Time) {
	pod, ok := obj.(*corev1.Pod)
	if u, isU := obj.(*unstructured.Unstructured); isU {
		// Only a failed one is worth converting.
		if phase, _, _ := unstructured.NestedString(u.Object, "status", "phase"); phase != string(corev1.PodFailed) {
			return "", time.Time{}
		}
		pod = &corev1.Pod{}
		ok = runtime.DefaultUnstructuredConverter.FromUnstructured(u.Object, pod) == nil
	}
	if !ok || pod.Status.Phase != corev1.PodFailed {
		return "", time.Time{}
	}
	name, at := "", time.Time{}
	for _, cs := range slices.Concat(pod.Status.InitContainerStatuses, pod.Status.ContainerStatuses) {
		if t := cs.State.Terminated; t != nil && t.ExitCode != 0 && (name == "" || t.FinishedAt.After(at)) {
			name, at = cs.Name, t.FinishedAt.Time
		}
	}
	return name, at
}

// podStartTime is a pod's status.startTime, or the zero time.
func podStartTime(obj runtime.Object) time.Time {
	switch o := obj.(type) {
	case *corev1.Pod:
		if o.Status.StartTime != nil {
			return o.Status.StartTime.Time
		}
	case *unstructured.Unstructured:
		if s, ok, _ := unstructured.NestedString(o.Object, "status", "startTime"); ok {
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t
			}
		}
	}
	return time.Time{}
}

// podReady reports whether a pod's Ready condition is True.
func podReady(obj runtime.Object) bool {
	switch o := obj.(type) {
	case *corev1.Pod:
		return podstatus.Ready(o)
	case *unstructured.Unstructured:
		conds, _, _ := unstructured.NestedSlice(o.Object, "status", "conditions")
		for _, raw := range conds {
			if c, ok := raw.(map[string]any); ok && c["type"] == string(corev1.PodReady) {
				return c["status"] == string(corev1.ConditionTrue)
			}
		}
	}
	return false
}

// serviceSelector is a Service's pod selector; nil for Services without
// one (ExternalName, or endpoints managed by hand).
func serviceSelector(obj runtime.Object) map[string]string {
	switch o := obj.(type) {
	case *corev1.Service:
		if o.Spec.Type == corev1.ServiceTypeExternalName {
			return nil
		}
		return o.Spec.Selector
	case *unstructured.Unstructured:
		if t, _, _ := unstructured.NestedString(o.Object, "spec", "type"); t == string(corev1.ServiceTypeExternalName) {
			return nil
		}
		sel, _, _ := unstructured.NestedStringMap(o.Object, "spec", "selector")
		return sel
	}
	return nil
}

// topOwner follows controller owner references from uid to the controller
// at the top, or returns nil when the object has none.
func topOwner(uid string, owners map[string][]metav1.OwnerReference) *metav1.OwnerReference {
	var top *metav1.OwnerReference
	seen := map[string]bool{}
	for !seen[uid] {
		seen[uid] = true
		ref := controllerOf(owners[uid])
		if ref == nil {
			break
		}
		top = ref
		uid = string(ref.UID)
	}
	return top
}

func controllerOf(refs []metav1.OwnerReference) *metav1.OwnerReference {
	for i := range refs {
		if refs[i].Controller != nil && *refs[i].Controller {
			return &refs[i]
		}
	}
	if len(refs) > 0 {
		return &refs[0]
	}
	return nil
}

// alertTone is the tone of an alert's severity label, or "" for alerts
// that don't need attention (info, none).
func alertTone(severity string) string {
	switch strings.ToLower(severity) {
	case "critical", "error", "high", "page":
		return status.ToneError
	case "warning", "warn", "medium":
		return status.ToneWarn
	}
	return ""
}

// alertLabels are the labels that name the object an alert is about, most
// specific first, with the object's kind. kube-state-metrics and the
// kubernetes-mixin rules use these.
var alertLabels = []struct {
	label string
	gvr   schema.GroupVersionResource
	kind  string
}{
	{"pod", schema.GroupVersionResource{Version: "v1", Resource: "pods"}, "Pod"},
	{"deployment", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, "Deployment"},
	{"statefulset", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, "StatefulSet"},
	{"daemonset", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, "DaemonSet"},
	{"replicaset", schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, "ReplicaSet"},
	{"job_name", schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, "Job"},
	{"cronjob", schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, "CronJob"},
	{"persistentvolumeclaim", schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}, "PersistentVolumeClaim"},
	{"horizontalpodautoscaler", schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}, "HorizontalPodAutoscaler"},
	{"service", schema.GroupVersionResource{Version: "v1", Resource: "services"}, "Service"},
	{"node", schema.GroupVersionResource{Version: "v1", Resource: "nodes"}, "Node"},
}

// alertTarget is the object an alert's labels name, if any. Namespaced
// kinds need the namespace label too.
func alertTarget(labels map[string]string) (objectRef, bool) {
	for _, l := range alertLabels {
		name := labels[l.label]
		if name == "" {
			continue
		}
		ns := labels["namespace"]
		if l.kind == "Node" {
			ns = ""
		} else if ns == "" {
			continue
		}
		return objectRef{gvr: l.gvr, kind: l.kind, namespace: ns, name: name}, true
	}
	return objectRef{}, false
}
