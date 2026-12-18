// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package graph

import (
	"encoding/json"
	"slices"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
)

var now = time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)

func meta(name string, labels map[string]string, owner ...metav1.OwnerReference) metav1.ObjectMeta {
	return metav1.ObjectMeta{Name: name, Namespace: "shop", Labels: labels, OwnerReferences: owner, CreationTimestamp: metav1.NewTime(now.Add(-time.Hour))}
}

func ownedBy(kind, name string) metav1.OwnerReference {
	return metav1.OwnerReference{Kind: kind, Name: name, Controller: ptr.To(true)}
}

func template(labels map[string]string, spec corev1.PodSpec) corev1.PodTemplateSpec {
	return corev1.PodTemplateSpec{ObjectMeta: metav1.ObjectMeta{Labels: labels}, Spec: spec}
}

func readyPod(name, node string, labels map[string]string, owner metav1.OwnerReference) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: meta(name, labels, owner),
		Spec:       corev1.PodSpec{NodeName: node, Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:             corev1.PodRunning,
			Conditions:        []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionTrue}},
			ContainerStatuses: []corev1.ContainerStatus{{Name: "app", Ready: true, State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}},
		},
	}
}

func crashingPod(name, node string, labels map[string]string, owner metav1.OwnerReference) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: meta(name, labels, owner),
		Spec:       corev1.PodSpec{NodeName: node, Containers: []corev1.Container{{Name: "app"}}},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse}},
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", RestartCount: 7,
				State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 5m0s"}},
			}},
		},
	}
}

func service(name string, selector map[string]string) *corev1.Service {
	return &corev1.Service{ObjectMeta: meta(name, nil), Spec: corev1.ServiceSpec{Selector: selector, Ports: []corev1.ServicePort{{Port: 80}}}}
}

func ingress(name, host, svc, tls string) *networkingv1.Ingress {
	ing := &networkingv1.Ingress{ObjectMeta: meta(name, nil), Spec: networkingv1.IngressSpec{Rules: []networkingv1.IngressRule{{
		Host: host,
		IngressRuleValue: networkingv1.IngressRuleValue{HTTP: &networkingv1.HTTPIngressRuleValue{Paths: []networkingv1.HTTPIngressPath{{
			Path: "/", Backend: networkingv1.IngressBackend{Service: &networkingv1.IngressServiceBackend{Name: svc}},
		}}}},
	}}}}
	if tls != "" {
		ing.Spec.TLS = []networkingv1.IngressTLS{{Hosts: []string{host}, SecretName: tls}}
	}
	return ing
}

