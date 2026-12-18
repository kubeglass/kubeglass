// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/rbac"
)

// CreateRoleRequest represents a request to create a Role/ClusterRole.
type CreateRoleRequest struct {
	Name          string            `json:"name"`
	Namespace     string            `json:"namespace"` // Empty for ClusterRole
	ClusterScoped bool              `json:"clusterScoped"`
	Labels        map[string]string `json:"labels,omitempty"`
	Rules         []PolicyRuleSpec  `json:"rules"`
}

// PolicyRuleSpec represents a simplified policy rule for the creation wizard.
type PolicyRuleSpec struct {
	APIGroups     []string `json:"apiGroups"`
	Resources     []string `json:"resources"`
	Verbs         []string `json:"verbs"`
	ResourceNames []string `json:"resourceNames,omitempty"`
}

// CreateBindingRequest represents a request to create a RoleBinding/ClusterRoleBinding.
type CreateBindingRequest struct {
	Name          string        `json:"name"`
	Namespace     string        `json:"namespace"` // Empty for ClusterRoleBinding
	ClusterScoped bool          `json:"clusterScoped"`
	RoleRef       RoleRefSpec   `json:"roleRef"`
	Subjects      []SubjectSpec `json:"subjects"`
}

// RoleRefSpec specifies the role to bind.
type RoleRefSpec struct {
	Kind string `json:"kind"` // "Role" or "ClusterRole"
	Name string `json:"name"`
}

// SubjectSpec specifies a subject in a binding.
type SubjectSpec struct {
	Kind      string `json:"kind"` // "User", "Group", or "ServiceAccount"
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"` // Required for ServiceAccount
}

// WhoCanAccessResult is a subject a binding gives the access asked about.
type WhoCanAccessResult struct {
	Subject     string `json:"subject"`
	SubjectKind string `json:"subjectKind"`
	// Namespace is a service account's namespace.
	Namespace   string `json:"namespace,omitempty"`
	RoleName    string `json:"roleName"`
	RoleKind    string `json:"roleKind"`
	Binding     string `json:"binding"`
	BindingKind string `json:"bindingKind"`
	// BindingNamespace is a RoleBinding's namespace, where the access applies.
	BindingNamespace string `json:"bindingNamespace,omitempty"`
	// LimitedTo are the objects the role's rules name (resourceNames) when
	// they give the access on those only.
	LimitedTo []string `json:"limitedTo,omitempty"`
}

func (h *Handler) registerRBACMutationRoutes(r *http.ServeMux) {
	r.HandleFunc("POST /api/v1/rbac/roles", h.handleCreateRole)
	r.HandleFunc("POST /api/v1/rbac/bindings", h.handleCreateBinding)
	r.HandleFunc("GET /api/v1/rbac/who-can-access", h.handleWhoCanAccess)
}

func (h *Handler) handleCreateRole(w http.ResponseWriter, r *http.Request) {
	var req CreateRoleRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}

	if req.Name == "" || len(req.Rules) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "name and at least one rule are required")
		return
	}

	rules := make([]rbacv1.PolicyRule, 0, len(req.Rules))
	for _, r := range req.Rules {
		rules = append(rules, rbacv1.PolicyRule{
			APIGroups:     r.APIGroups,
			Resources:     r.Resources,
			Verbs:         r.Verbs,
			ResourceNames: r.ResourceNames,
		})
	}

	clientset := h.kubeManager.Request(r.Context()).Clientset

	ctx := r.Context()

	var err error
	if req.ClusterScoped {
		cr := &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{
				Name:   req.Name,
				Labels: req.Labels,
			},
			Rules: rules,
		}
		_, err = clientset.RbacV1().ClusterRoles().Create(ctx, cr, metav1.CreateOptions{})
	} else {
		if req.Namespace == "" {
			req.Namespace = "default"
		}
		role := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:      req.Name,
				Namespace: req.Namespace,
				Labels:    req.Labels,
			},
			Rules: rules,
		}
		_, err = clientset.RbacV1().Roles(req.Namespace).Create(ctx, role, metav1.CreateOptions{})
	}

	if err != nil {
		kind := "Role"
		if req.ClusterScoped {
			kind = "ClusterRole"
		}
		formatResourceError(w, r, err, kind, req.Name)
		return
	}

	h.auditLog(r, "create", "Role", req.Namespace, req.Name, "success")
	writeJSON(w, http.StatusCreated, Response{Data: map[string]string{
		"name":      req.Name,
		"namespace": req.Namespace,
	}})
}

