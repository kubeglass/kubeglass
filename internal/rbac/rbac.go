// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"context"
	"maps"
	"slices"
	"sort"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// RoleBindingInfo is a simplified view of a RoleBinding or ClusterRoleBinding.
type RoleBindingInfo struct {
	// Name is the binding name.
	Name string `json:"name"`

	// Namespace is the binding namespace (empty for ClusterRoleBindings).
	Namespace string `json:"namespace,omitempty"`

	// Kind is "RoleBinding" or "ClusterRoleBinding".
	Kind string `json:"kind"`

	// RoleRef describes the role being bound.
	RoleRef RoleRefInfo `json:"roleRef"`

	// Subjects lists the subjects (users, groups, service accounts) bound to the role.
	Subjects []SubjectInfo `json:"subjects"`
}

// RoleRefInfo is a simplified reference to a Role or ClusterRole.
type RoleRefInfo struct {
	// Kind is "Role" or "ClusterRole".
	Kind string `json:"kind"`

	// Name is the role name.
	Name string `json:"name"`
}

// SubjectInfo is a simplified view of an RBAC subject.
type SubjectInfo struct {
	// Kind is "User", "Group", or "ServiceAccount".
	Kind string `json:"kind"`

	// Name is the subject name.
	Name string `json:"name"`

	// Namespace is the service account namespace (only for ServiceAccount kind).
	Namespace string `json:"namespace,omitempty"`
}

// RoleInfo is a simplified view of a Role or ClusterRole with its rules.
type RoleInfo struct {
	// Name is the role name.
	Name string `json:"name"`

	// Namespace is the role namespace (empty for ClusterRoles).
	Namespace string `json:"namespace,omitempty"`

	// Kind is "Role" or "ClusterRole".
	Kind string `json:"kind"`

	// Rules is the list of policy rules in this role.
	Rules []rbacv1.PolicyRule `json:"rules"`

	// AggregationRule defines which child roles are aggregated (ClusterRole only).
	AggregationLabels map[string]string `json:"aggregationLabels,omitempty"`

	// Labels are the role's labels (used for aggregation matching).
	Labels map[string]string `json:"labels,omitempty"`

	// CreationTimestamp is when the role was created.
	CreationTimestamp time.Time `json:"creationTimestamp"`
}

// Analyzer answers RBAC questions from the roles and bindings one client
// can read. Make one per request with the request's clients, so answers
// are for that user's cluster.
type Analyzer struct {
	clientset kubernetes.Interface
	logger    zerolog.Logger
}

// NewAnalyzer returns an Analyzer that reads RBAC objects with clientset.
func NewAnalyzer(clientset kubernetes.Interface) *Analyzer {
	return &Analyzer{
		clientset: clientset,
		logger:    log.With().Str("component", "rbac").Logger(),
	}
}

// ListRoles returns all Roles and ClusterRoles in the cluster.
func (ra *Analyzer) ListRoles(ctx context.Context) ([]RoleInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	ra.logger.Debug().Msg("Listing all Roles and ClusterRoles")

	var results []RoleInfo

	// Fetch ClusterRoles.
	clusterRoles, err := ra.clientset.RbacV1().ClusterRoles().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, &ListError{Kind: "ClusterRoles", Err: err}
	}
	for _, cr := range clusterRoles.Items {
		info := RoleInfo{
			Name:              cr.Name,
			Kind:              "ClusterRole",
			Rules:             cr.Rules,
			Labels:            cr.Labels,
			CreationTimestamp: cr.CreationTimestamp.Time,
		}
		// Extract aggregation labels if this is an aggregated role.
		if cr.AggregationRule != nil {
			info.AggregationLabels = make(map[string]string)
			for _, selector := range cr.AggregationRule.ClusterRoleSelectors {
				for k, v := range selector.MatchLabels {
					info.AggregationLabels[k] = v
				}
			}
		}
		results = append(results, info)
	}

	// Fetch Roles from all namespaces.
	roles, err := ra.clientset.RbacV1().Roles("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, &ListError{Kind: "Roles", Err: err}
	}
	for _, r := range roles.Items {
		results = append(results, RoleInfo{
			Name:              r.Name,
			Namespace:         r.Namespace,
			Kind:              "Role",
			Rules:             r.Rules,
			Labels:            r.Labels,
			CreationTimestamp: r.CreationTimestamp.Time,
		})
	}

	// Sort: ClusterRoles first, then by name.
	sort.Slice(results, func(i, j int) bool {
		if results[i].Kind != results[j].Kind {
			return results[i].Kind == "ClusterRole" // ClusterRoles first.
		}
		return results[i].Name < results[j].Name
	})

	return results, nil
}

// ListBindings returns all RoleBindings and ClusterRoleBindings in the cluster.
func (ra *Analyzer) ListBindings(ctx context.Context) ([]RoleBindingInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	ra.logger.Debug().Msg("Listing all RoleBindings and ClusterRoleBindings")

	var results []RoleBindingInfo

	// Fetch ClusterRoleBindings.
	crbs, err := ra.clientset.RbacV1().ClusterRoleBindings().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, &ListError{Kind: "ClusterRoleBindings", Err: err}
	}
	for _, crb := range crbs.Items {
		results = append(results, RoleBindingInfo{
			Name: crb.Name,
			Kind: "ClusterRoleBinding",
			RoleRef: RoleRefInfo{
				Kind: crb.RoleRef.Kind,
				Name: crb.RoleRef.Name,
			},
			Subjects: convertSubjects(crb.Subjects),
		})
	}

	// Fetch RoleBindings from all namespaces.
	rbs, err := ra.clientset.RbacV1().RoleBindings("").List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, &ListError{Kind: "RoleBindings", Err: err}
	}
	for _, rb := range rbs.Items {
		results = append(results, RoleBindingInfo{
			Name:      rb.Name,
			Namespace: rb.Namespace,
			Kind:      "RoleBinding",
			RoleRef: RoleRefInfo{
				Kind: rb.RoleRef.Kind,
				Name: rb.RoleRef.Name,
			},
			Subjects: convertSubjects(rb.Subjects),
		})
	}

	// Sort: ClusterRoleBindings first, then by name.
	sort.Slice(results, func(i, j int) bool {
		if results[i].Kind != results[j].Kind {
			return results[i].Kind == "ClusterRoleBinding"
		}
		return results[i].Name < results[j].Name
	})

	return results, nil
}

// convertSubjects converts Kubernetes RBAC subjects to our simplified SubjectInfo.
func convertSubjects(subjects []rbacv1.Subject) []SubjectInfo {
	result := make([]SubjectInfo, 0, len(subjects))
	for _, s := range subjects {
		result = append(result, SubjectInfo{
			Kind:      s.Kind,
			Name:      s.Name,
			Namespace: s.Namespace,
		})
	}
	return result
}

// mergeStrings merges two string slices, removing duplicates.
func mergeStrings(a, b []string) []string {
	set := make(map[string]bool)
	for _, s := range a {
		set[s] = true
	}
	for _, s := range b {
		set[s] = true
	}
	return sortedKeys(set)
}

// sortedKeys returns the keys of a bool map in sorted order.
func sortedKeys(m map[string]bool) []string {
	keys := slices.Sorted(maps.Keys(m))
	return keys
}
