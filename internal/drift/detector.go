// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/kubeglass/kubeglass/internal/inventory"
	"github.com/kubeglass/kubeglass/internal/store"
)

// OperatorVersionDrift checks for operator version mismatches across clusters.
type OperatorVersionDrift struct {
	Config DetectorConfig
}

// Name implements [Detector].
func (d *OperatorVersionDrift) Name() string { return "operator-version" }

// Detect implements [Detector].
func (d *OperatorVersionDrift) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding

	if unread(ref, inventory.PartOperators) {
		return nil, nil
	}
	// Build reference operator map: name -> version.
	refOps := make(map[string]string)
	for _, op := range ref.Operators {
		refOps[op.Name] = op.Version
	}

	for ctxName, target := range targets {
		if unread(target, inventory.PartOperators) {
			continue
		}
		targetOps := make(map[string]string)
		for _, op := range target.Operators {
			targetOps[op.Name] = op.Version
		}

		// Check each reference operator.
		for name, refVer := range refOps {
			targetVer, exists := targetOps[name]
			if !exists {
				findings = append(findings, store.DriftFinding{
					Resource:      "operators.coreos.com/v1alpha1/clusterserviceversions",
					Name:          name,
					Severity:      SeverityWarning,
					SourceCluster: ref.ContextName,
					TargetCluster: ctxName,
					Differences: []store.FieldDiff{{
						Path: "presence", Type: "removed",
						SourceValue: refVer,
					}},
				})
				continue
			}
			if refVer != targetVer && refVer != "" && targetVer != "" {
				severity := classifyVersionDrift(refVer, targetVer)
				findings = append(findings, store.DriftFinding{
					Resource:      "operators.coreos.com/v1alpha1/clusterserviceversions",
					Name:          name,
					Severity:      severity,
					SourceCluster: ref.ContextName,
					TargetCluster: ctxName,
					Differences: []store.FieldDiff{{
						Path: "spec.version", Type: "changed",
						SourceValue: refVer, TargetValue: targetVer,
					}},
				})
			}
		}

		// Operators in target but not reference.
		for name, targetVer := range targetOps {
			if _, exists := refOps[name]; !exists {
				findings = append(findings, store.DriftFinding{
					Resource:      "operators.coreos.com/v1alpha1/clusterserviceversions",
					Name:          name,
					Severity:      SeverityInfo,
					SourceCluster: ref.ContextName,
					TargetCluster: ctxName,
					Differences: []store.FieldDiff{{
						Path: "presence", Type: "added",
						TargetValue: targetVer,
					}},
				})
			}
		}
	}

	return findings, nil
}

// HelmReleaseDrift compares Helm release versions and config hashes.
type HelmReleaseDrift struct{}

// Name implements [Detector].
func (d *HelmReleaseDrift) Name() string { return "helm-release" }

// Detect implements [Detector].
func (d *HelmReleaseDrift) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding
	if unread(ref, inventory.PartHelm) {
		// What the reference has is unknown: nothing to compare with.
		return nil, nil
	}

	type helmKey struct{ name, ns string }
	refReleases := make(map[helmKey]*inventory.HelmRelease)
	for i := range ref.HelmReleases {
		hr := &ref.HelmReleases[i]
		refReleases[helmKey{hr.Name, hr.Namespace}] = hr
	}

	for ctxName, target := range targets {
		if unread(target, inventory.PartHelm) {
			// Unknown, not missing.
			continue
		}
		targetReleases := make(map[helmKey]*inventory.HelmRelease)
		for i := range target.HelmReleases {
			hr := &target.HelmReleases[i]
			targetReleases[helmKey{hr.Name, hr.Namespace}] = hr
		}

		for key, refHR := range refReleases {
			targetHR, exists := targetReleases[key]
			if !exists {
				findings = append(findings, store.DriftFinding{
					Resource: "helm-release", Name: key.name, Namespace: key.ns,
					Severity: SeverityWarning, SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{{Path: "presence", Type: "removed", SourceValue: refHR.ChartVersion}},
				})
				continue
			}

			var diffs []store.FieldDiff
			if refHR.ChartVersion != targetHR.ChartVersion {
				diffs = append(diffs, store.FieldDiff{
					Path: "chartVersion", Type: "changed",
					SourceValue: refHR.ChartVersion, TargetValue: targetHR.ChartVersion,
				})
			}
			if refHR.AppVersion != targetHR.AppVersion {
				diffs = append(diffs, store.FieldDiff{
					Path: "appVersion", Type: "changed",
					SourceValue: refHR.AppVersion, TargetValue: targetHR.AppVersion,
				})
			}
			if refHR.ValuesHash != "" && targetHR.ValuesHash != "" && refHR.ValuesHash != targetHR.ValuesHash {
				diffs = append(diffs, store.FieldDiff{
					Path: "valuesHash", Type: "changed",
					SourceValue: refHR.ValuesHash, TargetValue: targetHR.ValuesHash,
				})
			}

			if len(diffs) > 0 {
				severity := SeverityWarning
				for _, diff := range diffs {
					if diff.Path == "chartVersion" {
						severity = classifyVersionDrift(
							fmt.Sprint(diff.SourceValue), fmt.Sprint(diff.TargetValue),
						)
					}
				}
				findings = append(findings, store.DriftFinding{
					Resource: "helm-release", Name: key.name, Namespace: key.ns,
					Severity: severity, SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: diffs,
				})
			}
		}
	}

	return findings, nil
}

