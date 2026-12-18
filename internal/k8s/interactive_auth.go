// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"fmt"
	"strings"

	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// quietExecPlugins are credential plugins that fail with an error when the
// user's login has expired instead of starting a new login. KubeGlass checks
// contexts that use them in the background.
var quietExecPlugins = map[string]bool{
	"aws":                    true,
	"aws-iam-authenticator":  true,
	"gke-gcloud-auth-plugin": true,
	"gcloud":                 true,
	"doctl":                  true,
	"oci":                    true,
}

// hasInteractiveAuth reports whether authInfo uses a credential plugin that
// may start a login, such as kubelogin opening a browser. Running such a
// plugin in the background could open login pages nobody asked for.
func hasInteractiveAuth(authInfo *api.AuthInfo) bool {
	if authInfo == nil || authInfo.Exec == nil {
		return false
	}
	// Split on both separators: a kubeconfig written on Windows can be read
	// anywhere.
	cmd := authInfo.Exec.Command
	name := strings.TrimSuffix(cmd[strings.LastIndexAny(cmd, `/\`)+1:], ".exe")
	return !quietExecPlugins[name]
}

// ProbeConfig is the REST config a check of context in cfg uses, built as
// opening the context builds it (with its credential plugin, TLS server
// name and proxy), and whether its credential plugin may start a login,
// which a check must not run: the config is then nil.
func ProbeConfig(cfg *api.Config, context string) (rc *rest.Config, interactive bool, err error) {
	ctx, ok := cfg.Contexts[context]
	if !ok {
		return nil, false, fmt.Errorf("%w: %q", ErrContextNotFound, context)
	}
	if hasInteractiveAuth(cfg.AuthInfos[ctx.AuthInfo]) {
		return nil, true, nil
	}
	rc, err = clientcmd.NewNonInteractiveClientConfig(*cfg, context, &clientcmd.ConfigOverrides{}, nil).ClientConfig()
	if err != nil {
		return nil, false, err
	}
	detachExecPlugin(rc)
	return rc, false, nil
}

// detachExecPlugin stops credential plugins from reading the terminal
// KubeGlass was started from. KubeGlass is a server: a plugin that prompted
// there would block browser requests. client-go then also tells plugins
// they run without a user.
func detachExecPlugin(cfg *rest.Config) {
	if cfg != nil && cfg.ExecProvider != nil {
		cfg.ExecProvider.StdinUnavailable = true
		cfg.ExecProvider.StdinUnavailableMessage = "KubeGlass runs credential plugins without a terminal; log in with kubectl first"
	}
}

// MarkOpened records that someone used context in this run, so background
// checks may run its credential plugin, and tells the OnUse functions.
func (km *KubeManager) MarkOpened(context string) {
	if context == "" {
		return
	}
	if _, ok := km.opened.Load(context); !ok {
		km.opened.Store(context, true)
	}
	if hooks := km.onUse.Load(); hooks != nil {
		for _, f := range *hooks {
			f(context)
		}
	}
}

// MayProbe reports whether a background health check may contact context.
// Contexts whose credential plugin may start a login are only checked after
// someone has opened them.
func (km *KubeManager) MayProbe(c ContextInfo) bool {
	if !c.InteractiveAuth {
		return true
	}
	_, ok := km.opened.Load(c.Name)
	return ok
}
