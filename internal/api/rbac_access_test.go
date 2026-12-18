// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	authenticationv1 "k8s.io/api/authentication/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/rbac"
)

// accessFixture is a small cluster's RBAC: jane may view everywhere, edit
// pods and read one secret in demo, and every signed-in user may read nodes.
func accessFixture() []runtime.Object {
	rule := func(group, resource string, verbs ...string) rbacv1.PolicyRule {
		return rbacv1.PolicyRule{APIGroups: []string{group}, Resources: []string{resource}, Verbs: verbs}
	}
	ref := func(kind, name string) rbacv1.RoleRef {
		return rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: kind, Name: name}
	}
	jane := []rbacv1.Subject{{Kind: "User", Name: "jane"}}
	return []runtime.Object{
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "view"}, Rules: []rbacv1.PolicyRule{
			rule("", "pods", "get", "list", "watch"), rule("apps", "deployments", "get", "list", "watch"),
		}},
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "nodes-reader"}, Rules: []rbacv1.PolicyRule{rule("", "nodes", "get", "list")}},
		&rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "widgets-admin"}, Rules: []rbacv1.PolicyRule{rule("example.com", "*", "*")}},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "pod-editor", Namespace: "demo"}, Rules: []rbacv1.PolicyRule{
			rule("", "pods", "create", "delete", "patch", "update"),
		}},
		&rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "one-secret", Namespace: "demo"}, Rules: []rbacv1.PolicyRule{
			{APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{"app-token"}, Verbs: []string{"get"}},
		}},
		&rbacv1.ClusterRoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "jane-view"}, RoleRef: ref("ClusterRole", "view"), Subjects: jane},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "everyone-nodes"}, RoleRef: ref("ClusterRole", "nodes-reader"),
			Subjects: []rbacv1.Subject{{Kind: "Group", Name: "system:authenticated"}},
		},
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "jane-edit", Namespace: "demo"}, RoleRef: ref("Role", "pod-editor"), Subjects: jane},
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "jane-secret", Namespace: "demo"}, RoleRef: ref("Role", "one-secret"), Subjects: jane},
		&rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: "jane-widgets", Namespace: "demo"}, RoleRef: ref("ClusterRole", "widgets-admin"), Subjects: jane},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "editors", Namespace: "demo"}, RoleRef: ref("Role", "pod-editor"),
			Subjects: []rbacv1.Subject{{Kind: "Group", Name: "demo-editors"}},
		},
	}
}

