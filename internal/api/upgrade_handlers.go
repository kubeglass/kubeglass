// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Provides a single endpoint that assembles a complete upgrade readiness
// report for moving the control plane to the next minor version.
//
// The endpoint is read-only and non-destructive. It needs get/list on
// nodes and discovery; with get on the API server's /metrics it can tell
// which deprecated APIs are still requested, and with list on
// CustomResourceDefinitions it reports deprecated custom resource versions.

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"regexp"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/version"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/scheme"
)

// UpgradeHandler serves the cluster upgrade readiness endpoint.
type UpgradeHandler struct {
	clientset kubernetes.Interface
	logger    zerolog.Logger
}

// NewUpgradeHandler builds an UpgradeHandler.
func NewUpgradeHandler(clientset kubernetes.Interface) *UpgradeHandler {
	return &UpgradeHandler{
		clientset: clientset,
		logger:    log.With().Str("component", "api-upgrade").Logger(),
	}
}

// RegisterRoutes mounts upgrade readiness routes onto the given router.
func (h *UpgradeHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/upgrade/readiness", h.handleUpgradeReadiness)
}

// UpgradeReadinessReport is the JSON response for the readiness endpoint.
type UpgradeReadinessReport struct {
	// ControlPlaneVersion is the API server's Kubernetes version.
	ControlPlaneVersion string `json:"controlPlaneVersion"`

	// TargetVersion is the next minor version, the one the report checks
	// an upgrade to.
	TargetVersion string `json:"targetVersion"`

	// LatestStable is the newest Kubernetes minor release this build of
	// KubeGlass knows (see latestKnownMinor).
	LatestStable string `json:"latestStable"`

	// UpgradeAvailable is true when a newer minor version exists.
	UpgradeAvailable bool `json:"upgradeAvailable"`

	// Nodes lists version and skew info per node.
	Nodes []NodeVersionInfo `json:"nodes"`

	// DeprecatedAPIs lists the deprecated API versions the cluster serves.
	DeprecatedAPIs []DeprecatedAPIInfo `json:"deprecatedApis"`

	// UsageKnown is true when the API server's metrics could be read, so
	// each built-in entry in DeprecatedAPIs says whether it was requested.
	UsageKnown bool `json:"usageKnown"`

	// Checks is an ordered list of readiness checklist items.
	Checks []ReadinessCheck `json:"checks"`
}

// NodeVersionInfo is version info for a single node.
type NodeVersionInfo struct {
	Name           string `json:"name"`
	KubeletVersion string `json:"kubeletVersion"`
	OSImage        string `json:"osImage"`
	Arch           string `json:"arch"`
	ContainerRT    string `json:"containerRuntime"`
	// Skew is how many minor versions the kubelet is behind the control
	// plane; negative when it is ahead, which is never supported.
	Skew   int  `json:"skew"`
	SkewOK bool `json:"skewOK"`
	// SkewOKAfterUpgrade says whether the skew is still supported once the
	// control plane runs the target version.
	SkewOKAfterUpgrade bool `json:"skewOKAfterUpgrade"`
}

// DeprecatedAPIInfo describes a deprecated API version the cluster serves.
type DeprecatedAPIInfo struct {
	Group    string `json:"group"`
	Version  string `json:"version"`
	Resource string `json:"resource"`
	Kind     string `json:"kind"`
	// PreferredVersion is the version to move to: the replacement's, or
	// the group's preferred version.
	PreferredVersion string `json:"preferredVersion"`
	// Replacement is the group/version and kind to move to, when
	// Kubernetes names one.
	Replacement  string `json:"replacement,omitempty"`
	DeprecatedIn string `json:"deprecatedIn,omitempty"`
	// RemovedIn is the release that stops serving it. Empty for custom
	// resources, whose operator decides, and for versions deprecated with
	// no removal planned.
	RemovedIn string `json:"removedIn,omitempty"`
	// RemovedByTarget is true when the target version no longer serves it.
	RemovedByTarget bool `json:"removedByTarget"`
	// Requested says whether the API server has served a request for it
	// since it started. Omitted when that isn't known.
	Requested *bool `json:"requested,omitempty"`
	// Custom marks a custom resource version its CRD marks deprecated, and
	// Warning is the CRD's deprecation warning.
	Custom  bool   `json:"custom,omitempty"`
	Warning string `json:"warning,omitempty"`
}

