// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// Compares each container's CPU and memory use (from metrics-server or
// Prometheus) with that container's requests and limits and suggests better
// values.

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/graph"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/util"
)

// RightsizingSeverity indicates the urgency of a recommendation.
type RightsizingSeverity string

// Rightsizing severities, most urgent first.
const (
	SeverityCritical RightsizingSeverity = "critical"
	SeverityWarning  RightsizingSeverity = "warning"
	SeverityInfo     RightsizingSeverity = "info"
)

// RightsizingRecommendation is a single right-sizing suggestion for a
// container of a workload: of the pods whose controller (Owner) is the
// same and whose container has the same settings, which one change to the
// workload resizes together. Use is the most any of them uses, and savings
// are for all of them.
type RightsizingRecommendation struct {
	Namespace string `json:"namespace"`
	// PodName is the first of the pods by name; a pod without a controller
	// is a workload of its own.
	PodName       string            `json:"podName"`
	ContainerName string            `json:"containerName"`
	Owner         *RightsizingOwner `json:"owner,omitempty"`
	Pods          int               `json:"pods"`
	// PodsWithUsage counts those of the pods whose usage is known, which
	// the suggestion is sized on: fewer than Pods while some have none yet,
	// such as a replica that just started.
	PodsWithUsage int                 `json:"podsWithUsage"`
	Severity      RightsizingSeverity `json:"severity"`
	Category      string              `json:"category"` // "over-provisioned", "under-provisioned", "no-requests", "no-limits"
	Message       string              `json:"message"`

	// The container's current settings.
	CPURequestMillis   int64 `json:"cpuRequestMillis"`
	CPULimitMillis     int64 `json:"cpuLimitMillis"`
	MemoryRequestBytes int64 `json:"memoryRequestBytes"`
	MemoryLimitBytes   int64 `json:"memoryLimitBytes"`

	// The container's usage (0 when unknown).
	CPUUsageCores    float64 `json:"cpuUsageCores"`
	MemoryUsageBytes float64 `json:"memoryUsageBytes"`

	// Suggested values (0 = no suggestion). They are requests, except for
	// "under-provisioned", where they are limits.
	SuggestedCPUMillis   int64 `json:"suggestedCpuMillis,omitempty"`
	SuggestedMemoryBytes int64 `json:"suggestedMemoryBytes,omitempty"`

	// Potential savings (negative = need more resources)
	CPUSavingsMillis   int64 `json:"cpuSavingsMillis,omitempty"`
	MemorySavingsBytes int64 `json:"memorySavingsBytes,omitempty"`

	// UsageHours is how many hours of history the usage is the 95th
	// percentile of; 0 means it is one reading of current usage.
	UsageHours float64 `json:"usageHours,omitempty"`
}

// RightsizingOwner is the workload a recommendation's pods belong to.
type RightsizingOwner struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Name       string `json:"name"`
}

// RightsizingResponse is the envelope for the right-sizing endpoint.
type RightsizingResponse struct {
	Recommendations []RightsizingRecommendation `json:"recommendations"`
	Summary         RightsizingSummary          `json:"summary"`
	// SkippedNamespaces are namespaces whose pods the user may not list.
	SkippedNamespaces []string `json:"skippedNamespaces,omitempty"`
	// NamespacesLeftOut counts the namespaces the user can see that weren't
	// read, past the first maxFallbackNamespaces.
	NamespacesLeftOut int `json:"namespacesLeftOut,omitempty"`
}

// RightsizingSummary summarizes the right-sizing analysis.
type RightsizingSummary struct {
	// TotalPods counts the pods that aren't finished.
	TotalPods int `json:"totalPods"`
	// PodsAnalyzed counts the pods with usage for at least one container.
	PodsAnalyzed       int   `json:"podsAnalyzed"`
	OverProvisioned    int   `json:"overProvisioned"`
	UnderProvisioned   int   `json:"underProvisioned"`
	NoRequests         int   `json:"noRequests"`
	NoLimits           int   `json:"noLimits"`
	TotalCPUSavings    int64 `json:"totalCpuSavingsMillis"`
	TotalMemorySavings int64 `json:"totalMemorySavingsBytes"`
	// HistoryHours is the most hours of usage history any suggestion is
	// based on; 0 when they all come from one reading.
	HistoryHours float64 `json:"historyHours,omitempty"`
	// MinCPUSavingsMillis and MinMemorySavingsBytes are the smallest
	// savings an over-provisioned container is listed for; SmallSavings
	// counts the containers left out because they would save less.
	MinCPUSavingsMillis   int64 `json:"minCpuSavingsMillis"`
	MinMemorySavingsBytes int64 `json:"minMemorySavingsBytes"`
	SmallSavings          int   `json:"smallSavings"`
}

