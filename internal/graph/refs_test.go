// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package graph

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/utils/ptr"
)

func TestSpecRefs(t *testing.T) {
	local := func(name string) corev1.LocalObjectReference { return corev1.LocalObjectReference{Name: name} }
	spec := &corev1.PodSpec{
		ServiceAccountName: "runner",
		ImagePullSecrets:   []corev1.LocalObjectReference{local("registry")},
		Volumes: []corev1.Volume{
			{VolumeSource: corev1.VolumeSource{Secret: &corev1.SecretVolumeSource{SecretName: "tls"}}},
			{VolumeSource: corev1.VolumeSource{PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{ClaimName: "data"}}},
			{VolumeSource: corev1.VolumeSource{Projected: &corev1.ProjectedVolumeSource{Sources: []corev1.VolumeProjection{
				{ConfigMap: &corev1.ConfigMapProjection{LocalObjectReference: local("kube-root-ca.crt")}},
				{ConfigMap: &corev1.ConfigMapProjection{LocalObjectReference: local("bundle")}},
			}}}},
		},
		InitContainers: []corev1.Container{{EnvFrom: []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: local("env"), Optional: ptr.To(true)}}}}},
		Containers: []corev1.Container{{Env: []corev1.EnvVar{
			{ValueFrom: &corev1.EnvVarSource{ConfigMapKeyRef: &corev1.ConfigMapKeySelector{LocalObjectReference: local("settings")}}},
			{ValueFrom: &corev1.EnvVarSource{FieldRef: &corev1.ObjectFieldSelector{FieldPath: "metadata.name"}}},
		}}},
	}
	want := []SpecRef{
		{Kind: "Secret", Name: "tls", Via: ViaVolume},
		{Kind: "PersistentVolumeClaim", Name: "data", Via: ViaVolume},
		{Kind: "ConfigMap", Name: "bundle", Via: ViaVolume},
		{Kind: "ConfigMap", Name: "env", Via: ViaEnvFrom, Optional: true},
		{Kind: "ConfigMap", Name: "settings", Via: ViaEnv},
		{Kind: "Secret", Name: "registry", Via: ViaImagePullSecret},
		{Kind: "ServiceAccount", Name: "runner", Via: ViaServiceAccount},
	}
	if got := SpecRefs(spec); !slices.Equal(got, want) {
		t.Errorf("SpecRefs =\n%+v\nwant\n%+v", got, want)
	}
	if got := SpecRefs(&corev1.PodSpec{ServiceAccountName: "default"}); len(got) != 0 {
		t.Errorf("default account = %+v", got)
	}
}

func TestIngressServices(t *testing.T) {
	backend := func(name string) networkingv1.IngressBackend {
		return networkingv1.IngressBackend{Service: &networkingv1.IngressServiceBackend{Name: name}}
	}
	def := backend("fallback")
	ing := &networkingv1.Ingress{Spec: networkingv1.IngressSpec{
		DefaultBackend: &def,
		Rules: []networkingv1.IngressRule{
			{Host: "a.example.com", IngressRuleValue: networkingv1.IngressRuleValue{HTTP: &networkingv1.HTTPIngressRuleValue{Paths: []networkingv1.HTTPIngressPath{
				{Backend: backend("web")},
				{Backend: backend("api")},
				{Backend: backend("web")},
				{Backend: networkingv1.IngressBackend{Resource: &corev1.TypedLocalObjectReference{Kind: "Bucket", Name: "static"}}},
			}}}},
			{Host: "a.example.com"},
			{Host: "b.example.com"},
		},
		TLS: []networkingv1.IngressTLS{{SecretName: "cert"}, {SecretName: "cert"}, {}},
	}}
	if got := IngressServices(ing); !slices.Equal(got, []string{"fallback", "web", "api"}) {
		t.Errorf("services = %v", got)
	}
	if got := IngressHosts(ing); !slices.Equal(got, []string{"a.example.com", "b.example.com"}) {
		t.Errorf("hosts = %v", got)
	}
	if got := IngressTLSSecrets(ing); !slices.Equal(got, []string{"cert"}) {
		t.Errorf("tls = %v", got)
	}
}

func TestRouteRefs(t *testing.T) {
	route := &unstructured.Unstructured{Object: map[string]any{
		"metadata": map[string]any{"name": "r", "namespace": "shop"},
		"spec": map[string]any{
			"parentRefs": []any{
				map[string]any{"name": "gw"},
				map[string]any{"name": "shared", "namespace": "infra", "kind": "Gateway", "group": "gateway.networking.k8s.io"},
				map[string]any{"name": "svc-parent", "kind": "Service", "group": ""},
			},
			"rules": []any{
				map[string]any{"backendRefs": []any{map[string]any{"name": "web"}, map[string]any{"name": "auth", "namespace": "id"}}},
				map[string]any{"backendRefs": []any{map[string]any{"name": "web"}, map[string]any{"name": "bucket", "kind": "Bucket", "group": "storage.example.com"}}},
			},
		},
	}}
	if got := RouteBackends(route); !slices.Equal(got, []ObjectRef{{"shop", "web"}, {"id", "auth"}}) {
		t.Errorf("backends = %v", got)
	}
	if got := RouteParents(route); !slices.Equal(got, []ObjectRef{{"shop", "gw"}, {"infra", "shared"}}) {
		t.Errorf("parents = %v", got)
	}
	gw := &unstructured.Unstructured{Object: map[string]any{
		"metadata": map[string]any{"name": "gw", "namespace": "infra"},
		"spec": map[string]any{"listeners": []any{
			map[string]any{"tls": map[string]any{"certificateRefs": []any{map[string]any{"name": "cert"}, map[string]any{"name": "other", "namespace": "certs", "kind": "Secret"}}}},
			map[string]any{"name": "plain"},
		}},
	}}
	if got := GatewayCertificates(gw); !slices.Equal(got, []ObjectRef{{"infra", "cert"}, {"certs", "other"}}) {
		t.Errorf("certificates = %v", got)
	}
}

func TestAppOf(t *testing.T) {
	cases := []struct {
		meta metav1.ObjectMeta
		want App
		key  string
	}{
		{metav1.ObjectMeta{Name: "web-api", Annotations: map[string]string{"meta.helm.sh/release-name": "web"}, Labels: map[string]string{"app": "x"}}, App{"web", "helm"}, "ns/web@helm"},
		{metav1.ObjectMeta{Name: "a", Annotations: map[string]string{"meta.helm.sh/release-name": "web"}, Labels: map[string]string{"helm.toolkit.fluxcd.io/name": "web"}}, App{"web", "flux"}, "ns/web@flux"},
		{metav1.ObjectMeta{Name: "a", Annotations: map[string]string{"argocd.argoproj.io/tracking-id": "shop:apps/Deployment:ns/a"}}, App{"shop", "argocd"}, "ns/shop@argocd"},
		{metav1.ObjectMeta{Name: "a", Labels: map[string]string{"app": "x", "app.kubernetes.io/part-of": "store"}}, App{"store", ""}, "ns/store"},
		{metav1.ObjectMeta{Name: "a", Labels: map[string]string{"kustomize.toolkit.fluxcd.io/name": "apps"}}, App{"a", "flux"}, "ns/a@flux"},
		{metav1.ObjectMeta{Name: "lonely"}, App{"lonely", ""}, "ns/lonely"},
	}
	for _, c := range cases {
		got := AppOf(&c.meta)
		if got != c.want || AppKey("ns", got) != c.key {
			t.Errorf("%+v: got %+v %q, want %+v %q", c.meta, got, AppKey("ns", got), c.want, c.key)
		}
	}
}
