// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"golang.org/x/sync/errgroup"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kubeglass/kubeglass/internal/changes"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/problems"
	"github.com/kubeglass/kubeglass/internal/status"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Variables for the tests.
var (
	// contextProblemsTimeout bounds one cluster's part of
	// /contexts/problems, so a slow cluster doesn't hold up the rest.
	contextProblemsTimeout = 8 * time.Second
	// contextProbeTimeout is how long a cluster gets to answer /healthz
	// before it counts as unreachable.
	contextProbeTimeout = 3 * time.Second
)

const (
	// contextProblemsTTL is how long a cluster's problems are reused for
	// the same identity.
	contextProblemsTTL = 15 * time.Second
	// contextProblemRows is how many rows each cluster sends, and
	// contextProblemAlerts how many of its alerts that name no object.
	contextProblemRows   = 20
	contextProblemAlerts = 5
)

// contextProblemsCache holds each cluster's result per clients and identity.
var contextProblemsCache = util.NewTTLCache[ContextProblems](contextProblemsTTL, 1000)

// ContextProblems is one cluster's entry in GET /api/v1/contexts/problems.
type ContextProblems struct {
	Context   string `json:"context"`
	Reachable bool   `json:"reachable"`
	Error     string `json:"error,omitempty"`
	// Why is why an unreachable cluster couldn't be checked, for the page
	// to say in its words; Error says it in a sentence.
	Why *Unreached `json:"why,omitempty"`
	// Rechecking is set on an answer given while the cluster, too slow to
	// its first try, is asked again in the background (slowRetry): the
	// page asks again soon for that answer.
	Rechecking bool           `json:"rechecking,omitempty"`
	Counts     ProblemCounts  `json:"counts"`
	Problems   []problems.Row `json:"problems"`
	// Alerts are the first firing alerts that name no object; Counts
	// counts them all, with the rows.
	Alerts []problems.AlertRow `json:"alerts"`
	// Unavailable lists the kinds the identity may not list there, whose
	// problems Counts can't count.
	Unavailable []string `json:"unavailable,omitempty"`
	// Unanswered lists the kinds whose list got no answer while the others
	// did, whose problems Counts doesn't count either.
	Unanswered []string `json:"unanswered,omitempty"`
}

// ProblemCounts counts a cluster's problems by tone, and its nodes when
// the identity may list them.
type ProblemCounts struct {
	Error int                  `json:"error"`
	Warn  int                  `json:"warn"`
	Nodes *problems.NodeCounts `json:"nodes,omitempty"`
}

// objectLister lists from the informer cache when it can and from the API
// server otherwise, as clients.
func (h *Handler) objectLister(clients *k8s.Clients) problems.Lister {
	return func(ctx context.Context, gvr schema.GroupVersionResource, namespace string) ([]runtime.Object, error) {
		if k8s.IsCached(gvr) {
			if objs, ok := h.kubeManager.ListCache().List(ctx, clients, gvr, namespace, nil, nil); ok {
				return objs, nil
			}
		} else if !served(clients, gvr) {
			// A custom resource this cluster doesn't have.
			return nil, apierrors.NewNotFound(gvr.GroupResource(), "")
		}
		list, err := listFromAPIServer(ctx, clients, gvr, namespace, metav1.ListOptions{Limit: objectsPageSize})
		if err != nil {
			return nil, err
		}
		out := make([]runtime.Object, len(list.items))
		for i := range list.items {
			out[i] = &list.items[i]
		}
		return out, nil
	}
}

// reasonEventsTTL is how long eventLister keeps a list. Problems lists
// BackOff events to date crash loops, and the top bar asks for Problems
// every 15 seconds on every page; a container's first BackOff doesn't
// move. Keeping the list is what spares the API server and etcd.
const reasonEventsTTL = time.Minute

// reasonEvents holds eventLister's lists by clients, identity, namespace
// and reason; reasonRefusals holds, under the same keys and as long, the
// lists the API server refused.
var (
	reasonEvents   = util.NewTTLCache[[]corev1.Event](reasonEventsTTL, 1000)
	reasonRefusals = util.NewTTLCache[error](reasonEventsTTL, 1000)
)