// The access matrix's response is what web/src/pages/security/AccessPage.tsx
// reads: its test renders testdata/rbac-matrix.json, so the two can't drift
// apart. Run with -update after changing the response on purpose.
func TestHandleGetAccessMatrix_Shape(t *testing.T) {
	_, router := testAPIRouter(t, accessFixture()...)
	rec := apiGet(t, router, "/api/v1/rbac/matrix/jane?kind=User")
	requireStatus(t, rec, http.StatusOK)

	var pretty bytes.Buffer
	if err := json.Indent(&pretty, rec.Body.Bytes(), "", "  "); err != nil {
		t.Fatal(err)
	}
	pretty.WriteByte('\n')
	const golden = "testdata/rbac-matrix.json"
	if *update {
		if err := os.WriteFile(golden, pretty.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(pretty.Bytes(), want) {
		t.Errorf("GET /rbac/matrix/jane differs from %s (run go test -run %s -update to accept):\n%s", golden, t.Name(), pretty.String())
	}
}

func TestHandleGetAccessMatrix_Subjects(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, accessFixture()...)
	decode := func(path string) map[string]any {
		t.Helper()
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data map[string]any }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body.Data
	}

	// A group named jane is not the user jane.
	if rules := decode("/api/v1/rbac/matrix/jane?kind=Group")["rules"].([]any); len(rules) != 0 {
		t.Errorf("group jane has %d rules, want none", len(rules))
	}
	// A service account is in system:authenticated, so it may read nodes.
	sa := decode("/api/v1/rbac/matrix/system:serviceaccount:demo:builder?kind=ServiceAccount")
	if s := sa["subject"].(map[string]any); s["kind"] != "ServiceAccount" || s["name"] != "builder" || s["namespace"] != "demo" {
		t.Errorf("subject = %v", s)
	}
	if rules := sa["rules"].([]any); len(rules) != 1 || rules[0].(map[string]any)["resource"] != "nodes" {
		t.Errorf("service account rules = %v", rules)
	}
	// In one namespace, the rules granted there and everywhere fold into one row.
	demo := decode("/api/v1/rbac/matrix/jane?kind=User&namespace=demo")
	for _, r := range demo["rules"].([]any) {
		if row := r.(map[string]any); row["resource"] == "pods" {
			if verbs := row["verbs"].([]any); len(verbs) != 7 || row["namespace"] != "demo" {
				t.Errorf("pods in demo: %v", row)
			}
		}
	}

	// Bindings to the groups asked about count.
	bob := decode("/api/v1/rbac/matrix/bob?kind=User&group=demo-editors")
	if g := bob["groups"].([]any); len(g) != 2 || g[1] != "demo-editors" {
		t.Errorf("groups = %v", g)
	}
	if rules := bob["rules"].([]any); len(rules) != 2 || rules[1].(map[string]any)["namespace"] != "demo" {
		t.Errorf("bob in demo-editors: %v", rules)
	}

	rec := apiGet(t, router, "/api/v1/rbac/matrix/builder?kind=ServiceAccount")
	requireStatus(t, rec, http.StatusBadRequest)
}

// refuseRBACLists has the API server refuse h's lists of these RBAC
// resources, as it refuses a user bound to the view ClusterRole.
func refuseRBACLists(h *Handler, resources ...string) {
	cs := h.kubeManager.Clientset().(*fake.Clientset)
	for _, res := range resources {
		cs.PrependReactor("list", res, func(a k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: rbacv1.GroupName, Resource: res}, "",
				errors.New(`User "system:serviceaccount:demo:viewer" cannot list resource "`+res+`" in API group "rbac.authorization.k8s.io"`))
		})
	}
}

// A user who may read no roles or bindings gets a 403 with the API
// server's reasons, which the Access page shows; not a 500.
func TestHandleGetAccessMatrix_Refused(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, accessFixture()...)
	refuseRBACLists(h, "roles", "rolebindings", "clusterroles", "clusterrolebindings")
	rec := apiGet(t, router, "/api/v1/rbac/matrix/system:serviceaccount:demo:viewer?namespace=demo")
	requireStatus(t, rec, http.StatusForbidden)
	var body ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Error != ErrCodeForbidden || !strings.Contains(body.Message, "who has access") {
		t.Errorf("error %q: %q", body.Error, body.Message)
	}
	for _, res := range []string{"rolebindings", "clusterrolebindings"} {
		if !strings.Contains(body.Detail, `cannot list resource "`+res+`"`) {
			t.Errorf("detail %q doesn't give the API server's reason for %s", body.Detail, res)
		}
	}
}

// A user who may read some of the lists gets what they say, and which were
// refused.
func TestHandleGetAccessMatrix_Partial(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, accessFixture()...)
	refuseRBACLists(h, "clusterroles", "clusterrolebindings")
	rec := apiGet(t, router, "/api/v1/rbac/matrix/jane?kind=User&namespace=demo")
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data rbac.AccessMatrix }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	m := body.Data
	if len(m.Refused) != 2 || m.Refused[0].Kind != "ClusterRoleBindings" || m.Refused[1].Kind != "ClusterRoles" || !strings.Contains(m.Refused[1].Reason, "cannot list") {
		t.Errorf("refused = %+v", m.Refused)
	}
	// jane-widgets binds the ClusterRole widgets-admin, which can't be read.
	if want := []rbac.Grant{{RoleKind: "ClusterRole", Role: "widgets-admin", BindingKind: "RoleBinding", Binding: "jane-widgets", Namespace: "demo"}}; !slices.Equal(m.Unread, want) {
		t.Errorf("unread = %+v, want %+v", m.Unread, want)
	}
	if len(m.Rules) != 2 {
		t.Errorf("rules = %+v, want the two Roles' pods and secret", m.Rules)
	}
}