// shop is a namespace with a healthy web app behind an Ingress, a
// crash-looping notify app behind another, a Service that selects nothing,
// an Ingress to a Service that is gone, a StatefulSet with a claim, a
// CronJob's runs, a bare pod and a Gateway API route.
func shop() Input {
	web := map[string]string{"app": "web"}
	notify := map[string]string{"app": "notify", "argocd.argoproj.io/instance": "notify"}
	db := map[string]string{"app": "db"}
	webSpec := corev1.PodSpec{
		ServiceAccountName: "web-sa",
		Volumes: []corev1.Volume{
			{Name: "config", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "app-config"}}}},
			{Name: "flags", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "maybe"}, Optional: ptr.To(true)}}},
			{Name: "kube-api-access-x", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{
				{ConfigMap: &corev1.ConfigMapProjection{LocalObjectReference: corev1.LocalObjectReference{Name: "kube-root-ca.crt"}}},
			}}}},
		},
		Containers: []corev1.Container{{Name: "app", Env: []corev1.EnvVar{{Name: "DB", ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: "db-creds"}, Key: "password"},
		}}}}},
	}
	webPod := func(name, node string) *corev1.Pod {
		p := readyPod(name, node, web, ownedBy("ReplicaSet", "web-7d9f"))
		p.Spec = *webSpec.DeepCopy()
		p.Spec.NodeName = node
		return p
	}
	route := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1", "kind": "HTTPRoute",
		"metadata": map[string]any{"name": "api", "namespace": "shop"},
		"spec": map[string]any{
			"hostnames":  []any{"api.example.com"},
			"parentRefs": []any{map[string]any{"name": "gw"}},
			"rules":      []any{map[string]any{"backendRefs": []any{map[string]any{"name": "web", "port": int64(80)}}}},
		},
	}}
	gateway := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "gateway.networking.k8s.io/v1", "kind": "Gateway",
		"metadata": map[string]any{"name": "gw", "namespace": "shop"},
		"spec":     map[string]any{"gatewayClassName": "nginx"},
	}}
	succeeded := readyPod("backup-1-x", "n1", nil, ownedBy("Job", "backup-1"))
	succeeded.Status.Phase = corev1.PodSucceeded
	return Input{
		Pods: []*corev1.Pod{
			webPod("web-7d9f-a", "n1"), webPod("web-7d9f-b", "n2"),
			crashingPod("notify-5c4-x", "n1", map[string]string{"app": "notify"}, ownedBy("ReplicaSet", "notify-5c4")),
			readyPod("db-0", "n2", db, ownedBy("StatefulSet", "db")),
			succeeded,
			readyPod("backup-2-x", "n1", nil, ownedBy("Job", "backup-2")),
			readyPod("debug", "n1", map[string]string{"run": "debug"}, metav1.OwnerReference{}),
		},
		Deployments: []*appsv1.Deployment{
			{
				ObjectMeta: meta("web", web), Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(2)), Template: template(web, webSpec)},
				Status: appsv1.DeploymentStatus{Replicas: 2, ReadyReplicas: 2, AvailableReplicas: 2},
			},
			{
				ObjectMeta: meta("notify", notify), Spec: appsv1.DeploymentSpec{Replicas: ptr.To(int32(1)), Template: template(map[string]string{"app": "notify"}, corev1.PodSpec{})},
				Status: appsv1.DeploymentStatus{Replicas: 1},
			},
		},
		ReplicaSets: []*appsv1.ReplicaSet{
			{ObjectMeta: meta("web-7d9f", web, ownedBy("Deployment", "web")), Spec: appsv1.ReplicaSetSpec{Replicas: ptr.To(int32(2))}},
			{ObjectMeta: meta("notify-5c4", nil, ownedBy("Deployment", "notify")), Spec: appsv1.ReplicaSetSpec{Replicas: ptr.To(int32(1))}},
		},
		StatefulSets: []*appsv1.StatefulSet{{
			ObjectMeta: meta("db", db),
			Spec: appsv1.StatefulSetSpec{
				Replicas: ptr.To(int32(1)), Template: template(db, corev1.PodSpec{}),
				VolumeClaimTemplates: []corev1.PersistentVolumeClaim{{ObjectMeta: metav1.ObjectMeta{Name: "data"}}},
			},
			Status: appsv1.StatefulSetStatus{Replicas: 1, ReadyReplicas: 1},
		}},
		CronJobs: []*batchv1.CronJob{{ObjectMeta: meta("backup", nil), Spec: batchv1.CronJobSpec{Schedule: "0 3 * * *"}}},
		Jobs: []*batchv1.Job{
			{ObjectMeta: meta("backup-1", nil, ownedBy("CronJob", "backup")), Status: batchv1.JobStatus{
				Succeeded:  1,
				Conditions: []batchv1.JobCondition{{Type: batchv1.JobComplete, Status: corev1.ConditionTrue}},
			}},
			{ObjectMeta: meta("backup-2", nil, ownedBy("CronJob", "backup")), Status: batchv1.JobStatus{Active: 1}},
		},
		Services: []*corev1.Service{
			service("web", map[string]string{"app": "web"}),
			service("notification-svc", map[string]string{"app": "notify"}),
			service("orphan", map[string]string{"app": "nothing"}),
			{ObjectMeta: meta("db", nil), Spec: corev1.ServiceSpec{ClusterIP: corev1.ClusterIPNone, Selector: db, Ports: []corev1.ServicePort{{Port: 5432}}}},
		},
		Ingresses: []*networkingv1.Ingress{
			ingress("web", "shop.example.com", "web", "web-tls"),
			ingress("notify", "notify.example.com", "notification-svc", ""),
			ingress("old", "old.example.com", "gone", ""),
		},
		ConfigMaps: []*corev1.ConfigMap{
			{ObjectMeta: meta("app-config", nil)}, {ObjectMeta: meta("unused", nil)}, {ObjectMeta: meta("kube-root-ca.crt", nil)},
		},
		Secrets: []*corev1.Secret{{ObjectMeta: meta("db-creds", nil), Type: corev1.SecretTypeOpaque}},
		PVCs: []*corev1.PersistentVolumeClaim{{
			ObjectMeta: meta("data-db-0", nil),
			Spec:       corev1.PersistentVolumeClaimSpec{StorageClassName: ptr.To("local-path")},
			Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound, Capacity: corev1.ResourceList{corev1.ResourceStorage: resource.MustParse("10Gi")}},
		}},
		ServiceAccounts: []*corev1.ServiceAccount{{ObjectMeta: meta("web-sa", nil)}},
		Gateways:        []*unstructured.Unstructured{gateway},
		Routes:          []*unstructured.Unstructured{route},
		Listed:          map[string]bool{"services": true, "configmaps": true, "secrets": true, "persistentvolumeclaims": true, "serviceaccounts": true},
		Problems: []problems.Row{{
			Kind: "Deployment", Namespace: "shop", Name: "notify", Count: 1, Owner: &problems.Owner{Group: "apps", Kind: "Deployment", Name: "notify"},
			Summary: status.Summary{Tone: status.ToneError, State: "CrashLoopBackOff", Problem: "CrashLoop"},
		}},
	}
}

