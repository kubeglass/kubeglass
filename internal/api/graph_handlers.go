// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/graph"
	"github.com/kubeglass/kubeglass/internal/problems"
)

// handleGraph returns the map of a namespace, or of the whole cluster: the
// objects its applications are made of, how they connect, and what is
// wrong along each chain (see internal/graph).
//
// GET /api/v1/graph?namespace=&groupBy=namespace|node|app&problemsOnly=true
//
// Everything is listed as the request's identity, so a user sees the map
// of what they may list; "unavailable" names the rest, and "unanswered"
// the lists that got no answer while the others did. The map holds at
// most graph.DefaultMaxNodes nodes, problem chains first, with "truncated"
// set and "total" counting them all.
func (h *Handler) handleGraph(w http.ResponseWriter, r *http.Request) {
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	groupBy := queryParam(r, "groupBy", graph.ByNamespace)
	if groupBy != graph.ByNamespace && groupBy != graph.ByNode && groupBy != graph.ByApp {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidParam, "groupBy must be namespace, node or app")
		return
	}
	problemsOnly := queryParam(r, "problemsOnly", "") == "true"

	ctx := r.Context()
	clients := h.kubeManager.Request(ctx)
	list := onceLister(h.objectLister(clients))
	prefetch(ctx, list, namespace, slices.Concat(graphResources, problems.Resources(namespace)))
	now := time.Now()
	in, unavailable, unanswered := graphInput(ctx, list, namespace)
	alerts, alertsOK := h.problemAlerts(ctx, clients, namespace)
	found := problems.Collect(ctx, list, problems.Options{Resolve: kindResolver(clients), Namespace: namespace, Now: now, Alerts: alerts})
	if found.Unreachable {
		// An empty map would read as a cluster with nothing in it.
		writeNoAnswer(w, r, found.NoAnswer)
		return
	}
	in.Problems = found.Rows

	g := graph.Build(in, graph.Options{GroupBy: groupBy, ProblemsOnly: problemsOnly, Now: now, Status: problems.StatusEnv(ctx, list)})
	for _, res := range found.Unavailable {
		if !slices.Contains(unavailable, res) {
			unavailable = append(unavailable, res)
		}
	}
	for _, res := range found.Unanswered {
		if !slices.Contains(unanswered, res) {
			unanswered = append(unanswered, res)
		}
	}
	if !alertsOK {
		unavailable = append(unavailable, "alerts")
	}
	slices.Sort(unavailable)
	slices.Sort(unanswered)
	g.Unavailable = unavailable
	g.Unanswered = unanswered
	writeJSON(w, http.StatusOK, g)
}

// onceLister lists each type and namespace once per request: the map and
// internal/problems read many of the same lists. It is safe for
// concurrent use; a second caller waits for the first one's list.
func onceLister(list problems.Lister) problems.Lister {
	type result struct {
		once sync.Once
		objs []runtime.Object
		err  error
	}
	var mu sync.Mutex
	seen := map[string]*result{}
	return func(ctx context.Context, gvr schema.GroupVersionResource, namespace string) ([]runtime.Object, error) {
		key := gvr.String() + "|" + namespace
		mu.Lock()
		r, ok := seen[key]
		if !ok {
			r = &result{}
			seen[key] = r
		}
		mu.Unlock()
		r.once.Do(func() { r.objs, r.err = list(ctx, gvr, namespace) })
		return r.objs, r.err
	}
}

// graphPrefetchers bounds how many lists prefetch runs at once.
const graphPrefetchers = 8

// prefetch lists gvrs in namespace a few at a time, into a onceLister. On
// a cold cache each type's informer has to start; together that takes as
// long as the slowest one instead of all of them in turn.
func prefetch(ctx context.Context, list problems.Lister, namespace string, gvrs []schema.GroupVersionResource) {
	var g errgroup.Group
	g.SetLimit(graphPrefetchers)
	for _, gvr := range gvrs {
		g.Go(func() error {
			_, _ = list(ctx, gvr, namespace) // errors are read again, from the cache, by the caller
			return nil
		})
	}
	_ = g.Wait()
}

// The lists the map reads besides gvrPods and gvrDeployments (dashboard_handlers.go).
var (
	gvrServices        = schema.GroupVersionResource{Version: "v1", Resource: "services"}
	gvrConfigMaps      = schema.GroupVersionResource{Version: "v1", Resource: "configmaps"}
	gvrSecrets         = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	gvrPVCs            = schema.GroupVersionResource{Version: "v1", Resource: "persistentvolumeclaims"}
	gvrServiceAccounts = schema.GroupVersionResource{Version: "v1", Resource: "serviceaccounts"}
	gvrReplicaSets     = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "replicasets"}
	gvrStatefulSets    = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "statefulsets"}
	gvrDaemonSets      = schema.GroupVersionResource{Group: "apps", Version: "v1", Resource: "daemonsets"}
	gvrJobs            = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}
	gvrCronJobs        = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}
	gvrIngresses       = schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}
)

