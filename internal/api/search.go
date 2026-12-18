// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Search for the command palette. It reads every kind the informer cache
// keeps (except events) as the signed-in user, so the user's RBAC decides
// what turns up, and it works the same on whichever cluster the session
// has selected. Each result carries the object's status summary.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	discoveryv1 "k8s.io/api/discovery/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/status"
	"github.com/kubeglass/kubeglass/internal/util"
)

// SearchResultType identifies the category of a search result. Resources
// are the only kind there is; the palette builds pages and commands itself.
type SearchResultType string

// SearchResultTypeResource marks a Kubernetes object.
const SearchResultTypeResource SearchResultType = "resource"

// Result limits.
const (
	defaultSearchResults = 50
	maxSearchResults     = 100
	// searchSyncWait is how long a search waits for a kind the cache is
	// still loading; a kind not ready by then is left out of this search.
	searchSyncWait = 400 * time.Millisecond
	// searchFallbackLimit bounds the list of a namespace for a kind the
	// cache can't serve this user: one page of it.
	searchFallbackLimit = 500
	// maxSearchNamespaces is the most namespaces a kind the user may not
	// list across the cluster is searched in, one list each.
	maxSearchNamespaces = 25
	// searchListsAtOnce bounds those lists that one search runs at a time.
	searchListsAtOnce = 8
	// searchPerKind is how many matches of one kind the results hold
	// before other kinds' get the room (pickResults): "billing" filled
	// all 50 with Deployments, CronJobs and Services, whose names match it
	// as well as a ConfigMap's, as they come first in searchKinds.
	searchPerKind = 8
)

// searchNamespaceDocs keeps what those lists hold, as searchDocs, for the
// searches that follow as the user types, by clients, kind and namespace:
// for 5 seconds, so an object made since turns up soon, and at most 256
// lists of up to 500.
var searchNamespaceDocs = newSearchCache[[]searchDoc](5*time.Second, 256)

// searchRefusals are the lists search was refused (403), by clients, kind and
// namespace ("" across the cluster), which it doesn't ask again for a
// minute: RBAC rarely changes, while a search runs with every keystroke.
var searchRefusals = newSearchCache[struct{}](time.Minute, 1024)

// searchCache is a util.TTLCache that drops its expired entries as new
// ones are set, at most once per TTL: util.TTLCache drops them only when
// it is full, so keys that can't be hit again (impersonated clients are
// rebuilt every 10 minutes) stayed until then.
type searchCache[V any] struct {
	*util.TTLCache[V]
	ttl time.Duration
	// pruned is when expired entries were last dropped, in Unix nanoseconds.
	pruned atomic.Int64
}

func newSearchCache[V any](ttl time.Duration, maxSize int) *searchCache[V] {
	return &searchCache[V]{TTLCache: util.NewTTLCache[V](ttl, maxSize), ttl: ttl}
}

// Set stores value under key, after dropping expired entries when the
// last time is a TTL ago.
func (c *searchCache[V]) Set(key string, value V) {
	now := time.Now().UnixNano()
	if last := c.pruned.Load(); now-last >= int64(c.ttl) && c.pruned.CompareAndSwap(last, now) {
		c.Cleanup()
	}
	c.TTLCache.Set(key, value)
}

// searchListKey names a list of gvr in namespace as clients ask it, and
// says whether the search caches may keep it. The clients themselves
// count, by their ID: a token and an Act As identity get clients of their
// own, and clients built since get another ID even where Go gives them a
// freed clientset's address. Clients without an ID (put together by hand)
// share nothing.
func searchListKey(clients *k8s.Clients, gvr schema.GroupVersionResource, namespace string) (string, bool) {
	return fmt.Sprintf("%d\x00%s\x00%s\x00%s\x00%s", clients.ID(), clients.Context, clients.Identity(), gvr, namespace), clients.ID() != 0
}

// searchKeyPrefix begins the search caches' keys for the clients with ID id.
func searchKeyPrefix(id uint64) string { return fmt.Sprintf("%d\x00", id) }

// errSearchRefused is a list search was refused lately (searchRefusals).
var errSearchRefused = errors.New("refused lately")