// CRDSchemaDrift compares CRD versions across clusters.
type CRDSchemaDrift struct{}

// Name implements [Detector].
func (d *CRDSchemaDrift) Name() string { return "crd-schema" }

// Detect implements [Detector].
func (d *CRDSchemaDrift) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding

	if unread(ref, inventory.PartCRDs) {
		return nil, nil
	}
	type crdKey struct{ group, kind string }
	refCRDs := make(map[crdKey]*inventory.InstalledCRD)
	for i := range ref.CRDs {
		crd := &ref.CRDs[i]
		refCRDs[crdKey{crd.Group, crd.Kind}] = crd
	}

	for ctxName, target := range targets {
		if unread(target, inventory.PartCRDs) {
			continue
		}
		targetCRDs := make(map[crdKey]*inventory.InstalledCRD)
		for i := range target.CRDs {
			crd := &target.CRDs[i]
			targetCRDs[crdKey{crd.Group, crd.Kind}] = crd
		}

		for key, refCRD := range refCRDs {
			targetCRD, exists := targetCRDs[key]
			if !exists {
				findings = append(findings, store.DriftFinding{
					Resource: "apiextensions.k8s.io/v1/customresourcedefinitions",
					Name:     key.group + "/" + key.kind, Severity: SeverityWarning,
					SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{{Path: "presence", Type: "removed"}},
				})
				continue
			}

			if refCRD.StoredVersion != targetCRD.StoredVersion {
				findings = append(findings, store.DriftFinding{
					Resource: "apiextensions.k8s.io/v1/customresourcedefinitions",
					Name:     key.group + "/" + key.kind, Severity: SeverityWarning,
					SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{{
						Path: "storedVersion", Type: "changed",
						SourceValue: refCRD.StoredVersion, TargetValue: targetCRD.StoredVersion,
					}},
				})
			}
		}
	}

	return findings, nil
}

// K8sVersionSkew flags clusters running different K8s minor versions.
type K8sVersionSkew struct {
	MaxSkew int
}

// Name implements [Detector].
func (d *K8sVersionSkew) Name() string { return "k8s-version-skew" }

// Detect implements [Detector].
func (d *K8sVersionSkew) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding

	refMinor := parseMinorVersion(ref.KubernetesVersion)

	for ctxName, target := range targets {
		targetMinor := parseMinorVersion(target.KubernetesVersion)
		if refMinor == 0 || targetMinor == 0 {
			continue
		}

		skew := refMinor - targetMinor
		if skew < 0 {
			skew = -skew
		}

		maxSkew := d.MaxSkew
		if maxSkew == 0 {
			maxSkew = 1
		}

		if skew > 0 {
			severity := SeverityInfo
			if skew > maxSkew {
				severity = SeverityWarning
			}
			if skew > maxSkew+1 {
				severity = SeverityCritical
			}

			findings = append(findings, store.DriftFinding{
				Resource: "kubernetes-version", Name: "cluster-version",
				Severity: severity, SourceCluster: ref.ContextName, TargetCluster: ctxName,
				Differences: []store.FieldDiff{{
					Path: "version", Type: "changed",
					SourceValue: ref.KubernetesVersion, TargetValue: target.KubernetesVersion,
				}},
			})
		}
	}

	return findings, nil
}

// GitOpsSyncDrift compares ArgoCD/Flux sync status across clusters.
type GitOpsSyncDrift struct{}

// Name implements [Detector].
func (d *GitOpsSyncDrift) Name() string { return "gitops-sync" }