const (
	mebibyte = 1 << 20
	gibibyte = 1 << 30

	// requestHeadroom is how far above use a suggested request goes.
	requestHeadroom = 1.3
	// limitHeadroom is how far above use a suggested limit goes.
	limitHeadroom = 1.5
	// Smallest suggestions. Below them the scheduler gains next to nothing
	// and a container that spikes briefly is throttled or OOM-killed.
	minSuggestedCPUMillis = 10
	minSuggestedMemBytes  = 64 * mebibyte
	// The smallest saving an over-provisioned container is listed for,
	// in CPU or in memory. Lowering a request by less frees too little to
	// schedule another pod with, and every change is a rollout, so smaller
	// savings would only bury the few worth making.
	minListedCPUSavingsMillis = 100
	minListedMemSavingsBytes  = 128 * mebibyte
)

// HandleRightsizing returns resource right-sizing recommendations.
//
// GET /api/v1/rightsizing?namespace=&namespaces=a,b&threshold=50
//
// namespace picks one namespace and namespaces (comma-separated) several,
// for users who may only read some. With neither, the analysis covers the
// whole cluster, or, when the user may not list pods cluster-wide, the
// first maxFallbackNamespaces namespaces they can see, saying how many
// more there are, as Images does.
func (h *Handler) HandleRightsizing(w http.ResponseWriter, r *http.Request) {
	threshold := 50.0 // % - if usage is less than threshold% of request, it's over-provisioned
	if v, err := strconv.ParseFloat(r.URL.Query().Get("threshold"), 64); err == nil && v > 0 && v < 100 {
		threshold = v
	}
	asked, ok := namespacesParam(w, r)
	if !ok {
		return
	}

	ctx := r.Context()
	clients := h.kubeManager.Request(ctx)
	if clients.Clientset == nil {
		writeError(w, r, http.StatusServiceUnavailable, "NO_CLIENT", "Kubernetes client not available")
		return
	}
	pods, skipped, leftOut, clusterWide, err := h.rightsizingPods(ctx, clients.Clientset, asked, h.kubeManager.ContextNamespace(clients.Context))
	if errors.Is(err, errNoReadableNamespace) {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"You can't list pods in any namespace this covers. Pick a namespace you can read, or add the ones you use under Settings › Clusters › Allowed namespaces.")
		return
	}
	if err != nil {
		formatResourceError(w, r, err, "pods", "")
		return
	}

	// With an hour or more of history, a container's usage is the 95th
	// percentile of it rather than one reading.
	history := h.usageHistoryP95(ctx, uniqueNamespaces(pods))
	resp := analyzeRightsizing(pods, h.rightsizingUsage(ctx, pods, clusterWide), history, threshold, rightsizingCronJobs(ctx, clients, pods, clusterWide))
	resp.SkippedNamespaces = skipped
	resp.NamespacesLeftOut = leftOut
	writeJSON(w, http.StatusOK, Response{Data: resp})
}