// searchList reads the first page of gvr in namespace ("" for every
// namespace) from the API server, as clients, as many objects as search
// looks at. A list it was refused lately isn't asked again
// (errSearchRefused), and a refusal is remembered.
func searchList(ctx context.Context, clients *k8s.Clients, gvr schema.GroupVersionResource, namespace string) ([]runtime.Object, error) {
	key, keep := searchListKey(clients, gvr, namespace)
	if _, refused := searchRefusals.Get(key); refused && keep {
		return nil, errSearchRefused
	}
	opts := metav1.ListOptions{Limit: searchFallbackLimit}
	var list *unstructured.UnstructuredList
	var err error
	if namespace != "" {
		list, err = clients.Dynamic.Resource(gvr).Namespace(namespace).List(ctx, opts)
	} else {
		list, err = clients.Dynamic.Resource(gvr).List(ctx, opts)
	}
	if err != nil {
		// RBAC's refusal, not a 401: the credentials, which a credential
		// plugin renews on the next request.
		if apierrors.IsForbidden(err) && keep {
			searchRefusals.Set(key, struct{}{})
		}
		return nil, err
	}
	itemKind := strings.TrimSuffix(list.GetKind(), "List")
	out := make([]runtime.Object, 0, len(list.Items))
	for i := range list.Items {
		u := &list.Items[i]
		if u.GetKind() == "" {
			u.SetKind(itemKind)
		}
		if u.GetAPIVersion() == "" {
			u.SetAPIVersion(gvr.GroupVersion().String())
		}
		out = append(out, u)
	}
	return out, nil
}

// searchDenied reports an error that means search may not list it.
func searchDenied(err error) bool {
	return accessDenied(err) || errors.Is(err, errSearchRefused) || errors.Is(err, errNoReadableNamespace)
}

// searchDoc is what search matches an object by, and what its result
// needs besides (result builds it, for a match only).
type searchDoc struct {
	entry   indexEntry
	uid     string
	created time.Time
	summary status.Summary
}

// searchDocOf makes the searchDoc of an object of kind k, summed up as
// the lists sum it up in env.
func searchDocOf(k searchKind, obj runtime.Object, now time.Time, env status.Env) (searchDoc, bool) {
	m, err := meta.Accessor(obj)
	if err != nil {
		return searchDoc{}, false
	}
	e := indexEntry{kind: k.kind, name: m.GetName(), namespace: m.GetNamespace(), labels: m.GetLabels(), addresses: addressesOf(obj)}
	// The state and problem too, so "crash" or "pending" finds objects in
	// that state, by their codes and by the words the rows show.
	s := status.OfIn(obj, now, env)
	e.searchText = buildSearchText(e, slices.Concat(imagesOf(obj), placementOf(obj), []string{s.State, s.Problem, stateWords[s.State], stateWords[s.Problem]})...)
	return searchDoc{entry: e, uid: string(m.GetUID()), created: m.GetCreationTimestamp().Time, summary: s}, true
}

// stateWords are the English words the web shows for a summary's problem
// codes and for the states whose words aren't their code (the web's
// podProblem.short and objectState), so typing what a row says finds it.
// A placeholder's value ("Low on {{resource}}") is left out. The web
// searches these words for the same words in another language.
var stateWords = map[string]string{
	"CrashLoop":            "crash-looping",
	"ImagePull":            "can't pull image",
	"ConfigError":          "can't create container",
	"RuntimeError":         "can't start container",
	"OOMKilled":            "out of memory",
	"Unschedulable":        "can't be scheduled",
	"InitFailing":          "init container failing",
	"Failed":               "failed",
	"Evicted":              "evicted",
	"NotReady":             "not ready",
	"StuckStarting":        "stuck starting",
	"StuckDeleting":        "stuck deleting",
	"NodeNotReady":         "not ready",
	"NodePressure":         "low on",
	"RolloutStuck":         "rollout stuck",
	"Unavailable":          "unavailable",
	"ReplicaFailure":       "can't create pods",
	"JobFailed":            "job failed",
	"CronJobFailing":       "last run failed",
	"PVCPending":           "waiting for a volume",
	"PVCLost":              "volume lost",
	"PVFailed":             "volume failed",
	"HPAUnable":            "can't scale",
	"HPAAtMax":             "at its maximum",
	"PDBBlocking":          "blocks evictions",
	"PDBNeverAllows":       "never allows a disruption",
	"NamespaceStuck":       "stuck deleting",
	"DeletionStuck":        "stuck deleting",
	"ClaimInUse":           "deleted, still in use",
	"WaitingForDependents": "waiting for what it owns",
	"CertNotReady":         "not issued",
	"CertExpiring":         "expiring soon",
	"ConditionFalse":       "not ready",
	"ArgoDegraded":         "degraded",
	"ArgoOutOfSync":        "out of sync",
	"AlertFiring":          "alert firing",
	"ScaledDown":           "scaled to zero",
	"ShortOfReplicas":      "short of replicas",
}

// searchDocsOf makes the searchDocs of objects of kind k, to keep.
func searchDocsOf(k searchKind, objs []runtime.Object, now time.Time, env status.Env) []searchDoc {
	docs := make([]searchDoc, 0, len(objs))
	for _, obj := range objs {
		if d, ok := searchDocOf(k, obj, now, env); ok {
			docs = append(docs, d)
		}
	}
	return docs
}