// Who can is refused only when neither list of bindings may be read, and
// says which lists, as the matrix does.
func TestHandleWhoCanAccess_Refused(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, accessFixture()...)
	refuseRBACLists(h, "rolebindings", "clusterrolebindings")
	rec := apiGet(t, router, "/api/v1/rbac/who-can-access?verb=delete&resource=pods&namespace=demo")
	requireStatus(t, rec, http.StatusForbidden)
	var body ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(body.Message, "who has access") || !strings.Contains(body.Detail, `"rolebindings"`) || !strings.Contains(body.Detail, `"clusterrolebindings"`) {
		t.Errorf("message %q, detail %q", body.Message, body.Detail)
	}
}

// A namespace admin may list the RoleBindings and Roles of their namespace
// but not the cluster-wide ones: who can answers from those, and says the
// rest were refused, with the bindings to roles it couldn't read.
func TestHandleWhoCanAccess_Partial(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, accessFixture()...)
	refuseRBACLists(h, "clusterroles", "clusterrolebindings")
	rec := apiGet(t, router, "/api/v1/rbac/who-can-access?verb=delete&resource=pods&namespace=demo")
	requireStatus(t, rec, http.StatusOK)
	var body whoCanAccessResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Data) != 2 || body.Data[0].RoleName != "pod-editor" || body.Data[1].RoleName != "pod-editor" {
		t.Errorf("data = %+v, want the two bindings to the Role pod-editor", body.Data)
	}
	if len(body.Refused) != 2 || body.Refused[0].Kind != "ClusterRoleBindings" || body.Refused[1].Kind != "ClusterRoles" {
		t.Errorf("refused = %+v", body.Refused)
	}
	if want := []rbac.Grant{{RoleKind: "ClusterRole", Role: "widgets-admin", BindingKind: "RoleBinding", Binding: "jane-widgets", Namespace: "demo"}}; !slices.Equal(body.Unread, want) {
		t.Errorf("unread = %+v, want %+v", body.Unread, want)
	}
}

// Who can says when the cluster serves no resource by the name asked, as a
// short name or a kind, rather than that nobody may, and when a role that
// names objects gives nothing for create, which RBAC can't limit by name.
func TestHandleWhoCanAccess_WhatCantBeAsked(t *testing.T) {
	t.Parallel()
	named := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "one-secret"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{"x"}, Verbs: []string{"create", "get"}}},
	}
	binding := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "ann-secret"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "one-secret"},
		Subjects:   []rbacv1.Subject{{Kind: "User", Name: "ann"}},
	}
	h, router := testAPIRouter(t, named, binding)
	h.discovery = k8s.NewTestResourceDiscovery(
		k8s.APIResource{Version: "v1", Kind: "Secret", Name: "secrets", Namespaced: true},
		k8s.APIResource{Group: "apps", Version: "v1", Kind: "Deployment", Name: "deployments", Namespaced: true, ShortNames: []string{"deploy"}},
	)
	get := func(query string) whoCanAccessResponse {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/rbac/who-can-access?"+query)
		requireStatus(t, rec, http.StatusOK)
		var body whoCanAccessResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}

	if body := get("verb=create&resource=secrets"); len(body.Data) != 0 || !body.NamedRulesIgnored {
		t.Errorf("create secrets: data %+v, namedRulesIgnored %v; want none, and true", body.Data, body.NamedRulesIgnored)
	}
	if body := get("verb=get&resource=secrets"); len(body.Data) != 1 || !slices.Equal(body.Data[0].LimitedTo, []string{"x"}) || body.NamedRulesIgnored {
		t.Errorf("get secrets: data %+v, namedRulesIgnored %v; want ann, only x", body.Data, body.NamedRulesIgnored)
	}
	if body := get("verb=get&resource=Secrets"); len(body.Data) != 1 || body.NotServed || body.Group == nil || *body.Group != "" {
		t.Errorf("get Secrets: %+v, want secrets in the core group", body)
	}
	if body := get("verb=get&resource=deployment"); !body.NotServed || body.ServedAs != "deployments.apps" {
		t.Errorf("get deployment: notServed %v, servedAs %q; want true and deployments.apps", body.NotServed, body.ServedAs)
	}
	if body := get("verb=get&resource=widgets.example.com"); !body.NotServed || body.ServedAs != "" {
		t.Errorf("get widgets.example.com: notServed %v, servedAs %q; want true and none", body.NotServed, body.ServedAs)
	}
}

