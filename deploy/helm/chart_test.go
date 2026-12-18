// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package helm_test renders the Helm chart with the Helm SDK, the way helm
// install does, to check its templates and values schema.
package helm_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"helm.sh/helm/v4/pkg/chart/common"
	"helm.sh/helm/v4/pkg/chart/common/util"
	"helm.sh/helm/v4/pkg/chart/loader"
	"helm.sh/helm/v4/pkg/engine"
	"helm.sh/helm/v4/pkg/strvals"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/cli-runtime/pkg/printers"
	"sigs.k8s.io/yaml"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// render renders the chart with values over its defaults, as helm install
// (and helm template, which Argo CD runs) does.
func render(t *testing.T, values map[string]any) (map[string]string, error) {
	t.Helper()
	return renderAs(t, values, common.ReleaseOptions{Name: "kg", Namespace: "kubeglass", IsInstall: true})
}

// renderUpgrade renders the chart as helm upgrade does, over a release
// that is installed.
func renderUpgrade(t *testing.T, values map[string]any) (map[string]string, error) {
	t.Helper()
	return renderAs(t, values, common.ReleaseOptions{Name: "kg", Namespace: "kubeglass", Revision: 2, IsUpgrade: true})
}

func renderAs(t *testing.T, values map[string]any, release common.ReleaseOptions) (map[string]string, error) {
	t.Helper()
	chrt, err := loader.Load("kubeglass")
	if err != nil {
		t.Fatal(err)
	}
	vals, err := util.ToRenderValues(chrt, values, release, nil)
	if err != nil {
		return nil, err
	}
	return engine.Render(chrt, vals)
}

func mustRender(t *testing.T, values map[string]any) map[string]string {
	t.Helper()
	out, err := render(t, values)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func file(out map[string]string, name string) string { return out["kubeglass/templates/"+name] }

// ingressNginx admits the ingress controller's namespace, as
// values-production.yaml does.
func ingressNginx() map[string]any {
	return map[string]any{"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "ingress-nginx"}}}
}

// proxied is an impersonation install behind an ingress controller that
// signs people in: KubeGlass believes the identity headers from the range
// the controller's pods get addresses from, and only the controller's
// namespace reaches it.
func proxied() map[string]any {
	return map[string]any{
		"config":        map[string]any{"trustedProxies": "10.244.0.0/16"},
		"networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}},
	}
}

// networkPolicy is the chart's NetworkPolicy in out.
func networkPolicy(t *testing.T, out map[string]string) networkingv1.NetworkPolicy {
	t.Helper()
	var np networkingv1.NetworkPolicy
	if err := yaml.Unmarshal([]byte(file(out, "networkpolicy.yaml")), &np); err != nil {
		t.Fatal(err)
	}
	return np
}

// servicePortSources is what the NetworkPolicy admits to KubeGlass's port:
// ok is false when no rule admits anyone, and sources is nil when a rule
// admits every source.
func servicePortSources(np networkingv1.NetworkPolicy) (sources []networkingv1.NetworkPolicyPeer, ok bool) {
	for _, rule := range np.Spec.Ingress {
		if !slices.ContainsFunc(rule.Ports, func(p networkingv1.NetworkPolicyPort) bool { return p.Port != nil && p.Port.IntValue() == 8090 }) {
			continue
		}
		if len(rule.From) == 0 {
			return nil, true
		}
		sources, ok = append(sources, rule.From...), true
	}
	return sources, ok
}

func oidcValues() map[string]any {
	return map[string]any{
		"config": map[string]any{"authMode": "oidc"},
		"oidc": map[string]any{
			"issuerURL": "https://dex.example.com", "clientID": "kubeglass",
			"clientSecretRef": map[string]any{"name": "kubeglass-oidc"},
			"scopes":          "openid email groups offline_access",
			"groupsPrefix":    "oidc:",
		},
		"session": map[string]any{"keySecretRef": map[string]any{"name": "kubeglass-session", "key": "key"}},
		"ingress": map[string]any{
			"enabled": true,
			"hosts":   []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}},
			"tls":     []any{map[string]any{"secretName": "tls", "hosts": []any{"kubeglass.example.com"}}},
		},
	}
}

func TestChart_OIDC(t *testing.T) {
	out := mustRender(t, oidcValues())
	cm := file(out, "configmap.yaml")
	for _, want := range []string{
		`KUBEGLASS_AUTH_MODE: "oidc"`,
		`KUBEGLASS_OIDC_ISSUER_URL: "https://dex.example.com"`,
		`KUBEGLASS_OIDC_CLIENT_ID: "kubeglass"`,
		`KUBEGLASS_OIDC_REDIRECT_URL: "https://kubeglass.example.com/auth/callback"`,
		`KUBEGLASS_OIDC_SCOPES: "openid email groups offline_access"`,
		`KUBEGLASS_OIDC_USER_CLAIM: "email"`,
		`KUBEGLASS_OIDC_GROUPS_CLAIM: "groups"`,
		`KUBEGLASS_OIDC_GROUPS_PREFIX: "oidc:"`,
		`KUBEGLASS_SESSION_MAX_AGE: "4h"`,
		`KUBEGLASS_SESSION_LIFETIME: "24h"`,
	} {
		if !strings.Contains(cm, want) {
			t.Errorf("ConfigMap lacks %s", want)
		}
	}
	if strings.Contains(cm, "CLIENT_SECRET") || strings.Contains(cm, "SESSION_KEY") {
		t.Error("secrets belong in Secrets, not the ConfigMap")
	}

	deploy := file(out, "deployment.yaml")
	for _, want := range []string{
		"- name: KUBEGLASS_OIDC_CLIENT_SECRET\n              valueFrom:\n                secretKeyRef:\n                  name: kubeglass-oidc\n                  key: client-secret",
		"- name: KUBEGLASS_SESSION_KEY\n              valueFrom:\n                secretKeyRef:\n                  name: kubeglass-session\n                  key: key",
	} {
		if !strings.Contains(deploy, want) {
			t.Errorf("Deployment lacks\n%s\nin\n%s", want, deploy)
		}
	}

	if !strings.Contains(file(out, "clusterrole.yaml"), `verbs: ["impersonate"]`) {
		t.Error("oidc mode impersonates the signed-in user and needs the rule")
	}
	notes := file(out, "NOTES.txt")
	if !strings.Contains(notes, "https://kubeglass.example.com/auth/callback") || !strings.Contains(notes, "https://kubeglass.example.com/sign-in") {
		t.Errorf("NOTES should name the URIs to register:\n%s", notes)
	}
}

func TestChart_OIDCRedirectURL(t *testing.T) {
	v := oidcValues()
	v["oidc"].(map[string]any)["redirectURL"] = "https://kg.internal.example.com/auth/callback"
	if cm := file(mustRender(t, v), "configmap.yaml"); !strings.Contains(cm, `KUBEGLASS_OIDC_REDIRECT_URL: "https://kg.internal.example.com/auth/callback"`) {
		t.Error("an explicit redirectURL wins over the Ingress host")
	}
}

// Without a redirect URI or an Ingress, KubeGlass accepts bearer tokens
// only: the chart renders that rather than failing, and says so.
func TestChart_OIDCBearerOnly(t *testing.T) {
	v := map[string]any{
		"config": map[string]any{"authMode": "oidc"},
		"oidc":   map[string]any{"issuerURL": "https://dex.example.com", "audience": "kubernetes"},
	}
	out := mustRender(t, v)
	cm := file(out, "configmap.yaml")
	if !strings.Contains(cm, `KUBEGLASS_OIDC_ISSUER_URL: "https://dex.example.com"`) || !strings.Contains(cm, `KUBEGLASS_OIDC_AUDIENCE: "kubernetes"`) {
		t.Errorf("bearer-only ConfigMap lacks the issuer or audience:\n%s", cm)
	}
	for _, unwanted := range []string{"KUBEGLASS_OIDC_REDIRECT_URL", "KUBEGLASS_OIDC_CLIENT_ID", "KUBEGLASS_SESSION_"} {
		if strings.Contains(cm, unwanted) {
			t.Errorf("bearer-only ConfigMap has %s:\n%s", unwanted, cm)
		}
	}
	if notes := file(out, "NOTES.txt"); !strings.Contains(notes, "browser sign-in is off") || !strings.Contains(notes, "oidc.redirectURL") {
		t.Errorf("NOTES should say browser sign-in is off:\n%s", notes)
	}
}

// An Ingress gives the address for browser sign-in, but only a setup with a
// client ID signs people in from the browser: a bearer-only one with an
// Ingress stays bearer-only.
func TestChart_OIDCBearerOnlyWithAnIngress(t *testing.T) {
	v := oidcValues()
	o := v["oidc"].(map[string]any)
	delete(o, "clientID")
	delete(o, "clientSecretRef")
	o["audience"] = "kubernetes"
	delete(v, "session")
	out := mustRender(t, v)
	cm := file(out, "configmap.yaml")
	for _, unwanted := range []string{"KUBEGLASS_OIDC_REDIRECT_URL", "KUBEGLASS_SESSION_"} {
		if strings.Contains(cm, unwanted) {
			t.Errorf("bearer-only ConfigMap with an Ingress has %s:\n%s", unwanted, cm)
		}
	}
	if notes := file(out, "NOTES.txt"); !strings.Contains(notes, "browser sign-in is off") {
		t.Errorf("NOTES should say browser sign-in is off:\n%s", notes)
	}
}