// result is the answer for a doc of kind k that matched.
func (d *searchDoc) result(k searchKind) *ResourceResult {
	e := d.entry
	return &ResourceResult{
		Group: k.gvr.Group, Version: k.gvr.Version, Resource: k.gvr.Resource,
		Kind: k.kind, Name: e.name, Namespace: e.namespace, UID: d.uid,
		Labels: e.labels, Status: d.summary.State, Summary: d.summary,
		CreatedAt: d.created,
		URL:       objectURL(k, e.namespace, e.name),
	}
}

// SearchResult is one match.
type SearchResult struct {
	Type SearchResultType `json:"type"`
	// Score is the relevance, from 0 to 1.
	Score    float64         `json:"score"`
	Resource *ResourceResult `json:"resource,omitempty"`
}

// ResourceResult is the object a search matched.
type ResourceResult struct {
	Group     string            `json:"group"`
	Version   string            `json:"version"`
	Resource  string            `json:"resource"`
	Kind      string            `json:"kind"`
	Name      string            `json:"name"`
	Namespace string            `json:"namespace,omitempty"`
	UID       string            `json:"uid"`
	Labels    map[string]string `json:"labels,omitempty"`
	// Status is Summary.State, for older clients.
	Status    string         `json:"status,omitempty"`
	Summary   status.Summary `json:"summary"`
	CreatedAt time.Time      `json:"createdAt,omitzero"`
	// URL is the API path that returns the object.
	URL string `json:"url"`
}

// SearchRequest is the JSON body of POST /api/v1/search.
type SearchRequest struct {
	// Query is what the user typed. Words separated by spaces must all
	// match (in the name, namespace, kind, labels or container images).
	Query string `json:"query"`
	// Namespace limits the search to a namespace; cluster-scoped kinds are
	// searched either way.
	Namespace string `json:"namespace,omitempty"`
	// Namespaces, without Namespace, are where to look for the kinds the
	// user may not list across the cluster: the allowed namespaces of the
	// cluster's settings, or the namespace in view. Without them it is the
	// namespaces the user may list, or else their kubeconfig context's.
	Namespaces []string `json:"namespaces,omitempty"`
	// MaxResults is at most maxSearchResults (default defaultSearchResults).
	MaxResults int `json:"maxResults,omitempty"`
}

type searchKind struct {
	gvr        schema.GroupVersionResource
	kind       string
	namespaced bool
}

// searchKinds are the kinds search reads, in the order results of equal
// score are listed: what people look for most first.
var searchKinds = []searchKind{
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "deployments"}, "Deployment", true},
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}, "StatefulSet", true},
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}, "DaemonSet", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "pods"}, "Pod", true},
	{schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}, "CronJob", true},
	{schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}, "Job", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "services"}, "Service", true},
	{schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}, "Ingress", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}, "ConfigMap", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "secrets"}, "Secret", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}, "PersistentVolumeClaim", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}, "Namespace", false},
	{schema.GroupVersionResource{Version: "v1", Resource: "nodes"}, "Node", false},
	{schema.GroupVersionResource{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}, "HorizontalPodAutoscaler", true},
	{schema.GroupVersionResource{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}, "PodDisruptionBudget", true},
	{schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}, "NetworkPolicy", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "serviceaccounts"}, "ServiceAccount", true},
	{schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}, "ReplicaSet", true},
	{schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumes"}, "PersistentVolume", false},
	{schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}, "StorageClass", false},
	{schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}, "Role", true},
	{schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}, "RoleBinding", true},
	{schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}, "ClusterRole", false},
	{schema.GroupVersionResource{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}, "ClusterRoleBinding", false},
	// A Service's Endpoints and EndpointSlices share its name; they come last.
	{schema.GroupVersionResource{Version: "v1", Resource: "endpoints"}, "Endpoints", true},
	{schema.GroupVersionResource{Group: "discovery.k8s.io", Version: "v1", Resource: "endpointslices"}, "EndpointSlice", true},
}

// kindShortNames are kubectl's short names of searchKinds, which name
// their kind in a query as its name does ("billing cm").
var kindShortNames = map[string][]string{
	"Deployment":              {"deploy"},
	"StatefulSet":             {"sts"},
	"DaemonSet":               {"ds"},
	"Pod":                     {"po"},
	"CronJob":                 {"cj"},
	"Service":                 {"svc"},
	"Ingress":                 {"ing"},
	"ConfigMap":               {"cm"},
	"PersistentVolumeClaim":   {"pvc"},
	"Namespace":               {"ns"},
	"Node":                    {"no"},
	"HorizontalPodAutoscaler": {"hpa"},
	"PodDisruptionBudget":     {"pdb"},
	"NetworkPolicy":           {"netpol"},
	"ServiceAccount":          {"sa"},
	"ReplicaSet":              {"rs"},
	"PersistentVolume":        {"pv"},
	"StorageClass":            {"sc"},
	"Endpoints":               {"ep"},
}