// When the cluster's discovery couldn't be read, Who can can't tell whether
// it serves a custom resource: it lists the subjects the rules give it to,
// and says that discovery couldn't be read, rather than that the cluster
// serves no such resource.
func TestHandleWhoCanAccess_DiscoveryUnread(t *testing.T) {
	t.Parallel()
	role := &rbacv1.ClusterRole{
		ObjectMeta: metav1.ObjectMeta{Name: "widgets-reader"},
		Rules:      []rbacv1.PolicyRule{{APIGroups: []string{"example.com", ""}, Resources: []string{"widgets", "secrets"}, Verbs: []string{"get"}}},
	}
	binding := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "ann-widgets"},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "widgets-reader"},
		Subjects:   []rbacv1.Subject{{Kind: "User", Name: "ann"}},
	}
	for name, discovery := range map[string]*k8s.ResourceDiscovery{
		"no discovery":            nil,
		"discovery not refreshed": k8s.NewResourceDiscovery(fake.NewSimpleClientset()),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			h, router := testAPIRouter(t, role, binding)
			h.discovery = discovery
			get := func(query string) whoCanAccessResponse {
				t.Helper()
				rec := apiGet(t, router, "/api/v1/rbac/who-can-access?"+query)
				requireStatus(t, rec, http.StatusOK)
				var body whoCanAccessResponse
				if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
					t.Fatal(err)
				}
				return body
			}
			if body := get("verb=get&resource=widgets.example.com"); len(body.Data) != 1 || body.Data[0].Subject != "ann" || body.NotServed || !body.DiscoveryUnavailable {
				t.Errorf("get widgets.example.com: %+v; want ann, discoveryUnavailable and not notServed", body)
			}
			// A built-in resource is known without discovery.
			if body := get("verb=get&resource=secrets"); len(body.Data) != 1 || body.NotServed || body.DiscoveryUnavailable {
				t.Errorf("get secrets: %+v; want ann, and neither flag", body)
			}
		})
	}
}

// A list that fails for another reason gets the answer other lists get
// for it, naming the list.
func TestHandleWhoCanAccess_Unavailable(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t, accessFixture()...)
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("list", "clusterroles", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewServiceUnavailable("the API server is restarting")
	})
	rec := apiGet(t, router, "/api/v1/rbac/who-can-access?verb=delete&resource=pods")
	requireStatus(t, rec, http.StatusBadGateway)
	if !strings.Contains(rec.Body.String(), ErrCodeAPIUnavailable) {
		t.Errorf("body = %s", rec.Body)
	}
}

// Namespaces are checked before anything is asked, as elsewhere.
func TestRBACAnswers_InvalidNamespace(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, accessFixture()...)
	for _, path := range []string{
		"/api/v1/rbac/matrix/jane?namespace=Not_A_Namespace",
		"/api/v1/rbac/who-can-access?verb=get&resource=pods&namespace=Not_A_Namespace",
		"/api/v1/authz/rules?namespace=Not_A_Namespace",
	} {
		rec := apiGet(t, router, path)
		if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), ErrCodeInvalidNamespace) {
			t.Errorf("%s: %d %s", path, rec.Code, rec.Body)
		}
	}
}