// eventLister lists the events of a reason from the API server, as
// clients. The API server filters them, so the answer is small; the
// informer cache would hold every event of the cluster to give it. The
// API server still reads every event in the namespace (or the cluster)
// from etcd to filter them: it keeps no watch cache for events by default
// (DefaultWatchCacheSizes sets them to 0), so resourceVersion 0 lets one
// that does answer from it and saves nothing elsewhere. What cuts the load
// is that a list is kept for reasonEventsTTL for the same clients and
// identity. A refusal is kept as long: a user who may not list events
// across the cluster, or in a namespace, is refused there on every poll
// of an all-namespaces Problems, and a role granted meanwhile shows within
// reasonEventsTTL as new events do. Other errors aren't kept. Clients
// without an ID (put together by hand) keep nothing, as two of them for
// different clusters would share a list.
func eventLister(clients *k8s.Clients) func(ctx context.Context, namespace, reason string) ([]corev1.Event, error) {
	return func(ctx context.Context, namespace, reason string) ([]corev1.Event, error) {
		if clients == nil || clients.Clientset == nil {
			return nil, errors.New("no clients")
		}
		key := fmt.Sprintf("%d\x00%s\x00%s\x00%s", clients.BaseID(), clients.Identity(), namespace, reason)
		keep := clients.BaseID() != 0
		if keep {
			if events, ok := reasonEvents.Get(key); ok {
				return events, nil
			}
			if err, ok := reasonRefusals.Get(key); ok {
				return nil, err
			}
		}
		sel := fields.OneTermEqualSelector("reason", reason)
		list, err := clients.Clientset.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{FieldSelector: sel.String(), ResourceVersion: "0", Limit: objectsPageSize})
		if err != nil {
			if keep && apierrors.IsForbidden(err) {
				reasonRefusals.Set(key, err)
			}
			return nil, err
		}
		if keep {
			reasonEvents.Set(key, list.Items)
		}
		return list.Items, nil
	}
}

// served reports whether the cluster serves gvr, from its discovery.
func served(clients *k8s.Clients, gvr schema.GroupVersionResource) bool {
	if clients == nil || clients.Clientset == nil {
		return false
	}
	list, err := clients.Clientset.Discovery().ServerResourcesForGroupVersion(gvr.GroupVersion().String())
	if err != nil || list == nil {
		return false
	}
	for _, r := range list.APIResources {
		if r.Name == gvr.Resource {
			return true
		}
	}
	return false
}

// kindResolver finds an owner's resource from the cluster's discovery.
func kindResolver(clients *k8s.Clients) problems.KindResolver {
	return func(_ context.Context, apiVersion, kind string) string {
		if clients == nil || clients.Clientset == nil {
			return ""
		}
		list, err := clients.Clientset.Discovery().ServerResourcesForGroupVersion(apiVersion)
		if err != nil || list == nil {
			return ""
		}
		for _, r := range list.APIResources {
			if r.Kind == kind && !strings.Contains(r.Name, "/") {
				return r.Name
			}
		}
		return ""
	}
}

// handleProblems lists what needs attention in the request's cluster.
//
// GET /api/v1/problems?namespace=
//
// Each row is an object whose status summary has tone error or warn, or
// the controller at the top of the owners of several with the same
// problem (with owner set and count of them). Errors come first, then the
// longest-standing. "unavailable" lists the sources the user can't read.
func (h *Handler) handleProblems(w http.ResponseWriter, r *http.Request) {
	namespace := queryParam(r, "namespace", "")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}
	clients := h.kubeManager.Request(r.Context())
	alerts, ok := h.problemAlerts(r.Context(), clients, namespace)
	res := problems.Collect(r.Context(), h.objectLister(clients), problems.Options{
		Resolve: kindResolver(clients), Namespace: namespace, Now: time.Now(), Alerts: alerts,
		Changes: h.changeFinder(r.Context(), clients), Events: eventLister(clients),
	})
	if res.Unreachable {
		// No rows would read as nothing wrong in a cluster nobody could check.
		writeNoAnswer(w, r, res.NoAnswer)
		return
	}
	if !ok {
		res.Unavailable = append(res.Unavailable, "alerts")
	} else if h.alertsPending(clients) {
		res.Unanswered = append(res.Unanswered, "alerts")
	}
	writeJSON(w, http.StatusOK, res)
}