// Before the chart had oidc values, oidc mode was set up with extraEnv.
// Those releases upgrade unchanged: the chart adds none of its own oidc
// settings, which would override theirs (envFrom) or change the defaults.
func TestChart_OIDCFromExtraEnv(t *testing.T) {
	out := mustRender(t, map[string]any{
		"config": map[string]any{"authMode": "oidc"},
		"extraEnv": []any{
			map[string]any{"name": "KUBEGLASS_OIDC_ISSUER_URL", "value": "https://dex.example.com"},
			map[string]any{"name": "KUBEGLASS_OIDC_AUDIENCE", "value": "kubernetes"},
		},
	})
	if cm := file(out, "configmap.yaml"); strings.Contains(cm, "KUBEGLASS_OIDC_") || strings.Contains(cm, "KUBEGLASS_SESSION_") {
		t.Errorf("oidc from extraEnv: the ConfigMap must not set oidc or session keys:\n%s", cm)
	}
	if deploy := file(out, "deployment.yaml"); !strings.Contains(deploy, "value: https://dex.example.com") {
		t.Errorf("extraEnv missing from the Deployment:\n%s", deploy)
	}
	if notes := file(out, "NOTES.txt"); !strings.Contains(notes, "settings from extraEnv") {
		t.Errorf("NOTES should mention the extraEnv settings:\n%s", notes)
	}
}

func TestChart_OIDCRequiresIssuerAndClient(t *testing.T) {
	v := oidcValues()
	delete(v["oidc"].(map[string]any), "issuerURL")
	if _, err := render(t, v); err == nil || !strings.Contains(err.Error(), "oidc.issuerURL is required") {
		t.Errorf("without issuerURL: err = %v", err)
	}
	v = oidcValues()
	delete(v["oidc"].(map[string]any), "clientID")
	if _, err := render(t, v); err == nil || !strings.Contains(err.Error(), "oidc.clientID is required") {
		t.Errorf("without clientID or audience: err = %v", err)
	}
	v["oidc"].(map[string]any)["audience"] = "kubeglass"
	if _, err := render(t, v); err != nil {
		t.Errorf("audience alone: err = %v", err)
	}
}

func TestChart_PublicClientAndGeneratedKey(t *testing.T) {
	v := oidcValues()
	v["oidc"].(map[string]any)["clientSecretRef"] = map[string]any{"name": ""}
	v["session"] = map[string]any{}
	deploy := file(mustRender(t, v), "deployment.yaml")
	if strings.Contains(deploy, "KUBEGLASS_OIDC_CLIENT_SECRET") || strings.Contains(deploy, "KUBEGLASS_SESSION_KEY") {
		t.Error("no secret refs, no secret env vars")
	}
}

func TestChart_TokenMode(t *testing.T) {
	out := mustRender(t, map[string]any{"config": map[string]any{"authMode": "token"}})
	if strings.Contains(file(out, "clusterrole.yaml"), `verbs: ["impersonate"]`) {
		t.Error("token mode sends each person's token and must not get the impersonate rule")
	}
	cm := file(out, "configmap.yaml")
	if !strings.Contains(cm, `KUBEGLASS_AUTH_MODE: "token"`) || !strings.Contains(cm, "KUBEGLASS_SESSION_LIFETIME") || strings.Contains(cm, "KUBEGLASS_OIDC_") {
		t.Errorf("token mode ConfigMap:\n%s", cm)
	}
}

// Behind an Ingress in oidc or token mode, without trusted proxies,
// KubeGlass counts every user as the ingress controller: the install notes
// say to name it.
func TestChart_NotesAskForTheIngressControllerInTrustedProxies(t *testing.T) {
	const ask = "config.trustedProxies to your ingress controller's addresses"
	ingress := oidcValues()["ingress"]
	token := map[string]any{"config": map[string]any{"authMode": "token"}, "ingress": ingress}
	if notes := file(mustRender(t, oidcValues()), "NOTES.txt"); !strings.Contains(notes, ask) {
		t.Errorf("oidc mode behind an Ingress, NOTES:\n%s", notes)
	}
	if notes := file(mustRender(t, token), "NOTES.txt"); !strings.Contains(notes, ask) {
		t.Errorf("token mode behind an Ingress, NOTES:\n%s", notes)
	}
	named := oidcValues()
	named["config"].(map[string]any)["trustedProxies"] = "10.42.0.5"
	noIngress := map[string]any{"config": map[string]any{"authMode": "token"}}
	for name, v := range map[string]map[string]any{"named": named, "no Ingress": noIngress} {
		if notes := file(mustRender(t, v), "NOTES.txt"); strings.Contains(notes, ask) {
			t.Errorf("%s, NOTES ask for trusted proxies:\n%s", name, notes)
		}
	}
}

func TestChart_DefaultsStillRender(t *testing.T) {
	out := mustRender(t, proxied())
	if cm := file(out, "configmap.yaml"); strings.Contains(cm, "KUBEGLASS_OIDC_") || strings.Contains(cm, "KUBEGLASS_SESSION_") {
		t.Errorf("impersonation mode needs no sign-in settings:\n%s", cm)
	}
}

// In impersonation mode KubeGlass believes X-Forwarded-User from
// config.trustedProxies, which for a proxy in the cluster is a pod range
// that every pod has an address in. So a new install has to name who may
// reach KubeGlass, and the NetworkPolicy then admits only them.
func TestChart_ImpersonationInstallNeedsIngressFrom(t *testing.T) {
	_, err := render(t, map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}})
	if err == nil || !strings.Contains(err.Error(), "networkPolicy.ingressFrom is required") || !strings.Contains(err.Error(), `"kubernetes.io/metadata.name":"ingress-nginx"`) {
		t.Errorf("an install without networkPolicy.ingressFrom: err = %v", err)
	}

	out := mustRender(t, proxied())
	sources, ok := servicePortSources(networkPolicy(t, out))
	if !ok || len(sources) == 0 || !slices.ContainsFunc(sources, func(p networkingv1.NetworkPolicyPeer) bool {
		return p.NamespaceSelector != nil && p.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] == "ingress-nginx"
	}) {
		t.Errorf("the NetworkPolicy admits %+v (any rule: %v) to KubeGlass's port, want the ingress-nginx namespace", sources, ok)
	}
	if notes := file(out, "NOTES.txt"); strings.Contains(notes, "every pod in the") {
		t.Errorf("NOTES warn though ingressFrom is set:\n%s", notes)
	}

	off := map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}, "networkPolicy": map[string]any{"enabled": false}}
	if _, err := render(t, off); err != nil {
		t.Errorf("with the NetworkPolicy off: err = %v", err)
	}
}

// Argo CD, kustomize's helmCharts and helmfile template render with helm
// template, which counts as an install, so their syncs stop with this
// message. It gives the value as YAML, which they take, and as --set-json,
// and each renders.
func TestChart_ImpersonationInstallMessageGivesTheValues(t *testing.T) {
	_, err := render(t, map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}})
	if err == nil {
		t.Fatal("an install without networkPolicy.ingressFrom rendered")
	}
	msg := err.Error()
	for _, want := range []string{"Argo CD", "kustomize", "helmfile"} {
		if !strings.Contains(msg, want) {
			t.Errorf("the message doesn't name %s:\n%s", want, msg)
		}
	}

	given := map[string]map[string]any{}
	if block := regexp.MustCompile(`(?m)^networkPolicy:\n(?: +\S.*\n?)+`).FindString(msg); block == "" {
		t.Errorf("the message has no values YAML:\n%s", msg)
	} else {
		values := map[string]any{}
		if err := yaml.Unmarshal([]byte(block), &values); err != nil {
			t.Errorf("the message's YAML doesn't parse: %v\n%s", err, block)
		}
		given["the YAML"] = values
	}
	if setJSON := regexp.MustCompile(`--set-json '([^']+)'`).FindStringSubmatch(msg); setJSON == nil {
		t.Errorf("the message has no --set-json:\n%s", msg)
	} else {
		values := map[string]any{}
		if err := strvals.ParseJSON(setJSON[1], values); err != nil {
			t.Errorf("--set-json '%s' doesn't parse: %v", setJSON[1], err)
		}
		given["--set-json"] = values
	}

	for name, values := range given {
		values["config"] = map[string]any{"trustedProxies": "10.244.0.0/16"}
		out, err := render(t, values)
		if err != nil {
			t.Errorf("with %s from the message: %v", name, err)
			continue
		}
		if sources, _ := servicePortSources(networkPolicy(t, out)); !slices.ContainsFunc(sources, func(p networkingv1.NetworkPolicyPeer) bool {
			return p.NamespaceSelector != nil && p.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] == "ingress-nginx"
		}) {
			t.Errorf("with %s from the message the NetworkPolicy admits %+v, want the ingress-nginx namespace", name, sources)
		}
	}
}

// A required value would fail every helm upgrade of an impersonation
// install that has none: the upgrade renders the NetworkPolicy as before,
// and the notes say what to set.
func TestChart_ImpersonationUpgradeWithoutIngressFromWarns(t *testing.T) {
	out, err := renderUpgrade(t, map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}})
	if err != nil {
		t.Fatalf("an upgrade without networkPolicy.ingressFrom: %v", err)
	}
	if sources, ok := servicePortSources(networkPolicy(t, out)); !ok || sources != nil {
		t.Errorf("the upgrade changed the NetworkPolicy: it admits %+v (any rule: %v)", sources, ok)
	}
	notes := file(out, "NOTES.txt")
	for _, want := range []string{"networkPolicy.ingressFrom is empty", "every pod in the", "kubernetes.io/metadata.name: ingress-nginx"} {
		if !strings.Contains(notes, want) {
			t.Errorf("NOTES lack %q:\n%s", want, notes)
		}
	}

	out, err = renderUpgrade(t, proxied())
	if err != nil {
		t.Fatal(err)
	}
	if notes := file(out, "NOTES.txt"); strings.Contains(notes, "networkPolicy.ingressFrom is empty") {
		t.Errorf("NOTES warn though ingressFrom is set:\n%s", notes)
	}
}

func TestChart_Schema(t *testing.T) {
	for name, values := range map[string]map[string]any{
		"unknown auth mode":   {"config": map[string]any{"authMode": "basic"}},
		"unknown oidc key":    {"oidc": map[string]any{"issuer": "https://dex.example.com"}},
		"bad session timeout": {"session": map[string]any{"idleTimeout": "four hours"}},
	} {
		if _, err := render(t, values); err == nil {
			t.Errorf("%s: the schema accepted it", name)
		}
	}
}

