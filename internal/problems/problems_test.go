// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	storagev1 "k8s.io/api/storage/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/status"
)

var now = time.Date(2026, 10, 4, 12, 0, 0, 0, time.UTC)

func ownedBy(apiVersion, kind, name, uid string) []metav1.OwnerReference {
	return []metav1.OwnerReference{{APIVersion: apiVersion, Kind: kind, Name: name, UID: types.UID(uid), Controller: ptr.To(true)}}
}

func crashingPod(name, rsName, rsUID string, since time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name), OwnerReferences: ownedBy("apps/v1", "ReplicaSet", rsName, rsUID)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(now.Add(-since))}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", RestartCount: 9, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}}},
		},
	}
}

// fixture lists objects by resource, and refuses the resources in forbidden.
func fixture(forbidden map[string]bool, objs ...runtime.Object) Lister {
	byResource := map[string][]runtime.Object{}
	for _, o := range objs {
		var r string
		switch o.(type) {
		case *corev1.Pod:
			r = "pods"
		case *appsv1.Deployment:
			r = "deployments"
		case *appsv1.ReplicaSet:
			r = "replicasets"
		case *batchv1.Job:
			r = "jobs"
		case *batchv1.CronJob:
			r = "cronjobs"
		case *corev1.Node:
			r = "nodes"
		case *corev1.Service:
			r = "services"
		case *corev1.PersistentVolumeClaim:
			r = "persistentvolumeclaims"
		case *storagev1.StorageClass:
			r = "storageclasses"
		}
		byResource[r] = append(byResource[r], o)
	}
	return func(_ context.Context, gvr schema.GroupVersionResource, _ string) ([]runtime.Object, error) {
		if forbidden[gvr.Resource] {
			return nil, apierrors.NewForbidden(gvr.GroupResource(), "", nil)
		}
		if gvr.Group == "cert-manager.io" || gvr.Group == "argoproj.io" {
			return nil, apierrors.NewNotFound(gvr.GroupResource(), "")
		}
		return byResource[gvr.Resource], nil
	}
}

func TestCollectRollsPodsUpToTheirDeployment(t *testing.T) {
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-deploy"},
		Spec:       appsv1.DeploymentSpec{Replicas: ptr.To[int32](3)},
		Status: appsv1.DeploymentStatus{Replicas: 3, UpdatedReplicas: 3, Conditions: []appsv1.DeploymentCondition{
			{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse},
			{Type: appsv1.DeploymentProgressing, Status: corev1.ConditionTrue, Reason: "NewReplicaSetAvailable"},
		}},
	}
	rs := &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs", OwnerReferences: ownedBy("apps/v1", "Deployment", "web", "uid-deploy")},
		Spec:       appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](3)},
		Status:     appsv1.ReplicaSetStatus{Replicas: 3},
	}
	lonely := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "debug", Namespace: "shop", UID: "uid-debug"},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable, Message: "0/3 nodes are available", LastTransitionTime: metav1.NewTime(now.Add(-time.Minute))},
		}},
	}
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: "n1", UID: "uid-n1"},
		Spec:       corev1.NodeSpec{Unschedulable: true},
		Status:     corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}},
	}
	list := fixture(nil, deploy, rs, lonely, node,
		crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute),
		crashingPod("web-abc-2", "web-abc", "uid-rs", 30*time.Minute),
		crashingPod("web-abc-3", "web-abc", "uid-rs", 5*time.Minute),
	)

	res := Collect(context.Background(), list, Options{Now: now})
	if len(res.Rows) != 3 {
		t.Fatalf("rows = %+v, want the deployment, the lone pod and the node", res.Rows)
	}
	// Errors first, newest first: the pod that can't be scheduled started
	// after the deployment's pods began crashing.
	if res.Rows[0].Name != "debug" || res.Rows[0].Summary.Problem != "Unschedulable" || res.Rows[0].Owner != nil {
		t.Errorf("first row = %+v, want the unschedulable pod, the newest error", res.Rows[0])
	}
	web := res.Rows[1]
	if web.Kind != "Deployment" || web.Name != "web" || web.UID != "uid-deploy" || web.Resource != "deployments" || web.Group != "apps" || web.Count != 3 {
		t.Errorf("second row = %+v, want the deployment with 3 pods", web)
	}
	if web.Owner == nil || web.Owner.Kind != "Deployment" || web.Summary.Problem != "CrashLoop" {
		t.Errorf("second row owner %+v, problem %q", web.Owner, web.Summary.Problem)
	}
	// The oldest pod speaks for the row.
	if web.Summary.Since != now.Add(-30*time.Minute).Format(time.RFC3339) {
		t.Errorf("since = %s, want the oldest pod's", web.Summary.Since)
	}
	if res.Rows[2].Kind != "Node" || res.Rows[2].Summary.State != "Cordoned" {
		t.Errorf("third row = %+v, want the cordoned node (warn) last", res.Rows[2])
	}
	if len(res.Unavailable) != 0 {
		t.Errorf("unavailable = %v", res.Unavailable)
	}
	// The cordoned node is still ready.
	if res.Nodes == nil || *res.Nodes != (NodeCounts{Ready: 1, Total: 1}) {
		t.Errorf("nodes = %+v, want 1 of 1 ready", res.Nodes)
	}
}

