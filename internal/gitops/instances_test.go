// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package gitops

// Clusters with two Argo CD or two Flux installations: every installation
// lists the whole cluster, and each application is listed once, under the
// installation that manages it.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
)

// twoInstances discovers the installations of the controller deployment
// in each of namespaces, holding objs, with core objects such as
// Argo CD's argocd-cmd-params-cm.
func twoInstances(t *testing.T, controller, group string, namespaces []string, core []runtime.Object, objs ...string) *Manager {
	t.Helper()
	for _, ns := range namespaces {
		core = append(core, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: controller, Namespace: ns}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}})
	}
	cs := fake.NewSimpleClientset(core...)
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{GroupVersion: group})
	decoded := make([]runtime.Object, 0, len(objs))
	for _, doc := range objs {
		decoded = append(decoded, fromJSON(t, doc))
	}
	m := NewManager(newMultiDC(decoded...), cs)
	if _, err := m.Discover(context.Background()); err != nil {
		t.Fatal(err)
	}
	return m
}

// newMultiDC is a dynamic client that serves Argo CD's and Flux's kinds.
func newMultiDC(objs ...runtime.Object) *dynamicfake.FakeDynamicClient {
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{
			argoAppGVR:                "ApplicationList",
			argoAppProjectGVR:         "AppProjectList",
			fluxKustomizationGVR:      "KustomizationList",
			fluxHelmReleaseGVR:        "HelmReleaseList",
			fluxHelmReleaseV2Beta1GVR: "HelmReleaseList",
			fluxGitRepoGVR:            "GitRepositoryList",
			fluxHelmRepoGVR:           "HelmRepositoryList",
			fluxHelmRepoV1Beta2GVR:    "HelmRepositoryList",
			fluxOCIRepoGVR:            "OCIRepositoryList",
			fluxOCIRepoV1Beta2GVR:     "OCIRepositoryList",
		},
		objs...,
	)
}

func argoApp(namespace, name string) string {
	return `{"apiVersion": "argoproj.io/v1alpha1", "kind": "Application",
	  "metadata": {"name": "` + name + `", "namespace": "` + namespace + `"},
	  "spec": {"destination": {"server": "https://kubernetes.default.svc", "namespace": "` + name + `"}},
	  "status": {"health": {"status": "Healthy"}, "sync": {"status": "Synced"}}}`
}

func appsByInstance(t *testing.T, m *Manager) []string {
	t.Helper()
	apps, failed := m.ListAllApplications(context.Background())
	if failed != nil {
		t.Fatal(failed)
	}
	out := make([]string, 0, len(apps))
	for _, a := range apps {
		out = append(out, a.InstanceID+" "+a.Namespace+"/"+a.Name)
	}
	slices.Sort(out)
	return out
}

func TestManager_TwoArgoCDInstances_ListEachApplicationOnce(t *testing.T) {
	t.Parallel()
	// team-a-argocd also manages Applications in team-a-* (Argo CD's
	// application.namespaces); argocd manages its own namespace only.
	params := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-cmd-params-cm", Namespace: "team-a-argocd"},
		Data:       map[string]string{"application.namespaces": "team-b, team-a-*"},
	}
	m := twoInstances(t, "argocd-server", "argoproj.io/v1alpha1", []string{"argocd", "team-a-argocd"}, []runtime.Object{params},
		argoApp("argocd", "shop"), argoApp("team-a-argocd", "billing"), argoApp("team-a-apps", "search"), argoApp("elsewhere", "stray"))

	want := []string{
		"argocd/argocd argocd/shop",
		"argocd/argocd elsewhere/stray",
		"argocd/team-a-argocd team-a-apps/search",
		"argocd/team-a-argocd team-a-argocd/billing",
	}
	if got := appsByInstance(t, m); !slices.Equal(got, want) {
		t.Errorf("applications = %v, want %v", got, want)
	}

	info, err := m.Discover(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, p := range info {
		counts[p.InstanceID] = p.AppCount
	}
	if counts["argocd/argocd"] != 2 || counts["argocd/team-a-argocd"] != 2 {
		t.Errorf("app counts = %v, want 2 for each instance", counts)
	}

	clusters, failed := m.GetManagedClusters(context.Background())
	if failed != nil {
		t.Fatal(failed)
	}
	for _, c := range clusters {
		if c.AppCount != 2 {
			t.Errorf("cluster %s under %s counts %d applications, want 2", c.Name, c.InstanceID, c.AppCount)
		}
	}

	nodes, failed := m.GetTopology(context.Background())
	if failed != nil {
		t.Fatal(failed)
	}
	apps := 0
	for _, n := range nodes {
		switch n.Kind {
		case "controller":
			if n.AppCount != 2 {
				t.Errorf("controller %s counts %d applications, want 2", n.InstanceID, n.AppCount)
			}
		case "app":
			apps++
		case "cluster":
			if n.AppCount != 4 {
				t.Errorf("cluster %s counts %d applications, want 4", n.Label, n.AppCount)
			}
		}
	}
	if apps != 4 {
		t.Errorf("topology has %d application nodes, want 4", apps)
	}
}