func nodeByID(g *Graph, id string) *Node {
	for i := range g.Nodes {
		if g.Nodes[i].ID == id {
			return &g.Nodes[i]
		}
	}
	return nil
}

func hasEdge(g *Graph, from, to, typ string) bool {
	return slices.Contains(g.Edges, Edge{From: from, To: to, Type: typ})
}

func TestBuildConnectsTheChain(t *testing.T) {
	in := shop()
	in.PVCs = append(in.PVCs, &corev1.PersistentVolumeClaim{ObjectMeta: meta("left-over", nil), Status: corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound}})
	g := Build(in, Options{Now: now})
	if n := nodeByID(g, "PersistentVolumeClaim/shop/left-over"); n == nil || n.Summary.State != "Bound" {
		t.Errorf("a claim nothing mounts should be on the map: %+v", n)
	}
	want := []Edge{
		{"Ingress/shop/web", "Service/shop/web", Routes},
		{"Service/shop/web", "Deployment/shop/web", Selects},
		{"Deployment/shop/web", "Pod/shop/web-7d9f-a", Owns},
		{"Deployment/shop/web", "Pod/shop/web-7d9f-b", Owns},
		{"Deployment/shop/web", "ConfigMap/shop/app-config", Mounts},
		{"Deployment/shop/web", "Secret/shop/db-creds", Uses},
		{"Deployment/shop/web", "ServiceAccount/shop/web-sa", Uses},
		{"Ingress/shop/web", "Secret/shop/web-tls", Uses},
		{"Ingress/shop/notify", "Service/shop/notification-svc", Routes},
		{"Service/shop/notification-svc", "Deployment/shop/notify", Selects},
		{"Deployment/shop/notify", "Pod/shop/notify-5c4-x", Owns},
		{"Ingress/shop/old", "Service/shop/gone", Routes},
		{"Service/shop/db", "StatefulSet/shop/db", Selects},
		{"StatefulSet/shop/db", "Pod/shop/db-0", Owns},
		{"StatefulSet/shop/db", "PersistentVolumeClaim/shop/data-db-0", Mounts},
		{"CronJob/shop/backup", "Job/shop/backup-1", Owns},
		{"CronJob/shop/backup", "Job/shop/backup-2", Owns},
		{"Job/shop/backup-2", "Pod/shop/backup-2-x", Owns},
		{"Gateway/shop/gw", "HTTPRoute/shop/api", Routes},
		{"HTTPRoute/shop/api", "Service/shop/web", Routes},
	}
	for _, e := range want {
		if !hasEdge(g, e.From, e.To, e.Type) {
			t.Errorf("missing edge %+v", e)
		}
	}
	// ReplicaSets are drawn as their Deployment, finished pods are history,
	// and nothing refers to the unused ConfigMap, the injected CA bundle,
	// the optional ConfigMap that doesn't exist or the default account.
	for _, id := range []string{"ReplicaSet/shop/web-7d9f", "Pod/shop/backup-1-x", "ConfigMap/shop/unused", "ConfigMap/shop/kube-root-ca.crt", "ConfigMap/shop/maybe", "ServiceAccount/shop/default"} {
		if nodeByID(g, id) != nil {
			t.Errorf("%s should not be on the map", id)
		}
	}
	if n := nodeByID(g, "Pod/shop/debug"); n == nil || slices.ContainsFunc(g.Edges, func(e Edge) bool { return e.To == n.ID }) {
		t.Errorf("the bare pod is on the map with nothing owning it: %+v", n)
	}
	if g.Truncated || g.Total != len(g.Nodes) || g.GroupBy != ByNamespace {
		t.Errorf("truncated=%v total=%d nodes=%d groupBy=%s", g.Truncated, g.Total, len(g.Nodes), g.GroupBy)
	}
	details := map[string]string{
		"Ingress/shop/web": "shop.example.com", "Service/shop/web": "ClusterIP · 80", "Service/shop/db": "Headless · 5432",
		"PersistentVolumeClaim/shop/data-db-0": "10Gi · local-path", "Pod/shop/db-0": "n2", "CronJob/shop/backup": "0 3 * * *",
		"HTTPRoute/shop/api": "api.example.com", "Gateway/shop/gw": "nginx",
	}
	for id, want := range details {
		if n := nodeByID(g, id); n == nil || n.Detail != want {
			t.Errorf("%s detail = %+v, want %q", id, n, want)
		}
	}
	if n := nodeByID(g, "HTTPRoute/shop/api"); n.APIVersion != "gateway.networking.k8s.io/v1" || n.Resource != "httproutes" {
		t.Errorf("route = %+v", n)
	}
}