func TestCollectKeepsAFailedJobOverItsPods(t *testing.T) {
	cron := &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "nightly", Namespace: "shop", UID: "uid-cron"}}
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: "nightly-1", Namespace: "shop", UID: "uid-job", OwnerReferences: ownedBy("batch/v1", "CronJob", "nightly", "uid-cron")},
		Status:     batchv1.JobStatus{Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Message: "BackoffLimitExceeded"}}},
	}
	failedPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "nightly-1-x", Namespace: "shop", UID: "uid-pod", OwnerReferences: ownedBy("batch/v1", "Job", "nightly-1", "uid-job")},
		Status:     corev1.PodStatus{Phase: corev1.PodFailed},
	}
	res := Collect(context.Background(), fixture(nil, cron, job, failedPod), Options{Namespace: "shop", Now: now})
	// One row for the CronJob: the Job's failure, which says more than
	// its failed pod's.
	if len(res.Rows) != 1 {
		t.Fatalf("rows = %+v", res.Rows)
	}
	r := res.Rows[0]
	if r.Kind != "CronJob" || r.Owner == nil || r.Name != "nightly" || r.Summary.Problem != status.JobFailed || len(r.Also) != 0 {
		t.Errorf("row = %+v, want the job's failure rolled up to the CronJob", r)
	}
	if r.From == nil || r.From.Kind != "Job" || r.From.Name != "nightly-1" {
		t.Errorf("from = %+v, want the job", r.From)
	}
}

func TestCollectReportsWhatItCantRead(t *testing.T) {
	res := Collect(context.Background(), fixture(map[string]bool{"nodes": true, "pods": true}), Options{Now: now})
	if len(res.Rows) != 0 {
		t.Errorf("rows = %+v", res.Rows)
	}
	if len(res.Unavailable) != 2 || res.Unavailable[0] != "pods" || res.Unavailable[1] != "nodes" {
		t.Errorf("unavailable = %v, want pods and nodes", res.Unavailable)
	}
	if res.Nodes != nil {
		t.Errorf("nodes = %+v without access to them", res.Nodes)
	}
	// A namespace's problems don't read cluster-wide sources at all.
	res = Collect(context.Background(), fixture(map[string]bool{"nodes": true}), Options{Namespace: "shop", Now: now})
	if len(res.Unavailable) != 0 || res.Nodes != nil {
		t.Errorf("namespaced unavailable = %v, nodes = %+v", res.Unavailable, res.Nodes)
	}
}

