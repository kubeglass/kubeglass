// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"
)

// OnUse calls f with a context's name each time a request uses it. f runs
// on the request's goroutine, so it must return quickly.
func (km *KubeManager) OnUse(f func(context string)) {
	for {
		old := km.onUse.Load()
		var next []func(string)
		if old != nil {
			next = append(next, *old...)
		}
		next = append(next, f)
		if km.onUse.CompareAndSwap(old, &next) {
			return
		}
	}
}

// WatchClient returns a dynamic client for context, as KubeGlass itself,
// for long-running watches: it has the context's full credentials and no
// client-side timeout, which would cut every watch short.
func (km *KubeManager) WatchClient(context string) (dynamic.Interface, error) {
	if context == "" {
		context = km.CurrentContext()
	}
	cfg, err := km.RESTConfigForContext(context)
	if err != nil {
		return nil, err
	}
	cfg.Timeout = 0
	cfg.QPS = configuredQPS()
	cfg.Burst = configuredBurst()
	return dynamic.NewForConfig(cfg)
}

// HelmRecordClients returns the clients KubeGlass reads Helm's release
// records in context with, as itself: one for the metadata of Secrets, to
// find the releases without reading every record, and one for the Secrets
// of a release, which Helm's storage driver reads.
func (km *KubeManager) HelmRecordClients(context string) (metadata.Interface, corev1client.SecretsGetter, error) {
	if context == "" {
		context = km.CurrentContext()
	}
	cfg, err := km.RESTConfigForContext(context)
	if err != nil {
		return nil, nil, err
	}
	cfg.QPS = configuredQPS()
	cfg.Burst = configuredBurst()
	// Helm's storage driver reads without a context; this bounds each read.
	cfg.Timeout = 30 * time.Second
	md, err := metadata.NewForConfig(cfg)
	if err != nil {
		return nil, nil, err
	}
	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, nil, err
	}
	return md, cs.CoreV1(), nil
}