// rightsizingPods lists the pods Rightsizing looks at: in the namespaces
// asked for, or else across the cluster, or else, for a user who may not
// list pods across the cluster, in the first maxFallbackNamespaces they
// can see (firstVisibleNamespaces). The namespaces' lists run a few at a
// time. It returns the namespaces where the list was refused, how many
// visible namespaces it left out, and whether the one cluster-wide list
// worked; errNoReadableNamespace when every list was refused, and any
// other list error as it came.
func (h *Handler) rightsizingPods(ctx context.Context, cs kubernetes.Interface, asked []string, contextNamespace string) (pods []corev1.Pod, skipped []string, leftOut int, clusterWide bool, err error) {
	if len(asked) == 0 {
		list, err := cs.CoreV1().Pods(metav1.NamespaceAll).List(ctx, metav1.ListOptions{})
		if err == nil {
			return list.Items, nil, 0, true, nil
		}
		if !accessDenied(err) {
			return nil, nil, 0, false, err
		}
		asked, leftOut = firstVisibleNamespaces(ctx, cs, contextNamespace)
	}
	lists := make([][]corev1.Pod, len(asked))
	errs := inEachNamespace(ctx, asked, func(i int, ns string) error {
		list, err := cs.CoreV1().Pods(ns).List(ctx, metav1.ListOptions{})
		if err == nil {
			lists[i] = list.Items
		}
		return err
	})
	read := 0
	for i, err := range errs {
		switch {
		case err == nil:
			read++
			pods = append(pods, lists[i]...)
		case accessDenied(err):
			skipped = append(skipped, asked[i])
		default:
			h.logger.Error().Err(err).Str("namespace", asked[i]).Msg("Failed to list pods for rightsizing")
			return nil, nil, 0, false, err
		}
	}
	if read == 0 {
		return nil, skipped, leftOut, false, errNoReadableNamespace
	}
	return pods, skipped, leftOut, false, nil
}

// metadataClientFor is a metadata client for clients' cluster and
// identity, which lists objects' metadata only; tests replace it.
var metadataClientFor = userMetadataClient

// userMetadataClients caches metadata clients per cluster, identity and
// REST config, as userMetrics caches metrics-server clients.
var userMetadataClients = util.NewTTLCache[userMetadataEntry](10*time.Minute, 1000)

// userMetadataEntry holds the config its key names, so that no other
// config can be at that address while the entry lives.
type userMetadataEntry struct {
	cfg *rest.Config
	md  metadata.Interface
}

// userMetadataClient is the metadata client that reads as c's identity,
// built once for it.
func userMetadataClient(c *k8s.Clients) (metadata.Interface, error) {
	if c == nil || c.Config == nil {
		return nil, errors.New("no REST config for a metadata client")
	}
	key := fmt.Sprintf("%q %q %p", c.Context, c.Identity(), c.Config)
	if e, ok := userMetadataClients.Get(key); ok && e.cfg == c.Config {
		return e.md, nil
	}
	md, err := metadata.NewForConfig(c.Config)
	if err != nil {
		return nil, err
	}
	userMetadataClients.Set(key, userMetadataEntry{cfg: c.Config, md: md})
	return md, nil
}

// jobsGVR is the batch Jobs, whose owners rightsizingCronJobs reads.
var jobsGVR = schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}

// rightsizingCronJobs is the CronJob of each Job the pods' controllers
// name that a CronJob started, by namespace/name: a Job's pod template
// can't be changed, so its pods' advice is for the CronJob's jobTemplate.
// It lists the Jobs' metadata only (their owners), a page at a time, in
// the namespaces with such pods, across the cluster when the pods were
// listed so: a cluster can keep thousands of finished Jobs. A Job it can't
// list keeps its own row.
func rightsizingCronJobs(ctx context.Context, clients *k8s.Clients, pods []corev1.Pod, clusterWide bool) map[string]string {
	var namespaces []string
	for i := range pods {
		if c := graph.Controller(pods[i].OwnerReferences); c != nil && c.Kind == "Job" && strings.HasPrefix(c.APIVersion, "batch/") && !slices.Contains(namespaces, pods[i].Namespace) {
			namespaces = append(namespaces, pods[i].Namespace)
		}
	}
	if len(namespaces) == 0 {
		return nil
	}
	md, err := metadataClientFor(clients)
	if err != nil {
		return nil
	}
	out := map[string]string{}
	var mu sync.Mutex
	list := func(ns string) error {
		opts := metav1.ListOptions{Limit: objectsPageSize}
		for range maxObjectPages {
			page, err := md.Resource(jobsGVR).Namespace(ns).List(ctx, opts)
			if err != nil {
				return err
			}
			mu.Lock()
			for i := range page.Items {
				if c := graph.Controller(page.Items[i].OwnerReferences); c != nil && c.Kind == "CronJob" && strings.HasPrefix(c.APIVersion, "batch/") {
					out[page.Items[i].Namespace+"/"+page.Items[i].Name] = c.Name
				}
			}
			mu.Unlock()
			if opts.Continue = page.Continue; opts.Continue == "" {
				return nil
			}
		}
		return nil
	}
	if clusterWide && len(namespaces) > 1 && list(metav1.NamespaceAll) == nil {
		return out
	}
	inEachNamespace(ctx, namespaces, func(_ int, ns string) error { return list(ns) })
	return out
}