// Argo CD reads application.namespaces with gobwas/glob, and regexp2 for
// a regular expression between slashes (util/security's
// IsNamespaceEnabled), so a negated class and a lookahead pick the
// installation as Argo CD does. It splits the list at commas, so
// {red,blue} is two patterns, neither of which matches blue. A pattern
// that doesn't compile matches no namespace, and is logged once.
func TestManager_TwoArgoCDInstances_ReadApplicationNamespacesAsArgoCD(t *testing.T) {
	t.Parallel()
	params := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: "argocd-cmd-params-cm", Namespace: "team-argocd"},
		Data:       map[string]string{"application.namespaces": "[!a]*-apps, {red,blue}, /^team-(?!b)/, /(/, x-["},
	}
	core := []runtime.Object{params}
	for _, ns := range []string{"argocd", "team-argocd"} {
		core = append(core, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: ns}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}})
	}
	cs := fake.NewSimpleClientset(core...)
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{GroupVersion: "argoproj.io/v1alpha1"})
	var objs []runtime.Object
	for _, app := range []string{argoApp("a-apps", "one"), argoApp("c-apps", "two"), argoApp("blue", "three"), argoApp("team-a", "four"), argoApp("team-b", "five"), argoApp("x-[", "six")} {
		objs = append(objs, fromJSON(t, app))
	}
	var logs bytes.Buffer
	m := NewManager(newMultiDC(objs...), cs)
	m.logger = zerolog.New(&logs)
	for range 2 {
		m.lastDiscovery = time.Time{}
		if _, err := m.Discover(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	want := []string{
		"argocd/argocd a-apps/one",
		"argocd/argocd blue/three",
		"argocd/argocd team-b/five",
		"argocd/argocd x-[/six",
		"argocd/team-argocd c-apps/two",
		"argocd/team-argocd team-a/four",
	}
	if got := appsByInstance(t, m); !slices.Equal(got, want) {
		t.Errorf("applications = %v, want %v", got, want)
	}
	for _, pattern := range []string{`"pattern":"/(/"`, `"pattern":"x-["`} {
		if n := strings.Count(logs.String(), pattern); n != 1 {
			t.Errorf("logged %s %d times, want once:\n%s", pattern, n, logs.String())
		}
	}
}

// regexp2 gives up on a regular expression that backtracks, such as
// /^(a+)+$/ on aaa...ab, only after about 200 ms. A list matches each
// namespace once against each installation's application.namespaces, not
// once per application and installation, and logs the timeout once per
// installation and pattern. Not parallel: it counts the matches.
func TestManager_TwoArgoCDInstances_MatchEachNamespaceOncePerList(t *testing.T) {
	const pattern, slow = "/^(a+)+$/", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab"
	instances := []string{"slow-argocd", "slow-team-argocd"}
	var core []runtime.Object
	for _, ns := range instances {
		core = append(core,
			&corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: "argocd-cmd-params-cm", Namespace: ns}, Data: map[string]string{"application.namespaces": pattern}},
			&appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: "argocd-server", Namespace: ns}, Status: appsv1.DeploymentStatus{AvailableReplicas: 1}})
	}
	cs := fake.NewSimpleClientset(core...)
	cs.Resources = append(cs.Resources, &metav1.APIResourceList{GroupVersion: "argoproj.io/v1alpha1"})
	var objs []runtime.Object
	for i := range 20 {
		objs = append(objs, fromJSON(t, argoApp(slow, fmt.Sprintf("app-%d", i))))
	}
	objs = append(objs, fromJSON(t, argoApp("shop", "web")))

	var mu sync.Mutex
	matched := map[string]int{} // by installation and namespace
	run := matchRegexp
	matchRegexp = func(p appNamespacePattern, namespace string) (bool, error) {
		mu.Lock()
		matched[p.instanceID+" "+namespace]++
		mu.Unlock()
		return run(p, namespace)
	}
	t.Cleanup(func() { matchRegexp = run })
	checkMatches := func(list string) {
		t.Helper()
		mu.Lock()
		defer mu.Unlock()
		for key, n := range matched {
			if n > 1 {
				t.Errorf("%s matched %s %d times, want once", list, key, n)
			}
		}
		clear(matched)
	}

	var logs bytes.Buffer
	m := NewManager(newMultiDC(objs...), cs)
	m.logger = zerolog.New(&logs)
	if _, err := m.Discover(context.Background()); err != nil {
		t.Fatal(err)
	}
	checkMatches("Discover, which counts applications,")

	start := time.Now()
	apps, failed := m.ListAllApplications(context.Background())
	took := time.Since(start)
	t.Logf("listing 21 applications from 2 installations took %v", took.Round(time.Millisecond))
	checkMatches("ListAllApplications")
	if failed != nil || len(apps) != 21 {
		t.Errorf("listed %d applications, failed %v; want 21 and no failure", len(apps), failed)
	}
	if took > 2*time.Second {
		t.Errorf("listing took %v, want about one timeout per installation", took)
	}

	for _, id := range instances {
		want := `"instanceId":"argocd/` + id + `","pattern":"` + pattern + `"`
		if n := strings.Count(logs.String(), want); n != 1 {
			t.Errorf("logged the timeout of %s %d times, want once:\n%s", want, n, logs.String())
		}
	}
}