func TestHandleOwnRules(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	dyn := h.kubeManager.DynamicClient().(*dynamicfake.FakeDynamicClient)
	dyn.PrependReactor("create", "selfsubjectrulesreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured).DeepCopy()
		if ns, _, _ := unstructured.NestedString(review.Object, "spec", "namespace"); ns != "demo" {
			return true, nil, apierrors.NewBadRequest("no namespace on request")
		}
		rules := []any{
			map[string]any{"verbs": []any{"get", "list", "watch"}, "apiGroups": []any{""}, "resources": []any{"pods", "pods/log"}},
			map[string]any{"verbs": []any{"create"}, "apiGroups": []any{"authorization.k8s.io"}, "resources": []any{"selfsubjectrulesreviews"}},
		}
		if err := unstructured.SetNestedSlice(review.Object, rules, "status", "resourceRules"); err != nil {
			return true, nil, err
		}
		return true, review, nil
	})

	rec := apiGet(t, router, "/api/v1/authz/rules?namespace=demo")
	requireStatus(t, rec, http.StatusOK)
	want := `{"data":{"namespace":"demo","rules":[` +
		`{"apiGroup":"","resource":"pods","verbs":["get","list","watch"]},` +
		`{"apiGroup":"","resource":"pods/log","verbs":["get","list","watch"]},` +
		`{"apiGroup":"authorization.k8s.io","resource":"selfsubjectrulesreviews","verbs":["create"]}],"incomplete":false}}`
	if got := strings.TrimSpace(rec.Body.String()); got != want {
		t.Errorf("rules = %s\nwant    %s", got, want)
	}

	// The review needs a namespace.
	requireStatus(t, apiGet(t, router, "/api/v1/authz/rules"), http.StatusBadRequest)
}

// Anyone signed in may create a review, so its refusal is of who the
// request acts as, and says so rather than that a list was refused.
func TestHandleOwnRules_Refused(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	dyn := h.kubeManager.DynamicClient().(*dynamicfake.FakeDynamicClient)
	dyn.PrependReactor("create", "selfsubjectrulesreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "", Resource: "groups"}, "dev",
			errors.New(`User "system:serviceaccount:kubeglass:kubeglass" cannot impersonate resource "groups" in API group "" at the cluster scope`))
	})
	rec := apiGet(t, router, "/api/v1/authz/rules?namespace=demo")
	requireStatus(t, rec, http.StatusForbidden)
	var body ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Message != "the API server refused to review what you may do here" || !strings.Contains(body.Detail, "cannot impersonate") {
		t.Errorf("message %q, detail %q", body.Message, body.Detail)
	}
}

func TestHandleIdentity(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	h.kubeManager.Clientset().(*fake.Clientset).PrependReactor("create", "selfsubjectreviews", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, &authenticationv1.SelfSubjectReview{Status: authenticationv1.SelfSubjectReviewStatus{
			UserInfo: authenticationv1.UserInfo{Username: "kubernetes-admin", Groups: []string{"system:masters", "system:authenticated"}},
		}}, nil
	})
	rec := apiGet(t, router, "/api/v1/authz/identity")
	requireStatus(t, rec, http.StatusOK)
	if got, want := strings.TrimSpace(rec.Body.String()), `{"data":{"user":"kubernetes-admin","groups":["system:masters","system:authenticated"]}}`; got != want {
		t.Errorf("identity = %s, want %s", got, want)
	}
}

func TestHandleWhoCanAccess_Shape(t *testing.T) {
	t.Parallel()
	_, router := testAPIRouter(t, accessFixture()...)
	rec := apiGet(t, router, "/api/v1/rbac/who-can-access?verb=delete&resource=pods")
	requireStatus(t, rec, http.StatusOK)
	var body struct{ Data []WhoCanAccessResult }
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	// Not jane-widgets: its wildcard is over example.com's resources.
	want := []WhoCanAccessResult{
		{Subject: "demo-editors", SubjectKind: "Group", RoleName: "pod-editor", RoleKind: "Role", Binding: "editors", BindingKind: "RoleBinding", BindingNamespace: "demo"},
		{Subject: "jane", SubjectKind: "User", RoleName: "pod-editor", RoleKind: "Role", Binding: "jane-edit", BindingKind: "RoleBinding", BindingNamespace: "demo"},
	}
	slices.SortFunc(body.Data, func(a, b WhoCanAccessResult) int { return strings.Compare(a.Binding, b.Binding) })
	if !reflect.DeepEqual(body.Data, want) {
		t.Errorf("who can delete pods = %+v, want %+v", body.Data, want)
	}
}