// rightsizingUsage reads the pods' usage from the request's metrics source,
// keyed by namespace/pod: once for the cluster when clusterWide, falling
// back to one read per namespace. Pods it can't read usage for are left out.
func (h *Handler) rightsizingUsage(ctx context.Context, pods []corev1.Pod, clusterWide bool) map[string]*metrics.PodResourceUsage {
	out := make(map[string]*metrics.PodResourceUsage)
	mp := h.metricsFor(ctx)
	if mp == nil {
		return out
	}
	add := func(namespace string, list []metrics.PodResourceUsage) {
		for i := range list {
			ns := list[i].Namespace
			if ns == "" {
				ns = namespace
			}
			out[ns+"/"+list[i].PodName] = &list[i]
		}
	}
	if clusterWide {
		if list, err := mp.GetPodResourceUsage(ctx, ""); err == nil {
			add("", list)
			return out
		}
	}
	for _, ns := range uniqueNamespaces(pods) {
		if list, err := mp.GetPodResourceUsage(ctx, ns); err == nil {
			add(ns, list)
		}
	}
	return out
}

// containerUse is a container's CPU (millicores) and memory (bytes) use.
type containerUse struct {
	cpuMillis float64
	memBytes  float64
}

// suggestResources returns the CPU (millicores) and memory (bytes) to
// suggest for a container that uses u, with headroom (1.3 is 30 % above
// use), no lower than the floors and rounded up to values people write: 10m
// steps below a core and 100m steps above, whole Mi below a Gi and 64 Mi
// steps above. u is one reading today; a percentile of a usage history can
// be passed in its place.
func suggestResources(u containerUse, headroom float64) (cpuMillis, memBytes int64) {
	roundUp := func(v, step float64) int64 { return int64(math.Ceil(v/step) * step) }
	cpu := u.cpuMillis * headroom
	if cpu < 1000 {
		cpuMillis = roundUp(cpu, 10)
	} else {
		cpuMillis = roundUp(cpu, 100)
	}
	mem := u.memBytes * headroom
	if mem < gibibyte {
		memBytes = roundUp(mem, mebibyte)
	} else {
		memBytes = roundUp(mem, 64*mebibyte)
	}
	return max(cpuMillis, minSuggestedCPUMillis), max(memBytes, minSuggestedMemBytes)
}

// containerUsages is each of pod's containers' use, by name. When the
// metrics source has only the pod's total, it counts for a pod with one
// container and for no container otherwise, so a pod's total is never
// compared with one container's requests.
func containerUsages(pod *corev1.Pod, u *metrics.PodResourceUsage) map[string]containerUse {
	if u == nil {
		return nil
	}
	out := make(map[string]containerUse)
	if len(u.Containers) > 0 {
		for _, c := range u.Containers {
			out[c.Name] = containerUse{cpuMillis: c.CPUCores * 1000, memBytes: c.MemoryBytes}
		}
		return out
	}
	running := len(pod.Spec.Containers)
	for _, c := range pod.Spec.InitContainers {
		if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			running++ // a sidecar, which runs alongside and is in the total
		}
	}
	if running == 1 {
		out[pod.Spec.Containers[0].Name] = containerUse{cpuMillis: u.CPUCores * 1000, memBytes: u.MemoryBytes}
	}
	return out
}

