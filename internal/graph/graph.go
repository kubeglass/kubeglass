// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package graph builds the map of a namespace or a cluster: the objects
// its applications are made of, how they connect, and what is wrong along
// each chain, so a page can show that an Ingress sends traffic to a
// Service with no ready endpoints because the Deployment behind it
// crash-loops.
//
// Build is pure. Callers list the objects (as the user) and pass the rows
// internal/problems found in them; the relationships are read the way
// web/src/lib/used-by.ts and the xray endpoint read them (see refs.go).
package graph

import (
	"cmp"
	"fmt"
	"slices"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"

	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
)

// Edge types. Edges point the way traffic and ownership flow: from the
// Ingress to the Service, from the Deployment to its pods, from a workload
// to the ConfigMap it mounts.
const (
	// Owns is a controller and what it made: Deployment → Pod (through its
	// ReplicaSet), StatefulSet or DaemonSet → Pod, CronJob → Job → Pod.
	Owns = "owns"
	// Selects is a Service and the workloads (or bare pods) its selector
	// matches.
	Selects = "selects"
	// Routes is traffic: Ingress or HTTPRoute → Service, Gateway → route.
	Routes = "routes"
	// Mounts is a volume: a workload or pod → ConfigMap, Secret or
	// PersistentVolumeClaim.
	Mounts = "mounts"
	// Uses is any other reference: env and envFrom, image pull secrets, a
	// service account, an Ingress's or Gateway's TLS Secret.
	Uses = "uses"
)

// Ways to group the map into boxes.
const (
	ByNamespace = "namespace"
	ByNode      = "node"
	ByApp       = "app"
)

// Problem codes of the map's own, besides internal/status's.
const (
	// NoMatchingPods is a Service whose selector matches no pod and no
	// workload's pod template, so it can never have endpoints. Message is
	// the selector.
	NoMatchingPods = "NoMatchingPods"
	// NotFound is an object something refers to that doesn't exist: the
	// Service an Ingress routes to, the ConfigMap a pod mounts.
	NotFound = "NotFound"
)

// DefaultMaxNodes bounds a map; Build keeps the problem chains first.
const DefaultMaxNodes = 2000

// Node is one object on the map.
type Node struct {
	// ID is "Kind/namespace/name".
	ID         string         `json:"id"`
	APIVersion string         `json:"apiVersion"`
	Resource   string         `json:"resource"`
	Kind       string         `json:"kind"`
	Namespace  string         `json:"namespace,omitempty"`
	Name       string         `json:"name"`
	Summary    status.Summary `json:"summary"`
	// Problem is what is wrong with the object, or with Count of the
	// objects it owns (internal/problems rolls pods up to their
	// workload); nil when nothing is.
	Problem *Problem `json:"problem,omitempty"`
	// Missing marks an object something refers to that doesn't exist.
	Missing bool `json:"missing,omitempty"`
	// Box is the ID of the group the node is drawn in, "" for none.
	Box string `json:"box,omitempty"`
	// Detail is a short fact in the cluster's own terms: an Ingress's
	// hosts, a Service's type and ports, a claim's size and class, the
	// node a pod runs on, a CronJob's schedule.
	Detail string `json:"detail,omitempty"`
}

// Problem is a node's problem and how many objects have it.
type Problem struct {
	Summary status.Summary `json:"summary"`
	Count   int            `json:"count"`
}

// Edge connects two nodes by ID.
type Edge struct {
	From string `json:"from"`
	To   string `json:"to"`
	Type string `json:"type"`
}

// Group is a box on the map: a namespace, a node or an application.
type Group struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Label     string `json:"label"`
	Namespace string `json:"namespace,omitempty"`
	// Source is an application's "helm", "argocd" or "flux".
	Source string `json:"source,omitempty"`
}

// Graph is the map: GET /api/v1/graph.
type Graph struct {
	Nodes   []Node  `json:"nodes"`
	Edges   []Edge  `json:"edges"`
	Groups  []Group `json:"groups"`
	GroupBy string  `json:"groupBy"`
	// Truncated is set when the map had more than the maximum number of
	// nodes; Total counts them all.
	Truncated bool `json:"truncated"`
	Total     int  `json:"total"`
	// Unavailable lists the resources the user may not list, whose objects
	// are left out or shown without their state.
	Unavailable []string `json:"unavailable"`
	// Unanswered lists the resources whose list got no answer while the
	// others did, left out the same way.
	Unanswered []string `json:"unanswered,omitempty"`
}