// graphResources are the built-in types the map reads.
var graphResources = []schema.GroupVersionResource{
	gvrPods, gvrServices, gvrConfigMaps, gvrSecrets, gvrPVCs, gvrServiceAccounts,
	gvrDeployments, gvrReplicaSets, gvrStatefulSets, gvrDaemonSets, gvrJobs, gvrCronJobs, gvrIngresses,
}

// gatewayVersions are the Gateway API versions tried, newest first.
var gatewayVersions = []string{"v1", "v1beta1"}

// graphInput lists what the map is made of in namespace ("" for all) and
// returns the resources the user may not list, and those whose list got
// no answer.
func graphInput(ctx context.Context, list problems.Lister, namespace string) (graph.Input, []string, []string) {
	in := graph.Input{Namespace: namespace, Listed: map[string]bool{}}
	unavailable, unanswered := []string{}, []string{}
	// What the identity may not list, and a list that got no answer while
	// others did (internal/problems), is said to be left out, each apart.
	leftOut := func(err error, resource string) {
		var status apierrors.APIStatus
		switch {
		case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
			unavailable = append(unavailable, resource)
		case !errors.As(err, &status) && ctx.Err() == nil:
			unanswered = append(unanswered, resource)
		}
	}
	get := func(gvr schema.GroupVersionResource) []runtime.Object {
		objs, err := list(ctx, gvr, namespace)
		if err != nil {
			leftOut(err, gvr.Resource)
			return nil
		}
		in.Listed[gvr.Resource] = true
		return objs
	}
	in.Pods = typedList[corev1.Pod](get(gvrPods))
	in.Services = typedList[corev1.Service](get(gvrServices))
	in.ConfigMaps = typedList[corev1.ConfigMap](get(gvrConfigMaps))
	in.Secrets = typedList[corev1.Secret](get(gvrSecrets))
	in.PVCs = typedList[corev1.PersistentVolumeClaim](get(gvrPVCs))
	in.ServiceAccounts = typedList[corev1.ServiceAccount](get(gvrServiceAccounts))
	in.Deployments = typedList[appsv1.Deployment](get(gvrDeployments))
	in.ReplicaSets = typedList[appsv1.ReplicaSet](get(gvrReplicaSets))
	in.StatefulSets = typedList[appsv1.StatefulSet](get(gvrStatefulSets))
	in.DaemonSets = typedList[appsv1.DaemonSet](get(gvrDaemonSets))
	in.Jobs = typedList[batchv1.Job](get(gvrJobs))
	in.CronJobs = typedList[batchv1.CronJob](get(gvrCronJobs))
	in.Ingresses = typedList[networkingv1.Ingress](get(gvrIngresses))

	// Gateway API objects, in the newest version the cluster serves.
	gatewayAPI := func(resource string) []*unstructured.Unstructured {
		for _, v := range gatewayVersions {
			gvr := schema.GroupVersionResource{Group: "gateway.networking.k8s.io", Version: v, Resource: resource}
			objs, err := list(ctx, gvr, namespace)
			if apierrors.IsNotFound(err) {
				continue
			}
			if err != nil {
				leftOut(err, resource)
				return nil
			}
			return unstructuredList(objs)
		}
		return nil
	}
	in.Gateways = gatewayAPI("gateways")
	in.Routes = append(gatewayAPI("httproutes"), gatewayAPI("grpcroutes")...)
	return in, unavailable, unanswered
}

// typedList converts listed objects, typed (from the informer cache) or
// unstructured (from the API server), to T.
func typedList[T any, PT interface {
	*T
	runtime.Object
}](objs []runtime.Object) []PT {
	out := make([]PT, 0, len(objs))
	for _, obj := range objs {
		switch o := obj.(type) {
		case PT:
			out = append(out, o)
		case *unstructured.Unstructured:
			t := PT(new(T))
			if runtime.DefaultUnstructuredConverter.FromUnstructured(o.Object, t) == nil {
				out = append(out, t)
			}
		}
	}
	return out
}

func unstructuredList(objs []runtime.Object) []*unstructured.Unstructured {
	out := make([]*unstructured.Unstructured, 0, len(objs))
	for _, obj := range objs {
		if u, ok := obj.(*unstructured.Unstructured); ok {
			out = append(out, u)
		}
	}
	return out
}
