// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Scans Trivy Operator VulnerabilityReport CRDs to provide a centralized
// view of container image CVEs across the cluster.

import (
	"context"
	"fmt"
	"net/http"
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

// VulnInfo represents a single vulnerability finding from a scan report.
type VulnInfo struct {
	// VulnerabilityID is the CVE or advisory identifier (e.g. "CVE-2024-1234").
	VulnerabilityID string `json:"vulnerabilityID"`

	// Severity: "CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"
	Severity string `json:"severity"`

	// Title is a short description of the vulnerability.
	Title string `json:"title,omitempty"`

	// Description is a longer description.
	Description string `json:"description,omitempty"`

	// Resource is the affected package or library name.
	Resource string `json:"resource"`

	// InstalledVersion is the version currently in the image.
	InstalledVersion string `json:"installedVersion"`

	// FixedVersion is the version that fixes the CVE (empty if no fix).
	FixedVersion string `json:"fixedVersion,omitempty"`

	// Score is the CVSS score (0.0 - 10.0).
	Score float64 `json:"score,omitempty"`

	// PrimaryLink is the main advisory URL.
	PrimaryLink string `json:"primaryLink,omitempty"`

	// Image is the container image that contains this vulnerability.
	Image string `json:"image"`

	// Namespace of the workload being scanned.
	Namespace string `json:"namespace"`

	// WorkloadName is the owning workload (Deployment/DaemonSet/etc.).
	WorkloadName string `json:"workloadName,omitempty"`

	// WorkloadKind is the kind of the owning workload.
	WorkloadKind string `json:"workloadKind,omitempty"`

	// ReportName is the source VulnerabilityReport resource name.
	ReportName string `json:"reportName"`
}

// VulnSummary tallies statistics for the vulnerability dashboard.
type VulnSummary struct {
	Total        int            `json:"total"`
	BySeverity   map[string]int `json:"bySeverity"`
	Fixable      int            `json:"fixable"`
	UniqueImages int            `json:"uniqueImages"`
	UniqueCVEs   int            `json:"uniqueCVEs"`
	ReportCount  int            `json:"reportCount"`
}

// VulnResponse is the JSON envelope for GET /vulnerabilities.
type VulnResponse struct {
	Vulnerabilities []VulnInfo  `json:"vulnerabilities"`
	Summary         VulnSummary `json:"summary"`
	// Matched counts the findings that match the search (q), all those
	// the summary counts without one; Vulnerabilities holds the most
	// severe of them, at most vulnLimit.
	Matched int `json:"matched"`
	// Scanner says whether there are scan reports to read: "ok", or why
	// not ("notInstalled": no Trivy Operator, "forbidden": the user may not
	// list its reports, "unavailable": the API server failed). Without
	// reports no findings is no all-clear, so the page says which it is.
	Scanner string `json:"scanner"`
}

// VulnHandler serves image vulnerability data from Trivy reports.
type VulnHandler struct {
	dynamicClient dynamic.Interface
	logger        zerolog.Logger
}

// NewVulnHandler wires up vulnerability-scan endpoints.
func NewVulnHandler(dc dynamic.Interface) *VulnHandler {
	return &VulnHandler{
		dynamicClient: dc,
		logger:        log.With().Str("component", "api-vulns").Logger(),
	}
}

// RegisterRoutes mounts vulnerability routes on the API router.
func (h *VulnHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/vulnerabilities", h.handleListVulnerabilities)
}

// What VulnResponse.Scanner says.
const (
	scannerOK           = "ok"
	scannerNotInstalled = "notInstalled"
	scannerForbidden    = "forbidden"
	scannerUnavailable  = "unavailable"
)

// scannerState says why the reports couldn't be listed.
func scannerState(err error) string {
	switch {
	case apierrors.IsNotFound(err):
		return scannerNotInstalled
	case apierrors.IsForbidden(err):
		return scannerForbidden
	default:
		return scannerUnavailable
	}
}

// trivyVulnReportGVR is the GVR for Trivy Operator VulnerabilityReports.
var trivyVulnReportGVR = schema.GroupVersionResource{
	Group:    "aquasecurity.github.io",
	Version:  "v1alpha1",
	Resource: "vulnerabilityreports",
}

// resourceServed reports whether the request's cluster serves gvr, such as
// the Trivy Operator's VulnerabilityReports, from its discovery, which every
// user may read: RBAC refuses a list before the API server looks for the
// type, so a list can't tell a user who may not read the reports that there
// are none. known is false when discovery couldn't say.
func resourceServed(ctx context.Context, gvr schema.GroupVersionResource) (served, known bool) {
	c := k8s.ClientsFrom(ctx)
	if c == nil || c.Clientset == nil {
		return false, false
	}
	list, err := c.Clientset.Discovery().ServerResourcesForGroupVersion(gvr.GroupVersion().String())
	if apierrors.IsNotFound(err) {
		return false, true
	}
	if err != nil || list == nil {
		return false, false
	}
	for _, r := range list.APIResources {
		if r.Name == gvr.Resource {
			return true, true
		}
	}
	return false, true
}

// vulnLimit is the most findings an answer lists, the most severe first.
const vulnLimit = 500

// handleListVulnerabilities scans Trivy VulnerabilityReport CRDs and returns
// a flattened list of all vulnerability findings.
//
// GET /api/v1/vulnerabilities?namespace=&severity=&fixable=&image=&q=
//
// The summary counts the findings the filters pick; q is the page's search
// box, whose words must each appear in a finding's CVE ID, title, package,
// version, image, namespace or workload. It looks through every finding,
// before the list is cut to vulnLimit.
func (h *VulnHandler) handleListVulnerabilities(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()

	dyn := requestDynamic(r.Context(), h.dynamicClient)
	if served, known := resourceServed(ctx, trivyVulnReportGVR); dyn == nil || (known && !served) {
		writeJSON(w, http.StatusOK, VulnResponse{
			Vulnerabilities: []VulnInfo{},
			Summary:         VulnSummary{BySeverity: map[string]int{}},
			Scanner:         scannerNotInstalled,
		})
		return
	}

	nsFilter := r.URL.Query().Get("namespace")
	sevFilter := strings.ToUpper(r.URL.Query().Get("severity"))
	fixableOnly := r.URL.Query().Get("fixable") == "true"
	imageFilter := r.URL.Query().Get("image")
	words := strings.Fields(strings.ToLower(r.URL.Query().Get("q")))

	// Scan VulnerabilityReports
	ns := nsFilter
	reports, err := dyn.Resource(trivyVulnReportGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		h.logger.Debug().Err(err).Msg("trivy vulnerability reports not available (this is normal if trivy-operator is not installed)")
		writeJSON(w, http.StatusOK, VulnResponse{
			Vulnerabilities: []VulnInfo{},
			Summary:         VulnSummary{BySeverity: map[string]int{}},
			Scanner:         scannerState(err),
		})
		return
	}

	var vulns []VulnInfo

	for _, report := range reports.Items {
		reportName := report.GetName()
		reportNS := report.GetNamespace()
		labels := report.GetLabels()

		// Extract workload info from labels
		workloadKind := labels["trivy-operator.resource.kind"]
		workloadName := labels["trivy-operator.resource.name"]

		// Extract image from report
		reportSpec, _ := report.Object["report"].(map[string]interface{})
		if reportSpec == nil {
			continue
		}

		// Get artifact reference (image)
		artifact, _ := reportSpec["artifact"].(map[string]interface{})
		image := ""
		if artifact != nil {
			repo, _ := artifact["repository"].(string)
			tag, _ := artifact["tag"].(string)
			if repo != "" {
				image = repo
				if tag != "" {
					image = fmt.Sprintf("%s:%s", repo, tag)
				}
			}
		}

		// Apply image filter early
		if imageFilter != "" && !strings.Contains(strings.ToLower(image), strings.ToLower(imageFilter)) {
			continue
		}

		// Extract vulnerabilities array
		rawVulns, ok := reportSpec["vulnerabilities"].([]interface{})
		if !ok {
			continue
		}

		for _, rv := range rawVulns {
			vm, ok := rv.(map[string]interface{})
			if !ok {
				continue
			}

			v := VulnInfo{
				Image:        image,
				Namespace:    reportNS,
				WorkloadName: workloadName,
				WorkloadKind: workloadKind,
				ReportName:   reportName,
			}

			if id, ok := vm["vulnerabilityID"].(string); ok {
				v.VulnerabilityID = id
			}
			if sev, ok := vm["severity"].(string); ok {
				v.Severity = strings.ToUpper(sev)
			}
			if title, ok := vm["title"].(string); ok {
				v.Title = title
			}
			if desc, ok := vm["description"].(string); ok {
				// Truncate long descriptions
				if len(desc) > 300 {
					desc = desc[:297] + "..."
				}
				v.Description = desc
			}
			if res, ok := vm["resource"].(string); ok {
				v.Resource = res
			}
			if iv, ok := vm["installedVersion"].(string); ok {
				v.InstalledVersion = iv
			}
			if fv, ok := vm["fixedVersion"].(string); ok {
				v.FixedVersion = fv
			}
			// A whole score (10.0) comes as an integer.
			if score, ok, _ := unstructured.NestedNumberAsFloat64(vm, "score"); ok {
				v.Score = score
			}
			if link, ok := vm["primaryLink"].(string); ok {
				v.PrimaryLink = link
			}

			// Apply filters
			if sevFilter != "" && v.Severity != sevFilter {
				continue
			}
			if fixableOnly && v.FixedVersion == "" {
				continue
			}

			vulns = append(vulns, v)
		}
	}

	// Sort: CRITICAL first, then HIGH, MEDIUM, LOW, UNKNOWN; then by score desc
	sort.Slice(vulns, func(i, j int) bool {
		ri, rj := vulnSeverityRank(vulns[i].Severity), vulnSeverityRank(vulns[j].Severity)
		if ri != rj {
			return ri < rj
		}
		return vulns[i].Score > vulns[j].Score
	})

	// Build the summary from the findings that passed the filters, before
	// the limit, so every count describes the same list.
	summary := VulnSummary{
		Total:       len(vulns),
		BySeverity:  make(map[string]int),
		ReportCount: len(reports.Items),
	}
	cves := make(map[string]bool)
	images := make(map[string]bool)
	for _, v := range vulns {
		summary.BySeverity[v.Severity]++
		if v.FixedVersion != "" {
			summary.Fixable++
		}
		if v.VulnerabilityID != "" {
			cves[v.VulnerabilityID] = true
		}
		images[v.Image] = true
	}
	summary.UniqueCVEs = len(cves)
	summary.UniqueImages = len(images)

	// The search looks through every finding, then the list keeps the
	// most severe.
	if len(words) > 0 {
		found := vulns[:0]
		for _, v := range vulns {
			if vulnMatches(v, words) {
				found = append(found, v)
			}
		}
		vulns = found
	}
	matched := len(vulns)
	if len(vulns) > vulnLimit {
		vulns = vulns[:vulnLimit]
	}

	writeJSON(w, http.StatusOK, VulnResponse{
		Vulnerabilities: ensureSlice(vulns),
		Summary:         summary,
		Matched:         matched,
		Scanner:         scannerOK,
	})
}

// vulnMatches reports whether each of words, lower case, appears in the
// finding's CVE ID, title, package, version, image, namespace or workload:
// what the page's search box looks at.
func vulnMatches(v VulnInfo, words []string) bool {
	text := strings.ToLower(strings.Join([]string{
		v.VulnerabilityID, v.Title, v.Resource, v.InstalledVersion, v.Image, v.Namespace, v.WorkloadKind, v.WorkloadName,
	}, "\n"))
	for _, w := range words {
		if !strings.Contains(text, w) {
			return false
		}
	}
	return true
}

func vulnSeverityRank(s string) int {
	switch s {
	case "CRITICAL":
		return 0
	case "HIGH":
		return 1
	case "MEDIUM":
		return 2
	case "LOW":
		return 3
	default:
		return 4
	}
}
