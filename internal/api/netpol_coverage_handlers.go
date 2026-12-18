// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Identifies pods that are not selected by any NetworkPolicy, providing
// a "default-deny gap" analysis. This is critical for security posture  -
// pods without NetworkPolicies accept all traffic by default.
//

import (
	"context"
	"net/http"
	"sort"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/k8s"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"

	"github.com/kubeglass/kubeglass/internal/util"
)

// NetpolCoverageReport describes how much of the cluster is covered by
// network policies. A pod is covered for ingress when a policy that lists
// Ingress in its policyTypes selects it: it then accepts only the traffic
// the policies allow, and all of it otherwise. The same goes for egress.
type NetpolCoverageReport struct {
	// TotalPods is the number of pods evaluated: those not finished, and
	// not on the host's network, which policies don't apply to.
	TotalPods int `json:"totalPods"`

	// CoveredPods is the number of pods a policy isolates for ingress.
	CoveredPods int `json:"coveredPods"`

	// UncoveredPods is the number of pods that accept all ingress.
	UncoveredPods int `json:"uncoveredPods"`

	// CoveragePercent is the ingress coverage ratio (0-100).
	CoveragePercent float64 `json:"coveragePercent"`

	// EgressCoveredPods is the number of pods a policy isolates for egress.
	EgressCoveredPods int `json:"egressCoveredPods"`

	// EgressUncoveredPods is the number of pods that may send anywhere.
	EgressUncoveredPods int `json:"egressUncoveredPods"`

	// EgressCoveragePercent is the egress coverage ratio (0-100).
	EgressCoveragePercent float64 `json:"egressCoveragePercent"`

	// HostNetworkPods is the number of pods left out for being on the
	// host's network.
	HostNetworkPods int `json:"hostNetworkPods"`

	// NamespaceSummaries breaks down coverage per namespace.
	NamespaceSummaries []NamespaceCoverage `json:"namespaceSummaries"`

	// UncoveredWorkloads lists the top pods/owners open for ingress or
	// egress, and which.
	UncoveredWorkloads []UncoveredWorkload `json:"uncoveredWorkloads"`
}

// NamespaceCoverage is per-namespace coverage info: Covered and Uncovered
// for ingress, Egress* for egress.
type NamespaceCoverage struct {
	Namespace             string  `json:"namespace"`
	Total                 int     `json:"total"`
	Covered               int     `json:"covered"`
	Uncovered             int     `json:"uncovered"`
	CoveragePercent       float64 `json:"coveragePercent"`
	EgressCovered         int     `json:"egressCovered"`
	EgressUncovered       int     `json:"egressUncovered"`
	EgressCoveragePercent float64 `json:"egressCoveragePercent"`
	PolicyCount           int     `json:"policyCount"`
}

// UncoveredWorkload is a pod (or its owning workload) that no policy
// isolates for ingress (IngressOpen) or egress (EgressOpen).
type UncoveredWorkload struct {
	Kind        string `json:"kind"`
	Name        string `json:"name"`
	Namespace   string `json:"namespace"`
	PodCount    int    `json:"podCount"`
	IngressOpen bool   `json:"ingressOpen"`
	EgressOpen  bool   `json:"egressOpen"`
}

// NetpolCoverageHandler serves network policy coverage endpoints.
type NetpolCoverageHandler struct {
	kubeManager *k8s.KubeManager
	logger      zerolog.Logger
}

// NewNetpolCoverageHandler wires up network-policy coverage routes.
func NewNetpolCoverageHandler(km *k8s.KubeManager) *NetpolCoverageHandler {
	return &NetpolCoverageHandler{
		kubeManager: km,
		logger:      log.With().Str("component", "api-netpol-coverage").Logger(),
	}
}

// RegisterRoutes mounts netpol coverage routes.
func (h *NetpolCoverageHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/security/netpol-coverage", h.handleCoverage)
}