// namesKind reports whether word, lowercased, names kind: its name, its
// plural, the start of its name ("deploy"), or its short name ("cm").
func namesKind(word, kind string) bool {
	k := strings.ToLower(kind)
	return word == k || word == k+"s" || (len(word) >= 2 && strings.HasPrefix(k, word)) || slices.Contains(kindShortNames[kind], word)
}

// indexEntry is what a query is scored against.
type indexEntry struct {
	kind      string
	name      string
	namespace string
	labels    map[string]string
	// searchText is every searchable field, lowercased and space-separated.
	searchText string
	// addresses are the object's IP addresses and hostnames, lowercased:
	// a word equal to one finds the object almost as surely as its name.
	addresses []string
}

func buildSearchText(entry indexEntry, extra ...string) string {
	parts := []string{
		strings.ToLower(entry.kind),
		strings.ToLower(entry.name),
		strings.ToLower(entry.namespace),
	}
	// A label as its key, its value, and key=value, as people paste it.
	for k, v := range entry.labels {
		parts = append(parts, strings.ToLower(k), strings.ToLower(v), strings.ToLower(k+"="+v))
	}
	parts = append(parts, entry.addresses...)
	for _, x := range extra {
		parts = append(parts, strings.ToLower(x))
	}
	return strings.Join(parts, " ")
}

// imagesOf returns the container images of a pod or a workload's template.
func imagesOf(obj runtime.Object) []string {
	var spec *corev1.PodSpec
	switch o := obj.(type) {
	case *corev1.Pod:
		spec = &o.Spec
	case *appsv1.Deployment:
		spec = &o.Spec.Template.Spec
	case *appsv1.StatefulSet:
		spec = &o.Spec.Template.Spec
	case *appsv1.DaemonSet:
		spec = &o.Spec.Template.Spec
	case *appsv1.ReplicaSet:
		spec = &o.Spec.Template.Spec
	case *batchv1.Job:
		spec = &o.Spec.Template.Spec
	case *batchv1.CronJob:
		spec = &o.Spec.JobTemplate.Spec.Template.Spec
	case *unstructured.Unstructured:
		return unstructuredImages(o)
	default:
		return nil
	}
	out := make([]string, 0, len(spec.Containers))
	for _, c := range spec.Containers {
		out = append(out, c.Image)
	}
	return out
}

// unstructuredImages is imagesOf for objects from the dynamic client.
func unstructuredImages(u *unstructured.Unstructured) []string {
	var path []string
	switch u.GetKind() {
	case "Pod":
		path = []string{"spec", "containers"}
	case "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job":
		path = []string{"spec", "template", "spec", "containers"}
	case "CronJob":
		path = []string{"spec", "jobTemplate", "spec", "template", "spec", "containers"}
	default:
		return nil
	}
	containers, _, _ := unstructured.NestedSlice(u.Object, path...)
	out := make([]string, 0, len(containers))
	for _, c := range containers {
		if m, ok := c.(map[string]any); ok {
			if img, ok := m["image"].(string); ok {
				out = append(out, img)
			}
		}
	}
	return out
}

// addressesOf returns the IP addresses and hostnames of a pod, service,
// node, ingress or endpoint slice, lowercased: what a log line or an
// error names, as in "dial tcp 10.42.0.17:8080: connection refused".
func addressesOf(obj runtime.Object) []string {
	var out []string
	add := func(vs ...string) {
		for _, v := range vs {
			if v != "" && v != corev1.ClusterIPNone {
				out = append(out, strings.ToLower(v))
			}
		}
	}
	switch o := obj.(type) {
	case *corev1.Pod:
		add(o.Status.PodIP)
		for _, ip := range o.Status.PodIPs {
			add(ip.IP)
		}
	case *corev1.Service:
		add(o.Spec.ClusterIP, o.Spec.LoadBalancerIP, o.Spec.ExternalName)
		add(o.Spec.ClusterIPs...)
		add(o.Spec.ExternalIPs...)
		for _, in := range o.Status.LoadBalancer.Ingress {
			add(in.IP, in.Hostname)
		}
	case *corev1.Node:
		for _, a := range o.Status.Addresses {
			add(a.Address)
		}
	case *networkingv1.Ingress:
		for _, in := range o.Status.LoadBalancer.Ingress {
			add(in.IP, in.Hostname)
		}
		for _, rule := range o.Spec.Rules {
			add(rule.Host)
		}
	case *discoveryv1.EndpointSlice:
		for _, e := range o.Endpoints {
			add(e.Addresses...)
		}
	case *unstructured.Unstructured:
		return unstructuredAddresses(o)
	}
	return out
}