// changeFinder finds the change before a problem in clients' cluster,
// among the changes its recorder saw (none if nothing records it), that
// the identity may see: those to kinds it may list in that namespace.
func (h *Handler) changeFinder(ctx context.Context, clients *k8s.Clients) problems.ChangeFinder {
	if h.changes == nil || clients == nil {
		return nil
	}
	log := h.changes.Log(clients.Context)
	if log == nil {
		return nil
	}
	ctx = k8s.WithClients(ctx, clients)
	return func(objects []problems.ObjectKey, from, to time.Time, scales bool) *changes.Change {
		want := make(map[problems.ObjectKey]bool, len(objects))
		for _, o := range objects {
			want[o] = true
		}
		// The newest the identity may see: a newer one it may not see
		// (a Helm release's, for someone who can't list Secrets) mustn't
		// hide it.
		c, ok := log.LatestAllowed(func(c changes.Change) bool {
			return !c.Automatic && c.Time.After(from) && !c.Time.After(to) && (scales || !c.OnlyReplicas()) &&
				want[problems.ObjectKey{Resource: c.Resource, Namespace: c.Namespace, Name: c.Name}]
		}, func(c changes.Change) bool { return mayListChange(ctx, c) })
		if !ok {
			return nil
		}
		found := []changes.Change{c}
		h.changes.Attribute(clients.Context, found)
		return &found[0]
	}
}

// problemAlerts are the firing alerts for problems in clients' cluster:
// those of the Alertmanager KubeGlass polls, which is its current
// context's (or the configured one), to users who may see alerts. It
// returns false when the user may not.
func (h *Handler) problemAlerts(ctx context.Context, clients *k8s.Clients, namespace string) ([]problems.Alert, bool) {
	if h.alertManager == nil || clients == nil || clients.Context != h.kubeManager.CurrentContext() {
		return nil, true
	}
	if !canI(k8s.WithClients(ctx, clients), "list", "", "pods", namespace) {
		return nil, false
	}
	var out []problems.Alert
	for _, a := range h.alertManager.GetFiringAlerts() {
		out = append(out, problems.Alert{
			Name:     a.Name,
			Severity: a.Labels["severity"],
			Summary:  firstOf(a.Annotations["summary"], a.Annotations["description"], a.Annotations["message"]),
			Since:    a.FiringSince,
			Labels:   a.Labels,
		})
	}
	return out, true
}

// alertsPending reports whether problemAlerts' empty list for clients'
// cluster means only that the Alertmanager hasn't answered yet (in the
// first seconds after a start, or while it can't be reached), so the page
// doesn't take it for nothing firing.
func (h *Handler) alertsPending(clients *k8s.Clients) bool {
	return h.alertManager != nil && clients != nil && clients.Context == h.kubeManager.CurrentContext() && !h.alertManager.Answered()
}

// firstOf returns the first of ss that isn't empty.
func firstOf(ss ...string) string {
	for _, s := range ss {
		if s != "" {
			return s
		}
	}
	return ""
}

// handleContextProblems lists the problems of every kubeconfig context, as
// the signed-in user (Act As only in the request's cluster), a few
// clusters at a time.
//
// GET /api/v1/contexts/problems
//
// A cluster that doesn't answer /healthz is unreachable, with why; one too
// slow to answer within contextProbeTimeout is "slow" and asked again in
// the background (slowRetry), so no request waits for it. Each gets
// contextProblemsTimeout in all. Results are reused for contextProblemsTTL
// per identity and cluster, a slow cluster's for slowAnswerTTL, but not
// those of a request that went away first.
func (h *Handler) handleContextProblems(w http.ResponseWriter, r *http.Request) {
	contexts, err := h.kubeManager.ListContexts()
	if err != nil {
		writeError(w, r, http.StatusInternalServerError, ErrCodeContextListFailed, "failed to enumerate kubeconfig contexts")
		return
	}
	out := make([]ContextProblems, len(contexts))
	g, gctx := errgroup.WithContext(r.Context())
	g.SetLimit(maxFleetConcurrency)
	for i, c := range contexts {
		if !h.kubeManager.MayProbe(c) {
			// Signing in to this cluster needs a person; wait until they do.
			out[i] = ContextProblems{Context: c.Name, Error: "not signed in yet", Problems: []problems.Row{}, Alerts: []problems.AlertRow{}}
			continue
		}
		g.Go(func() error {
			out[i] = h.contextProblems(gctx, c.Name)
			return nil
		})
	}
	_ = g.Wait()
	writeJSON(w, http.StatusOK, out)
}

