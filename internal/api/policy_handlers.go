// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Scans OPA Gatekeeper constraint violations and Kyverno PolicyReport
// violations to provide a single policy compliance view.

import (
	"context"
	"errors"
	"net/http"
	"path"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// PolicyViolation represents a single policy violation from any engine.
type PolicyViolation struct {
	// Engine is the policy engine that reported this violation.
	// One of: "gatekeeper", "kyverno"
	Engine string `json:"engine"`

	Policy string `json:"policy"`

	// Rule is the specific rule within the policy (Kyverno only).
	Rule string `json:"rule,omitempty"`

	// Severity is the violation severity: "critical", "high", "medium",
	// "low" or "info", or empty when the policy doesn't give one.
	Severity string `json:"severity"`

	// Message is a human-readable description of the violation.
	Message string `json:"message"`

	// ResourceKind is the kind of the violating resource (e.g. "Pod", "Deployment").
	ResourceKind string `json:"resourceKind"`

	ResourceName string `json:"resourceName"`

	// ResourceNamespace is the namespace of the violating resource.
	ResourceNamespace string `json:"resourceNamespace,omitempty"`

	// Action is what the policy does about it: "deny" (blocks it), "warn",
	// "audit" or "dryrun" (reports it), or empty when KubeGlass couldn't
	// read the policy.
	Action string `json:"action"`

	// Category groups related policies (e.g. "security", "best-practices").
	Category string `json:"category,omitempty"`
}

// PolicySummary contains statistics for the policy dashboard.
type PolicySummary struct {
	Total int `json:"total"`
	// BySeverity counts violations per severity, "none" for those without.
	BySeverity  map[string]int `json:"bySeverity"`
	ByEngine    map[string]int `json:"byEngine"`
	ByAction    map[string]int `json:"byAction"`
	PolicyCount int            `json:"policyCount"`
}

// PolicyViolationsResponse is the JSON envelope for GET /policy/violations.
type PolicyViolationsResponse struct {
	Violations []PolicyViolation `json:"violations"`
	Summary    PolicySummary     `json:"summary"`
	// Engines says, for each engine asked about ("gatekeeper", "kyverno"),
	// whether its reports were read: "ok", or why not ("notInstalled",
	// "forbidden": the user may not list them, "unavailable": the API
	// server failed), as VulnResponse.Scanner does. No violations is an
	// all-clear only from an engine that was read. An engine read in part
	// is "ok", and the fields below name what was left out.
	Engines map[string]string `json:"engines"`
	// SkippedNamespaces are the namespaces whose Kyverno PolicyReports the
	// user may not list, when they may not list them cluster-wide and the
	// others were read one namespace at a time.
	SkippedNamespaces []string `json:"skippedNamespaces,omitempty"`
	// SkippedClusterReports means the user may not list Kyverno's
	// ClusterPolicyReports, the reports on cluster-wide objects.
	SkippedClusterReports bool `json:"skippedClusterReports,omitempty"`
	// SkippedConstraints are the Gatekeeper ConstraintTemplates whose
	// constraints the user may not list.
	SkippedConstraints []string `json:"skippedConstraints,omitempty"`
	// UnavailableConstraints are the Gatekeeper ConstraintTemplates whose
	// constraints the API server failed to list.
	UnavailableConstraints []string `json:"unavailableConstraints,omitempty"`
	// ClusterReportsUnavailable means the API server failed to list
	// Kyverno's ClusterPolicyReports.
	ClusterReportsUnavailable bool `json:"clusterReportsUnavailable,omitempty"`
	// Truncated are the policies that pass the filters and whose engine
	// lists fewer violations than it counts. Without namespace or
	// namespaces the summary counts the ones not listed too.
	Truncated []PolicyTruncated `json:"truncated,omitempty"`
}

// PolicyTruncated is a policy whose engine lists only some of its
// violations: Gatekeeper's audit keeps as many as its
// --constraint-violations-limit (20 by default) in a constraint's status and
// counts them all in totalViolations.
type PolicyTruncated struct {
	Engine string `json:"engine"`
	Policy string `json:"policy"`
	Listed int    `json:"listed"`
	Total  int    `json:"total"`
	// The constraint's, which the violations not listed share.
	severity, action string
}

// policyScan is what reading one engine's reports gave.
type policyScan struct {
	violations []PolicyViolation
	// state is as PolicyViolationsResponse.Engines.
	state string
	// skipped are the namespaces (Kyverno) or templates (Gatekeeper)
	// the user may not list.
	skipped []string
	// unavailable are the templates (Gatekeeper) whose constraints the API
	// server failed to list.
	unavailable []string
	// skippedClusterReports: Kyverno's ClusterPolicyReports were refused;
	// clusterReportsUnavailable: the API server failed to list them.
	skippedClusterReports, clusterReportsUnavailable bool
	// truncated are the policies whose violations aren't all listed.
	truncated []PolicyTruncated
}

// PolicyHandler serves policy violation data.
type PolicyHandler struct {
	dynamicClient dynamic.Interface
	logger        zerolog.Logger
	// contextNamespace is the namespace a cluster's credentials are for
	// (KubeManager.ContextNamespace), read for a user who may not list
	// namespaces.
	contextNamespace func(contextName string) string
}

// NewPolicyHandler builds a PolicyHandler.
func NewPolicyHandler(dc dynamic.Interface) *PolicyHandler {
	return &PolicyHandler{
		dynamicClient: dc,
		logger:        log.With().Str("component", "api-policy").Logger(),
	}
}

// WithContextNamespace gives the namespace of a cluster's credentials, whose
// reports are read for a user who may list neither the reports across the
// cluster nor the namespaces.
func (h *PolicyHandler) WithContextNamespace(ns func(contextName string) string) *PolicyHandler {
	h.contextNamespace = ns
	return h
}

// RegisterRoutes mounts policy routes on the API router.
func (h *PolicyHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/policy/violations", h.handleListViolations)
}

// handleListViolations aggregates policy violations from all detected engines.
//
// GET /api/v1/policy/violations?engine=&severity=&namespace=&namespaces=a,b
//
// severity matches in any case; "none" picks the violations whose policy
// gives no severity. namespace picks one namespace and namespaces
// (comma-separated) several, for users who may only read some; violations
// of cluster-wide objects show with either. With neither, Kyverno's reports
// are read across the cluster, or in every namespace the user can read when
// they may not list them cluster-wide.
func (h *PolicyHandler) handleListViolations(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	engineFilter := r.URL.Query().Get("engine")
	// Severities are stored lower-cased (policySeverity); a link may say LOW.
	severityFilter := strings.ToLower(r.URL.Query().Get("severity"))
	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}
	fallback := ""
	if c := k8s.ClientsFrom(ctx); c != nil && h.contextNamespace != nil {
		fallback = h.contextNamespace(c.Context)
	}

	violations := []PolicyViolation{}
	resp := PolicyViolationsResponse{Engines: map[string]string{}}
	var truncated []PolicyTruncated

	// 1. Scan OPA Gatekeeper constraints
	if engineFilter == "" || engineFilter == "gatekeeper" {
		gk := h.scanGatekeeperViolations(ctx)
		// Constraints are cluster-wide; the violations name the namespace.
		for _, v := range gk.violations {
			if len(asked) == 0 || v.ResourceNamespace == "" || slices.Contains(asked, v.ResourceNamespace) {
				violations = append(violations, v)
			}
		}
		resp.Engines["gatekeeper"] = gk.state
		resp.SkippedConstraints = gk.skipped
		resp.UnavailableConstraints = gk.unavailable
		truncated = gk.truncated
	}

	// 2. Scan Kyverno PolicyReports
	if engineFilter == "" || engineFilter == "kyverno" {
		kv := h.scanKyvernoViolations(ctx, asked, fallback)
		violations = append(violations, kv.violations...)
		resp.Engines["kyverno"] = kv.state
		resp.SkippedNamespaces = kv.skipped
		resp.SkippedClusterReports = kv.skippedClusterReports
		resp.ClusterReportsUnavailable = kv.clusterReportsUnavailable
	}

	// Apply filters
	if severityFilter != "" {
		if severityFilter == "none" {
			severityFilter = ""
		}
		filtered := violations[:0]
		for _, v := range violations {
			if v.Severity == severityFilter {
				filtered = append(filtered, v)
			}
		}
		violations = filtered
		cut := truncated[:0:0]
		for _, tr := range truncated {
			if tr.severity == severityFilter {
				cut = append(cut, tr)
			}
		}
		truncated = cut
	}
	sort.SliceStable(violations, func(i, j int) bool {
		return policyRank(violations[i]) < policyRank(violations[j])
	})

	// Build summary
	policySet := make(map[string]bool)
	summary := PolicySummary{
		Total:      len(violations),
		BySeverity: make(map[string]int),
		ByEngine:   make(map[string]int),
		ByAction:   make(map[string]int),
	}
	count := func(engine, policy, severity, action string, n int) {
		if severity == "" {
			severity = "none"
		}
		summary.BySeverity[severity] += n
		summary.ByEngine[engine] += n
		summary.ByAction[action] += n
		policySet[engine+"/"+policy] = true
	}
	for _, v := range violations {
		count(v.Engine, v.Policy, v.Severity, v.Action, 1)
	}
	// The violations an engine counts and doesn't list are the policy's,
	// in namespaces it doesn't name, so they count only across them all.
	if len(asked) == 0 {
		for _, tr := range truncated {
			summary.Total += tr.Total - tr.Listed
			count(tr.Engine, tr.Policy, tr.severity, tr.action, tr.Total-tr.Listed)
		}
	}
	summary.PolicyCount = len(policySet)
	resp.Truncated = truncated

	resp.Violations = violations
	resp.Summary = summary
	writeJSON(w, http.StatusOK, resp)
}