func TestManager_TwoFluxInstances_ListEachApplicationOnce(t *testing.T) {
	t.Parallel()
	ks := func(namespace, name string) string {
		return `{"apiVersion": "kustomize.toolkit.fluxcd.io/v1", "kind": "Kustomization",
		  "metadata": {"name": "` + name + `", "namespace": "` + namespace + `"}, "spec": {}}`
	}
	m := twoInstances(t, "kustomize-controller", "kustomize.toolkit.fluxcd.io/v1", []string{"flux-system", "team-a-flux"}, nil,
		ks("flux-system", "infra"), ks("team-a-flux", "team-a"), ks("apps", "web"))

	want := []string{
		"flux/flux-system apps/web",
		"flux/flux-system flux-system/infra",
		"flux/team-a-flux team-a-flux/team-a",
	}
	if got := appsByInstance(t, m); !slices.Equal(got, want) {
		t.Errorf("applications = %v, want %v", got, want)
	}

	sources, failed := m.ListAllSources(context.Background())
	if failed != nil {
		t.Fatal(failed)
	}
	if len(sources) != 0 {
		t.Errorf("sources = %v, want none", sources)
	}
}

func TestManager_TwoInstances_SourcesOnce(t *testing.T) {
	t.Parallel()
	project := func(namespace, name string) string {
		return `{"apiVersion": "argoproj.io/v1alpha1", "kind": "AppProject",
		  "metadata": {"name": "` + name + `", "namespace": "` + namespace + `"},
		  "spec": {"sourceRepos": ["https://github.com/org/` + name + `"]}}`
	}
	m := twoInstances(t, "argocd-server", "argoproj.io/v1alpha1", []string{"argocd", "team-a-argocd"}, nil,
		project("argocd", "default"), project("team-a-argocd", "team-a"))

	sources, failed := m.ListAllSources(context.Background())
	if failed != nil {
		t.Fatal(failed)
	}
	got := make([]string, 0, len(sources))
	for _, s := range sources {
		got = append(got, s.InstanceID+" "+s.Namespace+"/"+s.Name)
	}
	slices.Sort(got)
	if want := []string{"argocd/argocd argocd/default", "argocd/team-a-argocd team-a-argocd/team-a"}; !slices.Equal(got, want) {
		t.Errorf("sources = %v, want %v", got, want)
	}
}

// A Flux installation lists what it may, here the HelmReleases when the
// Kustomizations are refused, and says which kind it couldn't list. A kind
// the cluster doesn't serve is none, also for Argo CD's Applications where
// argoproj.io is there for Argo Rollouts only.
func TestProviders_ListWhatTheyMay(t *testing.T) {
	t.Parallel()
	answer := func(dc *dynamicfake.FakeDynamicClient, resource string, err error) {
		dc.PrependReactor("list", resource, func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, err })
	}
	release := newFluxHelmRelease("flux-system", "podinfo", nil)

	dc := newMultiDC(release)
	answer(dc, "kustomizations", apierrors.NewForbidden(fluxKustomizationGVR.GroupResource(), "", errors.New("RBAC")))
	apps, err := NewFluxProvider(dc, fake.NewSimpleClientset(), "flux-system").ListApplications(context.Background())
	if len(apps) != 1 || !apierrors.IsForbidden(err) || !strings.Contains(err.Error(), "kustomizations") {
		t.Errorf("Kustomizations refused: %d apps, err %v; want the HelmRelease and the refusal", len(apps), err)
	}

	dc = newMultiDC(release)
	answer(dc, "kustomizations", apierrors.NewNotFound(fluxKustomizationGVR.GroupResource(), ""))
	if apps, err := NewFluxProvider(dc, fake.NewSimpleClientset(), "flux-system").ListApplications(context.Background()); len(apps) != 1 || err != nil {
		t.Errorf("Kustomizations not served: %d apps, err %v; want the HelmRelease and no error", len(apps), err)
	}

	dc = newMultiDC()
	answer(dc, "applications", apierrors.NewNotFound(argoAppGVR.GroupResource(), ""))
	if apps, err := NewArgoCDProvider(dc, fake.NewSimpleClientset(), "argocd").ListApplications(context.Background()); len(apps) != 0 || err != nil {
		t.Errorf("Applications not served: %d apps, err %v; want none and no error", len(apps), err)
	}
}