// clusterRole is the chart's ClusterRole, rendered with values.
func clusterRole(t *testing.T, values map[string]any) rbacv1.ClusterRole {
	t.Helper()
	var role rbacv1.ClusterRole
	if err := yaml.Unmarshal([]byte(file(mustRender(t, values), "clusterrole.yaml")), &role); err != nil {
		t.Fatal(err)
	}
	return role
}

// allows reports whether role lets its subject verb resource in group.
func allows(role rbacv1.ClusterRole, verb, group, resource string) bool {
	for _, r := range role.Rules {
		if slices.Contains(r.APIGroups, group) && slices.Contains(r.Resources, resource) && slices.Contains(r.Verbs, verb) {
			return true
		}
	}
	return false
}

// Outside local mode every request runs as the signed-in user, so
// KubeGlass's own identity opens no shells. In local mode every visitor
// gets that identity, shells included, so the NetworkPolicy lets in only
// networkPolicy.ingressFrom, and nobody when it is empty and the chart
// doesn't expose KubeGlass: kubectl port-forward and the kubelet's probes
// don't pass through it.
func TestChart_WhatEachModeAllowsAndAdmits(t *testing.T) {
	token := map[string]any{"config": map[string]any{"authMode": "token"}}
	local := map[string]any{"config": map[string]any{"authMode": "local"}}
	for name, tc := range map[string]struct {
		values map[string]any
		exec   bool
		admits string // as admitted reports it
	}{
		"impersonation": {proxied(), false, "ingress-nginx"},
		"oidc":          {oidcValues(), false, "*"},
		"token":         {token, false, "*"},
		"local":         {local, true, ""},
		"local with ingressFrom": {
			map[string]any{"config": map[string]any{"authMode": "local"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}},
			true, "ingress-nginx",
		},
	} {
		out := mustRender(t, tc.values)
		var role rbacv1.ClusterRole
		if err := yaml.Unmarshal([]byte(file(out, "clusterrole.yaml")), &role); err != nil {
			t.Fatal(err)
		}
		for _, verb := range []string{"create", "get"} {
			if got := allows(role, verb, "", "pods/exec"); got != tc.exec {
				t.Errorf("%s: the ClusterRole allows %s on pods/exec: %v, want %v", name, verb, got, tc.exec)
			}
		}
		if admits := admitted(t, out); admits != tc.admits {
			t.Errorf("%s: the NetworkPolicy admits %q to KubeGlass's port, want %q", name, admits, tc.admits)
		}
	}
}

// admitted is who the NetworkPolicy in out lets reach KubeGlass's port,
// besides helm test's pod: "" for nobody, "*" for every source, and
// otherwise the namespace or ipBlock CIDR of each entry, joined by commas
// ("?" for an entry that names neither).
func admitted(t *testing.T, out map[string]string) string {
	t.Helper()
	sources, ok := servicePortSources(networkPolicy(t, out))
	switch {
	case !ok:
		return ""
	case sources == nil:
		return "*"
	}
	var names []string
	for _, p := range sources {
		switch {
		case p.IPBlock != nil:
			names = append(names, p.IPBlock.CIDR)
		case p.NamespaceSelector != nil:
			names = append(names, p.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"])
		case p.PodSelector == nil || p.PodSelector.MatchLabels["app.kubernetes.io/component"] != "test-connection":
			names = append(names, "?")
		}
	}
	return strings.Join(names, ",")
}

// notesOf is the install notes rendered with values, on one line, as the
// template wraps them anywhere.
func notesOf(t *testing.T, values map[string]any) string {
	t.Helper()
	return strings.Join(strings.Fields(file(mustRender(t, values), "NOTES.txt")), " ")
}

// notesSection is the paragraph of notes that starts with heading (such
// as "Prometheus:"), up to the next one, or "" when the notes have none.
func notesSection(notes, heading string) string {
	i := strings.Index(notes, "\n"+heading)
	if i < 0 {
		return ""
	}
	section := notes[i+1:]
	if end := regexp.MustCompile(`\n\n\S`).FindStringIndex(section); end != nil {
		section = section[:end[0]]
	}
	return section
}

// shownIngressFrom is the networkPolicy.ingressFrom of the values YAML
// that a section of the notes shows, indented by two spaces.
func shownIngressFrom(t *testing.T, section string) ([]networkingv1.NetworkPolicyPeer, bool) {
	t.Helper()
	block := regexp.MustCompile(`(?m)^  networkPolicy:\n(?:   +\S.*\n?)+`).FindString(section)
	var shown struct {
		NetworkPolicy struct {
			IngressFrom []networkingv1.NetworkPolicyPeer `json:"ingressFrom"`
		} `json:"networkPolicy"`
	}
	if err := yaml.Unmarshal([]byte(regexp.MustCompile(`(?m)^  `).ReplaceAllString(block, "")), &shown); err != nil || block == "" {
		t.Logf("no values YAML (%v) in:\n%s", err, section)
		return nil, false
	}
	return shown.NetworkPolicy.IngressFrom, true
}

// The notes say what a local-mode visitor may do, shells included.
func TestChart_LocalModeNotes(t *testing.T) {
	notes := notesOf(t, map[string]any{"config": map[string]any{"authMode": "local"}})
	for _, want := range []string{"a shell in any pod", "Secrets included", "Alertmanager silences", "kubectl port-forward"} {
		if !strings.Contains(notes, want) {
			t.Errorf("local mode NOTES lack %q:\n%s", want, notes)
		}
	}
}

// In local mode every visitor gets KubeGlass's own access, a shell in any
// pod included. With networkPolicy.ingressFrom set, the NetworkPolicy lets
// in only what it names. With it empty, it lets in every source where the
// chart exposes KubeGlass on purpose (its Ingress, or a LoadBalancer or
// NodePort Service), as it did before local mode admitted only what
// ingressFrom names, so such an install goes on answering after an
// upgrade; and no pod but helm test's where the chart doesn't expose it.
// The notes say which. Where every source gets in, they warn and show how
// to let in only the ingress controller, or the addresses of clients
// outside the cluster.
func TestChart_LocalModeAdmitsWhatTheChartExposes(t *testing.T) {
	ingress := map[string]any{"enabled": true, "hosts": []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}}}
	clients := map[string]any{"ipBlock": map[string]any{"cidr": "203.0.113.0/24"}}
	// local is a local-mode install with more values.
	local := func(more map[string]any) map[string]any {
		values := map[string]any{"config": map[string]any{"authMode": "local"}}
		for k, v := range more {
			values[k] = v
		}
		return values
	}
	for name, tc := range map[string]struct {
		values  map[string]any
		upgrade bool
		admits  string // as admitted reports it
		// shown is what the entries the notes give to restrict it
		// select by, or nil when the notes give none.
		shown []string
		// outside is whether the notes say that clients from outside the
		// cluster need an ipBlock entry.
		outside bool
	}{
		"not exposed":                                {local(nil), false, "", nil, false},
		"not exposed, upgraded from main":            {local(nil), true, "", nil, false},
		"ingressFrom and the Ingress":                {local(map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}), false, "ingress-nginx", nil, false},
		"ingressFrom and a LoadBalancer":             {local(map[string]any{"service": map[string]any{"type": "LoadBalancer"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}), false, "203.0.113.0/24", nil, false},
		"ingressFrom and a NodePort, upgraded":       {local(map[string]any{"service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}), true, "203.0.113.0/24", nil, false},
		"ingressFrom without an ipBlock, a NodePort": {local(map[string]any{"service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}), false, "ingress-nginx", nil, true},
		"the Ingress, installed":                     {local(map[string]any{"ingress": ingress}), false, "*", []string{"namespace"}, false},
		"the Ingress, upgraded from main":            {local(map[string]any{"ingress": ingress}), true, "*", []string{"namespace"}, false},
		"a LoadBalancer, upgraded from main":         {local(map[string]any{"service": map[string]any{"type": "LoadBalancer"}}), true, "*", []string{"ipBlock"}, false},
		"a NodePort, upgraded from main":             {local(map[string]any{"service": map[string]any{"type": "NodePort", "nodePort": 30090}}), true, "*", []string{"ipBlock"}, false},
		"the Ingress and a NodePort, installed":      {local(map[string]any{"ingress": ingress, "service": map[string]any{"type": "NodePort"}}), false, "*", []string{"namespace", "ipBlock"}, false},
	} {
		do := render
		if tc.upgrade {
			do = renderUpgrade
		}
		out, err := do(t, tc.values)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if admits := admitted(t, out); admits != tc.admits {
			t.Errorf("%s: the NetworkPolicy admits %q to KubeGlass's port, want %q", name, admits, tc.admits)
		}

		notes := file(out, "NOTES.txt")
		oneLine := strings.Join(strings.Fields(notes), " ")
		if says := strings.Contains(oneLine, "the NetworkPolicy lets no pod reach it"); says != (tc.admits == "") {
			t.Errorf("%s: NOTES say the NetworkPolicy lets no pod reach it: %v, want %v\n%s", name, says, tc.admits == "", notes)
		}
		if tc.admits != "" && tc.admits != "*" && !strings.Contains(oneLine, "NetworkPolicy lets only the sources in networkPolicy.ingressFrom reach it") {
			t.Errorf("%s: NOTES don't say the NetworkPolicy lets in only ingressFrom:\n%s", name, notes)
		}
		if says := strings.Contains(oneLine, "Service's clients come from outside the cluster, so the NetworkPolicy keeps them out until an ipBlock entry"); says != tc.outside {
			t.Errorf("%s: NOTES say the Service's clients need an ipBlock entry: %v, want %v\n%s", name, says, tc.outside, notes)
		}

		warning := notesSection(notes, "Network policy:")
		if (warning != "") != (tc.shown != nil) {
			t.Errorf("%s: NOTES warn that every source may reach KubeGlass: %v, want %v\n%s", name, warning != "", tc.shown != nil, notes)
		}
		if warning == "" || tc.shown == nil {
			continue
		}
		about := strings.Join(strings.Fields(warning), " ")
		for _, want := range []string{"lets every source reach it", "a shell in any pod"} {
			if !strings.Contains(about, want) {
				t.Errorf("%s: the warning doesn't say %q:\n%s", name, want, warning)
			}
		}
		peers, ok := shownIngressFrom(t, warning)
		if !ok {
			t.Errorf("%s: the warning shows no networkPolicy.ingressFrom", name)
			continue
		}
		if by := selectedBy(peers); !slices.Equal(by, tc.shown) {
			t.Errorf("%s: the warning shows entries by %v (%+v), want %v", name, by, peers, tc.shown)
		}
	}
}

// Requests through the chart's Ingress come from the ingress controller's
// pods. In local mode with ingressFrom set but no entry that admits a whole
// namespace, the NetworkPolicy keeps them out unless an entry admits those
// pods, and the notes say so, as they do for a LoadBalancer or NodePort
// Service without an ipBlock. Which pods an entry with a podSelector
// admits the chart can't tell (the Prometheus entry the notes show is one),
// so the hint stays there, worded to hold either way.
func TestChart_LocalModeNotesAskToAdmitTheIngressController(t *testing.T) {
	ingress := map[string]any{"enabled": true, "hosts": []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}}}
	clients := map[string]any{"ipBlock": map[string]any{"cidr": "203.0.113.0/24"}}
	ownPods := map[string]any{"podSelector": map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "ingress-nginx"}}}
	prometheus := map[string]any{
		"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "monitoring"}},
		"podSelector":       map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "prometheus"}},
	}
	controllerPods := map[string]any{
		"namespaceSelector": map[string]any{"matchLabels": map[string]any{"kubernetes.io/metadata.name": "ingress-nginx"}},
		"podSelector":       map[string]any{"matchLabels": map[string]any{"app.kubernetes.io/name": "ingress-nginx"}},
	}
	const hint = "Requests through the chart's Ingress come from the ingress controller's pods, so the NetworkPolicy keeps them out unless an entry there admits them, such as one that names the controller's namespace."
	for name, tc := range map[string]struct {
		values map[string]any
		hint   bool
	}{
		"the Ingress, an ipBlock":                          {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}, true},
		"the Ingress and a NodePort, an ipBlock":           {map[string]any{"ingress": ingress, "service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}, true},
		"the Ingress, a pod selector":                      {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{ownPods}}}, true},
		"the Ingress, the Prometheus entry":                {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{prometheus}}}, true},
		"the Ingress, the Prometheus entry and an ipBlock": {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{prometheus, clients}}}, true},
		"the Ingress, the controller's pods":               {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{controllerPods}}}, true},
		"the Ingress, a namespace":                         {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}, false},
		"the Ingress, a namespace and an ipBlock":          {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx(), clients}}}, false},
		"the Ingress, a namespace and Prometheus":          {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx(), prometheus}}}, false},
		"the Ingress, ingressFrom empty":                   {map[string]any{"ingress": ingress}, false},
		"the Ingress, the policy off":                      {map[string]any{"ingress": ingress, "networkPolicy": map[string]any{"enabled": false, "ingressFrom": []any{clients}}}, false},
		"a LoadBalancer, an ipBlock":                       {map[string]any{"service": map[string]any{"type": "LoadBalancer"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}, false},
	} {
		values := tc.values
		values["config"] = map[string]any{"authMode": "local"}
		notes := file(mustRender(t, values), "NOTES.txt")
		if says := strings.Contains(strings.Join(strings.Fields(notes), " "), hint); says != tc.hint {
			t.Errorf("%s: NOTES say the NetworkPolicy keeps the ingress controller out: %v, want %v\n%s", name, says, tc.hint, notes)
		}
		if tc.hint {
			wrappedEvenly(t, name, prose(notes, "Sign-in:"))
		}
	}
}