// placementOf returns where a pod runs, its node's name and address, which
// search matches loosely: an exact match there finds the node first.
func placementOf(obj runtime.Object) []string {
	switch o := obj.(type) {
	case *corev1.Pod:
		return []string{o.Spec.NodeName, o.Status.HostIP}
	case *unstructured.Unstructured:
		if o.GetKind() == "Pod" {
			node, _, _ := unstructured.NestedString(o.Object, "spec", "nodeName")
			host, _, _ := unstructured.NestedString(o.Object, "status", "hostIP")
			return []string{node, host}
		}
	}
	return nil
}

// addressPaths are where unstructuredAddresses looks, per kind: each path
// is a string or a list of strings, or ends in a list of objects whose
// fields last names.
var addressPaths = map[string][][]string{
	"Pod":           {{"status", "podIP"}, {"status", "podIPs", "ip"}},
	"Service":       {{"spec", "clusterIP"}, {"spec", "clusterIPs"}, {"spec", "externalIPs"}, {"spec", "loadBalancerIP"}, {"spec", "externalName"}, {"status", "loadBalancer", "ingress", "ip"}, {"status", "loadBalancer", "ingress", "hostname"}},
	"Node":          {{"status", "addresses", "address"}},
	"Ingress":       {{"status", "loadBalancer", "ingress", "ip"}, {"status", "loadBalancer", "ingress", "hostname"}, {"spec", "rules", "host"}},
	"EndpointSlice": {{"endpoints", "addresses"}},
}

// unstructuredAddresses is addressesOf for objects from the dynamic client.
func unstructuredAddresses(u *unstructured.Unstructured) []string {
	var out []string
	add := func(v any) {
		switch x := v.(type) {
		case string:
			if x != "" && x != corev1.ClusterIPNone {
				out = append(out, strings.ToLower(x))
			}
		case []any:
			for _, e := range x {
				if s, ok := e.(string); ok && s != "" && s != corev1.ClusterIPNone {
					out = append(out, strings.ToLower(s))
				}
			}
		}
	}
	for _, path := range addressPaths[u.GetKind()] {
		if v, ok, _ := unstructured.NestedFieldNoCopy(u.Object, path...); ok {
			add(v)
			continue
		}
		// A list of objects: the last segment is each one's field.
		list, ok, _ := unstructured.NestedSlice(u.Object, path[:len(path)-1]...)
		if !ok {
			continue
		}
		for _, item := range list {
			if m, ok := item.(map[string]any); ok {
				add(m[path[len(path)-1]])
			}
		}
	}
	return out
}

// queryWords splits a query into lowercased words, which must all match.
// A query that holds IP addresses, as a log line or an error does ("dial
// tcp 10.42.0.17:8080: connection refused"), searches for those addresses
// alone, without their ports, and each names its own object (eachAlone).
func queryWords(query string) (words []string, eachAlone bool) {
	words = strings.Fields(strings.ToLower(query))
	var addresses []string
	for _, w := range words {
		if a, ok := addressIn(w); ok && !slices.Contains(addresses, a) {
			addresses = append(addresses, a)
		}
	}
	if len(addresses) > 0 {
		return addresses, true
	}
	return words, false
}

// addressIn returns the IP address word is: alone, with a port
// (10.42.0.17:8080, [fd00::1]:443), in a URL, or with the punctuation a
// sentence puts around it.
func addressIn(word string) (string, bool) {
	// Colons and dots end a word in a sentence, and are part of an IPv6
	// address ("::1"): with them first, then without.
	for _, c := range []string{strings.Trim(word, `"'()<>,;`), strings.Trim(word, `"'()<>,;:.`)} {
		if strings.Contains(c, "://") {
			if u, err := url.Parse(c); err == nil {
				c = u.Hostname()
			}
		} else if host, _, err := net.SplitHostPort(c); err == nil {
			c = host
		}
		if a, err := netip.ParseAddr(strings.Trim(c, "[]")); err == nil {
			return a.String(), true
		}
	}
	return "", false
}

// hasWord reports whether text, words separated by spaces, holds word whole.
func hasWord(text, word string) bool {
	for i := 0; ; {
		j := strings.Index(text[i:], word)
		if j < 0 {
			return false
		}
		start, end := i+j, i+j+len(word)
		if (start == 0 || text[start-1] == ' ') && (end == len(text) || text[end] == ' ') {
			return true
		}
		i = start + 1
	}
}

// scoreAny scores entry against the best matching of words.
func scoreAny(words []string, entry indexEntry) float64 {
	best := 0.0
	for _, w := range words {
		best = max(best, scoreMatch(w, entry))
	}
	return best
}

// scoreQuery scores entry against every word of the query; all must match.
func scoreQuery(words []string, entry indexEntry) float64 {
	total := 0.0
	for _, w := range words {
		s := scoreMatch(w, entry)
		if s == 0 {
			return 0
		}
		total += s
	}
	return total / float64(len(words))
}