func (h *Handler) handleCreateBinding(w http.ResponseWriter, r *http.Request) {
	var req CreateBindingRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}

	if req.Name == "" || req.RoleRef.Name == "" || len(req.Subjects) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "name, roleRef, and at least one subject are required")
		return
	}

	subjects := make([]rbacv1.Subject, 0, len(req.Subjects))
	for _, s := range req.Subjects {
		sub := rbacv1.Subject{
			Kind: s.Kind,
			Name: s.Name,
		}
		if s.Kind == "ServiceAccount" {
			sub.Namespace = s.Namespace
		}
		subjects = append(subjects, sub)
	}

	clientset := h.kubeManager.Request(r.Context()).Clientset

	ctx := r.Context()

	var err error
	if req.ClusterScoped {
		crb := &rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name: req.Name,
			},
			RoleRef: rbacv1.RoleRef{
				APIGroup: "rbac.authorization.k8s.io",
				Kind:     req.RoleRef.Kind,
				Name:     req.RoleRef.Name,
			},
			Subjects: subjects,
		}
		_, err = clientset.RbacV1().ClusterRoleBindings().Create(ctx, crb, metav1.CreateOptions{})
	} else {
		if req.Namespace == "" {
			req.Namespace = "default"
		}
		rb := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      req.Name,
				Namespace: req.Namespace,
			},
			RoleRef: rbacv1.RoleRef{
				APIGroup: "rbac.authorization.k8s.io",
				Kind:     req.RoleRef.Kind,
				Name:     req.RoleRef.Name,
			},
			Subjects: subjects,
		}
		_, err = clientset.RbacV1().RoleBindings(req.Namespace).Create(ctx, rb, metav1.CreateOptions{})
	}

	if err != nil {
		kind := "RoleBinding"
		if req.ClusterScoped {
			kind = "ClusterRoleBinding"
		}
		formatResourceError(w, r, err, kind, req.Name)
		return
	}

	h.auditLog(r, "create", "Binding", req.Namespace, req.Name, "success")
	writeJSON(w, http.StatusCreated, Response{Data: map[string]string{
		"name":      req.Name,
		"namespace": req.Namespace,
	}})
}

// whoCanAccessResponse is GET /api/v1/rbac/who-can-access's answer: the
// subjects in data, and, as in the access matrix, the lists the user may
// not read and the bindings to roles they may not read, whose subjects
// may have the access too.
type whoCanAccessResponse struct {
	Data    []WhoCanAccessResult `json:"data"`
	Refused []rbac.Refused       `json:"refused,omitempty"`
	Unread  []rbac.Grant         `json:"unread,omitempty"`
	// Group is the API group the resource asked about was matched in, the
	// one asked for or the one kubectl resolves it to (pods to "",
	// deployments to apps); absent when the resource isn't known.
	Group *string `json:"group,omitempty"`
	// NotServed means the cluster serves no resource by the name asked (in
	// the group asked, with one): nothing can be done to it, whatever the
	// rules say. ServedAs is the resource the name stands for, as kubectl
	// writes it, when it is one's short name or kind (deploy and
	// Deployment for deployments.apps); rules name resources by that.
	NotServed bool   `json:"notServed,omitempty"`
	ServedAs  string `json:"servedAs,omitempty"`
	// DiscoveryUnavailable means the cluster's discovery couldn't be read
	// and the resource isn't a built-in one, so whether the cluster serves
	// it, and in which group, isn't known: the subjects are those of the
	// rules that name it.
	DiscoveryUnavailable bool `json:"discoveryUnavailable,omitempty"`
	// NamedRulesIgnored means a role bound to someone gives the access on
	// named objects only, which RBAC can't limit create or deletecollection
	// of a resource to: such a rule gives nothing for them.
	NamedRulesIgnored bool `json:"namedRulesIgnored,omitempty"`
}