func TestBuildExplainsProblems(t *testing.T) {
	g := Build(shop(), Options{Now: now})
	problem := func(id string) string {
		n := nodeByID(g, id)
		if n == nil || n.Problem == nil {
			return ""
		}
		return n.Problem.Summary.Problem
	}
	cases := map[string]string{
		// The row internal/problems made for the Deployment, from its pod.
		"Deployment/shop/notify":        "CrashLoop",
		"Pod/shop/notify-5c4-x":         "CrashLoop",
		"Service/shop/notification-svc": status.NoReadyEndpoints,
		"Service/shop/orphan":           NoMatchingPods,
		"Service/shop/gone":             NotFound,
		"Secret/shop/web-tls":           NotFound,
		"Deployment/shop/web":           "",
		"Service/shop/web":              "",
		"Ingress/shop/notify":           "",
	}
	for id, want := range cases {
		if got := problem(id); got != want {
			t.Errorf("%s problem = %q, want %q", id, got, want)
		}
	}
	if n := nodeByID(g, "Service/shop/orphan"); n.Problem.Summary.Message != "app=nothing" || n.Problem.Summary.Tone != status.ToneWarn {
		t.Errorf("orphan = %+v", n.Problem)
	}
	if n := nodeByID(g, "Service/shop/gone"); !n.Missing || n.Resource != "services" {
		t.Errorf("gone = %+v", n)
	}
}

// A row that stands for several bare pods with one problem (Alike) is
// about all of them: the pod it names shows its own problem, as each of
// the others does, not the count.
func TestBuildLeavesARowOfSeveralPodsToThePods(t *testing.T) {
	in := shop()
	in.Problems = append(in.Problems, problems.Row{
		Kind: "Pod", Namespace: "shop", Name: "notify-5c4-x", Count: 30, Alike: &problems.Alike{Key: "CrashLoop/1", Names: []string{"notify-5c4-x"}},
		Summary: status.Summary{Tone: status.ToneError, State: "CrashLoopBackOff", Problem: "CrashLoop"},
	})
	g := Build(in, Options{Now: now})
	if n := nodeByID(g, "Pod/shop/notify-5c4-x"); n == nil || n.Problem == nil || n.Problem.Count != 1 {
		t.Errorf("pod = %+v, want its own problem, counted once", n)
	}
}