func (h *NetpolCoverageHandler) handleCoverage(w http.ResponseWriter, r *http.Request) {
	clientset := h.kubeManager.Request(r.Context()).Clientset
	ctx := r.Context()

	// Fetch all network policies and pods concurrently.
	type result[T any] struct {
		data []T
		err  error
	}

	policyCh := make(chan result[networkingv1.NetworkPolicy], 1)
	podCh := make(chan result[corev1.Pod], 1)

	util.SafeGoNamed("netpol-policies-fetch", func() {
		policies, err := listPages(ctx, func(opts metav1.ListOptions) ([]networkingv1.NetworkPolicy, string, error) {
			l, err := clientset.NetworkingV1().NetworkPolicies("").List(ctx, opts)
			if err != nil {
				return nil, "", err
			}
			return l.Items, l.Continue, nil
		})
		policyCh <- result[networkingv1.NetworkPolicy]{policies, err}
	})

	util.SafeGoNamed("netpol-pods-fetch", func() {
		pods, err := listPages(ctx, func(opts metav1.ListOptions) ([]corev1.Pod, string, error) {
			l, err := clientset.CoreV1().Pods("").List(ctx, opts)
			if err != nil {
				return nil, "", err
			}
			return l.Items, l.Continue, nil
		})
		podCh <- result[corev1.Pod]{pods, err}
	})

	policyResult := <-policyCh
	podResult := <-podCh

	if policyResult.err != nil {
		formatResourceError(w, r, policyResult.err, "networkpolicies", "")
		return
	}
	if podResult.err != nil {
		formatResourceError(w, r, podResult.err, "pods", "")
		return
	}

	report := computeCoverage(podResult.data, policyResult.data)
	writeJSON(w, http.StatusOK, Response{Data: report})
}

// listPages reads every page of a list, 500 objects at a time.
func listPages[T any](ctx context.Context, list func(metav1.ListOptions) (items []T, next string, err error)) ([]T, error) {
	var all []T
	opts := metav1.ListOptions{Limit: 500}
	for {
		items, next, err := list(opts)
		if err != nil {
			return nil, err
		}
		all = append(all, items...)
		if next == "" || ctx.Err() != nil {
			return all, ctx.Err()
		}
		opts.Continue = next
	}
}

// policyTypes are the directions a policy isolates the pods it selects:
// its policyTypes, or, where they aren't set, Ingress, and Egress too when
// it has egress rules, as the API server fills them in.
func policyTypes(p *networkingv1.NetworkPolicy) (ingress, egress bool) {
	if len(p.Spec.PolicyTypes) == 0 {
		return true, len(p.Spec.Egress) > 0
	}
	for _, t := range p.Spec.PolicyTypes {
		switch t {
		case networkingv1.PolicyTypeIngress:
			ingress = true
		case networkingv1.PolicyTypeEgress:
			egress = true
		}
	}
	return ingress, egress
}

