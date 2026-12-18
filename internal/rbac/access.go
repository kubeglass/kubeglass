// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package rbac

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// Subject kinds, as RBAC bindings name them.
const (
	KindUser           = "User"
	KindGroup          = "Group"
	KindServiceAccount = "ServiceAccount"
)

const serviceAccountPrefix = "system:serviceaccount:"

// Subject is who an access matrix is for.
type Subject struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	// Namespace is a service account's namespace.
	Namespace string `json:"namespace,omitempty"`
}

// ParseSubject reads a subject as the matrix URL gives it: a user or group
// name, or a service account as system:serviceaccount:<namespace>:<name>.
// A name in that form is a service account whatever the kind says, since
// that is the user name a service account authenticates as.
func ParseSubject(kind, name string) (Subject, error) {
	if rest, ok := strings.CutPrefix(name, serviceAccountPrefix); ok {
		ns, sa, found := strings.Cut(rest, ":")
		if !found || ns == "" || sa == "" {
			return Subject{}, fmt.Errorf("a service account is %snamespace:name, not %q", serviceAccountPrefix, name)
		}
		return Subject{Kind: KindServiceAccount, Name: sa, Namespace: ns}, nil
	}
	switch kind {
	case "", KindUser:
		return Subject{Kind: KindUser, Name: name}, nil
	case KindGroup:
		return Subject{Kind: KindGroup, Name: name}, nil
	case KindServiceAccount:
		return Subject{}, fmt.Errorf("a service account is %snamespace:name, not %q", serviceAccountPrefix, name)
	}
	return Subject{}, fmt.Errorf("unknown subject kind %q (User, Group or ServiceAccount)", kind)
}

// ImpliedGroups are the groups the API server puts every authenticated
// user or service account in, so bindings to them count as the subject's.
func ImpliedGroups(s Subject) []string {
	switch s.Kind {
	case KindServiceAccount:
		return []string{"system:serviceaccounts", "system:serviceaccounts:" + s.Namespace, "system:authenticated"}
	case KindUser:
		return []string{"system:authenticated"}
	}
	return nil
}

// AccessMatrix is what a subject may do, as the cluster's bindings grant it.
type AccessMatrix struct {
	Subject Subject `json:"subject"`
	// Groups are the groups whose bindings count as the subject's too.
	Groups []string `json:"groups"`
	// Namespace is the one namespace the rules are for; "" for all of them.
	Namespace string       `json:"namespace,omitempty"`
	Rules     []AccessRule `json:"rules"`
	// Refused are the lists of roles and bindings the identity asking may
	// not read, so the rules leave out what those grant. Absent when it
	// read them all.
	Refused []Refused `json:"refused,omitempty"`
	// Unread are the subject's bindings to roles the identity asking may
	// not read, whose rules are left out.
	Unread []Grant `json:"unread,omitempty"`
}

// Refused is a list of roles or bindings the API server didn't let the
// identity asking read.
type Refused struct {
	// Kind is the list's: RoleBindings, ClusterRoleBindings, Roles or ClusterRoles.
	Kind string `json:"kind"`
	// Reason is the API server's.
	Reason string `json:"reason"`
}

// The lists ReadLists reads, in the order it names those refused.
var matrixLists = []string{"RoleBindings", "ClusterRoleBindings", "Roles", "ClusterRoles"}

// AccessRule is the verbs the subject has on one resource in one place.
type AccessRule struct {
	APIGroup string `json:"apiGroup"`
	Resource string `json:"resource"`
	// ResourceNames limits the verbs to these objects; empty means every one.
	ResourceNames []string `json:"resourceNames,omitempty"`
	// Namespace is where the verbs apply: "" means every namespace, and
	// cluster-scoped resources.
	Namespace string   `json:"namespace"`
	Verbs     []string `json:"verbs"`
	// Grants are the roles that give the verbs and the bindings that give
	// the subject those roles.
	Grants []Grant `json:"grants"`
}

// Grant is a role bound to the subject.
type Grant struct {
	RoleKind    string `json:"roleKind"`
	Role        string `json:"role"`
	BindingKind string `json:"bindingKind"`
	Binding     string `json:"binding"`
	// Namespace is the RoleBinding's, and so a Role's; "" for a ClusterRoleBinding.
	Namespace string `json:"namespace,omitempty"`
}