// Input is what the map is made from. Any list may be empty.
type Input struct {
	// Namespace is the namespace the lists are from, "" for every one;
	// references outside it aren't marked missing.
	Namespace       string
	Pods            []*corev1.Pod
	Deployments     []*appsv1.Deployment
	ReplicaSets     []*appsv1.ReplicaSet
	StatefulSets    []*appsv1.StatefulSet
	DaemonSets      []*appsv1.DaemonSet
	Jobs            []*batchv1.Job
	CronJobs        []*batchv1.CronJob
	Services        []*corev1.Service
	Ingresses       []*networkingv1.Ingress
	ConfigMaps      []*corev1.ConfigMap
	Secrets         []*corev1.Secret
	PVCs            []*corev1.PersistentVolumeClaim
	ServiceAccounts []*corev1.ServiceAccount
	// Gateways and Routes (HTTPRoutes and GRPCRoutes) are Gateway API
	// objects, when the cluster has them.
	Gateways []*unstructured.Unstructured
	Routes   []*unstructured.Unstructured
	// Listed holds the resources that were listed ("services",
	// "configmaps", ...). A reference to an object of a resource that
	// wasn't is shown without a state instead of as missing.
	Listed map[string]bool
	// Problems are internal/problems' rows for the same objects.
	Problems []problems.Row
}

// Options shape the map. All may be zero.
type Options struct {
	// GroupBy is ByNamespace (the default), ByNode or ByApp.
	GroupBy string
	// ProblemsOnly keeps only the problem chains (see Chains).
	ProblemsOnly bool
	// MaxNodes bounds the map; 0 means DefaultMaxNodes.
	MaxNodes int
	Now      time.Time
	// Status is what the nodes' summaries need besides their objects.
	Status status.Env
}

type kindInfo struct {
	apiVersion, resource string
	// rank orders kinds left to right, as the map draws them.
	rank int
}

var kinds = map[string]kindInfo{
	"Gateway":               {"gateway.networking.k8s.io/v1", "gateways", 0},
	"Ingress":               {"networking.k8s.io/v1", "ingresses", 0},
	"HTTPRoute":             {"gateway.networking.k8s.io/v1", "httproutes", 1},
	"GRPCRoute":             {"gateway.networking.k8s.io/v1", "grpcroutes", 1},
	"Service":               {"v1", "services", 2},
	"Deployment":            {"apps/v1", "deployments", 3},
	"StatefulSet":           {"apps/v1", "statefulsets", 3},
	"DaemonSet":             {"apps/v1", "daemonsets", 3},
	"ReplicaSet":            {"apps/v1", "replicasets", 3},
	"CronJob":               {"batch/v1", "cronjobs", 3},
	"Job":                   {"batch/v1", "jobs", 4},
	"Pod":                   {"v1", "pods", 5},
	"ConfigMap":             {"v1", "configmaps", 6},
	"Secret":                {"v1", "secrets", 6},
	"PersistentVolumeClaim": {"v1", "persistentvolumeclaims", 6},
	"ServiceAccount":        {"v1", "serviceaccounts", 6},
}

// ID is a node's ID.
func ID(kind, namespace, name string) string { return kind + "/" + namespace + "/" + name }

func key(namespace, name string) string { return namespace + "/" + name }

type builder struct {
	in     Input
	now    time.Time
	status status.Env
	nodes  map[string]*Node
	edges  map[Edge]bool
	// owner is the node drawn as owning a pod or Job.
	owner map[string]string
	// app is the application key of the nodes that name one themselves:
	// workloads and pods.
	app      map[string]string
	apps     map[string]Group
	podNode  map[string]string // pod ID -> the node it runs on
	podReady map[string]bool
	// templates are the pod labels of each workload, for Services that
	// select a workload with no pods.
	templates map[string]map[string]string

	configMaps, secrets, pvcs, serviceAccounts, services map[string]runtime.Object
}