func computeCoverage(pods []corev1.Pod, policies []networkingv1.NetworkPolicy) NetpolCoverageReport {
	// Index policies by namespace.
	policyByNs := make(map[string][]networkingv1.NetworkPolicy)
	for i := range policies {
		p := &policies[i]
		policyByNs[p.Namespace] = append(policyByNs[p.Namespace], *p)
	}

	// Per-namespace counters.
	type nsCounter struct {
		total, ingress, egress int
	}
	nsCounts := make(map[string]*nsCounter)

	// Track uncovered workloads (grouped by owner and what is open).
	type ownerKey struct {
		kind, name, namespace   string
		ingressOpen, egressOpen bool
	}
	uncoveredOwners := make(map[ownerKey]int)
	hostNetwork := 0

	for i := range pods {
		pod := &pods[i]

		// Skip completed pods, and those on the host's network, which
		// policies don't apply to.
		if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
			continue
		}
		if pod.Spec.HostNetwork {
			hostNetwork++
			continue
		}

		ns := pod.Namespace
		if nsCounts[ns] == nil {
			nsCounts[ns] = &nsCounter{}
		}
		nsCounts[ns].total++

		ingressCovered, egressCovered := false, false
		for i := range policyByNs[ns] {
			pol := &policyByNs[ns][i]
			sel, err := metav1.LabelSelectorAsSelector(&pol.Spec.PodSelector)
			if err != nil || !sel.Matches(labels.Set(pod.Labels)) {
				continue
			}
			ingress, egress := policyTypes(pol)
			ingressCovered = ingressCovered || ingress
			egressCovered = egressCovered || egress
		}

		if ingressCovered {
			nsCounts[ns].ingress++
		}
		if egressCovered {
			nsCounts[ns].egress++
		}
		if !ingressCovered || !egressCovered {
			// Group by owner for the uncovered workloads list.
			kind := "Pod"
			name := pod.Name
			if len(pod.OwnerReferences) > 0 {
				owner := pod.OwnerReferences[0]
				kind = owner.Kind
				name = owner.Name
			}
			key := ownerKey{kind: kind, name: name, namespace: ns, ingressOpen: !ingressCovered, egressOpen: !egressCovered}
			uncoveredOwners[key]++
		}
	}

	percent := func(part, total int) float64 {
		if total == 0 {
			return 0
		}
		return float64(part) / float64(total) * 100
	}

	// Build namespace summaries.
	var namespaceSummaries []NamespaceCoverage
	totalPods, ingressPods, egressPods := 0, 0, 0

	for ns, cnt := range nsCounts {
		namespaceSummaries = append(namespaceSummaries, NamespaceCoverage{
			Namespace:             ns,
			Total:                 cnt.total,
			Covered:               cnt.ingress,
			Uncovered:             cnt.total - cnt.ingress,
			CoveragePercent:       percent(cnt.ingress, cnt.total),
			EgressCovered:         cnt.egress,
			EgressUncovered:       cnt.total - cnt.egress,
			EgressCoveragePercent: percent(cnt.egress, cnt.total),
			PolicyCount:           len(policyByNs[ns]),
		})
		totalPods += cnt.total
		ingressPods += cnt.ingress
		egressPods += cnt.egress
	}

	sort.Slice(namespaceSummaries, func(i, j int) bool {
		a, b := namespaceSummaries[i], namespaceSummaries[j]
		if a.CoveragePercent != b.CoveragePercent {
			return a.CoveragePercent < b.CoveragePercent
		}
		return a.Namespace < b.Namespace
	})

	// Build uncovered workloads (sorted by pod count descending).
	var uncoveredWorkloads []UncoveredWorkload
	for key, count := range uncoveredOwners {
		uncoveredWorkloads = append(uncoveredWorkloads, UncoveredWorkload{
			Kind:        key.kind,
			Name:        key.name,
			Namespace:   key.namespace,
			PodCount:    count,
			IngressOpen: key.ingressOpen,
			EgressOpen:  key.egressOpen,
		})
	}
	// Open to ingress first, then by pod count.
	sort.Slice(uncoveredWorkloads, func(i, j int) bool {
		a, b := uncoveredWorkloads[i], uncoveredWorkloads[j]
		if a.IngressOpen != b.IngressOpen {
			return a.IngressOpen
		}
		if a.PodCount != b.PodCount {
			return a.PodCount > b.PodCount
		}
		return a.Namespace+"/"+a.Name < b.Namespace+"/"+b.Name
	})

	// Cap to top 50.
	if len(uncoveredWorkloads) > 50 {
		uncoveredWorkloads = uncoveredWorkloads[:50]
	}

	return NetpolCoverageReport{
		TotalPods:             totalPods,
		CoveredPods:           ingressPods,
		UncoveredPods:         totalPods - ingressPods,
		CoveragePercent:       percent(ingressPods, totalPods),
		EgressCoveredPods:     egressPods,
		EgressUncoveredPods:   totalPods - egressPods,
		EgressCoveragePercent: percent(egressPods, totalPods),
		HostNetworkPods:       hostNetwork,
		NamespaceSummaries:    namespaceSummaries,
		UncoveredWorkloads:    uncoveredWorkloads,
	}
}