// ReadinessCheck is a single checklist item in the readiness report.
type ReadinessCheck struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Status string `json:"status"` // "pass", "warn", "fail", "info"
	Detail string `json:"detail"`
	// DetailParts is Detail sentence by sentence as codes and their values,
	// for the UI to say in its own language. Detail stays English for other
	// clients; a check whose detail never changes has no parts.
	DetailParts []Phrase `json:"detailParts,omitempty"`
}

// Phrase is a sentence as a code the UI has words for, and the values that
// go into them. A list of names is "names" (the first five, comma-separated)
// and "more" (how many it leaves out).
type Phrase struct {
	Code   string            `json:"code"`
	Params map[string]string `json:"params,omitempty"`
}

// say adds a sentence to the check's detail, in English and as a phrase.
func (c *ReadinessCheck) say(english, code string, params map[string]string) {
	if c.Detail != "" {
		c.Detail += " "
	}
	c.Detail += english
	c.DetailParts = append(c.DetailParts, Phrase{Code: code, Params: params})
}

// withNames adds a list of names to a phrase's values.
func withNames(params map[string]string, names []string) map[string]string {
	shown, more := names, 0
	if len(names) > 5 {
		shown, more = names[:5], len(names)-5
	}
	params["names"] = strings.Join(shown, ", ")
	params["more"] = strconv.Itoa(more)
	return params
}

func (h *UpgradeHandler) handleUpgradeReadiness(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	client := requestClientset(ctx, h.clientset)

	// 1. Fetch control-plane version.
	sv, err := client.Discovery().ServerVersion()
	if err != nil {
		writeError(w, r, http.StatusBadGateway, "api_unreachable",
			"failed to query Kubernetes API server version")
		return
	}

	_, cpMinor := parseMajorMinor(sv.GitVersion)
	report := UpgradeReadinessReport{
		ControlPlaneVersion: sv.GitVersion,
		TargetVersion:       fmt.Sprintf("1.%d", cpMinor+1),
		LatestStable:        fmt.Sprintf("1.%d", latestKnownMinor()),
		UpgradeAvailable:    cpMinor > 0 && cpMinor < latestKnownMinor(),
		Nodes:               []NodeVersionInfo{},
	}

	// 2. Fetch node info.
	nodes, err := client.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		h.logger.Warn().Err(err).Msg("Failed to list nodes for upgrade readiness")
	} else {
		for _, n := range nodes.Items {
			info := n.Status.NodeInfo
			_, nMinor := parseMajorMinor(info.KubeletVersion)
			skew := cpMinor - nMinor
			report.Nodes = append(report.Nodes, NodeVersionInfo{
				Name:               n.Name,
				KubeletVersion:     info.KubeletVersion,
				OSImage:            info.OSImage,
				Arch:               info.Architecture,
				ContainerRT:        info.ContainerRuntimeVersion,
				Skew:               skew,
				SkewOK:             skew >= 0 && skew <= maxSupportedSkew,
				SkewOKAfterUpgrade: skew+1 >= 0 && skew+1 <= maxSupportedSkew,
			})
		}
		sort.Slice(report.Nodes, func(i, j int) bool {
			return report.Nodes[i].Name < report.Nodes[j].Name
		})
	}

	// 3. Deprecated API versions: built-in ones from discovery, whether
	// they are still requested from the API server's metrics, and custom
	// resource versions their CRDs mark deprecated.
	var kinds map[schema.GroupVersionResource]string
	report.DeprecatedAPIs, kinds = h.scanDeprecatedAPIs(client, cpMinor)
	if requested, ok := requestedDeprecatedAPIs(ctx, client); ok {
		report.UsageKnown = true
		for i := range report.DeprecatedAPIs {
			d := &report.DeprecatedAPIs[i]
			gvr := schema.GroupVersionResource{Group: d.Group, Version: d.Version, Resource: d.Resource}
			_, used := requested[gvr]
			d.Requested = &used
			delete(requested, gvr)
		}
		// What the API server reports and the lifecycle table doesn't
		// know, such as a GA version deprecated with no removal planned.
		for gvr, removed := range requested {
			used := true
			_, removedMinor := parseMajorMinor(removed)
			report.DeprecatedAPIs = append(report.DeprecatedAPIs, DeprecatedAPIInfo{
				Group: gvr.Group, Version: gvr.Version, Resource: gvr.Resource, Kind: kinds[gvr],
				RemovedIn:       removed,
				RemovedByTarget: removedMinor > 0 && removedMinor <= cpMinor+1,
				Requested:       &used,
			})
		}
		sortDeprecated(report.DeprecatedAPIs)
	}
	report.DeprecatedAPIs = append(report.DeprecatedAPIs, deprecatedCustomVersions(ctx, client)...)

	// 4. Build checklist.
	report.Checks = buildUpgradeChecks(report, cpMinor)

	writeJSON(w, http.StatusOK, Response{Data: report})
}