// Build makes the map.
func Build(in Input, opts Options) *Graph {
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	b := &builder{
		in: in, now: now, status: opts.Status,
		nodes: map[string]*Node{}, edges: map[Edge]bool{},
		owner: map[string]string{}, app: map[string]string{}, apps: map[string]Group{},
		podNode: map[string]string{}, podReady: map[string]bool{}, templates: map[string]map[string]string{},
		configMaps: index(in.ConfigMaps), secrets: index(in.Secrets), pvcs: index(in.PVCs),
		serviceAccounts: index(in.ServiceAccounts), services: index(in.Services),
	}
	b.addWorkloads()
	b.addPods()
	b.addServices()
	b.addRoutes()
	b.addRefs()
	b.addProblems()

	groupBy := opts.GroupBy
	if groupBy != ByNode && groupBy != ByApp {
		groupBy = ByNamespace
	}
	nodes := make([]Node, 0, len(b.nodes))
	for _, n := range b.nodes {
		nodes = append(nodes, *n)
	}
	edges := make([]Edge, 0, len(b.edges))
	for e := range b.edges {
		edges = append(edges, e)
	}
	groups := b.group(groupBy, nodes, edges)

	chains := Chains(nodes, edges)
	if opts.ProblemsOnly {
		nodes = slices.DeleteFunc(nodes, func(n Node) bool { return !chains[n.ID] })
	}
	g := &Graph{GroupBy: groupBy, Total: len(nodes), Unavailable: []string{}}
	maxNodes := cmp.Or(opts.MaxNodes, DefaultMaxNodes)
	if len(nodes) > maxNodes {
		// Problem chains first, then everything but pods, then pods.
		priority := func(n Node) int {
			switch {
			case chains[n.ID]:
				return 0
			case n.Kind != "Pod":
				return 1
			}
			return 2
		}
		slices.SortFunc(nodes, func(a, b Node) int { return cmp.Or(cmp.Compare(priority(a), priority(b)), compareNodes(a, b)) })
		nodes = nodes[:maxNodes]
		g.Truncated = true
	}
	slices.SortFunc(nodes, compareNodes)
	kept := make(map[string]bool, len(nodes))
	usedBoxes := map[string]bool{}
	for _, n := range nodes {
		kept[n.ID] = true
		usedBoxes[n.Box] = true
	}
	edges = slices.DeleteFunc(edges, func(e Edge) bool { return !kept[e.From] || !kept[e.To] })
	slices.SortFunc(edges, func(a, b Edge) int {
		return cmp.Or(strings.Compare(a.From, b.From), strings.Compare(a.To, b.To), strings.Compare(a.Type, b.Type))
	})
	groups = slices.DeleteFunc(groups, func(gr Group) bool { return !usedBoxes[gr.ID] })
	g.Nodes, g.Edges, g.Groups = nodes, edges, groups
	return g
}

func compareNodes(a, b Node) int {
	return cmp.Or(
		strings.Compare(a.Box, b.Box),
		cmp.Compare(kinds[a.Kind].rank, kinds[b.Kind].rank),
		strings.Compare(a.Namespace, b.Namespace),
		strings.Compare(a.Kind, b.Kind),
		strings.Compare(a.Name, b.Name),
	)
}

func index[T metav1.Object](list []T) map[string]runtime.Object {
	out := make(map[string]runtime.Object, len(list))
	for _, o := range list {
		if obj, ok := any(o).(runtime.Object); ok {
			out[key(o.GetNamespace(), o.GetName())] = obj
		}
	}
	return out
}

// add puts obj on the map as a node of kind, with its status.
func (b *builder) add(kind string, m metav1.Object, obj runtime.Object, detail string) *Node {
	id := ID(kind, m.GetNamespace(), m.GetName())
	if n, ok := b.nodes[id]; ok {
		return n
	}
	info := kinds[kind]
	n := &Node{
		ID: id, APIVersion: info.apiVersion, Resource: info.resource, Kind: kind,
		Namespace: m.GetNamespace(), Name: m.GetName(), Summary: status.OfIn(obj, b.now, b.status), Detail: detail,
	}
	if u, ok := obj.(*unstructured.Unstructured); ok && u.GetAPIVersion() != "" {
		n.APIVersion = u.GetAPIVersion()
	}
	b.nodes[id] = n
	return n
}