// scoreMatch scores one lowercased word against entry, from 0 to 1: the
// name exactly, then its start, then anywhere in it, then anywhere else,
// then a near miss of the name.
func scoreMatch(word string, entry indexEntry) float64 {
	if _, err := netip.ParseAddr(word); err == nil {
		// An address matches whole: 10.42.0.2 isn't 10.42.0.20. It names
		// one object (and the slices that list it); a pod also has its
		// node's.
		switch {
		case slices.Contains(entry.addresses, word):
			return 0.95
		case hasWord(entry.searchText, word):
			return 0.2
		}
		return 0
	}
	nameLower := strings.ToLower(entry.name)
	kindNamed := namesKind(word, entry.kind)

	var score float64
	switch {
	case nameLower == word:
		score = 1.0
	case slices.Contains(entry.addresses, word):
		// An IP names one object (and the slices that list it).
		score = 0.95
	case strings.HasPrefix(nameLower, word):
		score = 0.9
	case strings.Contains(nameLower, word):
		score = 0.7
	case hasLabel(entry.labels, word):
		score = 0.6
	case strings.Contains(entry.searchText, word), kindNamed:
		// The kind's name is in searchText; its short name isn't.
		score = 0.2
	}
	if score == 0 && len(word) >= 3 && len(nameLower) >= 3 {
		maxDistance := 2
		if len(word) > 6 {
			maxDistance = 3
		}
		if d := levenshtein(word, nameLower); d <= maxDistance {
			score = 0.3 * (1.0 - float64(d)/float64(maxDistance+1))
		}
	}
	if score == 0 {
		return 0
	}
	// A word naming the kind ("pod", "pods", "deploy", "cm") favors objects of it.
	if kindNamed {
		score += 0.1
	}
	return min(score, 1.0)
}

// hasLabel reports whether word is key=value of one of labels.
func hasLabel(labels map[string]string, word string) bool {
	k, v, ok := strings.Cut(word, "=")
	if !ok {
		return false
	}
	for lk, lv := range labels {
		if strings.EqualFold(lk, k) && strings.EqualFold(lv, v) {
			return true
		}
	}
	return false
}

// levenshtein computes the Levenshtein edit distance between two strings.
//
// This is used for fuzzy matching: it measures the minimum number of single-character
// edits (insertions, deletions, substitutions) required to transform one string
// into the other.
//
// Time complexity: O(m*n) where m, n are the string lengths.
// Space complexity: O(min(m, n)) using the two-row optimization.
func levenshtein(a, b string) int {
	// Convert to runes for correct UTF-8 handling - byte-level indexing
	// would produce wrong edit distances for multi-byte characters.
	ra := []rune(a)
	rb := []rune(b)

	if len(ra) == 0 {
		return len(rb)
	}
	if len(rb) == 0 {
		return len(ra)
	}

	// Ensure ra is the shorter slice for space optimization.
	if len(ra) > len(rb) {
		ra, rb = rb, ra
	}

	// Two-row DP approach.
	prev := make([]int, len(ra)+1)
	curr := make([]int, len(ra)+1)

	// Initialize the first row.
	for i := range prev {
		prev[i] = i
	}

	for j := 1; j <= len(rb); j++ {
		curr[0] = j
		for i := 1; i <= len(ra); i++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			// Minimum of deletion, insertion, and substitution.
			curr[i] = min(
				curr[i-1]+1,    // Insertion.
				prev[i]+1,      // Deletion.
				prev[i-1]+cost, // Substitution.
			)
		}
		prev, curr = curr, prev
	}

	return prev[len(ra)]
}

// searchObjects scores every object clients may read against query.
// kinds, when not empty, limits it to those kinds (lowercased names).
// tried counts the kinds it looked at, and refused those clients may not
// list where it looked (every namespace, or namespace).
func (h *Handler) searchObjects(ctx context.Context, clients *k8s.Clients, query, namespace string, kinds map[string]bool) (results []SearchResult, tried, refused int) {
	out := h.searchIn(ctx, clients, query, namespace, kinds, nil)
	return out.results, out.tried, out.refused
}

// searchOutcome is what searchIn found, and where it couldn't look.
type searchOutcome struct {
	results        []SearchResult
	tried, refused int
	// namespaces are those the kinds the user may not list across the
	// cluster were found readable in (searchSpread), sorted.
	namespaces []string
	// unsearched are the kinds the user may list nowhere searched.
	unsearched []string
}

// searchSpread searches a kind the user may not list across the cluster
// in each of some namespaces instead, as the lists do with the allowed
// namespaces from settings.
type searchSpread struct {
	// namespaces are worked out once, when the first kind needs them.
	namespaces func() []string
	// slots bounds the lists that run at once.
	slots chan struct{}
	mu    sync.Mutex
	read  map[string]bool
}