func TestHandleCreateRole_ClusterScoped(t *testing.T) {
	t.Parallel()
	h, router := testAPIRouter(t)
	rec := apiPost(t, router, "/api/v1/rbac/roles", `{"name":"reader","clusterScoped":true,"rules":[{"apiGroups":[""],"resources":["pods"],"verbs":["get"]}]}`)
	requireStatus(t, rec, http.StatusCreated)
	if _, err := h.kubeManager.Clientset().RbacV1().ClusterRoles().Get(t.Context(), "reader", metav1.GetOptions{}); err != nil {
		t.Errorf("no ClusterRole made: %v", err)
	}
}

// Who can matches roles as the API server's RBAC does: a resource asked
// without its group is in the group kubectl resolves it to, and a rule
// limited to named objects isn't access to every one, so it is listed apart.
func TestHandleWhoCanAccess_ResolvesGroupsAndNamedObjects(t *testing.T) {
	t.Parallel()
	ref := func(name string) rbacv1.RoleRef {
		return rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: name}
	}
	role := func(name string, rules ...rbacv1.PolicyRule) *rbacv1.Role {
		return &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "demo"}, Rules: rules}
	}
	bind := func(user, roleName string) *rbacv1.RoleBinding {
		return &rbacv1.RoleBinding{ObjectMeta: metav1.ObjectMeta{Name: user + "-" + roleName, Namespace: "demo"}, RoleRef: ref(roleName), Subjects: []rbacv1.Subject{{Kind: "User", Name: user}}}
	}
	_, router := testAPIRouter(t,
		role("one-secret", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{"tls-cert"}, Verbs: []string{"delete"}}),
		role("core-all", rbacv1.PolicyRule{APIGroups: []string{""}, Resources: []string{"*"}, Verbs: []string{"*"}}),
		role("apps-all", rbacv1.PolicyRule{APIGroups: []string{"apps"}, Resources: []string{"*"}, Verbs: []string{"*"}}),
		role("metrics", rbacv1.PolicyRule{APIGroups: []string{"metrics.k8s.io"}, Resources: []string{"pods"}, Verbs: []string{"*"}}),
		bind("ann", "one-secret"), bind("bob", "core-all"), bind("cid", "apps-all"), bind("dee", "metrics"),
	)
	type entry struct {
		Subject   string   `json:"subject"`
		LimitedTo []string `json:"limitedTo"`
	}
	who := func(resource string) []string {
		t.Helper()
		rec := apiGet(t, router, "/api/v1/rbac/who-can-access?verb=delete&namespace=demo&resource="+resource)
		requireStatus(t, rec, http.StatusOK)
		var body struct{ Data []entry }
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		var out []string
		for _, e := range body.Data {
			if len(e.LimitedTo) > 0 {
				out = append(out, e.Subject+" only "+strings.Join(e.LimitedTo, ","))
			} else {
				out = append(out, e.Subject)
			}
		}
		slices.Sort(out)
		return out
	}
	for _, tc := range []struct {
		resource string
		want     []string
	}{
		{"pods", []string{"bob"}},
		{"deployments", []string{"cid"}},
		{"deployments.apps", []string{"cid"}},
		{"pods.metrics.k8s.io", []string{"dee"}},
		{"secrets", []string{"ann only tls-cert", "bob"}},
	} {
		if got := who(tc.resource); !slices.Equal(got, tc.want) {
			t.Errorf("who can delete %s: %v, want %v", tc.resource, got, tc.want)
		}
	}
}