// contextProblems checks name as the request's user, acting as someone
// else only in the session's cluster (everyClusterClients).
func (h *Handler) contextProblems(parent context.Context, name string) ContextProblems {
	entry := ContextProblems{Context: name, Problems: []problems.Row{}, Alerts: []problems.AlertRow{}}
	clients, err := everyClusterClients(parent, h.kubeManager, name)
	if err != nil {
		entry.Error = noClientsText(err, "no clients for this cluster")
		if why, ok := noClientsWhy(parent, name, err); ok {
			entry.Error, entry.Why = why.Text(), &why
		}
		return entry
	}
	// By the clients too: clients built again for a changed kubeconfig
	// entry (a new server, CA or credentials) check again.
	key := clientsKey(clients) + "\x00" + clients.Identity()
	if cached, ok := contextProblemsCache.Get(key); ok {
		return cached
	}
	if kept, ok := problemsRetry.get(key); ok {
		return kept
	}
	// The timeouts as they are now: the check asked again runs after this
	// request, and reads none of them.
	probe, budget := contextProbeTimeout, contextProblemsTimeout
	entry = h.checkContext(parent, clients, name, probe, budget)
	// A check cut short by its request going away (a reload, a canceled
	// query) says nothing about the cluster: the next request checks again.
	if parent.Err() != nil {
		return entry
	}
	if entry.Why != nil && entry.Why.Reason == reasonSlow {
		// Asked again with the whole time, on no request, until the
		// server stops.
		return problemsRetry.again(key, entry, func() ContextProblems {
			ctx, done := detachedFrom(parent, h.life)
			defer done()
			return h.checkContext(ctx, clients, name, budget, budget)
		})
	}
	contextProblemsCache.Set(key, entry)
	problemsRetry.remember(key, entry)
	return entry
}

// problemsRetry asks the clusters too slow to answer contextProblems's
// first try again in the background (slowRetry).
var problemsRetry = newSlowRetry(
	func(e ContextProblems) bool { return e.Why != nil && e.Why.Reason == reasonSlow },
	func(e ContextProblems) ContextProblems { e.Rechecking = true; return e },
)

// checkContext checks clients' cluster, name, giving its /healthz probe to
// answer and the check budget in all.
func (h *Handler) checkContext(parent context.Context, clients *k8s.Clients, name string, probe, budget time.Duration) ContextProblems {
	entry := ContextProblems{Context: name, Problems: []problems.Row{}, Alerts: []problems.AlertRow{}}
	ctx, cancel := context.WithTimeout(parent, budget)
	defer cancel()
	if _, why, err := probeCluster(ctx, h.kubeManager, clients, "/healthz", probe); err != nil {
		// Refused credentials or identity are an answer too, and say so.
		entry.Error, entry.Why = why.Text(), &why
		return entry
	}
	entry.Reachable = true
	// Clients retired meanwhile (the entry changed or left the
	// kubeconfig) list nothing more with the old entry's credentials; the
	// answer is kept under their key, which nobody asks for any more.
	if _, gone := h.kubeManager.WasRetired(clients.BaseID()); gone {
		entry.Error = "the context's kubeconfig entry changed while it was checked"
		return entry
	}

	alerts, _ := h.problemAlerts(ctx, clients, "")
	res := problems.Collect(ctx, h.objectLister(clients), problems.Options{
		Resolve: kindResolver(clients), Now: time.Now(), Alerts: alerts,
		Changes: h.changeFinder(ctx, clients), Events: eventLister(clients),
	})
	entry.Counts = problemCounts(res)
	entry.Problems = res.Rows[:min(len(res.Rows), contextProblemRows)]
	entry.Alerts = res.Alerts[:min(len(res.Alerts), contextProblemAlerts)]
	entry.Unavailable = res.Unavailable
	entry.Unanswered = res.Unanswered
	switch {
	case ctx.Err() != nil:
		entry.Error = "the cluster was too slow to list everything"
	case res.Unreachable:
		entry.Error = "the cluster stopped answering while it was listed"
		if why, ok := credentialsFailed(res.NoAnswer); ok {
			entry.Error = "KubeGlass couldn't get credentials for the cluster from the kubeconfig's credential plugin: " + why
		}
	}
	return entry
}

// problemCounts counts res's rows and alerts by tone, as the Overview
// does, with its node counts.
func problemCounts(res problems.Result) ProblemCounts {
	counts := ProblemCounts{Nodes: res.Nodes}
	count := func(tone string) {
		if tone == status.ToneError {
			counts.Error++
		} else {
			counts.Warn++
		}
	}
	for _, row := range res.Rows {
		count(row.Summary.Tone)
	}
	for _, a := range res.Alerts {
		count(a.Tone)
	}
	return counts
}