// handleWhoCanAccess lists the subjects that may do verb on resource:
// everyone a ClusterRoleBinding gives it to, and everyone a RoleBinding in
// the namespace gives it to (in every namespace when none is given).
//
// The lists are read as the user, as for the access matrix: a 403 with the
// API server's reasons when they may read neither list of bindings, and an
// answer from those they may read otherwise.
//
// GET /api/v1/rbac/who-can-access?verb=&resource=&namespace=
func (h *Handler) handleWhoCanAccess(w http.ResponseWriter, r *http.Request) {
	resource, ok := requireQueryParam(w, r, "resource")
	if !ok {
		return
	}
	verb, ok := requireQueryParam(w, r, "verb")
	if !ok {
		return
	}
	namespace := r.URL.Query().Get("namespace")
	if namespace != "" {
		if err := validateK8sNamespace(namespace); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeInvalidNamespace, err.Error())
			return
		}
	}

	lists, err := h.rbacFor(r).ReadLists(r.Context(), namespace)
	if err != nil {
		writeRBACReadError(w, r, err, "the bindings that say who has access here",
			fmt.Sprintf("failed to find who can %s %s", verb, resource))
		return
	}

	discovery := requestDiscovery(r.Context(), h.kubeManager, h.discovery)
	asked := newAskedResource(resource, func(name, group string) (string, bool) {
		rr, err := resolveIn(discovery, name, group)
		return rr.gvr.Group, err == nil
	})
	type grant struct {
		full    bool
		names   []string
		ignored bool
	}
	grants := make(map[string]grant, len(lists.ClusterRoles)+len(lists.Roles))
	for i := range lists.ClusterRoles {
		full, names, ignored := rulesGrant(lists.ClusterRoles[i].Rules, verb, asked)
		grants["ClusterRole/"+lists.ClusterRoles[i].Name] = grant{full, names, ignored}
	}
	for i := range lists.Roles {
		full, names, ignored := rulesGrant(lists.Roles[i].Rules, verb, asked)
		grants["Role/"+lists.Roles[i].Namespace+"/"+lists.Roles[i].Name] = grant{full, names, ignored}
	}

	// Only discovery that answered can say the cluster doesn't serve it.
	answered := discovery != nil && discovery.Answered()
	out := whoCanAccessResponse{
		Data: make([]WhoCanAccessResult, 0), Refused: lists.Refused,
		NotServed: !asked.served && answered, DiscoveryUnavailable: !asked.served && !answered,
	}
	if !asked.anyGroup {
		out.Group = &asked.group
	}
	if out.NotServed {
		out.ServedAs = servedAs(discovery, asked)
	}
	add := func(subjects []rbacv1.Subject, ref rbacv1.RoleRef, bindingKind, binding, bindingNs string) {
		// A role that couldn't be read may grant it or not.
		if lists.RolesRefused(ref.Kind) {
			out.Unread = append(out.Unread, rbac.Grant{RoleKind: ref.Kind, Role: ref.Name, BindingKind: bindingKind, Binding: binding, Namespace: bindingNs})
			return
		}
		key := "ClusterRole/" + ref.Name
		if ref.Kind == "Role" {
			key = "Role/" + bindingNs + "/" + ref.Name
		}
		g := grants[key]
		if g.ignored && len(subjects) > 0 {
			out.NamedRulesIgnored = true
		}
		if !g.full && len(g.names) == 0 {
			return
		}
		var limitedTo []string
		if !g.full {
			limitedTo = g.names
		}
		for _, subj := range subjects {
			out.Data = append(out.Data, WhoCanAccessResult{
				Subject: subj.Name, SubjectKind: subj.Kind, Namespace: subj.Namespace,
				RoleName: ref.Name, RoleKind: ref.Kind,
				Binding: binding, BindingKind: bindingKind, BindingNamespace: bindingNs,
				LimitedTo: limitedTo,
			})
		}
	}
	for i := range lists.ClusterRoleBindings {
		b := &lists.ClusterRoleBindings[i]
		if b.RoleRef.Kind == "ClusterRole" {
			add(b.Subjects, b.RoleRef, "ClusterRoleBinding", b.Name, "")
		}
	}
	for i := range lists.RoleBindings {
		b := &lists.RoleBindings[i]
		add(b.Subjects, b.RoleRef, "RoleBinding", b.Name, b.Namespace)
	}

	writeJSON(w, http.StatusOK, out)
}

// askedResource is the resource a Who can question is about.
type askedResource struct {
	// resource is its plural name with any subresource ("pods/log").
	resource, subresource string
	// name is the plural name alone.
	name  string
	group string
	// anyGroup means the group isn't known: not given, and not one the
	// cluster serves the resource in.
	anyGroup bool
	// served means the cluster serves the resource, in the group given.
	served bool
}