// apiLifecycle is when Kubernetes deprecates and removes a built-in API
// version of a kind.
type apiLifecycle struct {
	deprecated, removed int // minor versions of 1.x
	replacement         schema.GroupVersionKind
}

// apiLifecycles reads the prerelease lifecycle that k8s.io/api generates
// for every alpha and beta kind (APILifecycleDeprecated, ...Removed,
// ...Replacement), so the table is as current as the module KubeGlass is
// built with and needs no list of its own.
var apiLifecycles = sync.OnceValue(func() map[schema.GroupVersionKind]apiLifecycle {
	out := map[schema.GroupVersionKind]apiLifecycle{}
	for gvk, t := range scheme.Scheme.AllKnownTypes() {
		obj := reflect.New(t).Interface()
		rem, ok := obj.(interface{ APILifecycleRemoved() (int, int) })
		if !ok {
			continue
		}
		major, minor := rem.APILifecycleRemoved()
		if major != 1 {
			continue
		}
		lc := apiLifecycle{removed: minor}
		if dep, ok := obj.(interface{ APILifecycleDeprecated() (int, int) }); ok {
			_, lc.deprecated = dep.APILifecycleDeprecated()
		}
		if rep, ok := obj.(interface {
			APILifecycleReplacement() schema.GroupVersionKind
		}); ok {
			lc.replacement = rep.APILifecycleReplacement()
		}
		out[gvk] = lc
	}
	// Without a named replacement, the newest version of the same kind
	// that has no removal date replaces it.
	for gvk, lc := range out {
		if !lc.replacement.Empty() {
			continue
		}
		for other := range scheme.Scheme.AllKnownTypes() {
			if other.GroupKind() != gvk.GroupKind() {
				continue
			}
			if _, deprecated := out[other]; deprecated {
				continue
			}
			if lc.replacement.Empty() || version.CompareKubeAwareVersionStrings(other.Version, lc.replacement.Version) > 0 {
				lc.replacement = other
			}
		}
		out[gvk] = lc
	}
	return out
})