func TestCollectResolvesCustomOwners(t *testing.T) {
	pod := crashingPod("canary-1", "canary-rs", "uid-crs", time.Minute)
	rs := &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: "canary-rs", Namespace: "shop", UID: "uid-crs", OwnerReferences: ownedBy("argoproj.io/v1alpha1", "Rollout", "canary", "uid-rollout")},
		Spec:       appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](1)},
		Status:     appsv1.ReplicaSetStatus{Replicas: 1},
	}
	resolve := func(_ context.Context, apiVersion, kind string) string {
		if apiVersion == "argoproj.io/v1alpha1" && kind == "Rollout" {
			return "rollouts"
		}
		return ""
	}
	res := Collect(context.Background(), fixture(nil, pod, rs), Options{Resolve: resolve, Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Kind != "Rollout" || res.Rows[0].Resource != "rollouts" || res.Rows[0].Group != "argoproj.io" {
		t.Errorf("rows = %+v, want the Rollout", res.Rows)
	}
}

func TestCollectAddsFiringAlerts(t *testing.T) {
	deploy := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-deploy"}, Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](0)}}
	rs := &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs", OwnerReferences: ownedBy("apps/v1", "Deployment", "web", "uid-deploy")},
		Spec:       appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](0)},
	}
	pod := crashingPod("web-abc-1", "web-abc", "uid-rs", time.Minute)
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "n1", UID: "uid-n1"}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}}
	at := now.Add(-time.Hour)
	alerts := []Alert{
		{Name: "KubePodCrashLooping", Severity: "warning", Summary: "Pod is crash looping.", Since: at, Labels: map[string]string{"namespace": "shop", "pod": "web-abc-1"}},
		{Name: "KubeDeploymentReplicasMismatch", Severity: "critical", Summary: "Replicas mismatch.", Since: at, Labels: map[string]string{"namespace": "shop", "deployment": "web"}},
		{Name: "NodeFilesystemAlmostFull", Severity: "warning", Labels: map[string]string{"node": "n1"}},
		{Name: "KubeQuotaAlmostFull", Severity: "warning", Summary: "Quota almost full.", Labels: map[string]string{"namespace": "shop"}},
		{Name: "TargetDown", Severity: "critical", Labels: map[string]string{"job": "kubelet"}},
		{Name: "KubePodNotReady", Severity: "warning", Labels: map[string]string{"namespace": "shop", "pod": "gone-1"}},
		{Name: "Watchdog", Severity: "none"},
		{Name: "InfoInhibitor", Severity: "info", Labels: map[string]string{"namespace": "shop", "pod": "web-abc-1"}},
		{Name: "Elsewhere", Severity: "critical", Labels: map[string]string{"namespace": "other", "pod": "x"}},
	}
	res := Collect(context.Background(), fixture(nil, deploy, rs, pod, node), Options{Now: now, Alerts: alerts})

	rows := map[string]Row{}
	for _, r := range res.Rows {
		rows[r.Kind+"/"+r.Name] = r
	}
	// One row for the Deployment: its pod's crash loop, with its own alert
	// and its pod's alongside.
	web, ok := rows["Deployment/web"]
	if !ok || web.Owner == nil || web.Summary.Problem != "CrashLoop" || web.From == nil || web.From.Name != "web-abc-1" {
		t.Errorf("deployment row = %+v (rows %+v)", web, res.Rows)
	}
	if len(web.Alerts) != 2 || web.Alerts[0].Name != "KubeDeploymentReplicasMismatch" || web.Alerts[0].Tone != status.ToneError ||
		web.Alerts[1].Name != "KubePodCrashLooping" || web.Alerts[1].Summary != "Pod is crash looping." || web.Alerts[1].Since != at.Format(time.RFC3339) {
		t.Errorf("deployment alerts = %+v, want the critical one first", web.Alerts)
	}
	// An object with only an alert gets a row about the alert.
	if r, ok := rows["Node/n1"]; !ok || r.UID != "uid-n1" || r.Summary.Problem != status.AlertFiring || r.Summary.State != "NodeFilesystemAlmostFull" || len(r.Alerts) != 0 {
		t.Errorf("node alert row = %+v", r)
	}
	// A pod that is gone still gets its row, named from the labels.
	if r, ok := rows["Pod/gone-1"]; !ok || r.UID != "" || r.Resource != "pods" || r.Namespace != "shop" || r.Summary.State != "KubePodNotReady" {
		t.Errorf("gone pod alert row = %+v", r)
	}
	if _, ok := rows["Pod/x"]; !ok || len(res.Rows) != 4 {
		t.Errorf("rows = %+v, want those and the pod in other", res.Rows)
	}
	// Alerts that name no object, without info or none ones.
	if len(res.Alerts) != 2 || res.Alerts[0].Name != "KubeQuotaAlmostFull" || res.Alerts[0].Namespace != "shop" || res.Alerts[0].Tone != status.ToneWarn ||
		res.Alerts[1].Name != "TargetDown" || res.Alerts[1].Tone != status.ToneError {
		t.Errorf("alerts = %+v, want the quota and TargetDown", res.Alerts)
	}

	// A namespace's problems leave other namespaces' alerts out.
	res = Collect(context.Background(), fixture(nil, deploy, rs, pod), Options{Namespace: "shop", Now: now, Alerts: alerts})
	if len(res.Alerts) != 1 || res.Alerts[0].Name != "KubeQuotaAlmostFull" {
		t.Errorf("namespaced alerts = %+v", res.Alerts)
	}
	for _, r := range res.Rows {
		if r.Namespace != "shop" {
			t.Errorf("namespaced row from %s: %+v", r.Namespace, r)
		}
	}
}