// analyzeRightsizing compares each container of the pods that aren't
// finished with its usage: the 95th percentile of its history when history
// has it, and the current reading otherwise. A workload's pods whose
// container has the same settings get one recommendation, for the most any
// of them uses (rightsizingGroup); a CronJob's runs are its workload, by
// cronJobs (rightsizingCronJobs).
func analyzeRightsizing(pods []corev1.Pod, usage map[string]*metrics.PodResourceUsage, history map[metrics.ContainerRef]metrics.UsagePercentile, threshold float64, cronJobs map[string]string) RightsizingResponse {
	var recs []RightsizingRecommendation
	summary := RightsizingSummary{MinCPUSavingsMillis: minListedCPUSavingsMillis, MinMemorySavingsBytes: minListedMemSavingsBytes}
	groups := map[rightsizingKey]*rightsizingGroup{}
	var order []*rightsizingGroup
	for i := range pods {
		pod := &pods[i]
		if pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
			continue
		}
		summary.TotalPods++
		owner := podWorkload(pod, cronJobs)
		used := containerUsages(pod, usage[pod.Namespace+"/"+pod.Name])
		analyzed := len(used) > 0
		for _, c := range pod.Spec.Containers {
			u, known := used[c.Name]
			var hours float64
			if p, ok := history[metrics.ContainerRef{Namespace: pod.Namespace, Pod: pod.Name, Container: c.Name}]; ok {
				u, known, analyzed = containerUse{cpuMillis: p.CPUCores * 1000, memBytes: p.MemoryBytes}, true, true
				hours = math.Round(float64(p.Minutes)/6) / 10
				summary.HistoryHours = max(summary.HistoryHours, hours)
			}
			key := newRightsizingKey(pod, owner, c)
			g := groups[key]
			if g == nil {
				g = &rightsizingGroup{pod: pod, container: c, owner: owner}
				groups[key] = g
				order = append(order, g)
			}
			g.add(pod, u, known, hours)
		}
		if analyzed {
			summary.PodsAnalyzed++
		}
	}

	for _, g := range order {
		for _, rec := range containerRecommendations(g.pod, g.container, g.use, g.known, threshold) {
			rec.UsageHours = g.hours
			rec.Owner, rec.Pods, rec.PodsWithUsage = g.owner, g.pods, g.withUse
			// One change to the workload saves this on each of its pods.
			rec.CPUSavingsMillis *= int64(g.pods)
			rec.MemorySavingsBytes *= int64(g.pods)
			switch rec.Category {
			case "over-provisioned":
				if rec.CPUSavingsMillis < minListedCPUSavingsMillis && rec.MemorySavingsBytes < minListedMemSavingsBytes {
					summary.SmallSavings++
					continue
				}
				summary.OverProvisioned++
				summary.TotalCPUSavings += rec.CPUSavingsMillis
				summary.TotalMemorySavings += rec.MemorySavingsBytes
			case "under-provisioned":
				summary.UnderProvisioned++
			case "no-requests":
				summary.NoRequests++
			case "no-limits":
				summary.NoLimits++
			}
			recs = append(recs, rec)
		}
	}

	// Critical first, then warnings; among the over-provisioned, the
	// biggest savings first.
	severityOrder := map[RightsizingSeverity]int{
		SeverityCritical: 0,
		SeverityWarning:  1,
		SeverityInfo:     2,
	}
	categoryOrder := map[string]int{"under-provisioned": 0, "no-requests": 1, "over-provisioned": 2, "no-limits": 3}
	saving := func(r RightsizingRecommendation) float64 {
		return savingShare(r.CPUSavingsMillis, summary.TotalCPUSavings) + savingShare(r.MemorySavingsBytes, summary.TotalMemorySavings)
	}
	sort.SliceStable(recs, func(i, j int) bool {
		a, b := recs[i], recs[j]
		if si, sj := severityOrder[a.Severity], severityOrder[b.Severity]; si != sj {
			return si < sj
		}
		if ci, cj := categoryOrder[a.Category], categoryOrder[b.Category]; ci != cj {
			return ci < cj
		}
		if sa, sb := saving(a), saving(b); sa != sb {
			return sa > sb
		}
		return a.PodName < b.PodName
	})
	return RightsizingResponse{Recommendations: ensureSlice(recs), Summary: summary}
}

// rightsizingKey is what the pods a recommendation is for share: the
// namespace, the workload (or the pod, without one), and the container's
// name and settings, so a Deployment's old and new pods in a rollout get
// one each.
type rightsizingKey struct {
	namespace, workload, container string
	cpuReq, cpuLim, memReq, memLim int64
}

