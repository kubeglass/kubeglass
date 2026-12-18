// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

//
// Each check function receives a ClusterSnapshot and returns a slice of
// Findings. All checks are pure functions - they never call the Kubernetes
// API or mutate state.

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/labels"

	"github.com/kubeglass/kubeglass/internal/podstatus"
)

// CheckFunc is the signature for a pluggable scanner check.
type CheckFunc func(snap *ClusterSnapshot) []Finding

// params are a finding's values for the UI, which words the finding in its
// own language from the rule and these: key, value, key, value.
func params(kv ...string) map[string]string {
	m := make(map[string]string, len(kv)/2)
	for i := 0; i+1 < len(kv); i += 2 {
		m[kv[i]] = kv[i+1]
	}
	return m
}

// AllChecks returns the full set of built-in checks.
func AllChecks() []CheckFunc {
	checks := []CheckFunc{
		checkMissingProbes,
		checkLatestTag,
		checkNoResourceLimits,
		checkNoResourceRequests,
		checkRunAsRoot,
		checkPrivilegedContainers,
		checkNoSecurityContext,
		checkWritableRootFS,
		checkSingleReplicaDeployments,
		checkServicesSelectingNothing,
		checkReleasedPVs,
		checkNoPDB,
		checkUnusedConfigMaps,
		checkUnusedSecrets,
		checkHostNetwork,
		checkRetiredIngressNginx,
	}
	checks = append(checks, CloudChecks()...)
	return checks
}

// Pod checks. What is wrong right now (crash loops, pending pods, replicas
// that aren't ready, nodes that aren't) is internal/problems' job; these
// check how things are set up.

func checkMissingProbes(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if pod.Phase != "Running" {
			continue
		}
		// Skip standalone pods not managed by a controller (e.g., debug pods).
		if pod.OwnerKind == "" || pod.OwnerKind == "Node" {
			continue
		}
		for _, c := range pod.Containers {
			// Kubernetes refuses probes on an init container that isn't a sidecar.
			if c.IsInit && !c.Sidecar {
				continue
			}
			if !c.HasReadiness {
				findings = append(findings, Finding{
					Severity: SeverityWarning,
					Category: "pods",
					Rule:     "POD-005",
					Message: fmt.Sprintf("Container %q in pod %q has no readiness probe",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Add a readiness probe to ensure traffic is only sent to healthy pods.",
				})
			}
			if !c.HasLiveness {
				findings = append(findings, Finding{
					Severity: SeverityInfo,
					Category: "pods",
					Rule:     "POD-006",
					Message: fmt.Sprintf("Container %q in pod %q has no liveness probe",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Add a liveness probe to detect and restart hung processes.",
				})
			}
		}
	}
	return findings
}

func checkLatestTag(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if strings.HasSuffix(c.Image, ":latest") || !strings.Contains(c.Image, ":") {
				findings = append(findings, Finding{
					Severity: SeverityWarning,
					Category: "pods",
					Rule:     "POD-007",
					Message: fmt.Sprintf("Container %q in pod %q uses an untagged or :latest image (%s)",
						c.Name, pod.Name, c.Image),
					Params:      params("container", c.Name, "pod", pod.Name, "image", c.Image),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Pin images to a specific version tag or digest for reproducible deployments.",
				})
			}
		}
	}
	return findings
}

// Resource limit/request checks

func checkNoResourceLimits(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if pod.Phase != "Running" {
			continue
		}
		for _, c := range pod.Containers {
			if c.CPULimit == 0 && c.MemoryLimit == 0 {
				findings = append(findings, Finding{
					Severity: SeverityWarning,
					Category: "resources",
					Rule:     "RES-001",
					Message: fmt.Sprintf("Container %q in pod %q has no CPU or memory limits",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Set resource limits to prevent unbounded resource consumption.",
				})
			}
		}
	}
	return findings
}

func checkNoResourceRequests(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if pod.Phase != "Running" {
			continue
		}
		for _, c := range pod.Containers {
			if c.CPURequest == 0 && c.MemoryRequest == 0 {
				findings = append(findings, Finding{
					Severity: SeverityWarning,
					Category: "resources",
					Rule:     "RES-002",
					Message: fmt.Sprintf("Container %q in pod %q has no CPU or memory requests",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Set resource requests to improve scheduling decisions and QoS guarantees.",
				})
			}
		}
	}
	return findings
}

