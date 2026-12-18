// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"fmt"

	"k8s.io/client-go/rest"
)

// ClusterTLS is how a client checks the API server of context name: the
// CA (a file or data), tls-server-name and insecure-skip-tls-verify of its
// cluster entry in the kubeconfig as it is now, with no user's
// credentials, so it can be read when the context's user entry can't be
// used. In a cluster it is the in-cluster config's.
func (km *KubeManager) ClusterTLS(name string) (rest.TLSClientConfig, error) {
	km.mu.RLock()
	inCluster, cfg := km.inCluster, km.restConfig
	km.mu.RUnlock()
	if inCluster {
		if cfg == nil {
			return rest.TLSClientConfig{}, fmt.Errorf("%w: %q", ErrContextNotFound, name)
		}
		tc := cfg.TLSClientConfig
		return rest.TLSClientConfig{CAFile: tc.CAFile, CAData: tc.CAData, ServerName: tc.ServerName, Insecure: tc.Insecure}, nil
	}
	raw, err := loadRawKubeconfig()
	if err != nil {
		return rest.TLSClientConfig{}, err
	}
	kctx := raw.Contexts[name]
	if kctx == nil {
		return rest.TLSClientConfig{}, fmt.Errorf("%w: %q", ErrContextNotFound, name)
	}
	cl := raw.Clusters[kctx.Cluster]
	if cl == nil {
		return rest.TLSClientConfig{}, fmt.Errorf("its cluster entry %q isn't in the kubeconfig", kctx.Cluster)
	}
	return rest.TLSClientConfig{CAFile: cl.CertificateAuthority, CAData: cl.CertificateAuthorityData, ServerName: cl.TLSServerName, Insecure: cl.InsecureSkipTLSVerify}, nil
}