// newAskedResource reads a resource as kubectl names it, in any case:
// "pods", "deployments.apps", "pods/log". resolve gives the group the
// cluster serves a resource in, the one given or, with "", the one
// kubectl's discovery picks (pods in the core group, deployments in apps),
// and ok false when it serves none.
func newAskedResource(asked string, resolve func(resource, group string) (string, bool)) askedResource {
	base, sub, _ := strings.Cut(strings.ToLower(asked), "/")
	name, group, hasGroup := strings.Cut(base, ".")
	a := askedResource{resource: name, subresource: sub, name: name, group: group}
	if sub != "" {
		a.resource = name + "/" + sub
	}
	if hasGroup {
		_, a.served = resolve(name, group)
	} else {
		a.group, a.served = resolve(name, "")
		a.anyGroup = !a.served
	}
	return a
}

// namesLimit reports whether RBAC can limit verb on the resource to named
// objects (resourceNames): not create or deletecollection of a resource
// itself, whose request names no object. A subresource's create, such as
// pods/exec, names its object.
func (a askedResource) namesLimit(verb string) bool {
	return a.subresource != "" || (verb != "create" && verb != "deletecollection")
}

// servedAs is the resource, as kubectl writes it ("deployments.apps"), whose
// short name or kind the cluster doesn't serve a resource by was asked for,
// in the cluster's discovery d, or "". The core group's come first, as
// kubectl picks them.
func servedAs(d *k8s.ResourceDiscovery, asked askedResource) string {
	type found struct{ name, group string }
	var matches []found
	if d != nil {
		for _, r := range d.Resources() {
			if slices.Contains(r.ShortNames, asked.name) || strings.EqualFold(r.Kind, asked.name) {
				matches = append(matches, found{r.Name, r.Group})
			}
		}
	}
	if len(matches) == 0 {
		for _, r := range builtinResources {
			if strings.EqualFold(r.kind, asked.name) {
				matches = append(matches, found{r.gvr.Resource, r.gvr.Group})
			}
		}
	}
	matches = slices.DeleteFunc(matches, func(f found) bool { return !asked.anyGroup && f.group != asked.group })
	if len(matches) == 0 {
		return ""
	}
	slices.SortFunc(matches, func(a, b found) int { return strings.Compare(a.group, b.group) })
	out := matches[0].name
	if matches[0].group != "" {
		out += "." + matches[0].group
	}
	if asked.subresource != "" {
		out += "/" + asked.subresource
	}
	return out
}

// rulesGrant reports whether rules allow verb on the resource asked about,
// as the API server's RBAC authorizer matches them: on all of it (full), or
// only on the objects its rules name in resourceNames (names), which is no
// access to the others. For a resource in no known group, a rule naming it
// counts in any group, and a wildcard only over every group's. A rule that
// names objects gives nothing for a verb RBAC can't limit by name
// (askedResource.namesLimit): ignored says one did.
func rulesGrant(rules []rbacv1.PolicyRule, verb string, asked askedResource) (full bool, names []string, ignored bool) {
	for _, rule := range rules {
		if !containsString(rule.Verbs, verb) && !containsString(rule.Verbs, rbacv1.VerbAll) {
			continue
		}
		groupMatch := containsString(rule.APIGroups, rbacv1.APIGroupAll) || (!asked.anyGroup && containsString(rule.APIGroups, asked.group))
		named := containsString(rule.Resources, asked.resource) ||
			(asked.subresource != "" && containsString(rule.Resources, "*/"+asked.subresource))
		wildcard := containsString(rule.Resources, rbacv1.ResourceAll)
		if allows := (named && (groupMatch || asked.anyGroup)) || (wildcard && groupMatch); !allows {
			continue
		}
		if len(rule.ResourceNames) == 0 {
			return true, nil, false
		}
		if !asked.namesLimit(verb) {
			ignored = true
			continue
		}
		for _, n := range rule.ResourceNames {
			if !containsString(names, n) {
				names = append(names, n)
			}
		}
	}
	slices.Sort(names)
	return false, names, ignored
}

func containsString(slice []string, s string) bool {
	for _, item := range slice {
		if item == s {
			return true
		}
	}
	return false
}