// shop is a Deployment web whose pods read ConfigMap web-config, with a
// ReplicaSet and, from pods, the problems given.
func shop(pods ...*corev1.Pod) []runtime.Object {
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-deploy"},
		Spec: appsv1.DeploymentSpec{Replicas: ptr.To[int32](2), Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "app", EnvFrom: []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "web-config"}}}}}},
			Volumes:    []corev1.Volume{{Name: "tls", VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "web-tls"}}}},
		}}},
		Status: appsv1.DeploymentStatus{Conditions: []appsv1.DeploymentCondition{{Type: appsv1.DeploymentAvailable, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(now.Add(-time.Hour))}}},
	}
	rs := &appsv1.ReplicaSet{
		ObjectMeta: metav1.ObjectMeta{Name: "web-abc", Namespace: "shop", UID: "uid-rs", OwnerReferences: ownedBy("apps/v1", "Deployment", "web", "uid-deploy")},
		Spec:       appsv1.ReplicaSetSpec{Replicas: ptr.To[int32](2)},
		Status:     appsv1.ReplicaSetStatus{Replicas: 2},
	}
	out := []runtime.Object{deploy, rs}
	for _, p := range pods {
		p.Labels = map[string]string{"app": "web"}
		out = append(out, p)
	}
	return out
}

func TestCollectGivesEachObjectOneRow(t *testing.T) {
	pulling := crashingPod("web-abc-2", "web-abc", "uid-rs", 2*time.Minute)
	pulling.Status.ContainerStatuses[0].State.Waiting = &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: "pull access denied"}
	res := Collect(context.Background(), fixture(nil, shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute), pulling)...), Options{Now: now})
	if len(res.Rows) != 1 {
		t.Fatalf("rows = %+v, want one for the Deployment", res.Rows)
	}
	r := res.Rows[0]
	// Both are errors; the crash loop has lasted longer. The Deployment's
	// own Unavailable says less than either and is left out.
	if r.Summary.Problem != "CrashLoop" || r.Count != 1 || r.From == nil || r.From.Name != "web-abc-1" {
		t.Errorf("row = %+v, want the crash loop first", r)
	}
	if len(r.Also) != 1 || r.Also[0].Summary.Problem != "ImagePull" || r.Also[0].Count != 1 || r.Also[0].Object != nil {
		t.Errorf("also = %+v, want the image pull", r.Also)
	}
}