func (b *builder) edge(from, to, typ string) {
	if from != "" && to != "" && from != to {
		b.edges[Edge{From: from, To: to, Type: typ}] = true
	}
}

func (b *builder) setApp(id, namespace string, a App) {
	k := AppKey(namespace, a)
	b.app[id] = k
	if _, ok := b.apps[k]; !ok {
		b.apps[k] = Group{ID: k, Kind: ByApp, Label: a.Name, Namespace: namespace, Source: a.Source}
	}
}

func (b *builder) workload(kind string, m metav1.Object, obj runtime.Object, template map[string]string, detail string) {
	n := b.add(kind, m, obj, detail)
	b.templates[n.ID] = template
	b.setApp(n.ID, m.GetNamespace(), AppOf(m))
}

func (b *builder) addWorkloads() {
	for _, d := range b.in.Deployments {
		b.workload("Deployment", d, d, d.Spec.Template.Labels, "")
	}
	for _, s := range b.in.StatefulSets {
		b.workload("StatefulSet", s, s, s.Spec.Template.Labels, "")
	}
	for _, d := range b.in.DaemonSets {
		b.workload("DaemonSet", d, d, d.Spec.Template.Labels, "")
	}
	for _, rs := range b.in.ReplicaSets {
		// A Deployment's ReplicaSets are drawn as the Deployment; old ones
		// scaled to zero are history.
		if c := Controller(rs.OwnerReferences); c != nil && c.Kind == "Deployment" && b.nodes[ID("Deployment", rs.Namespace, c.Name)] != nil {
			continue
		}
		if ptrOr(rs.Spec.Replicas, 1) == 0 && rs.Status.Replicas == 0 {
			continue
		}
		b.workload("ReplicaSet", rs, rs, rs.Spec.Template.Labels, "")
	}
	for _, c := range b.in.CronJobs {
		b.workload("CronJob", c, c, c.Spec.JobTemplate.Spec.Template.Labels, c.Spec.Schedule)
	}
	for _, j := range b.in.Jobs {
		n := b.add("Job", j, j, "")
		if c := Controller(j.OwnerReferences); c != nil && c.Kind == "CronJob" {
			if cron := ID("CronJob", j.Namespace, c.Name); b.nodes[cron] != nil {
				b.owner[n.ID] = cron
				b.edge(cron, n.ID, Owns)
				b.app[n.ID] = b.app[cron]
				continue
			}
		}
		b.templates[n.ID] = j.Spec.Template.Labels
		b.setApp(n.ID, j.Namespace, AppOf(j))
	}
}

func ptrOr(p *int32, def int32) int32 {
	if p == nil {
		return def
	}
	return *p
}

// podOwner is the node drawn as owning pod: its Deployment (through the
// ReplicaSet), StatefulSet, DaemonSet, Job or bare ReplicaSet; "" for
// pods without one on the map.
func (b *builder) podOwner(pod *corev1.Pod, rsDeployment map[string]string) string {
	c := Controller(pod.OwnerReferences)
	if c == nil {
		return ""
	}
	ns := pod.Namespace
	switch c.Kind {
	case "ReplicaSet":
		dep, ok := rsDeployment[key(ns, c.Name)]
		if !ok {
			// Without the ReplicaSets, the name says: deployment-<pod-template-hash>.
			if hash := pod.Labels["pod-template-hash"]; hash != "" {
				dep = strings.TrimSuffix(c.Name, "-"+hash)
			}
		}
		if id := ID("Deployment", ns, dep); dep != "" && b.nodes[id] != nil {
			return id
		}
		if id := ID("ReplicaSet", ns, c.Name); b.nodes[id] != nil {
			return id
		}
	case "StatefulSet", "DaemonSet", "Job":
		if id := ID(c.Kind, ns, c.Name); b.nodes[id] != nil {
			return id
		}
	}
	return ""
}