func policySeverityRank(s string) int {
	switch s {
	case "critical":
		return 0
	case "high":
		return 1
	case "medium":
		return 2
	case "low":
		return 3
	case "info":
		return 4
	default:
		return 5
	}
}

// policyRank orders violations, most urgent first: by severity, and one
// without a severity by what its policy does, a blocking one with the high
// ones, a warning with the medium ones and the rest with the low ones,
// after those that have that severity.
func policyRank(v PolicyViolation) int {
	if v.Severity != "" {
		return policySeverityRank(v.Severity) * 2
	}
	switch v.Action {
	case "deny":
		return policySeverityRank("high")*2 + 1
	case "warn":
		return policySeverityRank("medium")*2 + 1
	default:
		return policySeverityRank("low")*2 + 1
	}
}

// gatekeeperConstraintTemplateGVR is the GVR for ConstraintTemplates.
var gatekeeperConstraintTemplateGVR = schema.GroupVersionResource{
	Group:    "templates.gatekeeper.sh",
	Version:  "v1",
	Resource: "constrainttemplates",
}

// scanGatekeeperViolations reads the violations Gatekeeper's audit wrote to
// the status of every constraint.
func (h *PolicyHandler) scanGatekeeperViolations(ctx context.Context) policyScan {
	dc := requestDynamic(ctx, h.dynamicClient)
	if dc == nil {
		return policyScan{state: scannerNotInstalled}
	}
	if served, known := resourceServed(ctx, gatekeeperConstraintTemplateGVR); known && !served {
		return policyScan{state: scannerNotInstalled}
	}

	// list ConstraintTemplates to discover constraint CRD kinds
	templates, err := dc.Resource(gatekeeperConstraintTemplateGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		h.logger.Debug().Err(err).Msg("gatekeeper constraint templates not available")
		return policyScan{state: scannerState(err)}
	}

	scan := policyScan{state: scannerOK}
	for _, tmpl := range templates.Items {
		// Each ConstraintTemplate creates a CRD in the constraints.gatekeeper.sh group.
		// The resource name is the lowercase of the template name.
		templateName := tmpl.GetName()
		constraintGVR := schema.GroupVersionResource{
			Group:    "constraints.gatekeeper.sh",
			Version:  "v1beta1",
			Resource: strings.ToLower(templateName),
		}

		constraints, err := dc.Resource(constraintGVR).List(ctx, metav1.ListOptions{})
		switch {
		case err == nil:
		case apierrors.IsNotFound(err):
			// Gatekeeper makes the kind once the template compiles: until
			// then there are no constraints of it.
			continue
		case accessDenied(err):
			scan.skipped = append(scan.skipped, templateName)
			continue
		default:
			h.logger.Debug().Err(err).Str("template", templateName).Msg("failed to list gatekeeper constraints")
			scan.unavailable = append(scan.unavailable, templateName)
			continue
		}

		for _, constraint := range constraints.Items {
			vs := h.extractGatekeeperViolations(constraint)
			scan.violations = append(scan.violations, vs...)
			if total := gatekeeperTotalViolations(constraint); total > len(vs) {
				scan.truncated = append(scan.truncated, PolicyTruncated{
					Engine: "gatekeeper", Policy: constraint.GetName(), Listed: len(vs), Total: total,
					severity: gatekeeperSeverity(constraint), action: gatekeeperAction(constraint),
				})
			}
		}
	}
	if unread := len(scan.skipped) + len(scan.unavailable); unread > 0 && unread == len(templates.Items) {
		// Nothing of Gatekeeper's was read.
		if len(scan.unavailable) > 0 {
			return policyScan{state: scannerUnavailable}
		}
		return policyScan{state: scannerForbidden}
	}
	return scan
}