func TestChainsKeepWhatLeadsToAProblem(t *testing.T) {
	g := Build(shop(), Options{Now: now})
	chains := Chains(g.Nodes, g.Edges)
	for _, id := range []string{"Ingress/shop/notify", "Service/shop/notification-svc", "Deployment/shop/notify", "Pod/shop/notify-5c4-x", "Service/shop/orphan", "Ingress/shop/old", "Service/shop/gone", "Ingress/shop/web", "Secret/shop/web-tls"} {
		if !chains[id] {
			t.Errorf("%s should be on a chain", id)
		}
	}
	for _, id := range []string{"Deployment/shop/web", "Pod/shop/web-7d9f-a", "Service/shop/web", "StatefulSet/shop/db"} {
		if chains[id] {
			t.Errorf("%s should not be on a chain", id)
		}
	}

	only := Build(shop(), Options{Now: now, ProblemsOnly: true})
	if len(only.Nodes) != len(chains) || only.Total != len(chains) {
		t.Fatalf("problems only: %d nodes, total %d, want %d", len(only.Nodes), only.Total, len(chains))
	}
	for _, e := range only.Edges {
		if !chains[e.From] || !chains[e.To] {
			t.Errorf("edge %+v leaves the chains", e)
		}
	}
	if !hasEdge(only, "Service/shop/notification-svc", "Deployment/shop/notify", Selects) {
		t.Error("problems only lost the chain's edge")
	}
}

func TestChainsKeepConfigOfAProblem(t *testing.T) {
	in := shop()
	in.Problems = append(in.Problems, problems.Row{
		Kind: "Deployment", Namespace: "shop", Name: "web", Count: 2,
		Summary: status.Summary{Tone: status.ToneWarn, Problem: "NotReady"},
	})
	g := Build(in, Options{Now: now, ProblemsOnly: true})
	for _, id := range []string{"ConfigMap/shop/app-config", "Secret/shop/db-creds", "Deployment/shop/web", "Service/shop/web"} {
		if nodeByID(g, id) == nil {
			t.Errorf("%s should be kept with the Deployment's problem", id)
		}
	}
	// A healthy pod of a workload with a problem is not.
	if nodeByID(g, "Pod/shop/web-7d9f-a") != nil {
		t.Error("healthy pod kept")
	}
	if n := nodeByID(g, "Deployment/shop/web"); n.Problem.Count != 2 {
		t.Errorf("count = %d", n.Problem.Count)
	}
}

func TestGroupByApp(t *testing.T) {
	g := Build(shop(), Options{Now: now, GroupBy: ByApp})
	boxes := map[string]string{
		"Deployment/shop/web":           "shop/web",
		"Pod/shop/web-7d9f-a":           "shop/web",
		"Service/shop/web":              "shop/web",
		"Ingress/shop/web":              "shop/web",
		"ConfigMap/shop/app-config":     "shop/web",
		"Deployment/shop/notify":        "shop/notify@argocd",
		"Service/shop/notification-svc": "shop/notify@argocd",
		"Ingress/shop/notify":           "shop/notify@argocd",
		"Job/shop/backup-2":             "shop/backup",
		"Pod/shop/backup-2-x":           "shop/backup",
		"Service/shop/orphan":           "",
		"Ingress/shop/old":              "",
		"Gateway/shop/gw":               "shop/web",
	}
	for id, want := range boxes {
		if n := nodeByID(g, id); n == nil || n.Box != want {
			t.Errorf("%s box = %+v, want %q", id, n, want)
		}
	}
	i := slices.IndexFunc(g.Groups, func(gr Group) bool { return gr.ID == "shop/notify@argocd" })
	if i < 0 || g.Groups[i] != (Group{ID: "shop/notify@argocd", Kind: ByApp, Label: "notify", Namespace: "shop", Source: "argocd"}) {
		t.Errorf("groups = %+v", g.Groups)
	}
}