func TestCollectNamesTheServicesARowBreaks(t *testing.T) {
	svc := func(name string, sel map[string]string) *corev1.Service {
		return &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop"}, Spec: corev1.ServiceSpec{Selector: sel}}
	}
	objs := shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute))
	objs = append(objs,
		svc("web", map[string]string{"app": "web"}),
		svc("other", map[string]string{"app": "other"}),
		svc("headless", nil),
		&corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: "ext", Namespace: "shop"}, Spec: corev1.ServiceSpec{Type: corev1.ServiceTypeExternalName}},
	)
	res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
	if len(res.Rows) != 1 {
		t.Fatalf("rows = %+v", res.Rows)
	}
	also := res.Rows[0].Also
	if len(also) != 1 || also[0].Object == nil || also[0].Object.Kind != "Service" || also[0].Object.Name != "web" || also[0].Summary.Problem != status.NoReadyEndpoints {
		t.Errorf("also = %+v, want Service web without endpoints", also)
	}

	// A ready pod behind the Service keeps it working.
	ready := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "web-abc-2", Namespace: "shop", UID: "uid-web-abc-2", OwnerReferences: ownedBy("apps/v1", "ReplicaSet", "web-abc", "uid-rs")},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}}, ContainerStatuses: []corev1.ContainerStatus{{Name: "app", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}},
	}
	objs = append(objs, ready)
	ready.Labels = map[string]string{"app": "web"}
	res = Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
	if len(res.Rows) != 1 || len(res.Rows[0].Also) != 0 {
		t.Errorf("rows = %+v, want no Service impact with a ready pod", res.Rows)
	}
}

func TestCollectFindsTheChangeBeforeAProblem(t *testing.T) {
	began := now.Add(-10 * time.Minute)
	var asked []ObjectKey
	var from, to time.Time
	find := func(objects []ObjectKey, f, tt time.Time, _ bool) *changes.Change {
		asked, from, to = objects, f, tt
		return &changes.Change{ID: 7, Kind: "ConfigMap", Name: "web-config", Time: began.Add(-time.Minute)}
	}
	res := Collect(context.Background(), fixture(nil, shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute))...), Options{Now: now, Changes: find})
	if len(res.Rows) != 1 || res.Rows[0].Change == nil || res.Rows[0].Change.ID != 7 {
		t.Fatalf("rows = %+v, want the change", res.Rows)
	}
	want := []ObjectKey{
		{Resource: "deployments", Namespace: "shop", Name: "web"},
		{Resource: "secrets", Namespace: "shop", Name: "web-tls"},
		{Resource: "configmaps", Namespace: "shop", Name: "web-config"},
	}
	if len(asked) != len(want) {
		t.Fatalf("asked about %+v, want %+v", asked, want)
	}
	for i := range want {
		if asked[i] != want[i] {
			t.Errorf("asked[%d] = %+v, want %+v", i, asked[i], want[i])
		}
	}
	if !from.Equal(began.Add(-changeLookback)) || !to.Equal(began.Add(changeSlack)) {
		t.Errorf("window = %s..%s, want the day before %s", from, to, began)
	}
}

// A replica count doesn't change what a container runs: a scale isn't the
// change before a crash loop or a container that can't start, though one
// can be before a pod that can't be scheduled.
func TestCollectLeavesScalesOutOfTheChangeBeforeACrashOrAFailedStart(t *testing.T) {
	pulling := crashingPod("api-abc-1", "api-abc", "uid-api-rs", 3*time.Minute)
	pulling.OwnerReferences = nil
	pulling.Status.ContainerStatuses[0].State.Waiting = &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff"}
	pending := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "debug", Namespace: "shop", UID: "uid-debug"},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{
			{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable, LastTransitionTime: metav1.NewTime(now.Add(-time.Minute))},
		}},
	}
	asked := map[string]bool{}
	find := func(objects []ObjectKey, _, _ time.Time, scales bool) *changes.Change {
		asked[objects[0].Name] = scales
		return nil
	}
	Collect(context.Background(), fixture(nil, append(shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute)), pulling, pending)...), Options{Now: now, Changes: find})
	if scales, ok := asked["web"]; !ok || scales {
		t.Errorf("the crash-looping Deployment: asked %v with scales %v, want asked without them", ok, scales)
	}
	if scales, ok := asked["api-abc-1"]; !ok || scales {
		t.Errorf("the pod that can't pull its image: asked %v with scales %v, want asked without them", ok, scales)
	}
	if scales, ok := asked["debug"]; !ok || !scales {
		t.Errorf("the pod that can't be scheduled: asked %v with scales %v, want asked with them", ok, scales)
	}
}

