// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"
)

// Scanner performs best-practice health scans against a Kubernetes cluster.
type Scanner struct {
	clientset         kubernetes.Interface
	fallbackNamespace string
}

// NewScanner sets up health scanning against the given clientset.
func NewScanner(clientset kubernetes.Interface) *Scanner {
	return &Scanner{clientset: clientset}
}

// WithFallbackNamespace sets the namespace to scan when the identity may
// list neither a kind nor the namespaces cluster-wide: the kubeconfig
// context's namespace, typically.
func (s *Scanner) WithFallbackNamespace(ns string) *Scanner {
	s.fallbackNamespace = ns
	return s
}

// Scan performs a health scan with the given options and returns the result.
func (s *Scanner) Scan(ctx context.Context, opts ScanOptions) (*ScanResult, error) {
	start := time.Now()

	// 1. Collect cluster snapshot.
	c := &collector{clientset: s.clientset, opts: opts, fallback: s.fallbackNamespace}
	snap, counts, err := s.collectSnapshot(ctx, c)
	if err != nil {
		return nil, err
	}

	// 2. Run all checks.
	checks := AllChecks()
	var allFindings []Finding
	for _, check := range checks {
		allFindings = append(allFindings, check(snap)...)
	}

	// 3. Filter by category if specified.
	if len(opts.Categories) > 0 {
		catSet := make(map[string]bool, len(opts.Categories))
		for _, c := range opts.Categories {
			catSet[strings.ToLower(c)] = true
		}
		filtered := allFindings[:0]
		for _, f := range allFindings {
			if catSet[f.Category] {
				filtered = append(filtered, f)
			}
		}
		allFindings = filtered
	}

	// 4. Sort findings: critical first, then warning, then info.
	sortFindings(allFindings)

	// 5. Compute score and grade.
	score, grade := computeScore(allFindings, counts)

	// 6. Build category summaries.
	catSummaries := buildCategorySummaries(allFindings)

	// 7. Determine scope label.
	scope := "cluster"
	if len(opts.Namespaces) == 1 {
		scope = "namespace:" + opts.Namespaces[0]
	} else if len(opts.Namespaces) > 1 {
		scope = "namespaces:" + strings.Join(opts.Namespaces, ",")
	}

	duration := time.Since(start)

	summary := ScanSummary{}
	for _, f := range allFindings {
		summary.Total++
		switch f.Severity {
		case SeverityCritical:
			summary.Critical++
		case SeverityWarning:
			summary.Warning++
		case SeverityInfo:
			summary.Info++
		}
	}

	result := &ScanResult{
		Summary:           summary,
		Score:             score,
		Grade:             grade,
		Findings:          allFindings,
		ScannedAt:         time.Now(),
		DurationMs:        duration.Milliseconds(),
		Scope:             scope,
		ResourceCounts:    counts,
		CategorySummaries: catSummaries,
		SkippedNamespaces: c.skipped,
		Unavailable:       c.unavailable,
	}
	if c.perNamespace {
		result.Namespaces = c.readable
	}
	if result.SkippedNamespaces == nil {
		result.SkippedNamespaces = []string{}
	}
	if result.Unavailable == nil {
		result.Unavailable = []ResourceScope{}
	}
	return result, nil
}

// ErrNothingReadable is returned when the identity may not list pods in any
// namespace the scan covers, so there is nothing to score.
var ErrNothingReadable = errors.New("healthscan: may not list pods in any namespace the scan covers")

// collector lists what a scan reads, as the clientset's identity, and
// keeps track of what that identity may not read.
type collector struct {
	clientset kubernetes.Interface
	opts      ScanOptions
	// fallback is the namespace to read when the identity may list neither
	// a kind nor the namespaces cluster-wide.
	fallback string

	// readable are the namespaces read one by one, once known.
	readable []string
	resolved bool
	// perNamespace is set once anything was read namespace by namespace.
	perNamespace bool
	skipped      []string
	unavailable  []ResourceScope
}

// isDenied reports whether err means the identity may not do it.
func isDenied(err error) bool {
	return apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err)
}

// keep reports whether objects in ns belong in the scan. Namespaces asked
// for by name always do; system namespaces otherwise only on request.
func (c *collector) keep(ns string) bool {
	return len(c.opts.Namespaces) > 0 || c.opts.IncludeSystem || !isSystemNamespace(ns)
}