// selectedBy is what each of peers selects by: "ipBlock", "namespace" (a
// namespace's name and no pod selector) or "?".
func selectedBy(peers []networkingv1.NetworkPolicyPeer) []string {
	var by []string
	for _, p := range peers {
		switch {
		case p.IPBlock != nil && p.IPBlock.CIDR != "":
			by = append(by, "ipBlock")
		case p.NamespaceSelector != nil && p.PodSelector == nil && p.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != "":
			by = append(by, "namespace")
		default:
			by = append(by, "?")
		}
	}
	return by
}

// With networkPolicy.enabled false the chart renders no NetworkPolicy, so
// in local mode every pod in the cluster can reach KubeGlass and gets its
// own access, and so does anyone who reaches the Ingress or Service the
// chart exposes. Where the chart exposes KubeGlass, step 1 of the notes
// gives its address, so Sign-in doesn't say to use it through kubectl
// port-forward only. The notes warn in each case, as with the policy on
// and ingressFrom empty, and show how to turn the policy on and name who
// may reach it. Since the policy also limits KubeGlass's own connections,
// they say where to let it reach a Prometheus or Alertmanager.
func TestChart_LocalModeNotesWithThePolicyOff(t *testing.T) {
	ingress := map[string]any{"enabled": true, "hosts": []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}}}
	for name, tc := range map[string]struct {
		values map[string]any
		// shown is what the entries the warning gives select by: none
		// where the chart doesn't expose KubeGlass, since the policy then
		// lets in no pod but helm test's.
		shown []string
	}{
		"not exposed":                {map[string]any{}, nil},
		"the Ingress":                {map[string]any{"ingress": ingress}, []string{"namespace"}},
		"a LoadBalancer":             {map[string]any{"service": map[string]any{"type": "LoadBalancer"}}, []string{"ipBlock"}},
		"a NodePort":                 {map[string]any{"service": map[string]any{"type": "NodePort"}}, []string{"ipBlock"}},
		"the Ingress and a NodePort": {map[string]any{"ingress": ingress, "service": map[string]any{"type": "NodePort"}}, []string{"namespace", "ipBlock"}},
	} {
		values := tc.values
		values["config"] = map[string]any{"authMode": "local"}
		values["networkPolicy"] = map[string]any{"enabled": false}
		out := mustRender(t, values)
		if np := strings.TrimSpace(file(out, "networkpolicy.yaml")); np != "" {
			t.Fatalf("%s: the chart renders a NetworkPolicy with networkPolicy.enabled false:\n%s", name, np)
		}
		exposed := tc.shown != nil
		notes := file(out, "NOTES.txt")
		oneLine := strings.Join(strings.Fields(notes), " ")
		if says := strings.Contains(oneLine, "Use it through kubectl port-forward only"); says != !exposed {
			t.Errorf("%s: NOTES say to use it through kubectl port-forward only: %v, want %v\n%s", name, says, !exposed, notes)
		}
		const egress = "Once on, the NetworkPolicy also limits KubeGlass's own connections to DNS and to ports 443 and 6443. For a Prometheus or Alertmanager URL on another port, add a rule for it to networkPolicy.additionalEgress."
		if !strings.Contains(oneLine, egress) {
			t.Errorf("%s: NOTES don't say %q:\n%s", name, egress, notes)
		}
		warning := notesSection(notes, "Network policy:")
		if warning == "" {
			t.Errorf("%s: NOTES don't warn who can reach KubeGlass:\n%s", name, notes)
			continue
		}
		about := strings.Join(strings.Fields(warning), " ")
		who := "anyone who can reach"
		if !exposed {
			who = "every pod in the cluster can reach KubeGlass's Service"
		}
		for _, want := range []string{"with networkPolicy.enabled false the chart renders no NetworkPolicy, so " + who, "gets KubeGlass's own access, a shell in any pod included", "set networkPolicy.enabled to true"} {
			if !strings.Contains(about, want) {
				t.Errorf("%s: the warning doesn't say %q:\n%s", name, want, warning)
			}
		}
		if !strings.Contains(warning+"\n", "\n  networkPolicy:\n    enabled: true\n") {
			t.Errorf("%s: the warning's values don't turn the NetworkPolicy on:\n%s", name, warning)
		}
		if !exposed {
			if strings.Contains(warning, "ingressFrom:") {
				t.Errorf("%s: the warning shows an ingressFrom, which would let in more than helm test's pod:\n%s", name, warning)
			}
			continue
		}
		peers, ok := shownIngressFrom(t, warning)
		if !ok {
			t.Errorf("%s: the warning shows no networkPolicy.ingressFrom", name)
			continue
		}
		if by := selectedBy(peers); !slices.Equal(by, tc.shown) {
			t.Errorf("%s: the warning shows entries by %v (%+v), want %v", name, by, peers, tc.shown)
		}
	}
}

// service.externalTrafficPolicy renders on the Service when it is set, and
// only a LoadBalancer or NodePort Service may have it, as the API server
// allows. On a ClusterIP Service the chart fails with a message that names
// both values; the schema refuses a policy Kubernetes doesn't have.
func TestChart_ServiceExternalTrafficPolicy(t *testing.T) {
	with := func(service map[string]any) map[string]any {
		values := proxied()
		values["service"] = service
		return values
	}
	for name, tc := range map[string]struct {
		service map[string]any
		want    corev1.ServiceExternalTrafficPolicy
	}{
		"unset":                 {map[string]any{"type": "LoadBalancer"}, ""},
		"Local, a LoadBalancer": {map[string]any{"type": "LoadBalancer", "externalTrafficPolicy": "Local"}, corev1.ServiceExternalTrafficPolicyLocal},
		"Cluster, a NodePort":   {map[string]any{"type": "NodePort", "externalTrafficPolicy": "Cluster"}, corev1.ServiceExternalTrafficPolicyCluster},
	} {
		var svc corev1.Service
		if err := yaml.Unmarshal([]byte(file(mustRender(t, with(tc.service)), "service.yaml")), &svc); err != nil {
			t.Fatal(err)
		}
		if svc.Spec.ExternalTrafficPolicy != tc.want {
			t.Errorf("%s: the Service's externalTrafficPolicy is %q, want %q", name, svc.Spec.ExternalTrafficPolicy, tc.want)
		}
	}
	for name, tc := range map[string]struct {
		service map[string]any
		says    []string
	}{
		"Local, the default ClusterIP": {map[string]any{"externalTrafficPolicy": "Local"}, []string{"service.externalTrafficPolicy can't be set when service.type is ClusterIP", "set service.type to LoadBalancer or NodePort"}},
		"Cluster, a ClusterIP":         {map[string]any{"type": "ClusterIP", "externalTrafficPolicy": "Cluster"}, []string{"service.externalTrafficPolicy can't be set when service.type is ClusterIP"}},
		"an unknown policy":            {map[string]any{"type": "NodePort", "externalTrafficPolicy": "local"}, []string{"schema", "externalTrafficPolicy", "Local"}},
	} {
		_, err := render(t, with(tc.service))
		if err == nil {
			t.Errorf("%s: the chart rendered it", name)
			continue
		}
		for _, want := range tc.says {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("%s: the error doesn't say %q: %v", name, want, err)
			}
		}
	}
}