// extractGatekeeperViolations reads the .status.violations array from a
// Gatekeeper constraint resource.
func (h *PolicyHandler) extractGatekeeperViolations(constraint unstructured.Unstructured) []PolicyViolation {
	constraintName := constraint.GetName()

	action := gatekeeperAction(constraint)

	// Extract violations from status
	status, ok := constraint.Object["status"].(map[string]interface{})
	if !ok {
		return nil
	}

	rawViolations, ok := status["violations"].([]interface{})
	if !ok {
		return nil
	}

	violations := make([]PolicyViolation, 0, len(rawViolations))
	for _, rv := range rawViolations {
		vm, ok := rv.(map[string]interface{})
		if !ok {
			continue
		}

		v := PolicyViolation{
			Engine:   "gatekeeper",
			Policy:   constraintName,
			Severity: gatekeeperSeverity(constraint),
			Action:   action,
		}

		if msg, ok := vm["message"].(string); ok {
			v.Message = msg
		}
		if kind, ok := vm["kind"].(string); ok {
			v.ResourceKind = kind
		}
		if name, ok := vm["name"].(string); ok {
			v.ResourceName = name
		}
		if ns, ok := vm["namespace"].(string); ok {
			v.ResourceNamespace = ns
		}

		violations = append(violations, v)
	}

	return violations
}

