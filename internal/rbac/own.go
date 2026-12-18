// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"

	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
)

var gvrRulesReviews = schema.GroupVersionResource{Group: "authorization.k8s.io", Version: "v1", Resource: "selfsubjectrulesreviews"}

// ReviewRules asks the API server what client's identity may do in
// namespace, with a SelfSubjectRulesReview: every signed-in identity may
// create one, so it answers for those that may not read the roles and
// bindings too. The review needs a namespace; its rules are those granted
// there and everywhere.
func ReviewRules(ctx context.Context, client dynamic.Interface, namespace string) (*authorizationv1.SubjectRulesReviewStatus, error) {
	review := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "authorization.k8s.io/v1",
		"kind":       "SelfSubjectRulesReview",
		"spec":       map[string]any{"namespace": namespace},
	}}
	out, err := client.Resource(gvrRulesReviews).Create(ctx, review, metav1.CreateOptions{})
	if err != nil {
		return nil, fmt.Errorf("review rules: %w", err)
	}
	var r authorizationv1.SelfSubjectRulesReview
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(out.Object, &r); err != nil {
		return nil, fmt.Errorf("read rules review: %w", err)
	}
	return &r.Status, nil
}

// OwnAccess is what the identity asking may do in one namespace, as the
// API server's rules review says.
type OwnAccess struct {
	Namespace string    `json:"namespace"`
	Rules     []OwnRule `json:"rules"`
	// Incomplete is the API server's word that the identity may do more
	// than the rules list: an authorizer other than RBAC, such as a
	// webhook, can allow what it can't list.
	Incomplete bool `json:"incomplete"`
	// EvaluationError is what kept the API server from reading some of the
	// rules, such as a binding to a role that doesn't exist.
	EvaluationError string `json:"evaluationError,omitempty"`
}

// OwnRule is the verbs the identity has on one resource.
type OwnRule struct {
	APIGroup string `json:"apiGroup"`
	// Resource is a resource, a subresource such as pods/log, or "*".
	Resource string `json:"resource"`
	// ResourceNames limits the verbs to these objects; empty means every one.
	ResourceNames []string `json:"resourceNames,omitempty"`
	Verbs         []string `json:"verbs"`
}

// NewOwnAccess folds a rules review of namespace into one row per resource
// and set of objects named, in the order the access matrix sorts them.
func NewOwnAccess(namespace string, status *authorizationv1.SubjectRulesReviewStatus) *OwnAccess {
	rows := map[string]*OwnRule{}
	for _, rule := range status.ResourceRules {
		names := slices.Sorted(slices.Values(rule.ResourceNames))
		for _, group := range rule.APIGroups {
			for _, res := range rule.Resources {
				key := strings.Join([]string{group, res, strings.Join(names, ",")}, "\x00")
				row, ok := rows[key]
				if !ok {
					row = &OwnRule{APIGroup: group, Resource: res, ResourceNames: names}
					rows[key] = row
				}
				row.Verbs = mergeStrings(row.Verbs, rule.Verbs)
			}
		}
	}
	out := make([]OwnRule, 0, len(rows))
	for _, row := range rows {
		out = append(out, *row)
	}
	slices.SortFunc(out, func(a, b OwnRule) int {
		return cmp.Or(
			cmp.Compare(a.APIGroup, b.APIGroup),
			cmp.Compare(a.Resource, b.Resource),
			cmp.Compare(strings.Join(a.ResourceNames, ","), strings.Join(b.ResourceNames, ",")),
		)
	})
	return &OwnAccess{Namespace: namespace, Rules: out, Incomplete: status.Incomplete, EvaluationError: status.EvaluationError}
}