// Security checks

func checkRunAsRoot(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if c.RunAsRoot {
				findings = append(findings, Finding{
					Severity: SeverityWarning,
					Category: "security",
					Rule:     "SEC-001",
					Message: fmt.Sprintf("Container %q in pod %q may run as root (no runAsNonRoot set)",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Set securityContext.runAsNonRoot: true and specify a non-root runAsUser.",
				})
			}
		}
	}
	return findings
}

func checkPrivilegedContainers(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if c.Privileged {
				findings = append(findings, Finding{
					Severity: SeverityCritical,
					Category: "security",
					Rule:     "SEC-002",
					Message: fmt.Sprintf("Container %q in pod %q runs in privileged mode",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Remove privileged mode unless absolutely required. Use specific capabilities instead.",
				})
			}
		}
	}
	return findings
}

func checkNoSecurityContext(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if pod.Phase != "Running" {
			continue
		}
		for _, c := range pod.Containers {
			if !c.HasSecContext {
				findings = append(findings, Finding{
					Severity: SeverityInfo,
					Category: "security",
					Rule:     "SEC-003",
					Message: fmt.Sprintf("Container %q in pod %q has no security context defined",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Define a security context with runAsNonRoot, readOnlyRootFilesystem, and drop ALL capabilities.",
				})
			}
		}
	}
	return findings
}

func checkWritableRootFS(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if c.HasSecContext && !c.ReadOnlyRootFS {
				findings = append(findings, Finding{
					Severity: SeverityInfo,
					Category: "security",
					Rule:     "SEC-004",
					Message: fmt.Sprintf("Container %q in pod %q has a writable root filesystem",
						c.Name, pod.Name),
					Params:      params("container", c.Name, "pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Set readOnlyRootFilesystem: true and use emptyDir volumes for writeable paths.",
				})
			}
		}
	}
	return findings
}

func checkHostNetwork(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if c.HostNetwork {
				findings = append(findings, Finding{
					Severity:    SeverityWarning,
					Category:    "security",
					Rule:        "SEC-005",
					Message:     fmt.Sprintf("Pod %q uses host networking", pod.Name),
					Params:      params("pod", pod.Name),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Avoid hostNetwork unless required for CNI plugins or monitoring agents.",
				})
				break // One finding per pod, not per container.
			}
		}
	}
	return findings
}

// Workload checks

func checkSingleReplicaDeployments(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, dep := range snap.Deployments {
		if dep.Replicas <= 1 {
			findings = append(findings, Finding{
				Severity: SeverityWarning,
				Category: "workloads",
				Rule:     "WRK-001",
				Message: fmt.Sprintf("Deployment %q in %q has only %d replica(s) - no high availability",
					dep.Name, dep.Namespace, dep.Replicas),
				Params:      params("name", dep.Name, "namespace", dep.Namespace, "replicas", strconv.Itoa(int(dep.Replicas))),
				Resource:    ResourceRef{Kind: "Deployment", Name: dep.Name, Namespace: dep.Namespace},
				Remediation: "Scale to at least 2 replicas for high availability.",
			})
		}
	}
	return findings
}

// Networking checks

func checkServicesSelectingNothing(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, svc := range snap.Services {
		if svc.Type == "ExternalName" || len(svc.Selector) == 0 {
			continue // ExternalName services and those without selectors have no pods to find.
		}
		if selectsAnything(svc, snap) {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityWarning,
			Category: "networking",
			Rule:     "NET-001",
			Message: fmt.Sprintf("Service %q in %q selects no pods and no Deployment's pods",
				svc.Name, svc.Namespace),
			Params:      params("name", svc.Name, "namespace", svc.Namespace),
			Resource:    ResourceRef{Kind: "Service", Name: svc.Name, Namespace: svc.Namespace},
			Remediation: "Check the Service's selector against the labels of the pods it should send traffic to.",
		})
	}
	return findings
}