func newRightsizingKey(pod *corev1.Pod, owner *RightsizingOwner, c corev1.Container) rightsizingKey {
	workload := "Pod/" + pod.Name
	if owner != nil {
		workload = owner.APIVersion + "/" + owner.Kind + "/" + owner.Name
	}
	return rightsizingKey{
		namespace: pod.Namespace, workload: workload, container: c.Name,
		cpuReq: c.Resources.Requests.Cpu().MilliValue(), cpuLim: c.Resources.Limits.Cpu().MilliValue(),
		memReq: c.Resources.Requests.Memory().Value(), memLim: c.Resources.Limits.Memory().Value(),
	}
}

// rightsizingGroup is the pods of one rightsizingKey: how many, the first
// of them by name, and the most any of the withUse pods with usage uses of
// CPU and of memory, which a change to their workload has to leave room
// for.
type rightsizingGroup struct {
	pod       *corev1.Pod
	container corev1.Container
	owner     *RightsizingOwner
	pods      int
	withUse   int
	use       containerUse
	known     bool
	// hours is the least history behind the use of the pods it is known
	// for: one with only a reading makes it 0.
	hours float64
}

func (g *rightsizingGroup) add(pod *corev1.Pod, u containerUse, known bool, hours float64) {
	g.pods++
	if pod.Name < g.pod.Name {
		g.pod = pod
	}
	if !known {
		return
	}
	g.withUse++
	if !g.known {
		g.use, g.known, g.hours = u, true, hours
		return
	}
	g.use.cpuMillis = max(g.use.cpuMillis, u.cpuMillis)
	g.use.memBytes = max(g.use.memBytes, u.memBytes)
	g.hours = min(g.hours, hours)
}

// podWorkload is the workload pod belongs to: its controller, except that a
// ReplicaSet named <name>-<pod-template-hash> is Deployment name's, as the
// map and the Problems page take it (the Deployment controller names its
// ReplicaSets so, and only it sets that label); nil for a pod without one.
// Of the core group's kinds only a ReplicationController runs pods: a
// static pod's controller is its Node, which is no workload. A Job a
// CronJob started is the CronJob's, by cronJobs ("namespace/job" to the
// CronJob's name).
func podWorkload(pod *corev1.Pod, cronJobs map[string]string) *RightsizingOwner {
	c := graph.Controller(pod.OwnerReferences)
	if c == nil || (c.APIVersion == "v1" && c.Kind != "ReplicationController") {
		return nil
	}
	if c.Kind == "Job" && strings.HasPrefix(c.APIVersion, "batch/") {
		if cron := cronJobs[pod.Namespace+"/"+c.Name]; cron != "" {
			return &RightsizingOwner{APIVersion: "batch/v1", Kind: "CronJob", Name: cron}
		}
	}
	if c.Kind == "ReplicaSet" && strings.HasPrefix(c.APIVersion, "apps/") {
		if hash := pod.Labels["pod-template-hash"]; hash != "" {
			if dep, ok := strings.CutSuffix(c.Name, "-"+hash); ok && dep != "" {
				return &RightsizingOwner{APIVersion: "apps/v1", Kind: "Deployment", Name: dep}
			}
		}
	}
	return &RightsizingOwner{APIVersion: c.APIVersion, Kind: c.Kind, Name: c.Name}
}

// savingShare is part's share of total, so CPU and memory savings add up
// into one order: a container that frees a tenth of the CPU and a tenth of
// the memory the list would free ranks with one that frees a fifth of either.
func savingShare(part, total int64) float64 {
	if total <= 0 {
		return 0
	}
	return float64(part) / float64(total)
}

