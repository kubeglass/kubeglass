// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

//
// These checks look for Kubernetes-level indicators of cloud integration
// issues: missing IAM annotations on pods that reference cloud resources,
// use of default service accounts with cloud workloads, and environment
// variables referencing cloud services without matching IAM configuration.

import (
	"strings"
)

// CloudChecks returns the set of cloud-aware best-practice checks.
func CloudChecks() []CheckFunc {
	return []CheckFunc{
		checkCloudEnvWithoutIAM,
		checkDefaultSAWithCloudEnv,
		checkDeprecatedCloudAnnotations,
	}
}

// cloudEnvPrefixes are environment variable name prefixes that indicate
// a container is accessing cloud services.
var cloudEnvPrefixes = []string{
	"AWS_",
	"S3_BUCKET",
	"SQS_QUEUE",
	"SNS_TOPIC",
	"DYNAMODB_TABLE",
	"RDS_",
	"ELASTICACHE_",
	"GOOGLE_CLOUD_",
	"GCP_",
	"GCLOUD_",
	"CLOUDSQL_",
	"PUBSUB_",
	"GCS_BUCKET",
	"BIGQUERY_",
	"AZURE_",
	"COSMOSDB_",
	"SERVICEBUS_",
	"STORAGE_ACCOUNT",
	"DATABASE_URL",
	"REDIS_URL",
	"REDIS_HOST",
}

// iamAnnotations are well-known annotations that bind a pod to a cloud IAM role.
var iamAnnotations = []string{
	// AWS IRSA + EKS Pod Identity.
	"iam.amazonaws.com/role",
	"eks.amazonaws.com/role-arn",
	// GCP Workload Identity.
	"iam.gke.io/gcp-service-account",
	// Azure Workload Identity.
	"azure.workload.identity/client-id",
}

// deprecatedCloudAnnotations maps deprecated annotations to their replacements.
var deprecatedCloudAnnotations = map[string]string{
	"iam.amazonaws.com/role": "eks.amazonaws.com/role-arn (EKS Pod Identity or IRSA v2)",
}

// hasCloudEnvVars checks whether a pod's containers reference cloud services
// via environment variables.
func hasCloudEnvVars(pod PodInfo) bool {
	for _, c := range pod.Containers {
		for _, envName := range c.EnvVarNames {
			upper := strings.ToUpper(envName)
			for _, prefix := range cloudEnvPrefixes {
				if strings.HasPrefix(upper, prefix) {
					return true
				}
			}
		}
	}
	return false
}

// hasIAMAnnotation checks whether the pod has any well-known IAM annotation.
func hasIAMAnnotation(pod PodInfo) bool {
	for _, ann := range iamAnnotations {
		if _, ok := pod.Annotations[ann]; ok {
			return true
		}
	}
	return false
}

// checkCloudEnvWithoutIAM flags pods that reference cloud services via
// environment variables but lack any IAM role annotation, meaning they
// may be using shared/static credentials instead of workload identity.
func checkCloudEnvWithoutIAM(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if !hasCloudEnvVars(pod) {
			continue
		}
		if hasIAMAnnotation(pod) {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityWarning,
			Category: "cloud",
			Rule:     "CLD-001",
			Message:  "Pod references cloud services but has no IAM role annotation - may be using static credentials.",
			Resource: ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
			Remediation: "Add a workload identity annotation (e.g. eks.amazonaws.com/role-arn, " +
				"iam.gke.io/gcp-service-account, or azure.workload.identity/client-id) to bind " +
				"the pod's service account to a cloud IAM role.",
		})
	}
	return findings
}

// checkDefaultSAWithCloudEnv flags pods that use the default service account
// while referencing cloud services. This is a security risk because workload
// identity bindings should target dedicated service accounts.
func checkDefaultSAWithCloudEnv(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		if !hasCloudEnvVars(pod) {
			continue
		}
		if pod.ServiceAccount != "default" && pod.ServiceAccount != "" {
			continue
		}
		findings = append(findings, Finding{
			Severity: SeverityWarning,
			Category: "cloud",
			Rule:     "CLD-002",
			Message:  "Pod accessing cloud services uses the default ServiceAccount - workload identity requires a dedicated SA.",
			Resource: ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
			Remediation: "Create a dedicated ServiceAccount, annotate it with the IAM role, " +
				"and set spec.serviceAccountName on the pod.",
		})
	}
	return findings
}

// checkDeprecatedCloudAnnotations flags pods using deprecated cloud IAM
// annotations that should be migrated to newer equivalents.
func checkDeprecatedCloudAnnotations(snap *ClusterSnapshot) []Finding {
	var findings []Finding
	for _, pod := range snap.Pods {
		for ann, replacement := range deprecatedCloudAnnotations {
			if _, ok := pod.Annotations[ann]; ok {
				findings = append(findings, Finding{
					Severity:    SeverityInfo,
					Category:    "cloud",
					Rule:        "CLD-003",
					Message:     "Pod uses deprecated IAM annotation \"" + ann + "\".",
					Params:      params("annotation", ann),
					Resource:    ResourceRef{Kind: "Pod", Name: pod.Name, Namespace: pod.Namespace},
					Remediation: "Migrate to " + replacement + " for improved security and pod identity support.",
				})
			}
		}
	}
	return findings
}