func TestGroupByNode(t *testing.T) {
	g := Build(shop(), Options{Now: now, GroupBy: ByNode})
	boxes := map[string]string{
		"Pod/shop/web-7d9f-a": "n1",
		"Pod/shop/web-7d9f-b": "n2",
		// Its pods are on two nodes.
		"Deployment/shop/web":                  "",
		"Deployment/shop/notify":               "n1",
		"Service/shop/notification-svc":        "n1",
		"Ingress/shop/notify":                  "n1",
		"StatefulSet/shop/db":                  "n2",
		"PersistentVolumeClaim/shop/data-db-0": "n2",
	}
	for id, want := range boxes {
		if n := nodeByID(g, id); n == nil || n.Box != want {
			t.Errorf("%s box = %+v, want %q", id, n, want)
		}
	}
	if len(g.Groups) != 2 || g.Groups[0].ID != "n1" || g.Groups[1].Kind != ByNode {
		t.Errorf("groups = %+v", g.Groups)
	}
}

func TestBuildTruncatesKeepingChains(t *testing.T) {
	g := Build(shop(), Options{Now: now, MaxNodes: 6})
	if !g.Truncated || len(g.Nodes) != 6 || g.Total <= 6 {
		t.Fatalf("truncated=%v nodes=%d total=%d", g.Truncated, len(g.Nodes), g.Total)
	}
	chains := Chains(Build(shop(), Options{Now: now}).Nodes, Build(shop(), Options{Now: now}).Edges)
	kept := map[string]bool{}
	for _, n := range g.Nodes {
		kept[n.ID] = true
		if !chains[n.ID] {
			t.Errorf("%s kept before problem chains", n.ID)
		}
	}
	for _, e := range g.Edges {
		if !kept[e.From] || !kept[e.To] {
			t.Errorf("edge %+v to a dropped node", e)
		}
	}
}

func TestEmptyNamespaceHasLists(t *testing.T) {
	for _, by := range []string{ByNamespace, ByApp, ByNode} {
		g := Build(Input{}, Options{Now: now, GroupBy: by})
		raw, err := json.Marshal(g)
		if err != nil {
			t.Fatal(err)
		}
		// null instead of [] broke the map of a project with an empty namespace.
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{"nodes", "edges", "groups", "unavailable"} {
			if _, ok := out[key].([]any); !ok {
				t.Errorf("groupBy %s: %s = %v, want a list", by, key, out[key])
			}
		}
	}
}

func TestReferencesTheUserCantList(t *testing.T) {
	in := shop()
	in.Secrets = nil
	delete(in.Listed, "secrets")
	g := Build(in, Options{Now: now})
	// Shown, but not as missing: the user may just not see Secrets.
	for _, id := range []string{"Secret/shop/db-creds", "Secret/shop/web-tls"} {
		if n := nodeByID(g, id); n == nil || n.Missing || n.Problem != nil {
			t.Errorf("%s = %+v", id, n)
		}
	}
}

func TestPodOwnerWithoutReplicaSets(t *testing.T) {
	in := shop()
	in.ReplicaSets = nil
	for _, p := range in.Pods {
		if p.Name == "web-7d9f-a" {
			p.Labels = map[string]string{"app": "web", "pod-template-hash": "7d9f"}
		}
	}
	g := Build(in, Options{Now: now})
	if !hasEdge(g, "Deployment/shop/web", "Pod/shop/web-7d9f-a", Owns) {
		t.Error("the pod's Deployment wasn't found from its name")
	}
}

func TestServiceScaledToZeroIsNotAProblem(t *testing.T) {
	in := shop()
	in.Pods = slices.DeleteFunc(in.Pods, func(p *corev1.Pod) bool { return p.Labels["app"] == "web" })
	g := Build(in, Options{Now: now})
	if n := nodeByID(g, "Service/shop/web"); n.Problem != nil || !hasEdge(g, "Service/shop/web", "Deployment/shop/web", Selects) {
		t.Errorf("web = %+v", n)
	}
}

func TestCrossNamespaceReferencesOutsideTheScope(t *testing.T) {
	in := shop()
	in.Namespace = "shop"
	in.Routes[0].Object["spec"].(map[string]any)["rules"] = []any{map[string]any{"backendRefs": []any{map[string]any{"name": "auth", "namespace": "other"}}}}
	g := Build(in, Options{Now: now})
	if nodeByID(g, "Service/other/auth") != nil {
		t.Error("a Service in a namespace that wasn't listed was drawn as missing")
	}
}