// Lists are the roles and bindings an answer is worked out from, as the
// identity asking may read them: with a namespace, that namespace's
// RoleBindings and Roles and the cluster-wide ones.
type Lists struct {
	ClusterRoleBindings []rbacv1.ClusterRoleBinding
	RoleBindings        []rbacv1.RoleBinding
	ClusterRoles        []rbacv1.ClusterRole
	Roles               []rbacv1.Role
	// Refused are the lists the API server didn't let it read, which are
	// empty, in the order matrixLists names them.
	Refused []Refused
	refused map[string]bool
}

// RolesRefused reports whether the list of roles of roleKind (Role or
// ClusterRole) was refused, so their rules are unknown.
func (l *Lists) RolesRefused(roleKind string) bool {
	return l.refused[roleKind+"s"]
}

// ListError is a list of roles or bindings that failed for another reason
// than the API server refusing it.
type ListError struct {
	// Kind is the list's, as matrixLists names it.
	Kind string
	Err  error
}

func (e *ListError) Error() string { return "listing " + e.Kind + ": " + e.Err.Error() }
func (e *ListError) Unwrap() error { return e.Err }

// ReadLists reads the four lists as the identity asking. A list the API
// server refuses is left empty and named in Refused, except when it refuses
// both lists of bindings: then there is nothing to say about anyone, and
// the error is its refusals (apierrors.IsForbidden), each in its words. A
// list that fails otherwise is a *ListError.
func (ra *Analyzer) ReadLists(ctx context.Context, namespace string) (*Lists, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	var (
		lists    = &Lists{refused: map[string]bool{}}
		mu       sync.Mutex
		refusals = map[string]error{}
	)
	api := ra.clientset.RbacV1()
	g, gctx := errgroup.WithContext(ctx)
	read := func(kind string, list func() error) {
		g.Go(func() error {
			err := list()
			if apierrors.IsForbidden(err) {
				mu.Lock()
				refusals[kind] = err
				mu.Unlock()
				return nil
			}
			return wrap(err, kind)
		})
	}
	// Each list stays empty unless it is read.
	read("ClusterRoleBindings", func() error {
		l, err := api.ClusterRoleBindings().List(gctx, metav1.ListOptions{})
		if err == nil {
			lists.ClusterRoleBindings = l.Items
		}
		return err
	})
	read("RoleBindings", func() error {
		l, err := api.RoleBindings(namespace).List(gctx, metav1.ListOptions{})
		if err == nil {
			lists.RoleBindings = l.Items
		}
		return err
	})
	read("ClusterRoles", func() error {
		l, err := api.ClusterRoles().List(gctx, metav1.ListOptions{})
		if err == nil {
			lists.ClusterRoles = l.Items
		}
		return err
	})
	read("Roles", func() error {
		l, err := api.Roles(namespace).List(gctx, metav1.ListOptions{})
		if err == nil {
			lists.Roles = l.Items
		}
		return err
	})
	if err := g.Wait(); err != nil {
		return nil, err
	}
	var refusedErrs []error
	for _, kind := range matrixLists {
		if err := refusals[kind]; err != nil {
			lists.Refused = append(lists.Refused, Refused{Kind: kind, Reason: err.Error()})
			lists.refused[kind] = true
			refusedErrs = append(refusedErrs, err)
		}
	}
	if lists.refused["RoleBindings"] && lists.refused["ClusterRoleBindings"] {
		return nil, errors.Join(refusedErrs...)
	}
	return lists, nil
}