func TestResourcesAreWhatCollectLists(t *testing.T) {
	for _, ns := range []string{"", "shop"} {
		listed := map[schema.GroupVersionResource]bool{}
		Collect(context.Background(), func(_ context.Context, gvr schema.GroupVersionResource, in string) ([]runtime.Object, error) {
			// The storage classes are read for the whole cluster, whatever
			// the namespace (StatusEnv), and aren't among Resources.
			if gvr == storageClassesGVR {
				if in != "" {
					t.Errorf("storage classes listed in %q, want the whole cluster", in)
				}
				return nil, nil
			}
			listed[gvr] = true
			return nil, nil
		}, Options{Namespace: ns})
		got := Resources(ns)
		if len(got) != len(listed) {
			t.Errorf("namespace %q: Resources has %d types, Collect listed %d", ns, len(got), len(listed))
		}
		for _, gvr := range got {
			if !listed[gvr] {
				t.Errorf("namespace %q: Collect didn't list %v", ns, gvr)
			}
		}
	}
}

// A cluster that gives no answer at all is not a cluster with no problems:
// Collect says it couldn't reach it, and an error from the API server
// itself (a type it fails to serve) is still skipped.
func TestCollectTellsAnUnreachableClusterApart(t *testing.T) {
	t.Parallel()
	down := func(context.Context, schema.GroupVersionResource, string) ([]runtime.Object, error) {
		return nil, errors.New(`dial tcp: lookup mk: no such host`)
	}
	if res := Collect(context.Background(), down, Options{Now: time.Now()}); !res.Unreachable || len(res.Rows) != 0 {
		t.Errorf("unreachable cluster: Unreachable %v, %d rows", res.Unreachable, len(res.Rows))
	}
	busy := func(_ context.Context, gvr schema.GroupVersionResource, _ string) ([]runtime.Object, error) {
		return nil, apierrors.NewServiceUnavailable("the server is currently unable to handle the request")
	}
	if res := Collect(context.Background(), busy, Options{Now: time.Now()}); res.Unreachable {
		t.Error("an answer from the API server counted as no answer")
	}
}

// One list without an answer on a cluster that answers the others (a
// dropped HTTP/2 connection) leaves the rows the others give and says
// which it couldn't check. Without pods, or without any answer, nothing
// was checked; a custom resource "not installed" is no answer.
func TestCollectAnswersWhatTheOtherListsFound(t *testing.T) {
	t.Parallel()
	objs := shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute))
	dropping := func(fail ...string) Lister {
		found := fixture(nil, objs...)
		return func(ctx context.Context, gvr schema.GroupVersionResource, ns string) ([]runtime.Object, error) {
			if slices.Contains(fail, gvr.Resource) {
				return nil, errors.New(`Get "https://10.0.0.1:6443/apis/batch/v1/jobs": http2: client connection lost`)
			}
			return found(ctx, gvr, ns)
		}
	}
	res := Collect(context.Background(), dropping("jobs", "nodes"), Options{Now: now})
	if res.Unreachable || len(res.Rows) != 1 || res.Rows[0].Name != "web" {
		t.Fatalf("Unreachable %v, rows %+v", res.Unreachable, res.Rows)
	}
	if !slices.Equal(res.Unanswered, []string{"jobs", "nodes"}) || len(res.Unavailable) != 0 {
		t.Errorf("unanswered = %v, unavailable = %v, want the lists without an answer apart", res.Unanswered, res.Unavailable)
	}

	if res := Collect(context.Background(), dropping("pods"), Options{Now: now}); !res.Unreachable || res.NoAnswer == nil {
		t.Errorf("without pods: Unreachable %v, %v", res.Unreachable, res.NoAnswer)
	}
	var builtIn []string
	for _, src := range sources {
		if !src.optional {
			builtIn = append(builtIn, src.gvr.Resource)
		}
	}
	if res := Collect(context.Background(), dropping(builtIn...), Options{Now: now}); !res.Unreachable {
		t.Error("with only custom resources not installed: no Unreachable")
	}
}

