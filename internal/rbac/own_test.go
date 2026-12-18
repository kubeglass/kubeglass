// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"context"
	"reflect"
	"testing"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
)

func TestReviewRules(t *testing.T) {
	t.Parallel()
	client := dynamicfake.NewSimpleDynamicClient(runtime.NewScheme())
	var asked string
	client.PrependReactor("create", "selfsubjectrulesreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured).DeepCopy()
		asked, _, _ = unstructured.NestedString(review.Object, "spec", "namespace")
		rules := []any{map[string]any{"verbs": []any{"get", "list"}, "apiGroups": []any{""}, "resources": []any{"pods"}}}
		if err := unstructured.SetNestedSlice(review.Object, rules, "status", "resourceRules"); err != nil {
			return true, nil, err
		}
		if err := unstructured.SetNestedField(review.Object, true, "status", "incomplete"); err != nil {
			return true, nil, err
		}
		return true, review, nil
	})
	status, err := ReviewRules(context.Background(), client, "shop")
	if err != nil {
		t.Fatal(err)
	}
	if asked != "shop" {
		t.Errorf("asked about %q, want shop", asked)
	}
	want := []authorizationv1.ResourceRule{{Verbs: []string{"get", "list"}, APIGroups: []string{""}, Resources: []string{"pods"}}}
	if !reflect.DeepEqual(status.ResourceRules, want) || !status.Incomplete {
		t.Errorf("status = %+v", status)
	}
}

// One row per resource and set of objects named, its verbs merged from
// every rule that names it, sorted as the access matrix sorts its rows.
func TestNewOwnAccess(t *testing.T) {
	t.Parallel()
	got := NewOwnAccess("shop", &authorizationv1.SubjectRulesReviewStatus{
		ResourceRules: []authorizationv1.ResourceRule{
			{Verbs: []string{"get", "list", "watch"}, APIGroups: []string{"", "apps"}, Resources: []string{"pods", "deployments"}},
			{Verbs: []string{"delete"}, APIGroups: []string{""}, Resources: []string{"pods"}},
			{Verbs: []string{"get"}, APIGroups: []string{""}, Resources: []string{"secrets"}, ResourceNames: []string{"b", "a"}},
			{Verbs: []string{"create"}, APIGroups: []string{"authorization.k8s.io"}, Resources: []string{"selfsubjectrulesreviews"}},
		},
		NonResourceRules: []authorizationv1.NonResourceRule{{Verbs: []string{"get"}, NonResourceURLs: []string{"/healthz"}}},
	})
	want := &OwnAccess{Namespace: "shop", Rules: []OwnRule{
		{APIGroup: "", Resource: "deployments", Verbs: []string{"get", "list", "watch"}},
		{APIGroup: "", Resource: "pods", Verbs: []string{"delete", "get", "list", "watch"}},
		{APIGroup: "", Resource: "secrets", ResourceNames: []string{"a", "b"}, Verbs: []string{"get"}},
		{APIGroup: "apps", Resource: "deployments", Verbs: []string{"get", "list", "watch"}},
		{APIGroup: "apps", Resource: "pods", Verbs: []string{"get", "list", "watch"}},
		{APIGroup: "authorization.k8s.io", Resource: "selfsubjectrulesreviews", Verbs: []string{"create"}},
	}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got  %+v\nwant %+v", got, want)
	}

	// A rule RBAC couldn't read, such as a binding to a missing role, is
	// said on its own: it doesn't mean another authorizer may allow more.
	missing := `clusterroles.rbac.authorization.k8s.io "gone" not found`
	if got := NewOwnAccess("shop", &authorizationv1.SubjectRulesReviewStatus{EvaluationError: missing}); got.Incomplete || got.EvaluationError != missing || got.Rules == nil {
		t.Errorf("with an evaluation error: %+v", got)
	}
	if got := NewOwnAccess("shop", &authorizationv1.SubjectRulesReviewStatus{Incomplete: true}); !got.Incomplete || got.EvaluationError != "" {
		t.Errorf("incomplete: %+v", got)
	}
}