// scanDeprecatedAPIs lists the built-in API versions the cluster serves
// that are deprecated by cpMinor or removed by the next minor. It also returns every served resource's kind, by group, version and
// resource.
func (h *UpgradeHandler) scanDeprecatedAPIs(client kubernetes.Interface, cpMinor int) ([]DeprecatedAPIInfo, map[schema.GroupVersionResource]string) {
	groups, resourceLists, err := client.Discovery().ServerGroupsAndResources()
	if err != nil && !discovery.IsGroupDiscoveryFailedError(err) {
		// Some groups may be unreachable; anything else means no results.
		h.logger.Warn().Err(err).Msg("Failed to discover API groups for deprecation scan")
		return []DeprecatedAPIInfo{}, nil
	}

	preferredVersions := make(map[string]string)
	for _, g := range groups {
		if g.PreferredVersion.Version != "" {
			preferredVersions[g.Name] = g.PreferredVersion.Version
		}
	}

	lifecycles := apiLifecycles()
	deprecated := []DeprecatedAPIInfo{}
	kinds := map[schema.GroupVersionResource]string{}
	for _, rl := range resourceLists {
		gv, err := schema.ParseGroupVersion(rl.GroupVersion)
		if err != nil {
			continue
		}
		for _, r := range rl.APIResources {
			// Skip sub-resources (e.g. pods/status).
			if strings.Contains(r.Name, "/") {
				continue
			}
			kinds[gv.WithResource(r.Name)] = r.Kind
			lc, ok := lifecycles[gv.WithKind(r.Kind)]
			if !ok || (lc.deprecated > cpMinor && lc.removed > cpMinor+1) {
				continue
			}
			info := DeprecatedAPIInfo{
				Group:            gv.Group,
				Version:          gv.Version,
				Resource:         r.Name,
				Kind:             r.Kind,
				PreferredVersion: preferredVersions[gv.Group],
				RemovedIn:        fmt.Sprintf("1.%d", lc.removed),
				RemovedByTarget:  lc.removed <= cpMinor+1,
			}
			if lc.deprecated > 0 {
				info.DeprecatedIn = fmt.Sprintf("1.%d", lc.deprecated)
			}
			if !lc.replacement.Empty() {
				info.Replacement = lc.replacement.GroupVersion().String() + " " + lc.replacement.Kind
				info.PreferredVersion = lc.replacement.Version
			}
			if info.PreferredVersion == "" {
				info.PreferredVersion = "v1"
			}
			deprecated = append(deprecated, info)
		}
	}

	sortDeprecated(deprecated)
	return deprecated, kinds
}

func sortDeprecated(list []DeprecatedAPIInfo) {
	sort.Slice(list, func(i, j int) bool {
		a, b := list[i], list[j]
		return a.Group+"/"+a.Resource+"/"+a.Version < b.Group+"/"+b.Resource+"/"+b.Version
	})
}

// requestedDeprecatedLine matches the API server's
// apiserver_requested_deprecated_apis gauge, which is 1 for every
// deprecated API requested since the server started.
var requestedDeprecatedLine = regexp.MustCompile(`^apiserver_requested_deprecated_apis\{([^}]*)\}\s+([0-9.e+]+)`)

var metricLabel = regexp.MustCompile(`(\w+)="([^"]*)"`)

// requestedDeprecatedAPIs reads which deprecated APIs the API server has
// served since it started, from its metrics, with the release that removes
// each ("" when none is planned). It returns false when the identity may
// not read /metrics. With several API servers, it is the one that answered.
func requestedDeprecatedAPIs(ctx context.Context, client kubernetes.Interface) (map[schema.GroupVersionResource]string, bool) {
	rc := client.Discovery().RESTClient()
	if rc == nil || reflect.ValueOf(rc).IsNil() {
		return nil, false
	}
	body, err := rc.Get().AbsPath("/metrics").DoRaw(ctx)
	if err != nil {
		return nil, false
	}
	out := map[schema.GroupVersionResource]string{}
	for line := range strings.Lines(string(body)) {
		m := requestedDeprecatedLine.FindStringSubmatch(line)
		if len(m) < 3 || m[2] == "0" {
			continue
		}
		labels := map[string]string{}
		for _, l := range metricLabel.FindAllStringSubmatch(m[1], -1) {
			labels[l[1]] = l[2]
		}
		if labels["subresource"] != "" {
			continue
		}
		out[schema.GroupVersionResource{Group: labels["group"], Version: labels["version"], Resource: labels["resource"]}] = labels["removed_release"]
	}
	return out, true
}