// Detect implements [Detector].
func (d *GitOpsSyncDrift) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding

	refApps := make(map[string]*inventory.GitOpsApp)
	for i := range ref.GitOpsApps {
		app := &ref.GitOpsApps[i]
		refApps[app.Name+"/"+app.Namespace] = app
	}

	for ctxName, target := range targets {
		if unread(target, inventory.PartGitOps) {
			continue
		}
		for _, app := range target.GitOpsApps {
			// Flag OutOfSync or Degraded apps.
			if app.SyncStatus == "OutOfSync" || app.HealthStatus == "Degraded" {
				findings = append(findings, store.DriftFinding{
					Resource: "gitops-app", Name: app.Name, Namespace: app.Namespace,
					Severity: SeverityWarning, SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{
						{Path: "syncStatus", Type: "changed", SourceValue: "Synced", TargetValue: app.SyncStatus},
						{Path: "healthStatus", Type: "changed", SourceValue: "Healthy", TargetValue: app.HealthStatus},
					},
				})
			}

			// Check revision drift against reference.
			if refApp, ok := refApps[app.Name+"/"+app.Namespace]; ok {
				if refApp.ActualRevision != "" && app.ActualRevision != "" && refApp.ActualRevision != app.ActualRevision {
					findings = append(findings, store.DriftFinding{
						Resource: "gitops-app", Name: app.Name, Namespace: app.Namespace,
						Severity: SeverityInfo, SourceCluster: ref.ContextName, TargetCluster: ctxName,
						Differences: []store.FieldDiff{{
							Path: "actualRevision", Type: "changed",
							SourceValue: refApp.ActualRevision, TargetValue: app.ActualRevision,
						}},
					})
				}
			}
		}
	}

	return findings, nil
}

// AddonPresenceDrift flags add-ons present in some clusters but not others.
type AddonPresenceDrift struct{}

// Name implements [Detector].
func (d *AddonPresenceDrift) Name() string { return "addon-presence" }

// Detect implements [Detector].
func (d *AddonPresenceDrift) Detect(_ context.Context, ref *inventory.ClusterInventory, targets map[string]*inventory.ClusterInventory) ([]store.DriftFinding, error) {
	var findings []store.DriftFinding

	refAddons := make(map[string]*inventory.DetectedAddon)
	for i := range ref.Addons {
		a := &ref.Addons[i]
		refAddons[a.Name] = a
	}

	for ctxName, target := range targets {
		targetAddons := make(map[string]*inventory.DetectedAddon)
		for i := range target.Addons {
			a := &target.Addons[i]
			targetAddons[a.Name] = a
		}

		// Add-ons in reference but not target.
		for name := range refAddons {
			if _, ok := targetAddons[name]; !ok {
				findings = append(findings, store.DriftFinding{
					Resource: "addon", Name: name, Severity: SeverityWarning,
					SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{{Path: "presence", Type: "removed"}},
				})
			}
		}

		// Add-ons in target but not reference.
		for name := range targetAddons {
			if _, ok := refAddons[name]; !ok {
				findings = append(findings, store.DriftFinding{
					Resource: "addon", Name: name, Severity: SeverityInfo,
					SourceCluster: ref.ContextName, TargetCluster: ctxName,
					Differences: []store.FieldDiff{{Path: "presence", Type: "added"}},
				})
			}
		}

		// Version differences for add-ons present in both.
		for name, refA := range refAddons {
			if targetA, ok := targetAddons[name]; ok {
				if refA.Version != "" && targetA.Version != "" && refA.Version != targetA.Version {
					findings = append(findings, store.DriftFinding{
						Resource: "addon", Name: name, Severity: SeverityInfo,
						SourceCluster: ref.ContextName, TargetCluster: ctxName,
						Differences: []store.FieldDiff{{
							Path: "version", Type: "changed",
							SourceValue: refA.Version, TargetValue: targetA.Version,
						}},
					})
				}
			}
		}
	}

	return findings, nil
}

// classifyVersionDrift classifies severity based on semver comparison.
// Major version diff -> critical, minor -> warning, patch -> info.
func classifyVersionDrift(source, target string) string {
	sMajor, sMinor, _ := parseSemver(source)
	tMajor, tMinor, _ := parseSemver(target)

	if sMajor != tMajor {
		return SeverityCritical
	}
	if sMinor != tMinor {
		return SeverityWarning
	}
	return SeverityInfo
}

// parseSemver extracts major, minor, patch from a version string.
func parseSemver(v string) (major, minor, patch int) {
	v = strings.TrimPrefix(v, "v")
	parts := strings.SplitN(v, ".", 3)
	// Missing or non-numeric parts count as 0.
	if len(parts) >= 1 {
		major, _ = strconv.Atoi(parts[0])
	}
	if len(parts) >= 2 {
		minor, _ = strconv.Atoi(parts[1])
	}
	if len(parts) >= 3 {
		// Handle pre-release suffixes like "1.2.3-rc1".
		patch, _ = strconv.Atoi(strings.SplitN(parts[2], "-", 2)[0])
	}
	return major, minor, patch
}

// parseMinorVersion extracts the minor version number from a K8s version string.
func parseMinorVersion(v string) int {
	_, minor, _ := parseSemver(v)
	return minor
}

// unread reports whether inv's part couldn't be read, so it is unknown
// there, not empty: a detector compares nothing of it.
func unread(inv *inventory.ClusterInventory, part string) bool {
	return inv != nil && inv.Unread[part] != ""
}