// newSearchSpread searches in the namespaces asked for, the allowed
// namespaces of the cluster's settings or the one in view, and without
// them in the namespace of the user's kubeconfig context, if it names
// one: not in every namespace the user may list, which could be all of
// a cluster's while they may read objects in one.
func newSearchSpread(h *Handler, clients *k8s.Clients, asked []string) *searchSpread {
	return &searchSpread{
		namespaces: sync.OnceValue(func() []string {
			ns := asked
			if len(ns) == 0 {
				if own := h.kubeManager.ContextNamespace(clients.Context); own != "" {
					ns = []string{own}
				}
			}
			return ns[:min(len(ns), maxSearchNamespaces)]
		}),
		slots: make(chan struct{}, searchListsAtOnce),
		read:  map[string]bool{},
	}
}

// docs lists kind k in each namespace, skipping those that refuse it, and
// fails with errNoReadableNamespace when all of them do. What a
// namespace's list holds is kept for 5 seconds, for the searches of the
// next keystrokes, as searchDocs: names, labels and states, not the
// objects, and nothing of a Secret's data. A refusal is kept for a minute
// (searchList).
func (s *searchSpread) docs(ctx context.Context, clients *k8s.Clients, k searchKind, now time.Time, env status.Env) ([]searchDoc, error) {
	var out []searchDoc
	read := 0
	for _, ns := range s.namespaces() {
		key, keep := searchListKey(clients, k.gvr, ns)
		docs, ok := searchNamespaceDocs.Get(key)
		if !ok || !keep {
			select {
			case s.slots <- struct{}{}:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			objs, err := searchList(ctx, clients, k.gvr, ns)
			<-s.slots
			if err != nil {
				continue
			}
			docs = searchDocsOf(k, objs, now, env)
			if keep {
				searchNamespaceDocs.Set(key, docs)
			}
		}
		read++
		s.mu.Lock()
		s.read[ns] = true
		s.mu.Unlock()
		out = append(out, docs...)
	}
	if read == 0 {
		return nil, errNoReadableNamespace
	}
	return out, nil
}

// searchIn is searchObjects; with spread, the kinds the user may not list
// across the cluster are searched in its namespaces when no namespace was
// asked for.
func (h *Handler) searchIn(ctx context.Context, clients *k8s.Clients, query, namespace string, kinds map[string]bool, spread *searchSpread) searchOutcome {
	words, eachAlone := queryWords(query)
	if len(words) == 0 {
		return searchOutcome{results: []SearchResult{}}
	}
	score := scoreQuery
	if eachAlone {
		score = scoreAny
	}
	now := time.Now()
	cache := h.kubeManager.ListCache()
	waitCtx, cancel := context.WithTimeout(ctx, searchSyncWait)
	defer cancel()

	var mu sync.Mutex
	out := []SearchResult{}
	var unsearched []string
	tried := 0
	var wg sync.WaitGroup
	var denied atomic.Int32
	refuse := func(k searchKind) {
		denied.Add(1)
		mu.Lock()
		unsearched = append(unsearched, k.kind)
		mu.Unlock()
	}
	for rank, k := range searchKinds {
		if len(kinds) > 0 && !kinds[strings.ToLower(k.kind)] {
			continue
		}
		tried++
		ns := namespace
		if !k.namespaced {
			ns = ""
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			// What the summaries need besides the objects, as the lists have
			// it, waited for no longer than the kinds are.
			env := h.statusEnv(waitCtx, clients, k.gvr)
			objs, ok := cache.List(waitCtx, clients, k.gvr, ns, nil, nil)
			var docs []searchDoc
			if !ok {
				// The cache can't serve this user (or there's none): read
				// the namespace from the API server instead. A kind that is
				// still loading is skipped; it is there next time.
				if cache != nil && !cache.Failed(clients, k.gvr) {
					return
				}
				var err error
				if k.namespaced && ns == "" && cache != nil && cache.Refused(clients, k.gvr) {
					err = errNoReadableNamespace // can't list every namespace
				} else {
					// Or the credentials were refused (401), which the
					// next request's may not be.
					objs, err = searchList(ctx, clients, k.gvr, ns)
				}
				if searchDenied(err) && spread != nil && k.namespaced && ns == "" {
					docs, err = spread.docs(ctx, clients, k, now, env)
					objs = nil
				}
				if err != nil {
					if searchDenied(err) {
						refuse(k)
					}
					return
				}
			}
			var found []SearchResult
			match := func(d *searchDoc) {
				score := score(words, d.entry)
				if score <= 0 {
					return
				}
				found = append(found, SearchResult{
					Type:     SearchResultTypeResource,
					Score:    score - float64(rank)*1e-6, // ties go by kind
					Resource: d.result(k),
				})
			}
			// The objects one at a time, with a result for each match
			// only; the namespaces' docs as they were kept.
			for _, obj := range objs {
				if d, ok := searchDocOf(k, obj, now, env); ok {
					match(&d)
				}
			}
			for i := range docs {
				match(&docs[i])
			}
			mu.Lock()
			out = append(out, found...)
			mu.Unlock()
		}()
	}
	wg.Wait()

	slices.SortStableFunc(out, func(a, b SearchResult) int {
		switch {
		case a.Score > b.Score:
			return -1
		case a.Score < b.Score:
			return 1
		}
		return strings.Compare(a.Resource.Namespace+"/"+a.Resource.Name, b.Resource.Namespace+"/"+b.Resource.Name)
	})
	for i := range out {
		out[i].Score = float64(int(out[i].Score*1000+0.5)) / 1000
	}
	res := searchOutcome{results: out, tried: tried, refused: int(denied.Load())}
	// In the order of searchKinds, as the palette lists them.
	for _, k := range searchKinds {
		if slices.Contains(unsearched, k.kind) {
			res.unsearched = append(res.unsearched, k.kind)
		}
	}
	if spread != nil {
		for ns := range spread.read {
			res.namespaces = append(res.namespaces, ns)
		}
		slices.Sort(res.namespaces)
	}
	return res
}

// objectURL is the API path of the object.
func objectURL(k searchKind, namespace, name string) string {
	group := ""
	if k.gvr.Group != "" {
		group = "?group=" + k.gvr.Group
	}
	if !k.namespaced {
		return "/api/v1/cluster/" + k.gvr.Resource + "/" + name + group
	}
	return "/api/v1/namespaces/" + namespace + "/" + k.gvr.Resource + "/" + name + group
}

// handleSearch is the command palette's search, as the signed-in user.
//
// POST /api/v1/search  {"query": "web prod", "namespace": "", "maxResults": 50}
func (h *Handler) handleSearch(w http.ResponseWriter, r *http.Request) {
	var req SearchRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_body", "request body must be valid JSON with a 'query' field")
		return
	}
	if strings.TrimSpace(req.Query) == "" {
		writeError(w, r, http.StatusBadRequest, "empty_query", "search query must not be empty")
		return
	}
	if len(req.Query) > 256 {
		writeError(w, r, http.StatusBadRequest, "query_too_long", "search query must not exceed 256 characters")
		return
	}
	if req.Namespace != "" {
		if err := validateK8sNamespace(req.Namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	if len(req.Namespaces) > maxAllowedNamespaces {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, fmt.Sprintf("namespaces holds at most %d namespaces", maxAllowedNamespaces))
		return
	}
	for _, ns := range req.Namespaces {
		if err := validateK8sNamespace(ns); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	limit := req.MaxResults
	if limit <= 0 {
		limit = defaultSearchResults
	}
	limit = min(limit, maxSearchResults)

	clients := h.kubeManager.Request(r.Context())
	found := h.searchIn(r.Context(), clients, req.Query, req.Namespace, nil, newSearchSpread(h, clients, req.Namespaces))
	kinds := map[string]int{}
	for _, res := range found.results {
		kinds[res.Resource.Kind]++
	}
	writeJSON(w, http.StatusOK, searchResponse{
		Data: pickResults(found.results, limit),
		Meta: searchMeta{Total: len(found.results), Kinds: kinds, Namespaces: found.namespaces, Unsearched: found.unsearched},
	})
}

// pickResults returns the first limit of results, which are best first:
// every exact name, and up to searchPerKind matches of each kind, best
// first; then the best of the rest, as room is left. They stay best first.
func pickResults(results []SearchResult, limit int) []SearchResult {
	if len(results) <= limit {
		return results
	}
	picked := make([]bool, len(results))
	n := 0
	perKind := map[string]int{}
	for i, res := range results {
		if n == limit {
			break
		}
		kind := res.Resource.Group + "/" + res.Resource.Kind
		if res.Score < 1 && perKind[kind] >= searchPerKind {
			continue
		}
		perKind[kind]++
		picked[i] = true
		n++
	}
	for i := range results {
		if n == limit {
			break
		}
		if !picked[i] {
			picked[i] = true
			n++
		}
	}
	out := make([]SearchResult, 0, limit)
	for i, res := range results {
		if picked[i] {
			out = append(out, res)
		}
	}
	return out
}

// searchResponse is the answer of POST /api/v1/search.
type searchResponse struct {
	Data []SearchResult `json:"data"`
	Meta searchMeta     `json:"meta"`
}

// searchMeta says how many matched, and where the search couldn't look.
type searchMeta struct {
	Total int `json:"total,omitempty"`
	// Kinds are how many of each kind matched, by kind name.
	Kinds map[string]int `json:"kinds,omitempty"`
	// Namespaces are where the kinds the user may not list across the
	// cluster were searched instead (SearchRequest.Namespaces).
	Namespaces []string `json:"namespaces,omitempty"`
	// Unsearched are the kinds the user may list in none of the places
	// searched, so none of their objects are among the results.
	Unsearched []string `json:"unsearched,omitempty"`
}