// checkRetiredIngressNginx flags each Ingress NGINX controller: the
// Kubernetes project retired it in March 2026, after which it gets "no
// further releases, no bugfixes, and no updates to resolve any security
// vulnerabilities" (kubernetes.io/blog/2025/11/11/ingress-nginx-retirement).
// One finding per workload that runs it. F5's NGINX Ingress Controller
// (nginx/nginx-ingress) is another project and is left alone.
func checkRetiredIngressNginx(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	seen := map[string]bool{}
	for _, pod := range snap.Pods {
		for _, c := range pod.Containers {
			if !isIngressNginxImage(c.Image) {
				continue
			}
			kind, name := controllerOf(pod, snap)
			key := pod.Namespace + "/" + kind + "/" + name
			if seen[key] {
				continue
			}
			seen[key] = true
			findings = append(findings, Finding{
				Severity: SeverityWarning,
				Category: "networking",
				Rule:     "NET-002",
				Message: fmt.Sprintf("%s %q in %q runs Ingress NGINX (%s), which gets no more releases or security fixes",
					kind, name, pod.Namespace, c.Image),
				Params:   params("kind", kind, "name", name, "namespace", pod.Namespace, "image", c.Image),
				Resource: ResourceRef{Kind: kind, Name: name, Namespace: pod.Namespace},
				Remediation: "The Kubernetes project retired Ingress NGINX in March 2026; it keeps working but gets no fixes. " +
					"Move to Gateway API (ingress2gateway converts Ingress objects) or to another Ingress controller.",
			})
			break
		}
	}
	return findings
}

// controllerOf is the workload that runs pod: its owner, with a
// ReplicaSet named after a Deployment in its namespace (name-<hash>)
// taken for that Deployment, or the pod itself without an owner.
func controllerOf(pod PodInfo, snap *ClusterSnapshot) (kind, name string) {
	switch pod.OwnerKind {
	case "":
		return "Pod", pod.Name
	case "ReplicaSet":
		for _, d := range snap.Deployments {
			hash, ok := strings.CutPrefix(pod.OwnerName, d.Name+"-")
			if ok && d.Namespace == pod.Namespace && hash != "" && !strings.Contains(hash, "-") {
				return "Deployment", d.Name
			}
		}
	}
	return pod.OwnerKind, pod.OwnerName
}

// isIngressNginxImage reports whether image is the Kubernetes project's
// Ingress NGINX controller, from its registry or a mirror of it:
// ingress-nginx/controller (and controller-chroot), or the older
// kubernetes-ingress-controller/nginx-ingress-controller.
func isIngressNginxImage(image string) bool {
	repo := image
	if i := strings.Index(repo, "@"); i >= 0 {
		repo = repo[:i]
	}
	if i := strings.LastIndex(repo, ":"); i > strings.LastIndex(repo, "/") {
		repo = repo[:i]
	}
	for _, suffix := range []string{"ingress-nginx/controller", "ingress-nginx/controller-chroot", "kubernetes-ingress-controller/nginx-ingress-controller"} {
		if repo == suffix || strings.HasSuffix(repo, "/"+suffix) {
			return true
		}
	}
	return false
}

// selectsAnything reports whether svc's selector matches a pod in its
// namespace, or a Deployment's selector there (one scaled to zero has no
// pods, yet the Service is right).
func selectsAnything(svc ServiceInfo, snap *ClusterSnapshot) bool {
	for _, pod := range snap.Pods {
		if pod.Namespace == svc.Namespace && podstatus.ServiceSelects(svc.Selector, pod.Labels) {
			return true
		}
	}
	for _, dep := range snap.Deployments {
		if dep.Namespace == svc.Namespace && podstatus.ServiceSelects(svc.Selector, dep.MatchLabels) {
			return true
		}
	}
	return false
}

// Storage checks

func checkReleasedPVs(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pv := range snap.PVs {
		if pv.Phase == "Released" || pv.Phase == "Failed" {
			findings = append(findings, Finding{
				Severity:    SeverityWarning,
				Category:    "storage",
				Rule:        "STR-002",
				Message:     fmt.Sprintf("PV %q is in %s phase", pv.Name, pv.Phase),
				Params:      params("name", pv.Name, "phase", pv.Phase),
				Resource:    ResourceRef{Kind: "PersistentVolume", Name: pv.Name},
				Remediation: "Released PVs retain data but cannot be rebound. Delete or reclaim manually.",
			})
		}
	}
	return findings
}

// PDB checks