func (b *builder) addPods() {
	rsDeployment := map[string]string{}
	for _, rs := range b.in.ReplicaSets {
		if c := Controller(rs.OwnerReferences); c != nil && c.Kind == "Deployment" {
			rsDeployment[key(rs.Namespace, rs.Name)] = c.Name
		}
	}
	for _, p := range b.in.Pods {
		// Finished pods are history: a CronJob's runs, a completed Job.
		if p.Status.Phase == corev1.PodSucceeded {
			continue
		}
		n := b.add("Pod", p, p, p.Spec.NodeName)
		b.podNode[n.ID] = p.Spec.NodeName
		b.podReady[n.ID] = podstatus.Ready(p)
		if owner := b.podOwner(p, rsDeployment); owner != "" {
			b.owner[n.ID] = owner
			b.edge(owner, n.ID, Owns)
			b.app[n.ID] = b.app[owner]
			continue
		}
		b.setApp(n.ID, p.Namespace, AppOf(p))
	}
}

// top is the node that stands for a pod or Job in the workloads column:
// its owner's owner, and so on.
func (b *builder) top(id string) string {
	for range 3 {
		owner, ok := b.owner[id]
		if !ok {
			return id
		}
		id = owner
	}
	return id
}

func (b *builder) addServices() {
	podLabels := map[string]map[string]string{}
	for _, p := range b.in.Pods {
		if p.Status.Phase != corev1.PodSucceeded {
			podLabels[ID("Pod", p.Namespace, p.Name)] = p.Labels
		}
	}
	for _, svc := range b.in.Services {
		n := b.add("Service", svc, svc, serviceDetail(svc))
		sel := svc.Spec.Selector
		if svc.Spec.Type == corev1.ServiceTypeExternalName || len(sel) == 0 {
			continue
		}
		matched, ready := 0, false
		for id, labels := range podLabels {
			if b.nodes[id].Namespace != svc.Namespace || !podstatus.ServiceSelects(sel, labels) {
				continue
			}
			matched++
			ready = ready || b.podReady[id]
			b.edge(n.ID, b.top(id), Selects)
		}
		templates := 0
		for id, labels := range b.templates {
			if w := b.nodes[id]; w.Namespace == svc.Namespace && podstatus.ServiceSelects(sel, labels) {
				templates++
				b.edge(n.ID, id, Selects)
			}
		}
		switch {
		case matched == 0 && templates == 0:
			n.Problem = &Problem{Count: 1, Summary: status.Summary{
				Tone: status.ToneWarn, State: NoMatchingPods, Problem: NoMatchingPods, Message: selectorText(sel),
			}}
		case matched > 0 && !ready:
			n.Problem = &Problem{Count: 1, Summary: status.Summary{
				Tone: status.ToneError, State: status.NoReadyEndpoints, Problem: status.NoReadyEndpoints,
			}}
		}
	}
}

func selectorText(sel map[string]string) string {
	parts := make([]string, 0, len(sel))
	for k, v := range sel {
		parts = append(parts, k+"="+v)
	}
	slices.Sort(parts)
	return strings.Join(parts, ",")
}

func serviceDetail(svc *corev1.Service) string {
	typ := string(svc.Spec.Type)
	if typ == "" {
		typ = string(corev1.ServiceTypeClusterIP)
	}
	if svc.Spec.Type == corev1.ServiceTypeExternalName {
		return typ + " · " + svc.Spec.ExternalName
	}
	if svc.Spec.ClusterIP == corev1.ClusterIPNone {
		typ = "Headless"
	}
	ports := make([]string, 0, len(svc.Spec.Ports))
	for _, p := range svc.Spec.Ports {
		s := fmt.Sprint(p.Port)
		if p.Protocol != "" && p.Protocol != corev1.ProtocolTCP {
			s += "/" + string(p.Protocol)
		}
		ports = append(ports, s)
	}
	if len(ports) == 0 {
		return typ
	}
	return typ + " · " + strings.Join(ports, ", ")
}

func hostsDetail(hosts []string) string {
	switch len(hosts) {
	case 0:
		return ""
	case 1:
		return hosts[0]
	}
	return fmt.Sprintf("%s +%d", hosts[0], len(hosts)-1)
}

