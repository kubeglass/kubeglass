// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	// Registers the legacy oidc auth-provider: Connect's SSO saves users with
	// it, and many identity providers' kubeconfigs still use it. client-go
	// knows an auth-provider only once its plugin package has registered it,
	// as kubectl's imports do. Here, in the package that builds every client,
	// every binary and every package's tests have it.
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"
)