// Through a LoadBalancer or NodePort Service with the default traffic
// policy, the NetworkPolicy often sees a node's address in place of a
// client's. Where the local-mode notes ask for the clients' addresses in an
// ipBlock entry, they say to set service.externalTrafficPolicy to Local,
// and what Kubernetes' "Using Source IP" page says of it: with Local, a
// node without a KubeGlass pod drops what reaches its node port, and a load
// balancer that proxies connections shows its own addresses whatever the
// policy. With Local, the NodePort address in step 1 is that of a node that
// runs the pod.
func TestChart_NotesAskForTheClientsAddresses(t *testing.T) {
	ingress := map[string]any{"enabled": true, "hosts": []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}}}
	clients := map[string]any{"ipBlock": map[string]any{"cidr": "203.0.113.0/24"}}
	local := func(more map[string]any) map[string]any {
		values := map[string]any{"config": map[string]any{"authMode": "local"}}
		for k, v := range more {
			values[k] = v
		}
		return values
	}
	for name, tc := range map[string]struct {
		values map[string]any
		advice bool
	}{
		"a LoadBalancer, ingressFrom empty":    {local(map[string]any{"service": map[string]any{"type": "LoadBalancer"}}), true},
		"a NodePort, an ipBlock":               {local(map[string]any{"service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}), true},
		"a NodePort, a namespace":              {local(map[string]any{"service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}), true},
		"the Ingress and a LoadBalancer":       {local(map[string]any{"ingress": ingress, "service": map[string]any{"type": "LoadBalancer"}}), true},
		"a LoadBalancer, Cluster":              {local(map[string]any{"service": map[string]any{"type": "LoadBalancer", "externalTrafficPolicy": "Cluster"}}), true},
		"a NodePort, the policy off":           {local(map[string]any{"service": map[string]any{"type": "NodePort"}, "networkPolicy": map[string]any{"enabled": false}}), true},
		"a LoadBalancer, Local":                {local(map[string]any{"service": map[string]any{"type": "LoadBalancer", "externalTrafficPolicy": "Local"}}), false},
		"a NodePort, Local, an ipBlock":        {local(map[string]any{"service": map[string]any{"type": "NodePort", "externalTrafficPolicy": "Local"}, "networkPolicy": map[string]any{"ingressFrom": []any{clients}}}), false},
		"the Ingress":                          {local(map[string]any{"ingress": ingress}), false},
		"not exposed":                          {local(nil), false},
		"a LoadBalancer, impersonation mode":   {map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}, "service": map[string]any{"type": "LoadBalancer"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}, false},
		"a NodePort, Local, ingressFrom empty": {local(map[string]any{"service": map[string]any{"type": "NodePort", "externalTrafficPolicy": "Local"}}), false},
	} {
		notes := file(mustRender(t, tc.values), "NOTES.txt")
		oneLine := strings.Join(strings.Fields(notes), " ")
		service, _ := tc.values["service"].(map[string]any)
		serviceType, _ := service["type"].(string)
		for _, says := range []struct {
			phrase string
			want   bool
		}{
			{"Set service.externalTrafficPolicy to Local, so that the NetworkPolicy sees the clients' addresses: with Cluster, the Service's default, it often sees a node's address in their place.", tc.advice},
			{"With Local, a node that runs no KubeGlass pod drops connections to its node port, so clients have to use the address of the pod's node, which step 1 then gives and which changes when the pod moves to another node.", tc.advice && serviceType == "NodePort"},
			{"A load balancer that proxies connections (AWS's Classic ELB, for example) shows its own addresses whatever the policy, so there the ipBlock has to name the load balancer's addresses.", tc.advice && serviceType == "LoadBalancer"},
		} {
			if got := strings.Contains(oneLine, says.phrase); got != says.want {
				t.Errorf("%s: NOTES say %q: %v, want %v\n%s", name, says.phrase, got, says.want, notes)
			}
		}
		for _, gone := range []string{"Some network plugins show the policy a node's address", "With Local the Service sends traffic only to nodes"} {
			if strings.Contains(oneLine, gone) {
				t.Errorf("%s: NOTES still say %q:\n%s", name, gone, notes)
			}
		}
	}

	// With Local, a node without a KubeGlass pod drops what reaches its
	// node port, so step 1 asks for the address of the pod's node.
	for policy, want := range map[string]string{
		"":      `export NODE_IP=$(kubectl get nodes -o jsonpath="{.items[0].status.addresses[0].address}")`,
		"Local": `export NODE_IP=$(kubectl get pods -n kubeglass -l "app.kubernetes.io/name=kubeglass,app.kubernetes.io/instance=kg" -o jsonpath="{.items[0].status.hostIP}")`,
	} {
		service := map[string]any{"type": "NodePort"}
		if policy != "" {
			service["externalTrafficPolicy"] = policy
		}
		if notes := file(mustRender(t, local(map[string]any{"service": service})), "NOTES.txt"); !strings.Contains(notes, want) {
			t.Errorf("externalTrafficPolicy %q: NOTES lack %s:\n%s", policy, want, notes)
		}
	}
}

// Step 1 of the notes gives a LoadBalancer's address, an IP address or a
// host name as AWS's load balancers get, by kubectl's JSONPath. In local
// mode, where KubeGlass refuses host names it doesn't know, it says to add
// the load balancer's to config.allowedHosts. With a NodePort Service and
// Local, it says to ask for the pod's node once the pod has one, and again
// when the pod moves.
func TestChart_NotesGiveTheServicesAddress(t *testing.T) {
	export := regexp.MustCompile(`export SERVICE_HOST=\$\(kubectl get svc \S+ -n kubeglass -o jsonpath="([^"]+)"\)`)
	const allowedHosts = "If the load balancer gets a host name rather than an IP address, add the name to config.allowedHosts: in local mode KubeGlass refuses host names it doesn't know."
	for mode, values := range map[string]map[string]any{
		"local":         {"config": map[string]any{"authMode": "local"}, "service": map[string]any{"type": "LoadBalancer"}},
		"impersonation": {"config": map[string]any{"trustedProxies": "10.244.0.0/16"}, "service": map[string]any{"type": "LoadBalancer"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}},
	} {
		notes := file(mustRender(t, values), "NOTES.txt")
		m := export.FindStringSubmatch(notes)
		if m == nil || !strings.Contains(notes, `echo "http://${SERVICE_HOST}:8090/"`) {
			t.Fatalf("%s: step 1 doesn't export SERVICE_HOST and give its URL:\n%s", mode, notes)
		}
		for name, tc := range map[string]struct {
			ingress []corev1.LoadBalancerIngress
			want    string
		}{
			"an IP address": {[]corev1.LoadBalancerIngress{{IP: "203.0.113.10"}}, "203.0.113.10"},
			"a host name":   {[]corev1.LoadBalancerIngress{{Hostname: "kg-1234.us-east-1.elb.amazonaws.com"}}, "kg-1234.us-east-1.elb.amazonaws.com"},
			"no address":    {nil, ""},
		} {
			// As kubectl get -o jsonpath prints it, with its default
			// --allow-missing-template-keys.
			printer, err := printers.NewJSONPathPrinter(m[1])
			if err != nil {
				t.Fatalf("%s: kubectl can't parse %s: %v", mode, m[1], err)
			}
			printer.AllowMissingKeys(true)
			svc := &corev1.Service{
				TypeMeta:   metav1.TypeMeta{APIVersion: "v1", Kind: "Service"},
				ObjectMeta: metav1.ObjectMeta{Name: "kg", Namespace: "kubeglass"},
				Status:     corev1.ServiceStatus{LoadBalancer: corev1.LoadBalancerStatus{Ingress: tc.ingress}},
			}
			var out bytes.Buffer
			if err := printer.PrintObj(svc, &out); err != nil {
				t.Fatalf("%s, %s: %v", mode, name, err)
			}
			if out.String() != tc.want {
				t.Errorf("%s, %s: %s gives %q, want %q", mode, name, m[1], out.String(), tc.want)
			}
		}
		if says := strings.Contains(strings.Join(strings.Fields(notes), " "), allowedHosts); says != (mode == "local") {
			t.Errorf("%s: step 1 says to add a host name to config.allowedHosts: %v, want %v\n%s", mode, says, mode == "local", notes)
		}
	}

	const scheduled = "With externalTrafficPolicy Local, only a node that runs a KubeGlass pod answers on the node port. Run these once the pod is scheduled, and again when it moves to another node:"
	for policy, want := range map[string]bool{"": false, "Cluster": false, "Local": true} {
		service := map[string]any{"type": "NodePort"}
		if policy != "" {
			service["externalTrafficPolicy"] = policy
		}
		notes := file(mustRender(t, map[string]any{"config": map[string]any{"authMode": "local"}, "service": service}), "NOTES.txt")
		if says := strings.Contains(strings.Join(strings.Fields(notes), " "), scheduled); says != want {
			t.Errorf("externalTrafficPolicy %q: step 1 says to run it once the pod is scheduled: %v, want %v\n%s", policy, says, want, notes)
		}
	}
}

// The notes' kubectl get pods -l takes a selector that kubectl parses and
// that selects the release's pods.
func TestChart_NotesSelectThePods(t *testing.T) {
	out := mustRender(t, proxied())
	m := regexp.MustCompile(`kubectl get pods -n kubeglass -l "([^"]+)"`).FindStringSubmatch(file(out, "NOTES.txt"))
	if m == nil {
		t.Fatalf("NOTES have no kubectl get pods -l:\n%s", file(out, "NOTES.txt"))
	}
	selector, err := labels.Parse(m[1])
	if err != nil {
		t.Fatalf("kubectl can't parse the selector %q: %v", m[1], err)
	}
	var deploy appsv1.Deployment
	if err := yaml.Unmarshal([]byte(file(out, "deployment.yaml")), &deploy); err != nil {
		t.Fatal(err)
	}
	if selector.Empty() || !selector.Matches(labels.Set(deploy.Spec.Template.Labels)) {
		t.Errorf("the selector %q doesn't select the pods, labeled %v", m[1], deploy.Spec.Template.Labels)
	}
}

// /metrics shares KubeGlass's port with the UI and the API. Where the
// NetworkPolicy lets in only networkPolicy.ingressFrom (wherever it is set,
// and in local mode where the chart doesn't expose KubeGlass), Prometheus
// can't scrape it until an entry there admits its pods, and KubeGlassDown
// fires while KubeGlass is up. Where it will once ingressFrom is set (in
// impersonation mode, and in local mode where the chart exposes
// KubeGlass), the notes say what will happen then. With a ServiceMonitor
// or the alert rules on, the notes say so, show an entry that admits only
// those pods and, in local mode, say that those pods get KubeGlass's own
// access too.
func TestChart_NotesAskToAdmitPrometheus(t *testing.T) {
	with := func(values map[string]any, more ...string) map[string]any {
		for _, key := range more {
			if key == "policy off" {
				values["networkPolicy"] = map[string]any{"enabled": false}
				continue
			}
			values[key] = map[string]any{"enabled": true}
		}
		return values
	}
	local := func() map[string]any { return map[string]any{"config": map[string]any{"authMode": "local"}} }
	token := func() map[string]any { return map[string]any{"config": map[string]any{"authMode": "token"}} }
	exposedLocal := func() map[string]any {
		values := local()
		values["service"] = map[string]any{"type": "LoadBalancer"}
		return values
	}
	const (
		no    = ""
		now   = "now"
		later = "once ingressFrom is set"
	)
	for name, tc := range map[string]struct {
		values  map[string]any
		upgrade bool
		when    string // when the NetworkPolicy keeps Prometheus out; no for no paragraph
	}{
		"local with the alert rules":                     {with(local(), "prometheusRule"), false, now},
		"local with a ServiceMonitor":                    {with(local(), "serviceMonitor"), false, now},
		"local without either":                           {local(), false, no},
		"local with the policy off":                      {with(local(), "prometheusRule", "policy off"), false, no},
		"local with a LoadBalancer, upgraded":            {with(exposedLocal(), "prometheusRule"), true, later},
		"local with a LoadBalancer and a ServiceMonitor": {with(exposedLocal(), "serviceMonitor"), false, later},
		"impersonation with a ServiceMonitor":            {with(proxied(), "serviceMonitor"), false, now},
		"impersonation upgraded without ingressFrom":     {with(map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}}, "prometheusRule"), true, later},
		"impersonation upgraded, a ServiceMonitor":       {with(map[string]any{"config": map[string]any{"trustedProxies": "10.244.0.0/16"}}, "serviceMonitor"), true, later},
		"token, which admits every source":               {with(token(), "prometheusRule"), false, no},
		"token with ingressFrom and a ServiceMonitor":    {with(map[string]any{"config": map[string]any{"authMode": "token"}, "networkPolicy": map[string]any{"ingressFrom": []any{ingressNginx()}}}, "serviceMonitor"), false, now},
	} {
		do := render
		if tc.upgrade {
			do = renderUpgrade
		}
		out, err := do(t, tc.values)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		notes := file(out, "NOTES.txt")
		i := strings.Index(notes, "\nPrometheus:")
		if got, want := i >= 0, tc.when != no; got != want {
			t.Errorf("%s: NOTES ask to admit Prometheus: %v, want %v\n%s", name, got, want, notes)
		}
		if i < 0 || tc.when == no {
			continue
		}
		about := notes[i+1:]
		if end := strings.Index(about, "\n  networkPolicy:"); end >= 0 {
			wrappedEvenly(t, name, about[:end])
		}
		oneLine := strings.Join(strings.Fields(about), " ")
		rules := tc.values["prometheusRule"] != nil
		for phrase, want := range map[string]bool{
			"Prometheus can't scrape it":                                                       tc.when == now,
			"KubeGlassDown fires while KubeGlass is up":                                        tc.when == now && rules,
			"Prometheus won't be able to scrape it then":                                       tc.when == later,
			"KubeGlassDown will fire while KubeGlass is up":                                    tc.when == later && rules,
			"in local mode those pods get KubeGlass's own access, a shell in any pod included": tc.values["config"].(map[string]any)["authMode"] == "local",
		} {
			if got := strings.Contains(oneLine, phrase); got != want {
				t.Errorf("%s: NOTES say %q: %v, want %v\n%s", name, phrase, got, want, about)
			}
		}
		shown, ok := shownIngressFrom(t, about)
		if !ok {
			t.Errorf("%s: no values YAML under Prometheus in NOTES", name)
			continue
		}
		if !slices.ContainsFunc(shown, func(p networkingv1.NetworkPolicyPeer) bool {
			return p.NamespaceSelector != nil && p.PodSelector != nil && p.PodSelector.MatchLabels["app.kubernetes.io/name"] == "prometheus"
		}) {
			t.Errorf("%s: NOTES show %+v, want one entry that selects the Prometheus pods by namespace and labels", name, shown)
		}
	}
}

// wrappedEvenly fails the test when a paragraph of text, which the notes
// wrap by hand, has a line over 76 characters, one but the last under 55,
// or a last line of one word, or of two that end with a colon (such as
// "for example:", before the values it introduces), as when a template's
// condition leaves them on a line of their own.
func wrappedEvenly(t *testing.T, name, text string) {
	t.Helper()
	for _, paragraph := range strings.Split(strings.TrimSpace(text), "\n\n") {
		lines := strings.Split(paragraph, "\n")
		for n, line := range lines {
			last := n == len(lines)-1
			words := len(strings.Fields(line))
			orphan := words < 2 || (words < 3 && strings.HasSuffix(line, ":"))
			if len(line) > 76 || (!last && len(line) < 55) || (last && n > 0 && orphan) {
				t.Errorf("%s: NOTES wrap unevenly, line %q in:\n%s", name, line, paragraph)
			}
		}
	}
}

// prose is the notes' paragraphs from the one that starts with heading
// (such as "Sign-in:") up to the next that starts with another heading, but
// "Network policy:", without their indented lines: the values YAML and
// commands they show.
func prose(notes, heading string) string {
	i := strings.Index(notes, "\n"+heading)
	if i < 0 {
		return ""
	}
	nextHeading := regexp.MustCompile(`^[A-Z][a-z]+( [a-z]+)?: `)
	var kept []string
	for n, paragraph := range strings.Split(notes[i+1:], "\n\n") {
		if n > 0 && nextHeading.MatchString(paragraph) && !strings.HasPrefix(paragraph, "Network policy: ") {
			break
		}
		var lines []string
		for _, line := range strings.Split(paragraph, "\n") {
			if line != "" && !strings.HasPrefix(line, " ") {
				lines = append(lines, line)
			}
		}
		if len(lines) > 0 {
			kept = append(kept, strings.Join(lines, "\n"))
		}
	}
	return strings.Join(kept, "\n\n")
}

// In local mode the notes' Sign-in paragraph, its hints and the warning
// about who can reach KubeGlass wrap evenly, whichever variant the values
// pick.
func TestChart_LocalModeNotesWrapEvenly(t *testing.T) {
	ingress := map[string]any{"enabled": true, "hosts": []any{map[string]any{"host": "kubeglass.example.com", "paths": []any{map[string]any{"path": "/", "pathType": "Prefix"}}}}}
	clients := map[string]any{"ipBlock": map[string]any{"cidr": "203.0.113.0/24"}}
	exposures := map[string]map[string]any{
		"not exposed":                    {},
		"the Ingress":                    {"ingress": ingress},
		"a LoadBalancer":                 {"service": map[string]any{"type": "LoadBalancer"}},
		"a NodePort":                     {"service": map[string]any{"type": "NodePort"}},
		"the Ingress and a NodePort":     {"ingress": ingress, "service": map[string]any{"type": "NodePort"}},
		"the Ingress, a LoadBalancer":    {"ingress": ingress, "service": map[string]any{"type": "LoadBalancer"}},
		"a LoadBalancer, Local":          {"service": map[string]any{"type": "LoadBalancer", "externalTrafficPolicy": "Local"}},
		"the Ingress, a NodePort, Local": {"ingress": ingress, "service": map[string]any{"type": "NodePort", "externalTrafficPolicy": "Local"}},
	}
	policies := map[string]map[string]any{
		"ingressFrom empty":       {},
		"a namespace":             {"ingressFrom": []any{ingressNginx()}},
		"an ipBlock":              {"ingressFrom": []any{clients}},
		"a namespace, an ipBlock": {"ingressFrom": []any{ingressNginx(), clients}},
		"the policy off":          {"enabled": false},
	}
	for exposure, exposed := range exposures {
		for policy, networkPolicy := range policies {
			for _, readSecrets := range []bool{true, false} {
				values := map[string]any{
					"config":        map[string]any{"authMode": "local"},
					"rbac":          map[string]any{"readSecrets": readSecrets},
					"networkPolicy": networkPolicy,
				}
				for k, v := range exposed {
					values[k] = v
				}
				name := fmt.Sprintf("%s, %s, readSecrets %v", exposure, policy, readSecrets)
				notes := file(mustRender(t, values), "NOTES.txt")
				text := prose(notes, "Sign-in:")
				if text == "" {
					t.Errorf("%s: NOTES have no Sign-in paragraph", name)
				}
				wrappedEvenly(t, name, text)
				wrappedEvenly(t, name, notesSection(notes, "Storage:"))
			}
		}
	}
}

// The Storage paragraph wraps evenly with browser sign-in and without.
func TestChart_StorageNotesWrapEvenly(t *testing.T) {
	for name, values := range map[string]map[string]any{
		"impersonation": proxied(),
		"local":         {"config": map[string]any{"authMode": "local"}},
		"token":         {"config": map[string]any{"authMode": "token"}},
	} {
		storage := notesSection(file(mustRender(t, values), "NOTES.txt"), "Storage:")
		if storage == "" {
			t.Errorf("%s: NOTES have no Storage paragraph", name)
		}
		wrappedEvenly(t, name, storage)
	}
}

// testPod is the pod helm test runs, and the URL it asks.
func testPod(t *testing.T, out map[string]string) (corev1.Pod, *url.URL) {
	t.Helper()
	var pod corev1.Pod
	if err := yaml.Unmarshal([]byte(file(out, "tests/test-connection.yaml")), &pod); err != nil {
		t.Fatal(err)
	}
	script := strings.Join(pod.Spec.Containers[0].Command, " ")
	if strings.Contains(strings.ToLower(script), "host:") {
		t.Errorf("the test sets its own Host header, which hides what clients in the cluster get:\n%s", script)
	}
	raw := regexp.MustCompile(`http://[^"' ]+`).FindString(script)
	u, err := url.Parse(raw)
	if err != nil || raw == "" {
		t.Fatalf("no URL in the test's command %q: %v", script, err)
	}
	return pod, u
}

// In local mode the host guard answers only to the names it knows. helm
// test, like any client in the cluster, asks the Service by its name, so
// the chart lets KubeGlass answer to the Service's own names.
func TestChart_HelmTestPassesTheHostGuard(t *testing.T) {
	out := mustRender(t, map[string]any{"config": map[string]any{"authMode": "local", "allowedHosts": "kubeglass.example.com"}})
	_, u := testPod(t, out)
	var cm struct{ Data map[string]string }
	if err := yaml.Unmarshal([]byte(file(out, "configmap.yaml")), &cm); err != nil {
		t.Fatal(err)
	}
	guard := middleware.HostGuard(strings.Split(cm.Data["KUBEGLASS_ALLOWED_HOSTS"], ","))(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	for host, want := range map[string]int{
		u.Host:                            http.StatusOK,
		"kg-kubeglass.kubeglass:8090":     http.StatusOK,
		"kg-kubeglass.kubeglass.svc:8090": http.StatusOK,
		"kubeglass.example.com":           http.StatusOK,
		"kg-kubeglass.example.com:8090":   http.StatusForbidden,
	} {
		rec := httptest.NewRecorder()
		guard.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "http://"+host+"/readyz", nil))
		if rec.Code != want {
			t.Errorf("Host %s: %d, want %d (KUBEGLASS_ALLOWED_HOSTS %q)", host, rec.Code, want, cm.Data["KUBEGLASS_ALLOWED_HOSTS"])
		}
	}
}

// matches reports whether selector, a set of labels to match, selects a
// pod with labels.
func matches(selector, labels map[string]string) bool {
	for k, v := range selector {
		if labels[k] != v {
			return false
		}
	}
	return true
}

// helm test's pod is no KubeGlass pod: the Deployment, the Service and the
// NetworkPolicy don't select it. Where the NetworkPolicy names who may
// reach KubeGlass, it admits the test pod too, from the release's
// namespace only.
func TestChart_HelmTestPodGetsThrough(t *testing.T) {
	production := productionValues(t)
	local := map[string]any{"config": map[string]any{"authMode": "local"}}
	for name, values := range map[string]map[string]any{
		"default oidc": oidcValues(), "impersonation": proxied(), "production": production, "local": local,
	} {
		out := mustRender(t, values)
		pod, _ := testPod(t, out)
		if pod.Labels["app.kubernetes.io/component"] != "test-connection" {
			t.Errorf("%s: the test pod's labels %v lack app.kubernetes.io/component: test-connection", name, pod.Labels)
		}
		var deploy appsv1.Deployment
		var svc corev1.Service
		if err := yaml.Unmarshal([]byte(file(out, "deployment.yaml")), &deploy); err != nil {
			t.Fatal(err)
		}
		if err := yaml.Unmarshal([]byte(file(out, "service.yaml")), &svc); err != nil {
			t.Fatal(err)
		}
		np := networkPolicy(t, out)
		for what, selector := range map[string]map[string]string{
			"the Deployment": deploy.Spec.Selector.MatchLabels, "the Service": svc.Spec.Selector, "the NetworkPolicy": np.Spec.PodSelector.MatchLabels,
		} {
			if matches(selector, pod.Labels) {
				t.Errorf("%s: %s selects the test pod (%v)", name, what, pod.Labels)
			}
		}

		sources, ok := servicePortSources(np)
		if ok && sources == nil {
			continue // every source may reach KubeGlass
		}
		if !slices.ContainsFunc(sources, func(p networkingv1.NetworkPolicyPeer) bool {
			return p.NamespaceSelector == nil && p.IPBlock == nil && p.PodSelector != nil && len(p.PodSelector.MatchLabels) > 0 &&
				matches(p.PodSelector.MatchLabels, pod.Labels) && p.PodSelector.MatchLabels["app.kubernetes.io/component"] == "test-connection"
		}) {
			t.Errorf("%s: the NetworkPolicy keeps the test pod out: it admits %+v", name, sources)
		}
	}
}

// values-production.yaml follows the production checklist: it sets
// KUBEGLASS_ENV=production, and it doesn't ask Prometheus to scrape a port
// its NetworkPolicy keeps Prometheus out of. /metrics shares that port with
// the UI and API, so the file says how to admit Prometheus rather than
// admitting a namespace.
func TestChart_ProductionValues(t *testing.T) {
	out := mustRender(t, productionValues(t))
	var cm struct{ Data map[string]string }
	if err := yaml.Unmarshal([]byte(file(out, "configmap.yaml")), &cm); err != nil {
		t.Fatal(err)
	}
	if cm.Data["KUBEGLASS_ENV"] != "production" {
		t.Errorf("KUBEGLASS_ENV = %q, want production", cm.Data["KUBEGLASS_ENV"])
	}
	var deploy appsv1.Deployment
	if err := yaml.Unmarshal([]byte(file(out, "deployment.yaml")), &deploy); err != nil {
		t.Fatal(err)
	}
	sources, _ := servicePortSources(networkPolicy(t, out))
	for _, p := range sources {
		if p.NamespaceSelector != nil && p.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != "ingress-nginx" {
			t.Errorf("the production NetworkPolicy admits another namespace to KubeGlass's port: %+v", p)
		}
	}
	if scrape := deploy.Spec.Template.Annotations["prometheus.io/scrape"]; scrape != "" {
		t.Errorf("the pods ask to be scraped (prometheus.io/scrape %q), but the NetworkPolicy admits only %+v", scrape, sources)
	}

	// config.environment is left out unless set, so installs that set
	// KUBEGLASS_ENV in extraEnv, or not at all, don't change.
	env, _ := renderedPod(t, proxied())
	if v, ok := env["KUBEGLASS_ENV"]; ok {
		t.Errorf("the default ConfigMap sets KUBEGLASS_ENV = %q", v)
	}
	v := oidcValues()
	v["config"].(map[string]any)["environment"] = "production"
	if env, _ := renderedPod(t, v); env["KUBEGLASS_ENV"] != "production" {
		t.Errorf("config.environment production: KUBEGLASS_ENV = %q", env["KUBEGLASS_ENV"])
	}
	if _, err := render(t, map[string]any{"config": map[string]any{"authMode": "local", "environment": "prod"}}); err == nil {
		t.Error("the schema accepted config.environment prod, which KubeGlass refuses at start")
	}
}

// The alert rules match the release's own series: the restarts of its
// container, named after the chart, in its pods and namespace, and its
// metrics by namespace and pod, which a ServiceMonitor's scrape adds and an
// annotation scrape can add, where job is the ServiceMonitor's alone.
func TestChart_AlertsMatchTheRelease(t *testing.T) {
	v := proxied()
	v["prometheusRule"] = map[string]any{"enabled": true, "namespace": "monitoring"}
	out := mustRender(t, v)
	_, c := renderedPod(t, v)
	var rule struct {
		Spec struct {
			Groups []struct {
				Rules []struct{ Alert, Expr string }
			}
		}
	}
	if err := yaml.Unmarshal([]byte(file(out, "prometheusrule.yaml")), &rule); err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, g := range rule.Spec.Groups {
		for _, r := range g.Rules {
			seen++
			for _, want := range []string{`namespace="kubeglass"`, `pod=~"kg-kubeglass-.*"`} {
				if !strings.Contains(r.Expr, want) {
					t.Errorf("%s doesn't match %s: %s", r.Alert, want, r.Expr)
				}
			}
			if strings.Contains(r.Expr, "job=") {
				t.Errorf("%s matches job, which only the ServiceMonitor sets: %s", r.Alert, r.Expr)
			}
			if r.Alert == "KubeGlassPodRestarting" && !strings.Contains(r.Expr, `container="`+c.Name+`"`) {
				t.Errorf("%s doesn't match the container %q: %s", r.Alert, c.Name, r.Expr)
			}
		}
	}
	if seen != 3 {
		t.Errorf("the PrometheusRule has %d rules, want 3:\n%s", seen, file(out, "prometheusrule.yaml"))
	}
}

// With nodeShell.enabled, KubeGlass deletes at start the node shell pods it
// left behind after a crash: it finds them by an instance ID that stays the
// same for the release, and may list and delete pods in the node shell
// namespace only. Without it, nothing about node shells changes.
func TestChart_NodeShellLeftoversCanBeDeleted(t *testing.T) {
	sum := sha256.Sum256([]byte("kubeglass/kg"))
	id := hex.EncodeToString(sum[:])[:16]
	podVerbs := func(role rbacv1.ClusterRole) (verbs []string) {
		for _, verb := range []string{"get", "list", "watch", "create", "update", "patch", "delete", "deletecollection"} {
			if allows(role, verb, "", "pods") {
				verbs = append(verbs, verb)
			}
		}
		return verbs
	}

	off := proxied()
	out := mustRender(t, off)
	env, _ := renderedPod(t, off)
	if env["KUBEGLASS_INSTANCE_ID"] != id {
		t.Errorf("KUBEGLASS_INSTANCE_ID = %q, want %q (the release's namespace and name, hashed)", env["KUBEGLASS_INSTANCE_ID"], id)
	}
	for _, key := range []string{"KUBEGLASS_ENABLE_NODE_SHELL", "KUBEGLASS_NODE_SHELL_NAMESPACE"} {
		if v, ok := env[key]; ok {
			t.Errorf("by default the ConfigMap sets %s = %q", key, v)
		}
	}
	if rbac := file(out, "nodeshell-rbac.yaml"); strings.TrimSpace(rbac) != "" {
		t.Errorf("by default the chart renders node shell RBAC:\n%s", rbac)
	}

	on := proxied()
	on["nodeShell"] = map[string]any{"enabled": true}
	out = mustRender(t, on)
	env, _ = renderedPod(t, on)
	if env["KUBEGLASS_ENABLE_NODE_SHELL"] != "true" || env["KUBEGLASS_NODE_SHELL_NAMESPACE"] != "kubeglass-system" || env["KUBEGLASS_INSTANCE_ID"] != id {
		t.Errorf("with nodeShell.enabled the ConfigMap has %v", env)
	}
	var role rbacv1.ClusterRole // a Role's rules read the same
	var binding rbacv1.RoleBinding
	docs := strings.Split(file(out, "nodeshell-rbac.yaml"), "\n---\n")
	if len(docs) != 2 {
		t.Fatalf("want a Role and a RoleBinding:\n%s", file(out, "nodeshell-rbac.yaml"))
	}
	if err := yaml.Unmarshal([]byte(docs[0]), &role); err != nil {
		t.Fatal(err)
	}
	if err := yaml.Unmarshal([]byte(docs[1]), &binding); err != nil {
		t.Fatal(err)
	}
	if role.Kind != "Role" || role.Namespace != "kubeglass-system" || len(role.Rules) != 1 || !slices.Equal(podVerbs(role), []string{"list", "delete"}) {
		t.Errorf("the node shell Role: %s in %q with %+v", role.Kind, role.Namespace, role.Rules)
	}
	if binding.Namespace != "kubeglass-system" || binding.RoleRef.Kind != "Role" || binding.RoleRef.Name != role.Name ||
		len(binding.Subjects) != 1 || binding.Subjects[0].Kind != "ServiceAccount" || binding.Subjects[0].Name != "kg-kubeglass" || binding.Subjects[0].Namespace != "kubeglass" {
		t.Errorf("the node shell RoleBinding: %+v", binding)
	}
	if verbs := podVerbs(clusterRole(t, on)); !slices.Equal(verbs, []string{"get", "list", "watch"}) {
		t.Errorf("the ClusterRole lets KubeGlass %v pods anywhere; it may only read them", verbs)
	}

	// Two releases of one name in two namespaces share the node shell
	// namespace: their IDs and Role names differ.
	other, err := renderAs(t, on, common.ReleaseOptions{Name: "kg", Namespace: "team-b", IsInstall: true})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(file(other, "configmap.yaml"), id) {
		t.Error("a release of the same name in another namespace has the same instance ID")
	}
	var otherRole rbacv1.ClusterRole
	if err := yaml.Unmarshal([]byte(strings.Split(file(other, "nodeshell-rbac.yaml"), "\n---\n")[0]), &otherRole); err != nil {
		t.Fatal(err)
	}
	if otherRole.Name == role.Name {
		t.Errorf("both releases name their Role %q in kubeglass-system", role.Name)
	}
}

// In local mode node shells would run as KubeGlass's ServiceAccount, which
// the chart lets neither create pods nor use nodes/proxy, as everyone who
// reaches KubeGlass would then get a root shell on every node. So
// nodeShell.enabled there fails the render, install and upgrade alike, and
// says why, rather than turning on node shells that can't start.
func TestChart_NodeShellsNotInLocalMode(t *testing.T) {
	values := func() map[string]any {
		return map[string]any{"config": map[string]any{"authMode": "local"}, "nodeShell": map[string]any{"enabled": true}}
	}
	for name, do := range map[string]func(*testing.T, map[string]any) (map[string]string, error){"install": render, "upgrade": renderUpgrade} {
		_, err := do(t, values())
		if err == nil {
			t.Errorf("%s: local mode with nodeShell.enabled rendered", name)
			continue
		}
		for _, want := range []string{"nodeShell.enabled", "config.authMode is local", "nodes/proxy", "impersonation, oidc or token"} {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("%s: the message doesn't say %q: %v", name, want, err)
			}
		}
	}
	if _, err := render(t, map[string]any{"config": map[string]any{"authMode": "local"}}); err != nil {
		t.Errorf("local mode without node shells: %v", err)
	}
}

