// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"testing"
)

// CLD-001: Cloud env vars without IAM annotation

func TestCheckCloudEnvWithoutIAM_Flagged(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "app-pod", Namespace: "default",
			Containers: []ContainerInfo{{
				Name:        "app",
				EnvVarNames: []string{"AWS_REGION", "S3_BUCKET_NAME", "PORT"},
			}},
		}},
	}
	findings := checkCloudEnvWithoutIAM(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "CLD-001" {
		t.Errorf("expected rule CLD-001, got %q", findings[0].Rule)
	}
	if findings[0].Severity != SeverityWarning {
		t.Errorf("expected warning severity, got %q", findings[0].Severity)
	}
}

func TestCheckCloudEnvWithoutIAM_HasAnnotation(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "app-pod", Namespace: "default",
			Annotations: map[string]string{
				"eks.amazonaws.com/role-arn": "arn:aws:iam::123456789012:role/my-role",
			},
			Containers: []ContainerInfo{{
				Name:        "app",
				EnvVarNames: []string{"AWS_REGION", "DATABASE_URL"},
			}},
		}},
	}
	findings := checkCloudEnvWithoutIAM(snap)
	if len(findings) != 0 {
		t.Fatalf("expected no findings (has IAM annotation), got %d", len(findings))
	}
}

func TestCheckCloudEnvWithoutIAM_NoCloudEnv(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "web-pod", Namespace: "default",
			Containers: []ContainerInfo{{
				Name:        "web",
				EnvVarNames: []string{"PORT", "NODE_ENV", "LOG_LEVEL"},
			}},
		}},
	}
	findings := checkCloudEnvWithoutIAM(snap)
	if len(findings) != 0 {
		t.Fatalf("expected no findings (no cloud env), got %d", len(findings))
	}
}

// CLD-002: Default SA with cloud env vars

func TestCheckDefaultSAWithCloudEnv_Flagged(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "app-pod", Namespace: "default",
			ServiceAccount: "default",
			Containers: []ContainerInfo{{
				Name:        "app",
				EnvVarNames: []string{"GOOGLE_CLOUD_PROJECT", "PUBSUB_TOPIC"},
			}},
		}},
	}
	findings := checkDefaultSAWithCloudEnv(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "CLD-002" {
		t.Errorf("expected rule CLD-002, got %q", findings[0].Rule)
	}
}

func TestCheckDefaultSAWithCloudEnv_DedicatedSA(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "app-pod", Namespace: "default",
			ServiceAccount: "my-app-sa",
			Containers: []ContainerInfo{{
				Name:        "app",
				EnvVarNames: []string{"AZURE_STORAGE_ACCOUNT", "COSMOSDB_ENDPOINT"},
			}},
		}},
	}
	findings := checkDefaultSAWithCloudEnv(snap)
	if len(findings) != 0 {
		t.Fatalf("expected no findings (dedicated SA), got %d", len(findings))
	}
}

// CLD-003: Deprecated cloud annotations

func TestCheckDeprecatedCloudAnnotations_Flagged(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "legacy-pod", Namespace: "default",
			Annotations: map[string]string{
				"iam.amazonaws.com/role": "my-legacy-role",
			},
		}},
	}
	findings := checkDeprecatedCloudAnnotations(snap)
	if len(findings) != 1 {
		t.Fatalf("expected 1 finding, got %d", len(findings))
	}
	if findings[0].Rule != "CLD-003" {
		t.Errorf("expected rule CLD-003, got %q", findings[0].Rule)
	}
	if findings[0].Severity != SeverityInfo {
		t.Errorf("expected info severity, got %q", findings[0].Severity)
	}
}

func TestCheckDeprecatedCloudAnnotations_Clean(t *testing.T) {
	t.Parallel()
	snap := &ClusterSnapshot{
		Pods: []PodInfo{{
			Name: "modern-pod", Namespace: "default",
			Annotations: map[string]string{
				"eks.amazonaws.com/role-arn": "arn:aws:iam::123456789012:role/modern-role",
			},
		}},
	}
	findings := checkDeprecatedCloudAnnotations(snap)
	if len(findings) != 0 {
		t.Fatalf("expected no findings (modern annotation), got %d", len(findings))
	}
}

func TestCloudChecks_RegisteredInAllChecks(t *testing.T) {
	t.Parallel()
	allChecks := AllChecks()
	cloudChecks := CloudChecks()
	if len(cloudChecks) == 0 {
		t.Fatal("expected at least one cloud check")
	}
	// Make sure AllChecks count includes cloud checks.
	if len(allChecks) < len(cloudChecks) {
		t.Errorf("AllChecks has %d checks, but CloudChecks has %d - cloud checks not registered",
			len(allChecks), len(cloudChecks))
	}
}