// AccessMatrix works out what s may do from the cluster's roles and
// bindings, counting bindings to groups too. With a namespace, it answers
// for that namespace alone: the rules granted there and everywhere, one
// row per resource. Aggregated ClusterRoles are read as stored, since the
// controller keeps their rules up to date.
//
// The lists are read as the identity asking (ReadLists), which may not
// read some of them: the matrix then says which (Refused), and which of
// the subject's bindings are to roles it couldn't read (Unread).
func (ra *Analyzer) AccessMatrix(ctx context.Context, s Subject, groups []string, namespace string) (*AccessMatrix, error) {
	lists, err := ra.ReadLists(ctx, namespace)
	if err != nil {
		return nil, err
	}

	clusterRules := make(map[string][]rbacv1.PolicyRule, len(lists.ClusterRoles))
	for i := range lists.ClusterRoles {
		clusterRules[lists.ClusterRoles[i].Name] = lists.ClusterRoles[i].Rules
	}
	roleRules := make(map[string][]rbacv1.PolicyRule, len(lists.Roles))
	for i := range lists.Roles {
		roleRules[lists.Roles[i].Namespace+"/"+lists.Roles[i].Name] = lists.Roles[i].Rules
	}

	inGroup := make(map[string]bool, len(groups))
	for _, grp := range groups {
		inGroup[grp] = true
	}
	m := matrixBuilder{rows: map[string]*AccessRule{}, namespace: namespace}
	var unread []Grant
	// grant adds what a role bound to s grants or, when the list of its
	// kind was refused, the grant to those unread.
	grant := func(rules []rbacv1.PolicyRule, ns string, gr Grant) {
		if lists.RolesRefused(gr.RoleKind) {
			if !slices.Contains(unread, gr) {
				unread = append(unread, gr)
			}
			return
		}
		m.add(rules, ns, gr)
	}
	for i := range lists.ClusterRoleBindings {
		b := &lists.ClusterRoleBindings[i]
		if b.RoleRef.Kind != "ClusterRole" || !bound(b.Subjects, s, inGroup) {
			continue
		}
		grant(clusterRules[b.RoleRef.Name], "", Grant{RoleKind: "ClusterRole", Role: b.RoleRef.Name, BindingKind: "ClusterRoleBinding", Binding: b.Name})
	}
	for i := range lists.RoleBindings {
		b := &lists.RoleBindings[i]
		if !bound(b.Subjects, s, inGroup) {
			continue
		}
		rules := clusterRules[b.RoleRef.Name]
		if b.RoleRef.Kind == "Role" {
			rules = roleRules[b.Namespace+"/"+b.RoleRef.Name]
		}
		grant(rules, b.Namespace, Grant{RoleKind: b.RoleRef.Kind, Role: b.RoleRef.Name, BindingKind: "RoleBinding", Binding: b.Name, Namespace: b.Namespace})
	}

	if groups == nil {
		groups = []string{}
	}
	return &AccessMatrix{Subject: s, Groups: groups, Namespace: namespace, Rules: m.sorted(), Refused: lists.Refused, Unread: unread}, nil
}

func wrap(err error, kind string) error {
	if err != nil {
		return &ListError{Kind: kind, Err: err}
	}
	return nil
}

// bound reports whether a binding's subjects include s, directly or through
// one of its groups. Names match exactly, as the API server matches them.
func bound(subjects []rbacv1.Subject, s Subject, inGroup map[string]bool) bool {
	for _, b := range subjects {
		switch b.Kind {
		case KindUser:
			if (s.Kind == KindUser && b.Name == s.Name) ||
				(s.Kind == KindServiceAccount && b.Name == serviceAccountPrefix+s.Namespace+":"+s.Name) {
				return true
			}
		case KindGroup:
			if (s.Kind == KindGroup && b.Name == s.Name) || inGroup[b.Name] {
				return true
			}
		case KindServiceAccount:
			if s.Kind == KindServiceAccount && b.Name == s.Name && b.Namespace == s.Namespace {
				return true
			}
		}
	}
	return false
}

// matrixBuilder merges the rules of each bound role into one row per
// resource and place.
type matrixBuilder struct {
	rows map[string]*AccessRule
	// namespace, when set, folds the rules granted everywhere and in it into
	// one row per resource.
	namespace string
}

func (m *matrixBuilder) add(rules []rbacv1.PolicyRule, ns string, grant Grant) {
	for _, rule := range rules {
		names := slices.Sorted(slices.Values(rule.ResourceNames))
		for _, group := range rule.APIGroups {
			for _, res := range rule.Resources {
				place := ns
				if m.namespace != "" {
					place = ""
				}
				key := strings.Join([]string{group, res, place, strings.Join(names, ",")}, "\x00")
				row, ok := m.rows[key]
				if !ok {
					row = &AccessRule{APIGroup: group, Resource: res, ResourceNames: names, Namespace: place}
					m.rows[key] = row
				}
				// In one namespace's view, a row is that namespace's once any
				// of its verbs come from a binding there.
				if m.namespace != "" && ns != "" {
					row.Namespace = ns
				}
				row.Verbs = mergeStrings(row.Verbs, rule.Verbs)
				if !slices.Contains(row.Grants, grant) {
					row.Grants = append(row.Grants, grant)
				}
			}
		}
	}
}

func (m *matrixBuilder) sorted() []AccessRule {
	out := make([]AccessRule, 0, len(m.rows))
	for _, row := range m.rows {
		out = append(out, *row)
	}
	slices.SortFunc(out, func(a, b AccessRule) int {
		return cmp.Or(
			cmp.Compare(a.APIGroup, b.APIGroup),
			cmp.Compare(a.Resource, b.Resource),
			cmp.Compare(a.Namespace, b.Namespace),
			cmp.Compare(strings.Join(a.ResourceNames, ","), strings.Join(b.ResourceNames, ",")),
		)
	})
	return out
}