func (b *builder) inScope(namespace string) bool {
	return b.in.Namespace == "" || b.in.Namespace == namespace
}

// ref puts the object kind/namespace/name that from refers to on the map
// and connects them. An object that doesn't exist is drawn as missing when
// its kind was listed there, unless the reference is optional.
func (b *builder) ref(from, kind, namespace, name, typ string, optional bool) {
	id := ID(kind, namespace, name)
	if b.nodes[id] == nil {
		var objs map[string]runtime.Object
		switch kind {
		case "ConfigMap":
			objs = b.configMaps
		case "Secret":
			objs = b.secrets
		case "PersistentVolumeClaim":
			objs = b.pvcs
		case "ServiceAccount":
			objs = b.serviceAccounts
		case "Service":
			objs = b.services
		}
		info := kinds[kind]
		switch obj, ok := objs[key(namespace, name)]; {
		case ok:
			m, _ := obj.(metav1.Object)
			b.add(kind, m, obj, refDetail(obj))
		case !b.inScope(namespace) || optional:
			return
		case b.in.Listed[info.resource]:
			b.nodes[id] = &Node{
				ID: id, APIVersion: info.apiVersion, Resource: info.resource, Kind: kind, Namespace: namespace, Name: name,
				Missing: true, Summary: status.Summary{Tone: status.ToneNeutral},
				Problem: &Problem{Count: 1, Summary: status.Summary{Tone: status.ToneError, State: NotFound, Problem: NotFound}},
			}
		default:
			// The user may not list this kind: show the reference without a state.
			b.nodes[id] = &Node{
				ID: id, APIVersion: info.apiVersion, Resource: info.resource, Kind: kind, Namespace: namespace, Name: name,
				Summary: status.Summary{Tone: status.ToneNeutral},
			}
		}
	}
	b.edge(from, id, typ)
}

func refDetail(obj runtime.Object) string {
	switch o := obj.(type) {
	case *corev1.Secret:
		if o.Type != corev1.SecretTypeOpaque {
			return string(o.Type)
		}
	case *corev1.PersistentVolumeClaim:
		size := o.Status.Capacity[corev1.ResourceStorage]
		if size.IsZero() {
			size = o.Spec.Resources.Requests[corev1.ResourceStorage]
		}
		parts := []string{}
		if !size.IsZero() {
			parts = append(parts, size.String())
		}
		if o.Spec.StorageClassName != nil && *o.Spec.StorageClassName != "" {
			parts = append(parts, *o.Spec.StorageClassName)
		}
		return strings.Join(parts, " · ")
	case *corev1.Service:
		return serviceDetail(o)
	}
	return ""
}

func (b *builder) addRoutes() {
	for _, ing := range b.in.Ingresses {
		n := b.add("Ingress", ing, ing, hostsDetail(IngressHosts(ing)))
		for _, svc := range IngressServices(ing) {
			b.ref(n.ID, "Service", ing.Namespace, svc, Routes, false)
		}
		for _, s := range IngressTLSSecrets(ing) {
			b.ref(n.ID, "Secret", ing.Namespace, s, Uses, false)
		}
	}
	for _, gw := range b.in.Gateways {
		class, _, _ := unstructured.NestedString(gw.Object, "spec", "gatewayClassName")
		n := b.add("Gateway", gw, gw, class)
		for _, c := range GatewayCertificates(gw) {
			b.ref(n.ID, "Secret", c.Namespace, c.Name, Uses, false)
		}
	}
	for _, r := range b.in.Routes {
		kind := r.GetKind()
		if kind != "GRPCRoute" {
			kind = "HTTPRoute"
		}
		n := b.add(kind, r, r, hostsDetail(RouteHostnames(r)))
		for _, p := range RouteParents(r) {
			if gw := ID("Gateway", p.Namespace, p.Name); b.nodes[gw] != nil {
				b.edge(gw, n.ID, Routes)
			}
		}
		for _, svc := range RouteBackends(r) {
			b.ref(n.ID, "Service", svc.Namespace, svc.Name, Routes, false)
		}
	}
}

