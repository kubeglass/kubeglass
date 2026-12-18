// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func TestApplyYAML_AnyResourceType(t *testing.T) {
	t.Parallel()
	job := &batchv1.Job{
		TypeMeta:   metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"},
		ObjectMeta: metav1.ObjectMeta{Name: "migrate", Namespace: "default"},
	}
	role := &rbacv1.ClusterRole{
		TypeMeta:   metav1.TypeMeta{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "ClusterRole"},
		ObjectMeta: metav1.ObjectMeta{Name: "viewer"},
	}
	h, router := testAPIRouter(t, job, role)

	// A Job could not be edited before; any type the API serves can be now.
	rec := apiPut(t, router, "/api/v1/namespaces/default/jobs/migrate/yaml",
		`{"yaml":"apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: migrate\n  labels: {team: data}\n"}`)
	requireStatus(t, rec, http.StatusOK)
	got, err := h.kubeManager.DynamicClient().Resource(schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "jobs"}).
		Namespace("default").Get(context.Background(), "migrate", metav1.GetOptions{})
	if err != nil || got.GetLabels()["team"] != "data" {
		t.Errorf("job after edit = %v, %v; want label team=data", got, err)
	}

	// Cluster-scoped resources use /cluster/...
	rec = apiPut(t, router, "/api/v1/cluster/clusterroles/viewer/yaml",
		`{"yaml":"apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: viewer\n  labels: {x: y}\n"}`)
	requireStatus(t, rec, http.StatusOK)
}

func TestApplyYAML_WrongScope(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t)
	rec := apiPut(t, router, "/api/v1/cluster/jobs/migrate/yaml", `{"yaml":"kind: Job"}`)
	requireStatus(t, rec, http.StatusBadRequest)
}

func TestDeleteResource_AnyResourceType(t *testing.T) {
	t.Parallel()
	cron := &batchv1.CronJob{
		TypeMeta:   metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJob"},
		ObjectMeta: metav1.ObjectMeta{Name: "nightly", Namespace: "default"},
	}
	h, router := testAPIRouter(t, cron)

	requireStatus(t, apiDelete(t, router, "/api/v1/namespaces/default/cronjobs/nightly?propagation=Foreground"), http.StatusOK)
	_, err := h.kubeManager.DynamicClient().Resource(schema.GroupVersionResource{Group: "batch", Version: "v1", Resource: "cronjobs"}).
		Namespace("default").Get(context.Background(), "nightly", metav1.GetOptions{})
	if err == nil {
		t.Error("cronjob still exists after delete")
	}
	requireStatus(t, apiDelete(t, router, "/api/v1/namespaces/default/widgets/w"), http.StatusNotFound)
	requireStatus(t, apiDelete(t, router, "/api/v1/namespaces/default/cronjobs/x?propagation=Sometimes"), http.StatusBadRequest)
}

func TestResolveResource(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	r, err := h.resolveResource(t.Context(), "Deployments", "")
	if err != nil || r.gvr.Group != "apps" || !r.namespaced {
		t.Errorf("deployments = %+v, %v", r, err)
	}
	if _, err := h.resolveResource(t.Context(), "deployments", "batch"); err == nil {
		t.Error("a group mismatch should not resolve")
	}
	if r, _ := h.resolveResource(t.Context(), "clusterroles", ""); r.namespaced {
		t.Error("clusterroles are cluster-scoped")
	}
}