func checkNoPDB(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, dep := range snap.Deployments {
		if dep.Replicas <= 1 {
			continue // Single-replica deployments don't benefit from PDBs.
		}
		if slices.ContainsFunc(snap.PDBs, func(pdb PDBInfo) bool { return pdbCovers(pdb, dep) }) {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityInfo,
			Category: "workloads",
			Rule:     "WRK-006",
			Message: fmt.Sprintf("Deployment %q (%d replicas) has no PodDisruptionBudget",
				dep.Name, dep.Replicas),
			Params:      params("name", dep.Name, "replicas", strconv.Itoa(int(dep.Replicas))),
			Resource:    ResourceRef{Kind: "Deployment", Name: dep.Name, Namespace: dep.Namespace},
			Remediation: "Create a PDB to protect availability during voluntary disruptions (node drain, upgrades).",
		})
	}
	return findings
}

// pdbCovers reports whether pdb selects dep's pods, as the eviction API
// would find it: its selector matches their labels.
func pdbCovers(pdb PDBInfo, dep DeploymentInfo) bool {
	if pdb.Namespace != dep.Namespace {
		return false
	}
	podLabels := dep.PodLabels
	if len(podLabels) == 0 {
		podLabels = dep.MatchLabels
	}
	sel := pdb.Selector
	if sel == nil {
		if len(pdb.MatchLabels) == 0 {
			return false
		}
		sel = labels.SelectorFromSet(pdb.MatchLabels)
	}
	return sel.Matches(labels.Set(podLabels))
}

// Unused resource checks (orphan cleanup)

// platformNamespace reports the platform's own namespaces: what reads
// their config is mostly the control plane, through the API, not pods.
func platformNamespace(ns string) bool {
	return ns == "kube-system" || ns == "kube-public" || ns == "kube-node-lease"
}

// platformConfigMaps are ConfigMaps Kubernetes puts in every namespace or
// that the API server reads itself.
var platformConfigMaps = map[string]bool{
	"kube-root-ca.crt":                   true,
	"extension-apiserver-authentication": true,
}

// toolSecretTypes are Secrets tools keep state in rather than config pods
// read: Helm's release records, bootstrap and service account tokens.
var toolSecretTypes = map[string]bool{
	"helm.sh/release.v1":                  true,
	"bootstrap.kubernetes.io/token":       true,
	"kubernetes.io/service-account-token": true,
}

// checkUnusedConfigMaps flags ConfigMaps nothing in their namespace refers
// to: no pod, no workload's pod template (so a workload scaled to zero
// still counts) and no owner.
func checkUnusedConfigMaps(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, cm := range snap.ConfigMaps {
		if platformNamespace(cm.Namespace) || platformConfigMaps[cm.Name] || cm.Owned || snap.Uses[configUse("ConfigMap", cm.Namespace, cm.Name)] {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityInfo,
			Category: "config",
			Rule:     "CFG-001",
			Message: fmt.Sprintf("ConfigMap %q in %q isn't used by any pod or workload in its namespace",
				cm.Name, cm.Namespace),
			Params:      params("name", cm.Name, "namespace", cm.Namespace),
			Resource:    ResourceRef{Kind: "ConfigMap", Name: cm.Name, Namespace: cm.Namespace},
			Remediation: "No pod or pod template mounts it or reads it into its environment. Delete it unless something reads it through the API, such as an operator.",
		})
	}
	return findings
}

// checkUnusedSecrets flags Secrets nothing in their namespace refers to: no
// pod or workload's pod template (volumes, env, image pull secrets), no
// Ingress TLS and no owner. Tool state such as Helm releases is skipped.
func checkUnusedSecrets(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, sec := range snap.Secrets {
		if platformNamespace(sec.Namespace) || toolSecretTypes[sec.Type] || sec.Owned || snap.Uses[configUse("Secret", sec.Namespace, sec.Name)] {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityInfo,
			Category: "config",
			Rule:     "CFG-002",
			Message: fmt.Sprintf("Secret %q in %q isn't used by any pod, workload or Ingress in its namespace",
				sec.Name, sec.Namespace),
			Params:      params("name", sec.Name, "namespace", sec.Namespace),
			Resource:    ResourceRef{Kind: "Secret", Name: sec.Name, Namespace: sec.Namespace},
			Remediation: "No pod or pod template mounts it, reads it into its environment or pulls images with it, and no Ingress serves TLS with it. Delete it unless something reads it through the API, such as an operator.",
		})
	}
	return findings
}