// namespaces are the namespaces to read one by one: those asked for, or
// every namespace the identity can list, or the context's own namespace.
func (c *collector) namespaces(ctx context.Context) []string {
	if c.resolved {
		return c.readable
	}
	c.resolved = true
	if len(c.opts.Namespaces) > 0 {
		c.readable = slices.Clone(c.opts.Namespaces)
		return c.readable
	}
	list, err := c.clientset.CoreV1().Namespaces().List(ctx, metav1.ListOptions{})
	if err != nil {
		c.unavailable = append(c.unavailable, ResourceScope{Resource: "namespaces"})
		if c.fallback != "" {
			c.readable = []string{c.fallback}
		}
		return c.readable
	}
	for i := range list.Items {
		if c.keep(list.Items[i].Name) {
			c.readable = append(c.readable, list.Items[i].Name)
		}
	}
	return c.readable
}

// each lists resource with list: once across the cluster when no
// namespaces were asked for and the identity may, else in each namespace.
// It returns the first error other than a denial or a kind the cluster
// doesn't serve.
func (c *collector) each(ctx context.Context, resource string, list func(namespace string) error) error {
	if len(c.opts.Namespaces) == 0 {
		err := list("")
		if !isDenied(err) {
			return ignoreNotFound(err)
		}
	}
	c.perNamespace = true
	for _, ns := range c.namespaces(ctx) {
		err := list(ns)
		if isDenied(err) {
			c.unavailable = append(c.unavailable, ResourceScope{Resource: resource, Namespace: ns})
			continue
		}
		if err := ignoreNotFound(err); err != nil {
			return err
		}
	}
	return nil
}

// skipUnreadable drops the namespaces where resource was denied: the scan
// can't say anything useful about them, so the other kinds skip them too.
func (c *collector) skipUnreadable(resource string) {
	denied := map[string]bool{}
	c.unavailable = slices.DeleteFunc(c.unavailable, func(u ResourceScope) bool {
		if u.Resource == resource && u.Namespace != "" {
			denied[u.Namespace] = true
			return true
		}
		return false
	})
	c.readable = slices.DeleteFunc(c.readable, func(ns string) bool {
		if denied[ns] {
			c.skipped = append(c.skipped, ns)
			return true
		}
		return false
	})
}

// clusterScoped lists a cluster-scoped kind, noting a denial.
func (c *collector) clusterScoped(resource string, list func() error) error {
	err := list()
	if isDenied(err) {
		c.unavailable = append(c.unavailable, ResourceScope{Resource: resource})
		return nil
	}
	return ignoreNotFound(err)
}