// addRefs connects workloads and pods to the ConfigMaps, Secrets, claims
// and service accounts their pod specs refer to. A pod's references are
// drawn from the workload that owns it; its spec may say more than the
// template (a StatefulSet's claims).
func (b *builder) addRefs() {
	from := func(id, namespace string, spec *corev1.PodSpec) {
		for _, r := range SpecRefs(spec) {
			typ := Uses
			if r.Via == ViaVolume {
				typ = Mounts
			}
			b.ref(id, r.Kind, namespace, r.Name, typ, r.Optional)
		}
	}
	for _, d := range b.in.Deployments {
		from(ID("Deployment", d.Namespace, d.Name), d.Namespace, &d.Spec.Template.Spec)
	}
	for _, s := range b.in.StatefulSets {
		id := ID("StatefulSet", s.Namespace, s.Name)
		from(id, s.Namespace, &s.Spec.Template.Spec)
		// Claims made from its templates are named <template>-<statefulset>-<ordinal>.
		for _, vct := range s.Spec.VolumeClaimTemplates {
			prefix := vct.Name + "-" + s.Name + "-"
			for k := range b.pvcs {
				ns, name, _ := strings.Cut(k, "/")
				if ns == s.Namespace && strings.HasPrefix(name, prefix) && isOrdinal(strings.TrimPrefix(name, prefix)) {
					b.ref(id, "PersistentVolumeClaim", ns, name, Mounts, false)
				}
			}
		}
	}
	for _, d := range b.in.DaemonSets {
		from(ID("DaemonSet", d.Namespace, d.Name), d.Namespace, &d.Spec.Template.Spec)
	}
	for _, rs := range b.in.ReplicaSets {
		if id := ID("ReplicaSet", rs.Namespace, rs.Name); b.nodes[id] != nil {
			from(id, rs.Namespace, &rs.Spec.Template.Spec)
		}
	}
	for _, c := range b.in.CronJobs {
		from(ID("CronJob", c.Namespace, c.Name), c.Namespace, &c.Spec.JobTemplate.Spec.Template.Spec)
	}
	for _, j := range b.in.Jobs {
		id := ID("Job", j.Namespace, j.Name)
		if _, owned := b.owner[id]; !owned {
			from(id, j.Namespace, &j.Spec.Template.Spec)
		}
	}
	for _, p := range b.in.Pods {
		id := ID("Pod", p.Namespace, p.Name)
		if b.nodes[id] == nil {
			continue
		}
		from(b.top(id), p.Namespace, &p.Spec)
	}
	// Every claim is on the map: storage matters even when nothing mounts it.
	for _, c := range b.in.PVCs {
		b.add("PersistentVolumeClaim", c, c, refDetail(c))
	}
}

