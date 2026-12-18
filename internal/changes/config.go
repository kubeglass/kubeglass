// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"slices"

	corev1 "k8s.io/api/core/v1"
)

// ConfigRef names a ConfigMap ("configmaps") or Secret ("secrets") in the
// pod's namespace.
type ConfigRef struct{ Resource, Name string }

// clusterConfigMaps are the ConfigMaps Kubernetes puts in every namespace
// and every pod's service-account volume: the cluster's CA bundle, and
// OpenShift's service CA. Every pod reads them, so a change to them says
// nothing about one app.
var clusterConfigMaps = map[string]bool{"kube-root-ca.crt": true, "openshift-service-ca.crt": true}

// PodConfig lists the ConfigMaps and Secrets a pod with spec reads: its
// volumes, its containers' environment and its image pull secrets, each
// once. The ones every pod reads (clusterConfigMaps, and the service-account
// token, which isn't a Secret any more) are left out.
func PodConfig(spec *corev1.PodSpec) []ConfigRef {
	var out []ConfigRef
	seen := map[ConfigRef]bool{}
	add := func(resource, name string) {
		k := ConfigRef{Resource: resource, Name: name}
		if name != "" && !seen[k] && (resource != "configmaps" || !clusterConfigMaps[name]) {
			seen[k] = true
			out = append(out, k)
		}
	}
	for _, v := range spec.Volumes {
		if v.ConfigMap != nil {
			add("configmaps", v.ConfigMap.Name)
		}
		if v.Secret != nil {
			add("secrets", v.Secret.SecretName)
		}
		if v.Projected != nil {
			for _, src := range v.Projected.Sources {
				if src.ConfigMap != nil {
					add("configmaps", src.ConfigMap.Name)
				}
				if src.Secret != nil {
					add("secrets", src.Secret.Name)
				}
			}
		}
	}
	for _, c := range slices.Concat(spec.InitContainers, spec.Containers) {
		for _, e := range c.EnvFrom {
			if e.ConfigMapRef != nil {
				add("configmaps", e.ConfigMapRef.Name)
			}
			if e.SecretRef != nil {
				add("secrets", e.SecretRef.Name)
			}
		}
		for _, e := range c.Env {
			if e.ValueFrom == nil {
				continue
			}
			if e.ValueFrom.ConfigMapKeyRef != nil {
				add("configmaps", e.ValueFrom.ConfigMapKeyRef.Name)
			}
			if e.ValueFrom.SecretKeyRef != nil {
				add("secrets", e.ValueFrom.SecretKeyRef.Name)
			}
		}
	}
	for _, s := range spec.ImagePullSecrets {
		add("secrets", s.Name)
	}
	return out
}