// A name custom resources share with a built-in type, such as Calico's
// networkpolicies and OpenShift's cluster-scoped ingresses, gives the
// built-in type without a group, and the other with its group.
func TestResolveResource_BuiltInTypeWinsWithoutAGroup(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api":
			_, _ = io.WriteString(w, `{"kind":"APIVersions","versions":["v1"]}`)
		case "/apis":
			_, _ = io.WriteString(w, `{"kind":"APIGroupList","apiVersion":"v1","groups":[
{"name":"networking.k8s.io","versions":[{"groupVersion":"networking.k8s.io/v1","version":"v1"}],"preferredVersion":{"groupVersion":"networking.k8s.io/v1","version":"v1"}},
{"name":"crd.projectcalico.org","versions":[{"groupVersion":"crd.projectcalico.org/v1","version":"v1"}],"preferredVersion":{"groupVersion":"crd.projectcalico.org/v1","version":"v1"}},
{"name":"config.openshift.io","versions":[{"groupVersion":"config.openshift.io/v1","version":"v1"}],"preferredVersion":{"groupVersion":"config.openshift.io/v1","version":"v1"}}]}`)
		case "/api/v1":
			_, _ = io.WriteString(w, `{"kind":"APIResourceList","groupVersion":"v1","resources":[{"name":"pods","namespaced":true,"kind":"Pod","verbs":["get","list"]}]}`)
		case "/apis/networking.k8s.io/v1":
			_, _ = io.WriteString(w, `{"kind":"APIResourceList","groupVersion":"networking.k8s.io/v1","resources":[{"name":"networkpolicies","namespaced":true,"kind":"NetworkPolicy","verbs":["get","list"]},{"name":"ingresses","namespaced":true,"kind":"Ingress","verbs":["get","list"]}]}`)
		case "/apis/crd.projectcalico.org/v1":
			_, _ = io.WriteString(w, `{"kind":"APIResourceList","groupVersion":"crd.projectcalico.org/v1","resources":[{"name":"networkpolicies","namespaced":true,"kind":"NetworkPolicy","verbs":["get","list"]}]}`)
		case "/apis/config.openshift.io/v1":
			_, _ = io.WriteString(w, `{"kind":"APIResourceList","groupVersion":"config.openshift.io/v1","resources":[{"name":"ingresses","namespaced":false,"kind":"Ingress","verbs":["get","list"]}]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	rd := k8s.NewResourceDiscovery(cs)
	if err := rd.Refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	h := &Handler{discovery: rd}
	for _, c := range []struct {
		name, group, want string
		namespaced        bool
	}{
		{"networkpolicies", "", "networking.k8s.io", true},
		{"ingresses", "", "networking.k8s.io", true},
		{"networkpolicies", "crd.projectcalico.org", "crd.projectcalico.org", true},
		{"ingresses", "config.openshift.io", "config.openshift.io", false},
	} {
		r, err := h.resolveResource(t.Context(), c.name, c.group)
		if err != nil || r.gvr.Group != c.want || r.namespaced != c.namespaced {
			t.Errorf("%s in %q = %v namespaced=%v, %v; want %s", c.name, c.group, r.gvr, r.namespaced, err, c.want)
		}
	}
}

// RBAC objects may have any name that fits in a path segment, and a stock
// cluster has many with colons: their pages open, edit and delete through
// the generic routes and the labels route like any other object's.
func TestObjectRoutes_RBACNamesWithColons(t *testing.T) {
	t.Parallel()
	edit := &rbacv1.ClusterRole{
		TypeMeta:   metav1.TypeMeta{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "ClusterRole"},
		ObjectMeta: metav1.ObjectMeta{Name: "system:aggregate-to-edit"},
	}
	node := &rbacv1.ClusterRole{
		TypeMeta:   metav1.TypeMeta{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "ClusterRole"},
		ObjectMeta: metav1.ObjectMeta{Name: "system:node"},
	}
	leader := &rbacv1.RoleBinding{
		TypeMeta:   metav1.TypeMeta{APIVersion: "rbac.authorization.k8s.io/v1", Kind: "RoleBinding"},
		ObjectMeta: metav1.ObjectMeta{Name: "system::leader-locking-kube-controller-manager", Namespace: "kube-system"},
	}
	_, router := testAPIRouter(t, edit, node, leader)
	const group = "?group=rbac.authorization.k8s.io"

	requireStatus(t, apiGet(t, router, "/api/v1/cluster/clusterroles/system%3Aaggregate-to-edit"+group), http.StatusOK)
	requireStatus(t, apiGet(t, router, "/api/v1/namespaces/kube-system/rolebindings/system%3A%3Aleader-locking-kube-controller-manager"+group), http.StatusOK)
	requireStatus(t, apiPut(t, router, "/api/v1/cluster/clusterroles/system:aggregate-to-edit/yaml"+group,
		`{"yaml":"apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: system:aggregate-to-edit\n  labels: {team: platform}\n"}`), http.StatusOK)
	requireStatus(t, apiPatch(t, router, "/api/v1/clusterroles/system:node/metadata", `{"labels":{"team":"platform"}}`), http.StatusOK)
	requireStatus(t, apiPatch(t, router, "/api/v1/namespaces/kube-system/rolebindings/system::leader-locking-kube-controller-manager/metadata",
		`{"annotations":{"note":"kept"}}`), http.StatusOK)
	requireStatus(t, apiDelete(t, router, "/api/v1/cluster/clusterroles/system:node"+group), http.StatusOK)
	requireStatus(t, apiGet(t, router, "/api/v1/cluster/clusterroles/system:node"+group), http.StatusNotFound)
	// The old ClusterRole route takes them too.
	requireStatus(t, apiGet(t, router, "/api/v1/clusterroles/system:aggregate-to-edit"), http.StatusOK)

	// A name that would change the path is still refused.
	requireStatus(t, apiGet(t, router, "/api/v1/cluster/clusterroles/a%2Fb"+group), http.StatusBadRequest)
	requireStatus(t, apiGet(t, router, "/api/v1/cluster/clusterroles/50%25"+group), http.StatusBadRequest)
}

func TestValidateObjectName(t *testing.T) {
	t.Parallel()
	for _, name := range []string{"web", "system:node", "system::leader-locking-kube-controller-manager", "system:controller:job-controller", strings.Repeat("a", 253)} {
		if err := validateObjectName(name); err != nil {
			t.Errorf("validateObjectName(%q) = %v, want nil", name, err)
		}
	}
	for _, name := range []string{"", ".", "..", "a/b", "50%", strings.Repeat("a", 254)} {
		if err := validateObjectName(name); err == nil {
			t.Errorf("validateObjectName(%q) = nil, want an error", name)
		}
	}
}