func ignoreNotFound(err error) error {
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

// collectSnapshot reads every kind the checks need. Kinds the identity may
// not list cluster-wide are read in each namespace it can see, and what it
// can't read at all is recorded on c.
func (s *Scanner) collectSnapshot(ctx context.Context, c *collector) (*ClusterSnapshot, map[string]int, error) {
	snap := &ClusterSnapshot{Uses: map[string]bool{}}
	use := func(namespace string, spec *corev1.PodSpec) {
		podSpecConfig(spec, func(kind, name string) { snap.Uses[configUse(kind, namespace, name)] = true })
	}
	counts := make(map[string]int)
	listOpts := metav1.ListOptions{}

	// Pods, a page at a time, which matters for clusters with 10k+ pods. A
	// namespace whose pods the identity may not list is skipped for the
	// other kinds too.
	const podPageSize int64 = 500
	podLists := 0
	err := c.each(ctx, "pods", func(ns string) error {
		opts := metav1.ListOptions{Limit: podPageSize}
		for {
			podList, err := s.clientset.CoreV1().Pods(ns).List(ctx, opts)
			if err != nil {
				return err
			}
			for i := range podList.Items {
				if pod := &podList.Items[i]; c.keep(pod.Namespace) {
					snap.Pods = append(snap.Pods, podInfo(pod))
					use(pod.Namespace, &pod.Spec)
				}
			}
			if podList.Continue == "" {
				podLists++
				return nil
			}
			opts.Continue = podList.Continue
		}
	})
	if err != nil {
		return nil, nil, err
	}
	if podLists == 0 {
		return nil, nil, ErrNothingReadable
	}
	c.skipUnreadable("pods")
	counts["pods"] = len(snap.Pods)

	err = c.each(ctx, "deployments", func(ns string) error {
		list, err := s.clientset.AppsV1().Deployments(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			d := &list.Items[i]
			if !c.keep(d.Namespace) {
				continue
			}
			use(d.Namespace, &d.Spec.Template.Spec)
			replicas := int32(1)
			if d.Spec.Replicas != nil {
				replicas = *d.Spec.Replicas
			}
			var matchLabels map[string]string
			if d.Spec.Selector != nil {
				matchLabels = d.Spec.Selector.MatchLabels
			}
			snap.Deployments = append(snap.Deployments, DeploymentInfo{
				Name:              d.Name,
				Namespace:         d.Namespace,
				Replicas:          replicas,
				ReadyReplicas:     d.Status.ReadyReplicas,
				AvailableReplicas: d.Status.AvailableReplicas,
				MatchLabels:       matchLabels,
				PodLabels:         d.Spec.Template.Labels,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["deployments"] = len(snap.Deployments)

	err = c.each(ctx, "statefulsets", func(ns string) error {
		list, err := s.clientset.AppsV1().StatefulSets(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			ss := &list.Items[i]
			if !c.keep(ss.Namespace) {
				continue
			}
			use(ss.Namespace, &ss.Spec.Template.Spec)
			replicas := int32(1)
			if ss.Spec.Replicas != nil {
				replicas = *ss.Spec.Replicas
			}
			snap.StatefulSets = append(snap.StatefulSets, StatefulSetInfo{
				Name:          ss.Name,
				Namespace:     ss.Namespace,
				Replicas:      replicas,
				ReadyReplicas: ss.Status.ReadyReplicas,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["statefulsets"] = len(snap.StatefulSets)

	err = c.each(ctx, "daemonsets", func(ns string) error {
		list, err := s.clientset.AppsV1().DaemonSets(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			ds := &list.Items[i]
			if !c.keep(ds.Namespace) {
				continue
			}
			use(ds.Namespace, &ds.Spec.Template.Spec)
			snap.DaemonSets = append(snap.DaemonSets, DaemonSetInfo{
				Name:             ds.Name,
				Namespace:        ds.Namespace,
				DesiredScheduled: ds.Status.DesiredNumberScheduled,
				Ready:            ds.Status.NumberReady,
				Unavailable:      ds.Status.NumberUnavailable,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["daemonsets"] = len(snap.DaemonSets)

	err = c.each(ctx, "jobs", func(ns string) error {
		list, err := s.clientset.BatchV1().Jobs(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			j := &list.Items[i]
			if !c.keep(j.Namespace) {
				continue
			}
			use(j.Namespace, &j.Spec.Template.Spec)
			complete := false
			for _, cond := range j.Status.Conditions {
				if cond.Type == "Complete" && cond.Status == "True" {
					complete = true
				}
			}
			snap.Jobs = append(snap.Jobs, JobInfo{
				Name:      j.Name,
				Namespace: j.Namespace,
				Failed:    j.Status.Failed,
				Succeeded: j.Status.Succeeded,
				Active:    j.Status.Active,
				Complete:  complete,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["jobs"] = len(snap.Jobs)

	err = c.each(ctx, "services", func(ns string) error {
		list, err := s.clientset.CoreV1().Services(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			sv := &list.Items[i]
			if !c.keep(sv.Namespace) {
				continue
			}
			snap.Services = append(snap.Services, ServiceInfo{
				Name:        sv.Name,
				Namespace:   sv.Namespace,
				Type:        string(sv.Spec.Type),
				ClusterIP:   sv.Spec.ClusterIP,
				ExternalIPs: sv.Spec.ExternalIPs,
				Selector:    sv.Spec.Selector,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["services"] = len(snap.Services)

	err = c.each(ctx, "persistentvolumeclaims", func(ns string) error {
		list, err := s.clientset.CoreV1().PersistentVolumeClaims(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			pvc := &list.Items[i]
			if !c.keep(pvc.Namespace) {
				continue
			}
			snap.PVCs = append(snap.PVCs, PVCInfo{
				Name:       pvc.Name,
				Namespace:  pvc.Namespace,
				Phase:      string(pvc.Status.Phase),
				VolumeName: pvc.Spec.VolumeName,
			})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["pvcs"] = len(snap.PVCs)

	err = c.clusterScoped("persistentvolumes", func() error {
		list, err := s.clientset.CoreV1().PersistentVolumes().List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			snap.PVs = append(snap.PVs, PVInfo{Name: list.Items[i].Name, Phase: string(list.Items[i].Status.Phase)})
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["pvs"] = len(snap.PVs)

	err = c.clusterScoped("nodes", func() error {
		list, err := s.clientset.CoreV1().Nodes().List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			n := &list.Items[i]
			ni := NodeInfo{Name: n.Name}
			for _, cond := range n.Status.Conditions {
				if cond.Type == corev1.NodeReady {
					ni.Ready = cond.Status == corev1.ConditionTrue
				}
				ni.Conditions = append(ni.Conditions, NodeCondition{
					Type:   string(cond.Type),
					Status: string(cond.Status),
				})
			}
			snap.Nodes = append(snap.Nodes, ni)
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	counts["nodes"] = len(snap.Nodes)

	// Disruption budgets, ConfigMaps and Secrets refine other checks, so a
	// failure to read them leaves those checks out rather than the scan.
	_ = c.each(ctx, "poddisruptionbudgets", func(ns string) error {
		list, err := s.clientset.PolicyV1().PodDisruptionBudgets(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			pdb := &list.Items[i]
			if !c.keep(pdb.Namespace) {
				continue
			}
			info := PDBInfo{Name: pdb.Name, Namespace: pdb.Namespace, Selector: labels.Nothing()}
			if pdb.Spec.Selector != nil {
				info.MatchLabels = pdb.Spec.Selector.MatchLabels
				// policy/v1: an empty selector selects every pod in the namespace.
				if sel, err := metav1.LabelSelectorAsSelector(pdb.Spec.Selector); err == nil {
					info.Selector = sel
				}
			}
			snap.PDBs = append(snap.PDBs, info)
		}
		return nil
	})
	counts["pdbs"] = len(snap.PDBs)

	// What else refers to ConfigMaps and Secrets: CronJobs' pod templates,
	// and Ingresses' TLS. Like the rest of the unused detection, these are
	// optional.
	_ = c.each(ctx, "cronjobs", func(ns string) error {
		list, err := s.clientset.BatchV1().CronJobs(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			if cj := &list.Items[i]; c.keep(cj.Namespace) {
				use(cj.Namespace, &cj.Spec.JobTemplate.Spec.Template.Spec)
			}
		}
		return nil
	})
	_ = c.each(ctx, "ingresses", func(ns string) error {
		list, err := s.clientset.NetworkingV1().Ingresses(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			ing := &list.Items[i]
			for _, tls := range ing.Spec.TLS {
				if tls.SecretName != "" {
					snap.Uses[configUse("Secret", ing.Namespace, tls.SecretName)] = true
				}
			}
		}
		return nil
	})

	// ConfigMaps and Secrets, for unused detection.
	_ = c.each(ctx, "configmaps", func(ns string) error {
		list, err := s.clientset.CoreV1().ConfigMaps(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			if cm := &list.Items[i]; c.keep(cm.Namespace) {
				snap.ConfigMaps = append(snap.ConfigMaps, ConfigMapRef{Name: cm.Name, Namespace: cm.Namespace, Owned: len(cm.OwnerReferences) > 0})
			}
		}
		return nil
	})
	counts["configmaps"] = len(snap.ConfigMaps)

	_ = c.each(ctx, "secrets", func(ns string) error {
		list, err := s.clientset.CoreV1().Secrets(ns).List(ctx, listOpts)
		if err != nil {
			return err
		}
		for i := range list.Items {
			sec := &list.Items[i]
			// Service account tokens are never "unused".
			if !c.keep(sec.Namespace) || sec.Type == corev1.SecretTypeServiceAccountToken {
				continue
			}
			snap.Secrets = append(snap.Secrets, SecretRef{Name: sec.Name, Namespace: sec.Namespace, Type: string(sec.Type), Owned: len(sec.OwnerReferences) > 0})
		}
		return nil
	})
	counts["secrets"] = len(snap.Secrets)

	return snap, counts, nil
}

// podSpecConfig calls use with each ConfigMap ("ConfigMap") and Secret
// ("Secret") spec refers to: in volumes, projected volumes and volume
// secret references, in any container's env and envFrom, and in
// imagePullSecrets.
func podSpecConfig(spec *corev1.PodSpec, use func(kind, name string)) {
	secret := func(ref *corev1.LocalObjectReference) {
		if ref != nil && ref.Name != "" {
			use("Secret", ref.Name)
		}
	}
	for _, s := range spec.ImagePullSecrets {
		use("Secret", s.Name)
	}
	for _, v := range spec.Volumes {
		switch {
		case v.ConfigMap != nil:
			use("ConfigMap", v.ConfigMap.Name)
		case v.Secret != nil:
			use("Secret", v.Secret.SecretName)
		case v.Projected != nil:
			for _, src := range v.Projected.Sources {
				if src.ConfigMap != nil {
					use("ConfigMap", src.ConfigMap.Name)
				}
				if src.Secret != nil {
					use("Secret", src.Secret.Name)
				}
			}
		case v.CSI != nil:
			secret(v.CSI.NodePublishSecretRef)
		case v.AzureFile != nil:
			use("Secret", v.AzureFile.SecretName)
		case v.CephFS != nil:
			secret(v.CephFS.SecretRef)
		case v.RBD != nil:
			secret(v.RBD.SecretRef)
		case v.ISCSI != nil:
			secret(v.ISCSI.SecretRef)
		case v.FlexVolume != nil:
			secret(v.FlexVolume.SecretRef)
		}
	}
	containers := slices.Concat(spec.Containers, spec.InitContainers)
	for i := range spec.EphemeralContainers {
		containers = append(containers, corev1.Container(spec.EphemeralContainers[i].EphemeralContainerCommon))
	}
	for _, c := range containers {
		for _, from := range c.EnvFrom {
			if from.ConfigMapRef != nil {
				use("ConfigMap", from.ConfigMapRef.Name)
			}
			if from.SecretRef != nil {
				use("Secret", from.SecretRef.Name)
			}
		}
		for _, e := range c.Env {
			if e.ValueFrom == nil {
				continue
			}
			if r := e.ValueFrom.ConfigMapKeyRef; r != nil {
				use("ConfigMap", r.Name)
			}
			if r := e.ValueFrom.SecretKeyRef; r != nil {
				use("Secret", r.Name)
			}
		}
	}
}

// runsAsNonRoot reports whether a container is kept from running as root,
// as the kubelet reads it: runAsNonRoot, or a runAsUser other than 0, the
// container's own over the pod's.
func runsAsNonRoot(pod *corev1.PodSecurityContext, c *corev1.SecurityContext) bool {
	var nonRoot *bool
	var user *int64
	if pod != nil {
		nonRoot, user = pod.RunAsNonRoot, pod.RunAsUser
	}
	if c != nil {
		if c.RunAsNonRoot != nil {
			nonRoot = c.RunAsNonRoot
		}
		if c.RunAsUser != nil {
			user = c.RunAsUser
		}
	}
	return (nonRoot != nil && *nonRoot) || (user != nil && *user != 0)
}

// podInfo is what the checks need of pod.
func podInfo(pod *corev1.Pod) PodInfo {
	pi := PodInfo{
		Name:           pod.Name,
		Namespace:      pod.Namespace,
		Phase:          string(pod.Status.Phase),
		NodeName:       pod.Spec.NodeName,
		Labels:         pod.Labels,
		Annotations:    pod.Annotations,
		ServiceAccount: pod.Spec.ServiceAccountName,
	}
	if len(pod.OwnerReferences) > 0 {
		pi.OwnerKind = pod.OwnerReferences[0].Kind
		pi.OwnerName = pod.OwnerReferences[0].Name
	}
	for _, cond := range pod.Status.Conditions {
		pi.Conditions = append(pi.Conditions, PodCondition{
			Type:   string(cond.Type),
			Status: string(cond.Status),
		})
	}

	// Init containers are checked alongside the regular ones, marked.
	allContainers := slices.Concat(pod.Spec.Containers, pod.Spec.InitContainers)
	statusMap := make(map[string]corev1.ContainerStatus)
	for _, cs := range pod.Status.ContainerStatuses {
		statusMap[cs.Name] = cs
	}
	for _, cs := range pod.Status.InitContainerStatuses {
		statusMap[cs.Name] = cs
	}

	for i, c := range allContainers {
		ci := ContainerInfo{
			Name:   c.Name,
			Image:  c.Image,
			IsInit: i >= len(pod.Spec.Containers),
		}
		ci.Sidecar = ci.IsInit && c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways
		for _, env := range c.Env {
			ci.EnvVarNames = append(ci.EnvVarNames, env.Name)
		}
		ci.HasLiveness = c.LivenessProbe != nil
		ci.HasReadiness = c.ReadinessProbe != nil
		ci.HasStartup = c.StartupProbe != nil

		if c.Resources.Requests != nil {
			if cpu, ok := c.Resources.Requests[corev1.ResourceCPU]; ok {
				ci.CPURequest = cpu.MilliValue()
			}
			if mem, ok := c.Resources.Requests[corev1.ResourceMemory]; ok {
				ci.MemoryRequest = mem.Value()
			}
		}
		if c.Resources.Limits != nil {
			if cpu, ok := c.Resources.Limits[corev1.ResourceCPU]; ok {
				ci.CPULimit = cpu.MilliValue()
			}
			if mem, ok := c.Resources.Limits[corev1.ResourceMemory]; ok {
				ci.MemoryLimit = mem.Value()
			}
		}

		if c.SecurityContext != nil {
			ci.HasSecContext = true
			if c.SecurityContext.Privileged != nil && *c.SecurityContext.Privileged {
				ci.Privileged = true
			}
			if c.SecurityContext.ReadOnlyRootFilesystem != nil && *c.SecurityContext.ReadOnlyRootFilesystem {
				ci.ReadOnlyRootFS = true
			}
		}
		ci.RunAsRoot = !runsAsNonRoot(pod.Spec.SecurityContext, c.SecurityContext)
		ci.HostNetwork = pod.Spec.HostNetwork

		if cs, ok := statusMap[c.Name]; ok {
			ci.Ready = cs.Ready
			ci.RestartCount = cs.RestartCount
			if cs.State.Running != nil {
				ci.State = "running"
			} else if cs.State.Waiting != nil {
				ci.State = "waiting"
				ci.WaitingReason = cs.State.Waiting.Reason
			} else if cs.State.Terminated != nil {
				ci.State = "terminated"
			}
		}

		pi.Containers = append(pi.Containers, ci)
	}
	return pi
}

func isSystemNamespace(ns string) bool {
	switch ns {
	case "kube-system", "kube-public", "kube-node-lease":
		return true
	}
	return false
}

// sortFindings puts critical findings first, then warnings, then info.
// Stable, so a severity's findings keep the order the checks gave them and
// two scans of the same cluster list them alike.
func sortFindings(findings []Finding) {
	slices.SortStableFunc(findings, func(a, b Finding) int {
		return cmp.Compare(severityOrder(a.Severity), severityOrder(b.Severity))
	})
}

func severityOrder(s Severity) int {
	switch s {
	case SeverityCritical:
		return 0
	case SeverityWarning:
		return 1
	case SeverityInfo:
		return 2
	default:
		return 3
	}
}

func computeScore(findings []Finding, counts map[string]int) (int, string) {
	if len(findings) == 0 {
		return 100, "A"
	}

	// Each finding deducts points: critical=10, warning=3, info=1.
	deduction := 0
	for _, f := range findings {
		switch f.Severity {
		case SeverityCritical:
			deduction += 10
		case SeverityWarning:
			deduction += 3
		case SeverityInfo:
			deduction++
		}
	}

	// Cap deduction at 100.
	score := 100 - deduction
	if score < 0 {
		score = 0
	}

	grade := "F"
	switch {
	case score >= 90:
		grade = "A"
	case score >= 80:
		grade = "B"
	case score >= 70:
		grade = "C"
	case score >= 60:
		grade = "D"
	}

	return score, grade
}

func buildCategorySummaries(findings []Finding) map[string]CategorySummary {
	cats := make(map[string]*CategorySummary)
	for _, f := range findings {
		cs, ok := cats[f.Category]
		if !ok {
			cs = &CategorySummary{}
			cats[f.Category] = cs
		}
		switch f.Severity {
		case SeverityCritical:
			cs.Critical++
		case SeverityWarning:
			cs.Warning++
		case SeverityInfo:
			cs.Info++
		}
	}

	result := make(map[string]CategorySummary, len(cats))
	for k, cs := range cats {
		total := cs.Critical*10 + cs.Warning*3 + cs.Info*1
		score := 100 - total
		if score < 0 {
			score = 0
		}
		cs.Score = score
		switch {
		case score >= 90:
			cs.Grade = "A"
		case score >= 80:
			cs.Grade = "B"
		case score >= 70:
			cs.Grade = "C"
		case score >= 60:
			cs.Grade = "D"
		default:
			cs.Grade = "F"
		}
		result[k] = *cs
	}
	return result
}