// containerRecommendations compares container c's requests and limits with
// its use u, which means something only when known.
func containerRecommendations(pod *corev1.Pod, c corev1.Container, u containerUse, known bool, threshold float64) []RightsizingRecommendation {
	cpuReq := c.Resources.Requests.Cpu().MilliValue()
	cpuLim := c.Resources.Limits.Cpu().MilliValue()
	memReq := c.Resources.Requests.Memory().Value()
	memLim := c.Resources.Limits.Memory().Value()

	base := RightsizingRecommendation{
		Namespace:          pod.Namespace,
		PodName:            pod.Name,
		ContainerName:      c.Name,
		CPURequestMillis:   cpuReq,
		CPULimitMillis:     cpuLim,
		MemoryRequestBytes: memReq,
		MemoryLimitBytes:   memLim,
	}
	if known {
		base.CPUUsageCores = u.cpuMillis / 1000
		base.MemoryUsageBytes = u.memBytes
	}
	rec := func(severity RightsizingSeverity, category, message string) RightsizingRecommendation {
		r := base
		r.Severity, r.Category, r.Message = severity, category, message
		return r
	}

	if cpuReq <= 0 && memReq <= 0 {
		r := rec(SeverityWarning, "no-requests", "No CPU/memory requests defined - scheduler cannot make informed decisions")
		if known {
			r.SuggestedCPUMillis, r.SuggestedMemoryBytes = suggestResources(u, requestHeadroom)
		}
		return []RightsizingRecommendation{r}
	}

	var recs []RightsizingRecommendation
	if cpuLim <= 0 && memLim <= 0 {
		recs = append(recs, rec(SeverityInfo, "no-limits", "No resource limits defined - pod can consume unbounded resources"))
	}
	if !known {
		return recs // nothing to compare the settings with
	}

	// Over-provisioned: one recommendation for the container, with CPU and
	// memory each suggested when lowering its request saves something.
	// Informational: a request above use wastes room, it breaks nothing.
	suggestedCPU, suggestedMem := suggestResources(u, requestHeadroom)
	over := rec(SeverityInfo, "over-provisioned", "")
	var parts []string
	if cpuReq > 0 {
		pct := u.cpuMillis / float64(cpuReq) * 100
		if savings := cpuReq - suggestedCPU; pct < threshold && savings > 0 {
			over.SuggestedCPUMillis, over.CPUSavingsMillis = suggestedCPU, savings
			parts = append(parts, formatOverProvMsg("CPU", pct, strconv.FormatInt(cpuReq, 10)+"m", strconv.FormatInt(suggestedCPU, 10)+"m"))
		}
	}
	if memReq > 0 {
		pct := u.memBytes / float64(memReq) * 100
		if savings := memReq - suggestedMem; pct < threshold && savings > 0 {
			over.SuggestedMemoryBytes, over.MemorySavingsBytes = suggestedMem, savings
			parts = append(parts, formatOverProvMsg("Memory", pct, formatBytesShort(memReq), formatBytesShort(suggestedMem)))
		}
	}
	if len(parts) > 0 {
		over.Message = strings.Join(parts, "; ")
		recs = append(recs, over)
	}

	// Under-provisioned: use near the limit, CPU and memory in one.
	cpuLimit, memLimit := suggestResources(u, limitHeadroom)
	under := rec(SeverityCritical, "under-provisioned", "")
	parts = nil
	if cpuLim > 0 && u.cpuMillis > float64(cpuLim)*0.9 {
		under.SuggestedCPUMillis = cpuLimit
		parts = append(parts, "CPU usage at >90% of limit - risk of throttling")
	}
	if memLim > 0 && u.memBytes > float64(memLim)*0.9 {
		under.SuggestedMemoryBytes = memLimit
		parts = append(parts, "Memory usage at >90% of limit - risk of OOMKill")
	}
	if len(parts) > 0 {
		under.Message = strings.Join(parts, "; ")
		recs = append(recs, under)
	}
	return recs
}

// formatOverProvMsg says how much of its request a container uses, in
// whole percent, and what to lower the request to.
func formatOverProvMsg(resource string, usagePct float64, current, suggested string) string {
	return resource + " usage is " + strconv.Itoa(int(math.Round(usagePct))) + "% of the request (" + current + "); suggest " + suggested
}

func formatBytesShort(b int64) string {
	const gi = 1024 * 1024 * 1024
	const mi = 1024 * 1024
	if b >= gi {
		return strconv.FormatFloat(float64(b)/float64(gi), 'f', 1, 64) + "Gi"
	}
	return strconv.FormatInt(b/int64(mi), 10) + "Mi"
}
