// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package graph

import (
	"slices"
	"strings"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// How a pod spec refers to something, for SpecRefs.
const (
	ViaVolume          = "volume"
	ViaEnv             = "env"
	ViaEnvFrom         = "envFrom"
	ViaImagePullSecret = "imagePullSecret"
	ViaServiceAccount  = "serviceAccount"
)

// SpecRef is an object in the pod's namespace that a pod spec refers to.
type SpecRef struct {
	Kind string // ConfigMap, Secret, PersistentVolumeClaim or ServiceAccount
	Name string
	Via  string
	// Optional references don't stop the pod when the object is missing.
	Optional bool
}

// injectedConfigMaps are put in every pod's projected service account
// volume by the API server; they say nothing about the application.
var injectedConfigMaps = map[string]bool{"kube-root-ca.crt": true, "openshift-service-ca.crt": true}

// SpecRefs lists what a pod spec refers to, as web/src/lib/used-by.ts
// reads it: volumes (ConfigMap, Secret, projected sources, claims), the
// containers' env and envFrom, image pull secrets and the service account.
// The default service account is left out, since every pod has it.
func SpecRefs(spec *corev1.PodSpec) []SpecRef {
	if spec == nil {
		return nil
	}
	var out []SpecRef
	seen := map[SpecRef]bool{}
	add := func(kind, name, via string, optional *bool) {
		ref := SpecRef{Kind: kind, Name: name, Via: via, Optional: optional != nil && *optional}
		if name != "" && !seen[ref] {
			seen[ref] = true
			out = append(out, ref)
		}
	}
	for _, v := range spec.Volumes {
		switch {
		case v.ConfigMap != nil:
			add("ConfigMap", v.ConfigMap.Name, ViaVolume, v.ConfigMap.Optional)
		case v.Secret != nil:
			add("Secret", v.Secret.SecretName, ViaVolume, v.Secret.Optional)
		case v.PersistentVolumeClaim != nil:
			add("PersistentVolumeClaim", v.PersistentVolumeClaim.ClaimName, ViaVolume, nil)
		case v.Projected != nil:
			for _, src := range v.Projected.Sources {
				if src.ConfigMap != nil && !injectedConfigMaps[src.ConfigMap.Name] {
					add("ConfigMap", src.ConfigMap.Name, ViaVolume, src.ConfigMap.Optional)
				}
				if src.Secret != nil {
					add("Secret", src.Secret.Name, ViaVolume, src.Secret.Optional)
				}
			}
		}
	}
	for _, c := range slices.Concat(spec.InitContainers, spec.Containers) {
		for _, e := range c.EnvFrom {
			if e.ConfigMapRef != nil {
				add("ConfigMap", e.ConfigMapRef.Name, ViaEnvFrom, e.ConfigMapRef.Optional)
			}
			if e.SecretRef != nil {
				add("Secret", e.SecretRef.Name, ViaEnvFrom, e.SecretRef.Optional)
			}
		}
		for _, e := range c.Env {
			if e.ValueFrom == nil {
				continue
			}
			if r := e.ValueFrom.ConfigMapKeyRef; r != nil {
				add("ConfigMap", r.Name, ViaEnv, r.Optional)
			}
			if r := e.ValueFrom.SecretKeyRef; r != nil {
				add("Secret", r.Name, ViaEnv, r.Optional)
			}
		}
	}
	for _, s := range spec.ImagePullSecrets {
		add("Secret", s.Name, ViaImagePullSecret, nil)
	}
	if sa := spec.ServiceAccountName; sa != "" && sa != "default" {
		add("ServiceAccount", sa, ViaServiceAccount, nil)
	}
	return out
}

// IngressServices are the Services an Ingress sends traffic to: its
// default backend and every path's, in order, without repeats.
func IngressServices(ing *networkingv1.Ingress) []string {
	var out []string
	add := func(b *networkingv1.IngressBackend) {
		if b != nil && b.Service != nil && b.Service.Name != "" && !slices.Contains(out, b.Service.Name) {
			out = append(out, b.Service.Name)
		}
	}
	add(ing.Spec.DefaultBackend)
	for _, rule := range ing.Spec.Rules {
		if rule.HTTP == nil {
			continue
		}
		for i := range rule.HTTP.Paths {
			add(&rule.HTTP.Paths[i].Backend)
		}
	}
	return out
}

// IngressTLSSecrets are the Secrets an Ingress serves its certificates from.
func IngressTLSSecrets(ing *networkingv1.Ingress) []string {
	var out []string
	for _, tls := range ing.Spec.TLS {
		if tls.SecretName != "" && !slices.Contains(out, tls.SecretName) {
			out = append(out, tls.SecretName)
		}
	}
	return out
}

// IngressHosts are the hosts an Ingress serves, in order.
func IngressHosts(ing *networkingv1.Ingress) []string {
	var out []string
	for _, rule := range ing.Spec.Rules {
		if rule.Host != "" && !slices.Contains(out, rule.Host) {
			out = append(out, rule.Host)
		}
	}
	return out
}

// ObjectRef names an object by namespace and name, for the references
// Gateway API objects make.
type ObjectRef struct {
	Namespace, Name string
}

// RouteBackends are the Services an HTTPRoute or GRPCRoute sends traffic
// to. A backendRef without a namespace is in the route's.
func RouteBackends(route *unstructured.Unstructured) []ObjectRef {
	var out []ObjectRef
	rules, _, _ := unstructured.NestedSlice(route.Object, "spec", "rules")
	for _, rule := range rules {
		m, ok := rule.(map[string]any)
		if !ok {
			continue
		}
		refs, _, _ := unstructured.NestedSlice(m, "backendRefs")
		for _, raw := range refs {
			ref, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			group, _ := ref["group"].(string)
			kind, _ := ref["kind"].(string)
			if group != "" || (kind != "" && kind != "Service") {
				continue
			}
			r := refIn(ref, route.GetNamespace())
			if r.Name != "" && !slices.Contains(out, r) {
				out = append(out, r)
			}
		}
	}
	return out
}

// RouteParents are the Gateways a route attaches to.
func RouteParents(route *unstructured.Unstructured) []ObjectRef {
	var out []ObjectRef
	parents, _, _ := unstructured.NestedSlice(route.Object, "spec", "parentRefs")
	for _, raw := range parents {
		ref, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		group, _ := ref["group"].(string)
		kind, _ := ref["kind"].(string)
		if (group != "" && group != gatewayGroup) || (kind != "" && kind != "Gateway") {
			continue
		}
		r := refIn(ref, route.GetNamespace())
		if r.Name != "" && !slices.Contains(out, r) {
			out = append(out, r)
		}
	}
	return out
}

// RouteHostnames are the hostnames a route matches.
func RouteHostnames(route *unstructured.Unstructured) []string {
	hosts, _, _ := unstructured.NestedStringSlice(route.Object, "spec", "hostnames")
	return hosts
}

// GatewayCertificates are the Secrets a Gateway's listeners terminate TLS
// with.
func GatewayCertificates(gw *unstructured.Unstructured) []ObjectRef {
	var out []ObjectRef
	listeners, _, _ := unstructured.NestedSlice(gw.Object, "spec", "listeners")
	for _, raw := range listeners {
		l, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		certs, _, _ := unstructured.NestedSlice(l, "tls", "certificateRefs")
		for _, c := range certs {
			ref, ok := c.(map[string]any)
			if !ok {
				continue
			}
			group, _ := ref["group"].(string)
			kind, _ := ref["kind"].(string)
			if group != "" || (kind != "" && kind != "Secret") {
				continue
			}
			r := refIn(ref, gw.GetNamespace())
			if r.Name != "" && !slices.Contains(out, r) {
				out = append(out, r)
			}
		}
	}
	return out
}

const gatewayGroup = "gateway.networking.k8s.io"

func refIn(ref map[string]any, namespace string) ObjectRef {
	name, _ := ref["name"].(string)
	if ns, _ := ref["namespace"].(string); ns != "" {
		namespace = ns
	}
	return ObjectRef{Namespace: namespace, Name: name}
}

// OwnedBy reports whether refs name an owner of kind and name.
func OwnedBy(refs []metav1.OwnerReference, kind, name string) bool {
	for _, ref := range refs {
		if ref.Kind == kind && ref.Name == name {
			return true
		}
	}
	return false
}

// Controller is the owner reference that controls an object: the one
// marked controller, or else the first.
func Controller(refs []metav1.OwnerReference) *metav1.OwnerReference {
	for i := range refs {
		if refs[i].Controller != nil && *refs[i].Controller {
			return &refs[i]
		}
	}
	if len(refs) > 0 {
		return &refs[0]
	}
	return nil
}

// appLabels name the application a workload is part of, most specific
// first (web/src/lib/applications.ts APP_LABELS).
var appLabels = []string{"app.kubernetes.io/part-of", "app.kubernetes.io/instance", "app.kubernetes.io/name", "app", "k8s-app"}

// App is the application an object belongs to, as web/src/lib/applications.ts
// appIdentity works it out: its Helm release first, then its Argo CD
// application, then the app.kubernetes.io labels, else its own name.
type App struct {
	Name string `json:"name"`
	// Source is "helm", "argocd" or "flux" when a tool manages it.
	Source string `json:"source,omitempty"`
}

// AppOf works out the application an object's metadata says it is part of.
func AppOf(m metav1.Object) App {
	labels, annotations := m.GetLabels(), m.GetAnnotations()
	flux := labels["helm.toolkit.fluxcd.io/name"]
	if flux == "" {
		flux = labels["kustomize.toolkit.fluxcd.io/name"]
	}
	if release := annotations["meta.helm.sh/release-name"]; release != "" {
		if flux != "" {
			return App{Name: release, Source: "flux"}
		}
		return App{Name: release, Source: "helm"}
	}
	argo := labels["argocd.argoproj.io/instance"]
	if argo == "" {
		argo, _, _ = strings.Cut(annotations["argocd.argoproj.io/tracking-id"], ":")
	}
	if argo != "" {
		return App{Name: argo, Source: "argocd"}
	}
	name := m.GetName()
	for _, key := range appLabels {
		if v := labels[key]; v != "" {
			name = v
			break
		}
	}
	if flux != "" {
		return App{Name: name, Source: "flux"}
	}
	return App{Name: name}
}

// AppKey is the key web/src/lib/applications.ts gives the application:
// "namespace/name", with "@source" when a tool manages it.
func AppKey(namespace string, app App) string {
	if app.Source != "" {
		return namespace + "/" + app.Name + "@" + app.Source
	}
	return namespace + "/" + app.Name
}