// productionValues is values-production.yaml with the trusted proxies its
// header sets. The chart's loader skips the file (.helmignore).
func productionValues(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile("kubeglass/values-production.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var values map[string]any
	if err := yaml.Unmarshal(raw, &values); err != nil {
		t.Fatal(err)
	}
	values["config"].(map[string]any)["trustedProxies"] = "10.244.0.0/16"
	return values
}

// The change history reads what the cluster keeps of its past as
// KubeGlass itself: Deployments' ReplicaSets, StatefulSets' and
// DaemonSets' ControllerRevisions, and Helm's release records, which are
// Secrets: it lists them to find a release's revisions and gets each
// record it shows.
func TestChart_HistoryCanReadTheClustersRecords(t *testing.T) {
	values := proxied()
	role := clusterRole(t, values)
	for _, want := range []struct{ verb, group, resource string }{
		{"get", "", "secrets"},
		{"list", "", "secrets"},
		{"watch", "", "secrets"},
		{"list", "apps", "replicasets"},
		{"list", "apps", "controllerrevisions"},
	} {
		if !allows(role, want.verb, want.group, want.resource) {
			t.Errorf("the ClusterRole can't %s %s in %q", want.verb, want.resource, want.group)
		}
	}

	values["rbac"] = map[string]any{"readSecrets": false}
	role = clusterRole(t, values)
	for _, verb := range []string{"get", "list", "watch"} {
		if allows(role, verb, "", "secrets") {
			t.Errorf("with readSecrets off the ClusterRole can still %s Secrets", verb)
		}
	}
}

// renderedPod is the chart's ConfigMap data and container, rendered with values.
func renderedPod(t *testing.T, values map[string]any) (map[string]string, corev1.Container) {
	t.Helper()
	out := mustRender(t, values)
	var cm struct{ Data map[string]string }
	if err := yaml.Unmarshal([]byte(file(out, "configmap.yaml")), &cm); err != nil {
		t.Fatal(err)
	}
	var deploy appsv1.Deployment
	if err := yaml.Unmarshal([]byte(file(out, "deployment.yaml")), &deploy); err != nil {
		t.Fatal(err)
	}
	return cm.Data, deploy.Spec.Template.Spec.Containers[0]
}

// Helm's cache, repositories file and data are on a volume the container
// can write, and the root filesystem stays read-only.
func TestChart_HelmHomeIsWritable(t *testing.T) {
	env, c := renderedPod(t, proxied())
	if c.SecurityContext == nil || c.SecurityContext.ReadOnlyRootFilesystem == nil || !*c.SecurityContext.ReadOnlyRootFilesystem {
		t.Error("the root filesystem isn't read-only")
	}
	for _, name := range []string{"HELM_CACHE_HOME", "HELM_CONFIG_HOME", "HELM_DATA_HOME"} {
		path := env[name]
		writable := slices.ContainsFunc(c.VolumeMounts, func(m corev1.VolumeMount) bool {
			return !m.ReadOnly && strings.HasPrefix(path, m.MountPath+"/")
		})
		if path == "" || !writable {
			t.Errorf("%s = %q, not on a writable volume (%+v)", name, path, c.VolumeMounts)
		}
	}
}

// Shutdown takes a little less than the pod's grace period, so running
// Helm operations can end before the kubelet stops the container.
// Shutdown, its delay included, ends 5 seconds before the kubelet stops
// the container; the delay is at most half of it, so the rest has time
// for requests, Helm operations and the store.
func TestChart_ShutdownFitsTheGracePeriod(t *testing.T) {
	for grace, want := range map[any][2]string{nil: {"55s", "5s"}, 90: {"85s", "5s"}, 12: {"7s", "3s"}, 3: {"1s", "0s"}} {
		values := proxied()
		if grace != nil {
			values["terminationGracePeriodSeconds"] = grace
		}
		env, _ := renderedPod(t, values)
		if env["KUBEGLASS_DRAIN_TIMEOUT"] != want[0] || env["KUBEGLASS_SHUTDOWN_DELAY"] != want[1] {
			t.Errorf("grace period %v: KUBEGLASS_DRAIN_TIMEOUT = %q and KUBEGLASS_SHUTDOWN_DELAY = %q, want %q and %q",
				grace, env["KUBEGLASS_DRAIN_TIMEOUT"], env["KUBEGLASS_SHUTDOWN_DELAY"], want[0], want[1])
		}
	}
}