// crdList is the part of a CustomResourceDefinition list the report reads.
type crdList struct {
	Items []struct {
		Spec struct {
			Group string `json:"group"`
			Names struct {
				Plural string `json:"plural"`
				Kind   string `json:"kind"`
			} `json:"names"`
			Versions []struct {
				Name               string `json:"name"`
				Served             bool   `json:"served"`
				Storage            bool   `json:"storage"`
				Deprecated         bool   `json:"deprecated"`
				DeprecationWarning string `json:"deprecationWarning"`
			} `json:"versions"`
		} `json:"spec"`
	} `json:"items"`
}

// deprecatedCustomVersions lists the custom resource versions their CRDs
// serve but mark deprecated. Nothing when the identity may not list CRDs.
func deprecatedCustomVersions(ctx context.Context, client kubernetes.Interface) []DeprecatedAPIInfo {
	rc := client.Discovery().RESTClient()
	if rc == nil || reflect.ValueOf(rc).IsNil() {
		return nil
	}
	body, err := rc.Get().AbsPath("/apis/apiextensions.k8s.io/v1/customresourcedefinitions").DoRaw(ctx)
	if err != nil {
		return nil
	}
	var list crdList
	if json.Unmarshal(body, &list) != nil {
		return nil
	}
	var out []DeprecatedAPIInfo
	for _, crd := range list.Items {
		storage := ""
		for _, v := range crd.Spec.Versions {
			if v.Storage {
				storage = v.Name
			}
		}
		for _, v := range crd.Spec.Versions {
			if !v.Served || !v.Deprecated {
				continue
			}
			out = append(out, DeprecatedAPIInfo{
				Group:            crd.Spec.Group,
				Version:          v.Name,
				Resource:         crd.Spec.Names.Plural,
				Kind:             crd.Spec.Names.Kind,
				PreferredVersion: storage,
				Custom:           true,
				Warning:          v.DeprecationWarning,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Group+"/"+out[i].Resource+"/"+out[i].Version < out[j].Group+"/"+out[j].Resource+"/"+out[j].Version
	})
	return out
}

// fallbackKnownMinor is latestKnownMinor when the build carries no module
// information.
const fallbackKnownMinor = 37

// latestKnownMinor is the newest Kubernetes minor release this build knows:
// the release its k8s.io/api module comes from (v0.37.x is 1.37). Releases
// after it are unknown until KubeGlass is built with a newer module.
var latestKnownMinor = sync.OnceValue(func() int {
	if bi, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range bi.Deps {
			if dep.Path != "k8s.io/api" {
				continue
			}
			if dep.Replace != nil {
				dep = dep.Replace
			}
			if _, minor := parseMajorMinor(dep.Version); minor > 0 {
				return minor
			}
		}
	}
	return fallbackKnownMinor
})

// maxSupportedSkew is how many minor versions a kubelet may be behind the
// API server (n-3 since 1.28). It may never be ahead.
const maxSupportedSkew = 3

func buildUpgradeChecks(report UpgradeReadinessReport, cpMinor int) []ReadinessCheck {
	var checks []ReadinessCheck
	latest := latestKnownMinor()

	// 1. Control plane version
	cp := ReadinessCheck{ID: "cp-version", Title: "Control plane version"}
	newest := fmt.Sprintf("1.%d", latest)
	version := map[string]string{"version": report.ControlPlaneVersion, "latest": newest}
	switch {
	case cpMinor > latest:
		cp.Status = "pass"
		cp.say(fmt.Sprintf("Running %s, newer than %s, the newest release this KubeGlass build knows. Its deprecation data stops at %s.", report.ControlPlaneVersion, newest, newest), "cp-newer", version)
	case cpMinor == latest:
		cp.Status = "pass"
		cp.say(fmt.Sprintf("Running %s, the newest stable release this KubeGlass build knows.", report.ControlPlaneVersion), "cp-latest", version)
	case cpMinor >= latest-2:
		cp.Status = "warn"
		cp.say(fmt.Sprintf("Running %s. Stable %s is out; consider upgrading.", report.ControlPlaneVersion, newest), "cp-behind", version)
	default:
		// Being behind is the reason to upgrade, not something that stops
		// it: a warning, which the verdict doesn't count as a blocker.
		cp.Status = "warn"
		cp.say(fmt.Sprintf("Running %s, more than 2 minor versions behind %s.", report.ControlPlaneVersion, newest), "cp-far-behind", version)
	}
	checks = append(checks, cp)

	// 2. Node version skew, now and once the control plane runs the target.
	var skewNow, skewAfter []string
	for _, n := range report.Nodes {
		if !n.SkewOK {
			skewNow = append(skewNow, n.Name)
		} else if !n.SkewOKAfterUpgrade {
			skewAfter = append(skewAfter, n.Name)
		}
	}
	skew := ReadinessCheck{ID: "node-skew", Title: "Node version skew"}
	total, maxSkew := strconv.Itoa(len(report.Nodes)), strconv.Itoa(maxSupportedSkew)
	switch {
	case len(report.Nodes) == 0:
		skew.Status = "info"
		skew.say("No nodes found, or no permission to list them.", "skew-no-nodes", nil)
	case len(skewNow) > 0:
		skew.Status = "fail"
		skew.say(fmt.Sprintf("%d of %d nodes run a kubelet newer than the control plane or more than %d minor versions behind it: %s.", len(skewNow), len(report.Nodes), maxSupportedSkew, nameList(skewNow)),
			"skew-now", withNames(map[string]string{"count": strconv.Itoa(len(skewNow)), "total": total, "max": maxSkew}, skewNow))
	case len(skewAfter) > 0:
		skew.Status = "fail"
		skew.say(fmt.Sprintf("%d of %d nodes would be more than %d minor versions behind %s. Upgrade their kubelets before the control plane: %s.", len(skewAfter), len(report.Nodes), maxSupportedSkew, report.TargetVersion, nameList(skewAfter)),
			"skew-after", withNames(map[string]string{"count": strconv.Itoa(len(skewAfter)), "total": total, "max": maxSkew, "target": report.TargetVersion}, skewAfter))
	default:
		skew.Status = "pass"
		skew.say(fmt.Sprintf("All %d nodes stay within the supported %d-minor-version skew after the upgrade to %s.", len(report.Nodes), maxSupportedSkew, report.TargetVersion),
			"skew-ok", map[string]string{"count": total, "max": maxSkew, "target": report.TargetVersion})
	}

	// 3. Deprecated built-in APIs
	checks = append(checks, skew, deprecatedAPICheck(report, cpMinor, latest))

	// 4. Deprecated custom resource versions
	custom := 0
	for _, d := range report.DeprecatedAPIs {
		if d.Custom {
			custom++
		}
	}
	if custom > 0 {
		crds := ReadinessCheck{ID: "deprecated-crds", Title: "Deprecated custom resource versions", Status: "warn"}
		crds.say(fmt.Sprintf("%d custom resource version(s) are served but marked deprecated by their CRDs. Their operators decide when they go; move manifests to the preferred version.", custom),
			"crds-deprecated", map[string]string{"count": strconv.Itoa(custom)})
		checks = append(checks, crds)
	}

	// 5. etcd / PDB guidance (informational)
	checks = append(checks,
		ReadinessCheck{
			ID: "etcd-backup", Title: "etcd backup",
			Status: "info",
			Detail: "Ensure a recent etcd snapshot exists before starting the upgrade.",
		},
		ReadinessCheck{
			ID: "pdb-review", Title: "PodDisruptionBudget review",
			Status: "info",
			Detail: "Review PDBs to ensure workloads can tolerate rolling node upgrades.",
		},
	)

	return checks
}

// deprecatedAPICheck says whether built-in API versions the target stops
// serving are still in use.
func deprecatedAPICheck(report UpgradeReadinessReport, cpMinor, latest int) ReadinessCheck {
	check := ReadinessCheck{ID: "deprecated-apis", Title: "Deprecated API versions"}
	var removed, removedInUse, inUse, kept []string
	for _, d := range report.DeprecatedAPIs {
		if d.Custom {
			continue
		}
		name := d.Resource + "." + d.Version + groupSuffix(d.Group)
		requested := d.Requested != nil && *d.Requested
		if d.RemovedIn == "" {
			if requested {
				kept = append(kept, name)
			}
			continue
		}
		if d.RemovedByTarget {
			removed = append(removed, name)
			if requested {
				removedInUse = append(removedInUse, name)
			}
		} else if requested {
			inUse = append(inUse, name)
		}
	}
	target := func() map[string]string { return map[string]string{"target": report.TargetVersion} }
	switch {
	case len(removedInUse) > 0:
		check.Status = "fail"
		check.say(fmt.Sprintf("%s stops serving %s, and the API server has had requests for them since it started. Move those manifests and clients to the replacement versions first.", report.TargetVersion, nameList(removedInUse)),
			"apis-removed-in-use", withNames(target(), removedInUse))
	case len(removed) > 0 && !report.UsageKnown:
		check.Status = "warn"
		check.say(fmt.Sprintf("%s stops serving %s. KubeGlass can't read the API server's metrics to see whether anything still uses them; an admin can check with kubectl get --raw /metrics | grep apiserver_requested_deprecated_apis.", report.TargetVersion, nameList(removed)),
			"apis-removed-usage-unknown", withNames(target(), removed))
	case len(inUse) > 0:
		check.Status = "warn"
		check.say(fmt.Sprintf("Deprecated versions still in use, removed in a later release: %s. Move to the replacements before then.", nameList(inUse)),
			"apis-in-use", withNames(map[string]string{}, inUse))
	case len(removed) > 0:
		check.Status = "pass"
		check.say(fmt.Sprintf("%s stops serving %s, but nothing has requested them since the API server started.", report.TargetVersion, nameList(removed)),
			"apis-removed-unused", withNames(target(), removed))
	default:
		check.Status = "pass"
		check.say(fmt.Sprintf("Nothing this cluster serves is removed in %s.", report.TargetVersion), "apis-none", target())
	}
	if len(kept) > 0 {
		check.say(fmt.Sprintf("Still requested though deprecated, with no removal planned: %s.", nameList(kept)), "apis-kept", withNames(map[string]string{}, kept))
	}
	if cpMinor+1 > latest {
		check.say(fmt.Sprintf("This KubeGlass build knows API lifecycles up to 1.%d, so removals in %s may be missing.", latest, report.TargetVersion),
			"apis-lifecycles-unknown", map[string]string{"latest": fmt.Sprintf("1.%d", latest), "target": report.TargetVersion})
	}
	return check
}

func groupSuffix(group string) string {
	if group == "" {
		return ""
	}
	return "." + group
}

// nameList joins names for a check's detail, naming at most five.
func nameList(names []string) string {
	if len(names) <= 5 {
		return strings.Join(names, ", ")
	}
	return strings.Join(names[:5], ", ") + fmt.Sprintf(" and %d more", len(names)-5)
}

var semverRegex = regexp.MustCompile(`v?(\d+)\.(\d+)`)

func parseMajorMinor(version string) (major, minor int) {
	m := semverRegex.FindStringSubmatch(version)
	if len(m) < 3 {
		return 0, 0
	}
	major, _ = strconv.Atoi(m[1])
	minor, _ = strconv.Atoi(m[2])
	return major, minor
}