// gatekeeperTotalViolations is how many violations Gatekeeper's audit
// counted for a constraint (status.totalViolations), listed or not, or 0
// when it doesn't say.
func gatekeeperTotalViolations(constraint unstructured.Unstructured) int {
	total, _, _ := unstructured.NestedFieldNoCopy(constraint.Object, "status", "totalViolations")
	switch n := total.(type) {
	case int64:
		return int(n)
	case int:
		return n
	case float64:
		return int(n)
	}
	return 0
}

// gatekeeperAction is a constraint's enforcementAction: "deny" (the
// default), "warn" or "dryrun". A "scoped" constraint gets the strictest of
// the actions it takes in admission (enforcement point
// validation.gatekeeper.sh, or "*").
func gatekeeperAction(constraint unstructured.Unstructured) string {
	spec, _ := constraint.Object["spec"].(map[string]interface{})
	action, _ := spec["enforcementAction"].(string)
	action = strings.ToLower(action)
	if action == "" {
		return "deny"
	}
	if action != "scoped" {
		return action
	}
	strictness := map[string]int{"dryrun": 1, "warn": 2, "deny": 3}
	best := ""
	scoped, _ := spec["scopedEnforcementActions"].([]interface{})
	for _, s := range scoped {
		m, _ := s.(map[string]interface{})
		a, _ := m["action"].(string)
		a = strings.ToLower(a)
		points, _ := m["enforcementPoints"].([]interface{})
		inAdmission := false
		for _, p := range points {
			pm, _ := p.(map[string]interface{})
			if name, _ := pm["name"].(string); name == "validation.gatekeeper.sh" || name == "*" {
				inAdmission = true
			}
		}
		if inAdmission && strictness[a] > strictness[best] {
			best = a
		}
	}
	if best == "" {
		return "dryrun" // not enforced in admission: only reported
	}
	return best
}