func isOrdinal(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// addProblems puts internal/problems' rows on their nodes (a Deployment
// gets its pods' crash loop), and gives every other node whose own state
// needs attention that as its problem.
func (b *builder) addProblems() {
	for _, r := range b.in.Problems {
		// A row for several alike objects is each one's: their nodes show their own.
		if r.Alike != nil {
			continue
		}
		n := b.nodes[ID(r.Kind, r.Namespace, r.Name)]
		if n == nil {
			continue
		}
		n.Problem = &Problem{Summary: r.Summary, Count: max(r.Count, 1)}
	}
	for _, n := range b.nodes {
		if n.Problem == nil && (n.Summary.Tone == status.ToneError || n.Summary.Tone == status.ToneWarn) {
			n.Problem = &Problem{Summary: n.Summary, Count: 1}
		}
	}
}

// group puts each node in a box and returns the boxes. Workloads and pods
// name their own box (their namespace, application or node); a Service
// goes in the box of what it selects, an Ingress or route in its Services',
// a ConfigMap in the box of what uses it. When grouping by node, an
// object goes in a node's box only when everything it connects to is on
// that node.
func (b *builder) group(by string, nodes []Node, edges []Edge) []Group {
	box := map[string]string{}
	// Empty rather than nil: an empty namespace's map still has a list of
	// groups, which the UI reads as one.
	groups := []Group{}
	switch by {
	case ByNamespace:
		seen := map[string]bool{}
		for _, n := range nodes {
			box[n.ID] = n.Namespace
			if !seen[n.Namespace] {
				seen[n.Namespace] = true
				groups = append(groups, Group{ID: n.Namespace, Kind: ByNamespace, Label: n.Namespace, Namespace: n.Namespace})
			}
		}
	case ByApp:
		for id, k := range b.app {
			box[id] = k
		}
		for _, gr := range b.apps {
			groups = append(groups, gr)
		}
	case ByNode:
		seen := map[string]bool{}
		for id, name := range b.podNode {
			if name == "" {
				continue
			}
			box[id] = name
			if !seen[name] {
				seen[name] = true
				groups = append(groups, Group{ID: name, Kind: ByNode, Label: name})
			}
		}
	}
	if by != ByNamespace {
		out, in := map[string][]string{}, map[string][]string{}
		for _, e := range edges {
			out[e.From] = append(out[e.From], e.To)
			in[e.To] = append(in[e.To], e.From)
		}
		// From pods outward: workloads take their pods' box, Services
		// their targets', routes their Services', Gateways their routes';
		// config takes the box of what uses it.
		byRank := func(rank int) []string {
			var ids []string
			for _, n := range nodes {
				if kinds[n.Kind].rank == rank {
					ids = append(ids, n.ID)
				}
			}
			slices.Sort(ids)
			return ids
		}
		inherit := func(ids []string, from map[string][]string) {
			for _, id := range ids {
				if _, ok := box[id]; ok {
					continue
				}
				if k, ok := pick(box, from[id], by == ByNode); ok {
					box[id] = k
				}
			}
		}
		inherit(byRank(4), out) // Jobs from their pods
		inherit(byRank(3), out) // workloads from their pods or Jobs
		inherit(byRank(2), out)
		inherit(byRank(1), out)
		inherit(byRank(0), out)
		inherit(byRank(6), in)
		// What is left (a missing Service an Ingress routes to) goes with
		// what refers to it.
		for rank := range 6 {
			inherit(byRank(rank), in)
		}
	}
	for id, k := range box {
		if n := b.nodes[id]; n != nil {
			n.Box = k
		}
	}
	for i := range nodes {
		nodes[i].Box = box[nodes[i].ID]
	}
	slices.SortFunc(groups, func(a, b Group) int {
		return cmp.Or(strings.Compare(a.Namespace, b.Namespace), strings.Compare(a.Label, b.Label), strings.Compare(a.ID, b.ID))
	})
	return groups
}

// pick is the box of the first of ids that has one; with unanimous, only
// when every one of ids that has a box has the same.
func pick(box map[string]string, ids []string, unanimous bool) (string, bool) {
	sorted := slices.Clone(ids)
	slices.Sort(sorted)
	found, k := false, ""
	for _, id := range sorted {
		v, ok := box[id]
		if !ok {
			continue
		}
		if !unanimous {
			return v, true
		}
		if found && v != k {
			return "", false
		}
		found, k = true, v
	}
	return k, found
}

// Chains are the IDs of the nodes on problem chains: every node with a
// problem of tone error or warn, every node with a path to one (the
// Ingress and Service in front of a crash-looping Deployment), and the
// ConfigMaps, Secrets and claims a node with a problem mounts or uses.
// web/src/lib/map/chains.ts works this out the same way.
func Chains(nodes []Node, edges []Edge) map[string]bool {
	in := map[string][]string{}
	for _, e := range edges {
		in[e.To] = append(in[e.To], e.From)
	}
	out := map[string]bool{}
	var queue []string
	problem := map[string]bool{}
	for _, n := range nodes {
		if HasProblem(n) {
			problem[n.ID] = true
			out[n.ID] = true
			queue = append(queue, n.ID)
		}
	}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		for _, from := range in[id] {
			if !out[from] {
				out[from] = true
				queue = append(queue, from)
			}
		}
	}
	for _, e := range edges {
		if problem[e.From] && (e.Type == Mounts || e.Type == Uses) {
			out[e.To] = true
		}
	}
	return out
}

// HasProblem reports whether a node has a problem that needs attention.
func HasProblem(n Node) bool {
	return n.Problem != nil && (n.Problem.Summary.Tone == status.ToneError || n.Problem.Summary.Tone == status.ToneWarn)
}
