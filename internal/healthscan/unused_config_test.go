// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package healthscan

import (
	"context"
	"slices"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/utils/ptr"
)

// Only ConfigMaps and Secrets nothing refers to are flagged: not those a
// pod, a workload's template (scaled to zero or not), a CronJob or an
// Ingress uses, nor owned ones or tool state.
func TestUnusedConfigIsWhatNothingUses(t *testing.T) {
	t.Parallel()
	meta := func(name string) metav1.ObjectMeta { return metav1.ObjectMeta{Name: name, Namespace: "shop"} }
	cm := func(name string) *corev1.ConfigMap { return &corev1.ConfigMap{ObjectMeta: meta(name)} }
	secret := func(name string, typ corev1.SecretType) *corev1.Secret {
		return &corev1.Secret{ObjectMeta: meta(name), Type: typ}
	}
	keyRef := func(cmName, secretName string) []corev1.EnvVar {
		return []corev1.EnvVar{
			{Name: "A", ValueFrom: &corev1.EnvVarSource{ConfigMapKeyRef: &corev1.ConfigMapKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: cmName}, Key: "a"}}},
			{Name: "B", ValueFrom: &corev1.EnvVarSource{SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: secretName}, Key: "b"}}},
		}
	}
	podSpec := corev1.PodSpec{
		ImagePullSecrets: []corev1.LocalObjectReference{{Name: "registry"}},
		Volumes: []corev1.Volume{
			{Name: "cfg", VolumeSource: corev1.VolumeSource{ConfigMap: &corev1.ConfigMapVolumeSource{LocalObjectReference: corev1.LocalObjectReference{Name: "pod-volume"}}}},
			{Name: "all", VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{
				{Secret: &corev1.SecretProjection{LocalObjectReference: corev1.LocalObjectReference{Name: "projected-secret"}}},
			}}}},
		},
		InitContainers: []corev1.Container{{Name: "init", Image: "i:1", EnvFrom: []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "init-env"}}}}}},
		Containers:     []corev1.Container{{Name: "app", Image: "a:1"}},
	}
	scaledToZero := &appsv1.Deployment{ObjectMeta: meta("idle"), Spec: appsv1.DeploymentSpec{
		Replicas: ptr.To[int32](0),
		Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "a:1", EnvFrom: []corev1.EnvFromSource{
			{SecretRef: &corev1.SecretEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: "idle-env"}}},
		}}}}},
	}}
	cron := &batchv1.CronJob{ObjectMeta: meta("nightly"), Spec: batchv1.CronJobSpec{JobTemplate: batchv1.JobTemplateSpec{Spec: batchv1.JobSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
		Containers: []corev1.Container{{Name: "job", Image: "j:1", Env: keyRef("cron-cm", "cron-secret")}},
	}}}}}}
	ingress := &networkingv1.Ingress{ObjectMeta: meta("web"), Spec: networkingv1.IngressSpec{TLS: []networkingv1.IngressTLS{{SecretName: "web-tls"}}}}
	owned := cm("owned")
	owned.OwnerReferences = []metav1.OwnerReference{{APIVersion: "v1", Kind: "ConfigMap", Name: "x", UID: "u"}}

	objs := []runtime.Object{
		&corev1.Pod{ObjectMeta: meta("web-1"), Spec: podSpec},
		scaledToZero, cron, ingress, owned,
		cm("pod-volume"), cm("init-env"), cm("cron-cm"), cm("kube-root-ca.crt"), cm("leftover"),
		secret("registry", corev1.SecretTypeDockerConfigJson), secret("projected-secret", corev1.SecretTypeOpaque),
		secret("idle-env", corev1.SecretTypeOpaque), secret("cron-secret", corev1.SecretTypeOpaque),
		secret("web-tls", corev1.SecretTypeTLS), secret("sh.helm.release.v1.web.v1", "helm.sh/release.v1"),
		secret("old-password", corev1.SecretTypeOpaque),
		&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "elsewhere", Namespace: "other"}},
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "other-1", Namespace: "other"}, Spec: podSpec},
	}
	res, err := NewScanner(fake.NewClientset(objs...)).Scan(context.Background(), ScanOptions{Categories: []string{"config"}})
	if err != nil {
		t.Fatal(err)
	}
	var flagged []string
	for _, f := range res.Findings {
		flagged = append(flagged, f.Rule+" "+f.Resource.Namespace+"/"+f.Resource.Name)
	}
	slices.Sort(flagged)
	// The pod in "other" uses its own namespace's config, not "shop"'s, and
	// "elsewhere" isn't its name.
	want := []string{"CFG-001 other/elsewhere", "CFG-001 shop/leftover", "CFG-002 shop/old-password"}
	if !slices.Equal(flagged, want) {
		t.Errorf("flagged = %v, want %v", flagged, want)
	}
}