// policySeverity is a severity a policy engine reports, lower-cased, or ""
// for a missing or unknown one. KubeGlass doesn't make one up.
func policySeverity(s string) string {
	switch s = strings.ToLower(s); s {
	case "critical", "high", "medium", "low", "info":
		return s
	}
	return ""
}

// gatekeeperSeverity is the constraint's "severity" label, a convention some
// policy libraries follow; Gatekeeper itself has no severities.
func gatekeeperSeverity(constraint unstructured.Unstructured) string {
	return policySeverity(constraint.GetLabels()["severity"])
}

// kyvernoPolicyReportGVR is the GVR for namespaced Kyverno PolicyReports.
var kyvernoPolicyReportGVR = schema.GroupVersionResource{
	Group:    "wgpolicyk8s.io",
	Version:  "v1alpha2",
	Resource: "policyreports",
}

// kyvernoClusterPolicyReportGVR is the GVR for cluster-scoped Kyverno PolicyReports.
var kyvernoClusterPolicyReportGVR = schema.GroupVersionResource{
	Group:    "wgpolicyk8s.io",
	Version:  "v1alpha2",
	Resource: "clusterpolicyreports",
}

// scanKyvernoViolations reads the failed results of Kyverno's
// PolicyReports in the namespaces asked about (none for every namespace, or
// every one the user may list them in, or else fallback) and of its
// ClusterPolicyReports.
func (h *PolicyHandler) scanKyvernoViolations(ctx context.Context, asked []string, fallback string) policyScan {
	dc := requestDynamic(ctx, h.dynamicClient)
	if dc == nil {
		return policyScan{state: scannerNotInstalled}
	}
	if served, known := resourceServed(ctx, kyvernoPolicyReportGVR); known && !served {
		return policyScan{state: scannerNotInstalled}
	}

	var reports []unstructured.Unstructured
	scan := policyScan{state: scannerOK}

	// Scan namespaced PolicyReports
	listReports := func(ns string) error {
		list, err := dc.Resource(kyvernoPolicyReportGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
		if err != nil {
			return err
		}
		reports = append(reports, list.Items...)
		return nil
	}
	var err error
	clusterWide := len(asked) == 0
	if cs := requestClientset(ctx, nil); cs != nil {
		scan.skipped, clusterWide, err = eachReadableNamespace(ctx, cs, asked, fallback, listReports)
	} else if clusterWide {
		err = listReports(metav1.NamespaceAll)
	} else {
		for _, ns := range asked {
			if err = listReports(ns); err != nil {
				break
			}
		}
	}
	if err != nil {
		h.logger.Debug().Err(err).Msg("kyverno policy reports not available")
		if errors.Is(err, errNoReadableNamespace) {
			return policyScan{state: scannerForbidden}
		}
		return policyScan{state: scannerState(err)}
	}

	// Scan ClusterPolicyReports
	list, err := dc.Resource(kyvernoClusterPolicyReportGVR).List(ctx, metav1.ListOptions{})
	switch {
	case err == nil:
		reports = append(reports, list.Items...)
	case accessDenied(err):
		scan.skippedClusterReports = true
	case apierrors.IsNotFound(err):
	default:
		h.logger.Debug().Err(err).Msg("kyverno cluster policy reports not available")
		scan.clusterReportsUnavailable = true
	}

	// The policies say what a failure does; they're read only when needed,
	// across the cluster or in the namespaces of the failing reports.
	actions := kyvernoActions{}
	if slices.ContainsFunc(reports, hasKyvernoFailures) {
		namespaces := []string{metav1.NamespaceAll}
		if !clusterWide {
			namespaces = nil
			for _, report := range reports {
				if ns := report.GetNamespace(); ns != "" && hasKyvernoFailures(report) && !slices.Contains(namespaces, ns) {
					namespaces = append(namespaces, ns)
				}
			}
		}
		actions = h.kyvernoActions(ctx, namespaces)
	}
	for _, report := range reports {
		scan.violations = append(scan.violations, h.extractKyvernoViolations(report, actions)...)
	}
	return scan
}

// hasKyvernoFailures reports whether a PolicyReport has a failed or errored result.
func hasKyvernoFailures(report unstructured.Unstructured) bool {
	results, _ := report.Object["results"].([]interface{})
	for _, r := range results {
		rm, _ := r.(map[string]interface{})
		if res, _ := rm["result"].(string); res == "fail" || res == "error" {
			return true
		}
	}
	return false
}

// extractKyvernoViolations reads the .results array from a PolicyReport,
// filtering for fail/warn/error statuses.
func (h *PolicyHandler) extractKyvernoViolations(report unstructured.Unstructured, actions kyvernoActions) []PolicyViolation {
	results, ok := report.Object["results"].([]interface{})
	if !ok {
		return nil
	}

	// Kyverno 1.10 and later write a report per resource and name it in the
	// report's scope, not in each result's resources.
	scope, _ := report.Object["scope"].(map[string]interface{})
	scopeKind, _ := scope["kind"].(string)
	scopeName, _ := scope["name"].(string)
	scopeNamespace, _ := scope["namespace"].(string)
	if scopeNamespace == "" {
		scopeNamespace = report.GetNamespace()
	}

	var violations []PolicyViolation
	for _, rr := range results {
		rm, ok := rr.(map[string]interface{})
		if !ok {
			continue
		}

		// Only include failed results (violations)
		result, _ := rm["result"].(string)
		if result != "fail" && result != "warn" && result != "error" {
			continue
		}

		v := PolicyViolation{
			Engine: "kyverno",
		}

		if policy, ok := rm["policy"].(string); ok {
			v.Policy = policy
		}
		if rule, ok := rm["rule"].(string); ok {
			v.Rule = rule
		}
		if msg, ok := rm["message"].(string); ok {
			v.Message = msg
		}
		sev, _ := rm["severity"].(string)
		v.Severity = policySeverity(sev)
		if cat, ok := rm["category"].(string); ok {
			v.Category = cat
		}

		// Extract resource references
		if resources, ok := rm["resources"].([]interface{}); ok && len(resources) > 0 {
			if res, ok := resources[0].(map[string]interface{}); ok {
				if kind, ok := res["kind"].(string); ok {
					v.ResourceKind = kind
				}
				if name, ok := res["name"].(string); ok {
					v.ResourceName = name
				}
				if ns, ok := res["namespace"].(string); ok {
					v.ResourceNamespace = ns
				}
			}
		} else if scopeKind != "" || scopeName != "" {
			v.ResourceKind = scopeKind
			v.ResourceName = scopeName
			v.ResourceNamespace = scopeNamespace
		}

		// A warning only warns; for a failure (or an error applying the
		// rule) it depends on the policy: Enforce blocks, Audit reports.
		if result == "warn" {
			v.Action = "warn"
		} else {
			ns := v.ResourceNamespace
			if ns == "" {
				ns = report.GetNamespace()
			}
			v.Action = actions.action(v.Policy, v.Rule, ns)
		}

		violations = append(violations, v)
	}

	return violations
}

// Kyverno's policy kinds, read for what a failing rule does.
var (
	kyvernoClusterPolicyGVR = schema.GroupVersionResource{Group: "kyverno.io", Version: "v1", Resource: "clusterpolicies"}
	kyvernoPolicyGVR        = schema.GroupVersionResource{Group: "kyverno.io", Version: "v1", Resource: "policies"}
)

// kyvernoActions holds the specs of the Kyverno policies the user can read,
// by the name reports use: "name" for a ClusterPolicy, "namespace/name" for
// a Policy.
type kyvernoActions map[string]map[string]interface{}

// kyvernoActions reads the ClusterPolicies, and the Policies in namespaces
// ("" for all). Ones the user may not read are left out.
func (h *PolicyHandler) kyvernoActions(ctx context.Context, namespaces []string) kyvernoActions {
	out := kyvernoActions{}
	dc := requestDynamic(ctx, h.dynamicClient)
	if list, err := dc.Resource(kyvernoClusterPolicyGVR).List(ctx, metav1.ListOptions{}); err == nil {
		for _, p := range list.Items {
			spec, _ := p.Object["spec"].(map[string]interface{})
			out[p.GetName()] = spec
		}
	}
	for _, namespace := range namespaces {
		if list, err := dc.Resource(kyvernoPolicyGVR).Namespace(namespace).List(ctx, metav1.ListOptions{}); err == nil {
			for _, p := range list.Items {
				spec, _ := p.Object["spec"].(map[string]interface{})
				out[p.GetNamespace()+"/"+p.GetName()] = spec
			}
		}
	}
	return out
}

// action is what Kyverno does when rule of policy fails for a resource in
// namespace: "deny" for Enforce, "audit" for Audit, "" when the policy
// couldn't be read. As in Kyverno, a rule's own failureAction (Kyverno 1.13
// and later) and failureActionOverrides replace the policy's
// validationFailureAction and validationFailureActionOverrides, and an
// override that lists the namespace replaces the action. Audit is the
// default.
func (k kyvernoActions) action(policy, rule, namespace string) string {
	spec, ok := k[policy]
	if !ok && !strings.Contains(policy, "/") {
		spec, ok = k[namespace+"/"+policy]
	}
	if !ok {
		return ""
	}
	var validate map[string]interface{}
	rules, _ := spec["rules"].([]interface{})
	for _, r := range rules {
		rm, _ := r.(map[string]interface{})
		name, _ := rm["name"].(string)
		// Rules Kyverno generates for Pod controllers report as autogen-<rule>.
		if name != "" && (rule == name || rule == "autogen-"+name || rule == "autogen-cronjob-"+name) {
			validate, _ = rm["validate"].(map[string]interface{})
			break
		}
	}
	chosen, _ := validate["failureAction"].(string)
	if chosen == "" {
		chosen, _ = spec["validationFailureAction"].(string)
	}
	overrides, _ := validate["failureActionOverrides"].([]interface{})
	if len(overrides) == 0 {
		overrides, _ = spec["validationFailureActionOverrides"].([]interface{})
	}
	if o := kyvernoOverride(overrides, namespace); o != "" {
		chosen = o
	}
	if strings.EqualFold(chosen, "enforce") {
		return "deny"
	}
	return "audit"
}

// kyvernoOverride is the action of the first failure action override that
// lists namespace (wildcards allowed), or "". Overrides that only have a
// namespace selector aren't evaluated.
func kyvernoOverride(overrides []interface{}, namespace string) string {
	if namespace == "" {
		return ""
	}
	for _, o := range overrides {
		om, _ := o.(map[string]interface{})
		names, _ := om["namespaces"].([]interface{})
		for _, n := range names {
			pattern, _ := n.(string)
			if matched, err := path.Match(pattern, namespace); err == nil && matched {
				action, _ := om["action"].(string)
				return action
			}
		}
	}
	return ""
}