// The CA bundle every pod mounts, through its service-account volume, is
// never the change behind a problem.
func TestCollectDoesNotAskAboutTheClusterCA(t *testing.T) {
	objs := shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute))
	deploy := objs[0].(*appsv1.Deployment)
	deploy.Spec.Template.Spec.Volumes = append(deploy.Spec.Template.Spec.Volumes, corev1.Volume{Name: "kube-api-access-x2v9", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{
		Sources: []corev1.VolumeProjection{
			{ServiceAccountToken: &corev1.ServiceAccountTokenProjection{Path: "token"}},
			{ConfigMap: &corev1.ConfigMapProjection{LocalObjectReference: corev1.LocalObjectReference{Name: "kube-root-ca.crt"}}},
			{DownwardAPI: &corev1.DownwardAPIProjection{}},
		},
	}}})
	var asked []ObjectKey
	find := func(objects []ObjectKey, _, _ time.Time, _ bool) *changes.Change {
		asked = objects
		return nil
	}
	Collect(context.Background(), fixture(nil, objs...), Options{Now: now, Changes: find})
	want := []ObjectKey{
		{Resource: "deployments", Namespace: "shop", Name: "web"},
		{Resource: "secrets", Namespace: "shop", Name: "web-tls"},
		{Resource: "configmaps", Namespace: "shop", Name: "web-config"},
	}
	if !slices.Equal(asked, want) {
		t.Errorf("asked about %+v, want %+v", asked, want)
	}
}

// A workload Helm installed can have broken with a release: the change
// before its problem can be one of the release's revisions.
func TestCollectAsksAboutTheHelmRelease(t *testing.T) {
	objs := shop(crashingPod("web-abc-1", "web-abc", "uid-rs", 10*time.Minute))
	objs[0].(*appsv1.Deployment).Annotations = map[string]string{"meta.helm.sh/release-name": "storefront", "meta.helm.sh/release-namespace": "apps"}
	var asked []ObjectKey
	find := func(objects []ObjectKey, _, _ time.Time, _ bool) *changes.Change {
		asked = objects
		return nil
	}
	Collect(context.Background(), fixture(nil, objs...), Options{Now: now, Changes: find})
	if want := (ObjectKey{Resource: changes.HelmResource, Namespace: "apps", Name: "storefront"}); !slices.Contains(asked, want) {
		t.Errorf("asked about %+v, want the release %+v too", asked, want)
	}
}

// Helm names its release in annotations; charts from before Helm 3 only
// in the recommended labels.
func TestHelmReleaseOfAnObject(t *testing.T) {
	for _, tc := range []struct {
		annotations, labels map[string]string
		want                ObjectKey
		ok                  bool
	}{
		{map[string]string{"meta.helm.sh/release-name": "web"}, nil, ObjectKey{Resource: changes.HelmResource, Namespace: "shop", Name: "web"}, true},
		{nil, map[string]string{"app.kubernetes.io/managed-by": "Helm", "app.kubernetes.io/instance": "web"}, ObjectKey{Resource: changes.HelmResource, Namespace: "shop", Name: "web"}, true},
		{nil, map[string]string{"app.kubernetes.io/instance": "web"}, ObjectKey{}, false},
	} {
		got, ok := helmRelease(&metav1.ObjectMeta{Namespace: "shop", Annotations: tc.annotations, Labels: tc.labels})
		if got != tc.want || ok != tc.ok {
			t.Errorf("%v %v: got %+v %v", tc.annotations, tc.labels, got, ok)
		}
	}
}

// A Deployment its finalizers have kept for minutes after its delete is
// listed, with what it waits for.
func TestCollectListsADeletionFinalizersHold(t *testing.T) {
	gone := metav1.NewTime(now.Add(-20 * time.Minute))
	held := &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: "uid-web", DeletionTimestamp: &gone, Finalizers: []string{"example.com/hold"}}}
	res := Collect(context.Background(), fixture(nil, held), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Name != "web" || res.Rows[0].Summary.Problem != "DeletionStuck" || res.Rows[0].Summary.Message != "Waiting for finalizers: example.com/hold" {
		t.Fatalf("rows = %+v", res.Rows)
	}
}

// A failed Job's row named no pod, so it showed none of the log that says
// why; crash loops and failing init containers show theirs.
func TestCollectNamesTheFailedPodWhoseLogSaysWhyAJobFailed(t *testing.T) {
	failedPod := func(name string, finished time.Duration) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", UID: types.UID("uid-" + name), OwnerReferences: ownedBy("batch/v1", "Job", "nightly-1", "uid-job")},
			Status: corev1.PodStatus{Phase: corev1.PodFailed, ContainerStatuses: []corev1.ContainerStatus{{Name: "work", State: corev1.ContainerState{
				Terminated: &corev1.ContainerStateTerminated{ExitCode: 2, FinishedAt: metav1.NewTime(now.Add(-finished))},
			}}}},
		}
	}
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: "nightly-1", Namespace: "shop", UID: "uid-job"},
		Status:     batchv1.JobStatus{Conditions: []batchv1.JobCondition{{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Reason: "BackoffLimitExceeded"}}},
	}
	lastRun := func(t *testing.T, r Row) string {
		t.Helper()
		b, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			LastRun json.RawMessage `json:"lastRun"`
		}
		_ = json.Unmarshal(b, &out)
		return string(out.LastRun)
	}

	res := Collect(context.Background(), fixture(nil, job, failedPod("nightly-1-a", 3*time.Minute), failedPod("nightly-1-b", time.Minute)), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Kind != "Job" {
		t.Fatalf("rows = %+v", res.Rows)
	}
	if got := lastRun(t, res.Rows[0]); got != `{"pod":"nightly-1-b","container":"work"}` {
		t.Errorf("lastRun = %s, want the newest failed pod and its container", got)
	}

	// Listed unstructured, as the dynamic client gives pods, the same.
	raw, err := runtime.DefaultUnstructuredConverter.ToUnstructured(failedPod("nightly-1-c", 2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	asListed := func(_ context.Context, gvr schema.GroupVersionResource, ns string) ([]runtime.Object, error) {
		if gvr.Resource == "pods" {
			return []runtime.Object{&unstructured.Unstructured{Object: raw}}, nil
		}
		return fixture(nil, job)(context.Background(), gvr, ns)
	}
	res = Collect(context.Background(), asListed, Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || lastRun(t, res.Rows[0]) != `{"pod":"nightly-1-c","container":"work"}` {
		t.Errorf("rows = %+v, want nightly-1-c's last run from the unstructured pod", res.Rows)
	}

	// Rolled up to its CronJob, the row names the same pod.
	cron := &batchv1.CronJob{ObjectMeta: metav1.ObjectMeta{Name: "nightly", Namespace: "shop", UID: "uid-cron"}}
	owned := job.DeepCopy()
	owned.OwnerReferences = ownedBy("batch/v1", "CronJob", "nightly", "uid-cron")
	res = Collect(context.Background(), fixture(nil, cron, owned, failedPod("nightly-1-b", time.Minute)), Options{Namespace: "shop", Now: now})
	if len(res.Rows) != 1 || res.Rows[0].Kind != "CronJob" {
		t.Fatalf("rows = %+v", res.Rows)
	}
	if got := lastRun(t, res.Rows[0]); got != `{"pod":"nightly-1-b","container":"work"}` {
		t.Errorf("lastRun = %s on the CronJob's row", got)
	}
}
