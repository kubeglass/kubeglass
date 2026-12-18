// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/rs/zerolog"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/rbac"
)

// The recorder watches, and the history reads, as KubeGlass's own
// identity for the cluster, which can be limited to some namespaces: a
// kubeconfig made for one team, or a token bound by RoleBindings. A kind
// it may not list in every namespace is then recorded, and its records
// read, one namespace at a time, in a bounded set of namespaces it may list
// it in: those the cluster's settings name, the kubeconfig context's, and
// the ones it finds by listing namespaces, in that order.

// Tunables, variables so tests can change them.
var (
	// maxNamespaces bounds the namespaces a recorder records one at a time.
	// Each has a watch of each kind the identity may list there and not in
	// every namespace.
	maxNamespaces = 25
	// maxNamespaceChecks bounds the namespaces whose permissions are
	// checked each time the set is worked out; the others keep what was
	// found before, and those never checked wait for a later time.
	maxNamespaceChecks = 100
	// rescopeEvery is how often the set is worked out again, for the
	// namespaces made, and the permissions granted, since.
	rescopeEvery = 10 * time.Minute
	// rescopeGap is the least time between working the set out and doing
	// it again because the hints changed, so changes that come close
	// together are taken in one round.
	rescopeGap = 5 * time.Second
	// verdictKept is how long what the identity may list in a namespace is
	// taken as known, so working the set out again costs a namespace list
	// and a check of each namespace that is new.
	verdictKept = time.Hour
	// maxListedNamespaces bounds the namespaces read from a namespace list.
	maxListedNamespaces = 10000
)

var gvrNamespaces = schema.GroupVersionResource{Version: "v1", Resource: "namespaces"}

// probeTimeout bounds one call that checks what the identity may do.
const probeTimeout = 15 * time.Second

// Partly is a kind of object KubeGlass records changes to, or a kind of
// record it reads, in some namespaces only: its credentials for the
// cluster may not list it in every namespace, and may in these.
type Partly struct {
	// Resource is the kind's, such as "deployments", or HelmResource.
	Resource string `json:"resource"`
	// Namespaces are the ones it is recorded or read in, sorted.
	Namespaces []string `json:"namespaces"`
	// LeftOut are namespaces the credentials may list it in too that
	// KubeGlass leaves out, sorted: it records a bounded number of
	// namespaces of a cluster one at a time (maxNamespaces). PartlyIn
	// names fewer, and LeftOutCount says how many there are.
	LeftOut      []string `json:"leftOut,omitempty"`
	LeftOutCount int      `json:"leftOutCount,omitempty"`
}

// maxLeftOutNamed bounds the namespaces left out that PartlyIn names for
// the whole cluster.
const maxLeftOutNamed = 25

// PartlyIn is what partly tells of namespace: each kind with the
// namespace among those it is recorded or read in, or left out in, if it
// is one, and no other. With no namespace, it names every namespace a kind
// is recorded or read in and the first maxLeftOutNamed of those left out.
func PartlyIn(partly []Partly, namespace string) []Partly {
	out := clonePartly(partly)
	only := func(list []string) []string {
		if slices.Contains(list, namespace) {
			return []string{namespace}
		}
		return []string{}
	}
	for i := range out {
		p := &out[i]
		switch {
		case namespace != "":
			p.Namespaces, p.LeftOut = only(p.Namespaces), only(p.LeftOut)
		case len(p.LeftOut) > maxLeftOutNamed:
			p.LeftOut = p.LeftOut[:maxLeftOutNamed]
		}
	}
	return out
}

// ResourceAccess is the group and resource whose list permission lets
// someone see what a Partly says of resource in a namespace: the kind's
// own, or Secrets for Helm's records.
func ResourceAccess(resource string) (group, res string) {
	for _, l := range listedKinds(true, true) {
		if l.key == resource {
			return l.gvr.Group, l.gvr.Resource
		}
	}
	return "", resource
}

// MissingIn is what none and partly leave out of namespace: the kinds in
// none, which are covered nowhere, and those partly covers in other
// namespaces only. With no namespace, it is none.
func MissingIn(none []string, partly []Partly, namespace string) []string {
	if namespace == "" {
		return none
	}
	out := slices.Clone(none)
	for _, p := range partly {
		if !slices.Contains(p.Namespaces, namespace) && !slices.Contains(out, p.Resource) {
			out = append(out, p.Resource)
		}
	}
	return out
}

// listed is a kind the recorder lists, and what listing it takes.
type listed struct {
	// key is what it is noted as: its resource, or HelmResource.
	key   string
	gvr   schema.GroupVersionResource
	verbs []string
}

// listedKinds are what a recorder lists: the kinds it watches, and with
// history the records it reads, Helm's among them when helm is set.
func listedKinds(history, helm bool) []listed {
	out := make([]listed, 0, len(watched)+3)
	for _, k := range watched {
		out = append(out, listed{key: k.gvr.Resource, gvr: k.gvr, verbs: []string{"list", "watch"}})
	}
	if history {
		out = append(out,
			listed{key: gvrReplicaSets.Resource, gvr: gvrReplicaSets, verbs: []string{"list"}},
			listed{key: gvrControllerRevisions.Resource, gvr: gvrControllerRevisions, verbs: []string{"list"}})
	}
	if history && helm {
		// Helm's records are found with list on Secrets and read with get.
		out = append(out, listed{key: HelmResource, gvr: gvrSecrets, verbs: []string{"list", "get"}})
	}
	return out
}

// scope is where the recorder lists each kind: in the whole cluster, or,
// for the limited ones, in the namespaces of a bounded set.
type scope struct {
	// limited are the kinds, by key, the identity may not list in every
	// namespace.
	limited map[string]bool
	// in are the namespaces of the set each limited kind is listed in,
	// sorted, and leftOut those past maxNamespaces it could be.
	in, leftOut map[string][]string
	// set are the namespaces of the set, in the order they were found.
	set []string
}

func newScope(limited []listed) *scope {
	s := &scope{limited: map[string]bool{}, in: map[string][]string{}, leftOut: map[string][]string{}}
	for _, l := range limited {
		s.limited[l.key] = true
	}
	return s
}

// add puts namespace in the set, for kinds, while there is room, and
// notes it left out otherwise.
func (s *scope) add(namespace string, kinds map[string]bool) {
	if len(kinds) == 0 {
		return
	}
	room := len(s.set) < maxNamespaces
	if room {
		s.set = append(s.set, namespace)
	}
	for k := range kinds {
		if room {
			s.in[k] = append(s.in[k], namespace)
		} else {
			s.leftOut[k] = append(s.leftOut[k], namespace)
		}
	}
}

func (s *scope) sort() {
	for _, m := range []map[string][]string{s.in, s.leftOut} {
		for _, list := range m {
			slices.Sort(list)
		}
	}
}

// places are where key is listed: "" for the whole cluster, else the
// namespaces it is listed in. A nil scope lists everything cluster-wide.
func (s *scope) places(key string) []string {
	if s == nil || !s.limited[key] {
		return []string{""}
	}
	return s.in[key]
}

// kindsIn are the limited kinds listed in namespace.
func (s *scope) kindsIn(namespace string) []string {
	var out []string
	for k, list := range s.in {
		if slices.Contains(list, namespace) {
			out = append(out, k)
		}
	}
	slices.Sort(out)
	return out
}

// partly are the limited kinds among keys listed in some namespaces, and
// none those listed in no namespace.
func (s *scope) partly(keys []string) (none []string, partly []Partly) {
	none = []string{}
	for _, k := range keys {
		if !s.limited[k] {
			continue
		}
		if len(s.in[k]) == 0 {
			none = append(none, k)
			continue
		}
		partly = append(partly, Partly{Resource: k, Namespaces: slices.Clone(s.in[k]), LeftOut: slices.Clone(s.leftOut[k]), LeftOutCount: len(s.leftOut[k])})
	}
	return none, partly
}

// finder works out the namespaces of a scope. It keeps what it found the
// identity may list in each namespace for a while (verdictKept), so doing
// it again costs little.
type finder struct {
	client dynamic.Interface
	// hints are the namespaces to look at first: those the cluster's
	// settings limit it to, and the kubeconfig context's.
	hints    func() []string
	logger   zerolog.Logger
	verdicts map[string]verdict
}

// verdict is what the identity may list in one namespace, by key, as of at.
type verdict struct {
	kinds map[string]bool
	at    time.Time
}

// candidate is a namespace to look at, and whether it may still gain
// permissions: one made recently, whose RoleBindings can come after it,
// or one whose age isn't known.
type candidate struct {
	name  string
	young bool
}

// find works out the scope for limited, the kinds the identity may not
// list in every namespace. With onlyNew, as when the hints changed between
// rounds, it checks only the namespaces it has no verdict on, and leaves
// the others for the next full round.
func (f *finder) find(ctx context.Context, limited []listed, onlyNew bool) *scope {
	s := newScope(limited)
	if len(limited) == 0 {
		return s
	}
	if f.verdicts == nil {
		f.verdicts = map[string]verdict{}
	}
	now := time.Now()
	candidates := f.candidates(ctx)
	// Those never checked go first, then young ones that may still gain
	// a RoleBinding, then those checked longest ago.
	rank := func(c candidate) (int, time.Time) {
		v, ok := f.verdicts[c.name]
		switch {
		case !ok:
			return 0, time.Time{}
		case onlyNew:
			return -1, v.at
		case c.young && len(v.kinds) == 0:
			return 1, v.at
		case now.Sub(v.at) >= verdictKept:
			return 2, v.at
		}
		return -1, v.at
	}
	var due []candidate
	for _, c := range candidates {
		if r, _ := rank(c); r >= 0 {
			due = append(due, c)
		}
	}
	slices.SortStableFunc(due, func(a, b candidate) int {
		ra, ta := rank(a)
		rb, tb := rank(b)
		if ra != rb {
			return ra - rb
		}
		return ta.Compare(tb)
	})
	for _, c := range due[:min(len(due), maxNamespaceChecks)] {
		kinds := f.check(ctx, c.name, limited)
		if ctx.Err() != nil {
			break
		}
		f.verdicts[c.name] = verdict{kinds: kinds, at: now}
	}
	there := map[string]bool{}
	for _, c := range candidates {
		there[c.name] = true
		s.add(c.name, f.verdicts[c.name].kinds)
	}
	for ns := range f.verdicts {
		if !there[ns] {
			delete(f.verdicts, ns)
		}
	}
	s.sort()
	return s
}

// candidates are the namespaces to look at, in order: the hints, and the
// namespaces the identity may list, by name. When it may list them, hints
// that name no namespace there are left out.
func (f *finder) candidates(ctx context.Context) []candidate {
	var hints []string
	if f.hints != nil {
		hints = f.hints()
	}
	made, err := f.namespaces(ctx)
	if err != nil && !apierrors.IsForbidden(err) && ctx.Err() == nil {
		f.logger.Debug().Err(err).Msg("Couldn't list namespaces to record changes in")
	}
	young := func(ns string) bool {
		at, ok := made[ns]
		return !ok || time.Since(at) < verdictKept
	}
	var out []candidate
	seen := map[string]bool{}
	for _, ns := range hints {
		if _, there := made[ns]; ns == "" || seen[ns] || (made != nil && !there) {
			continue
		}
		seen[ns] = true
		out = append(out, candidate{name: ns, young: young(ns)})
	}
	names := make([]string, 0, len(made))
	for ns := range made {
		if !seen[ns] {
			names = append(names, ns)
		}
	}
	slices.Sort(names)
	for _, ns := range names {
		out = append(out, candidate{name: ns, young: young(ns)})
	}
	return out
}

// namespaces are the cluster's namespaces and when each was made, or nil
// when the identity may not list them.
func (f *finder) namespaces(ctx context.Context) (map[string]time.Time, error) {
	out := map[string]time.Time{}
	opts := metav1.ListOptions{Limit: 500}
	for len(out) < maxListedNamespaces {
		lctx, cancel := context.WithTimeout(ctx, listTimeout)
		page, err := f.client.Resource(gvrNamespaces).List(lctx, opts)
		cancel()
		if err != nil {
			return nil, fmt.Errorf("list namespaces: %w", err)
		}
		for _, ns := range page.Items {
			out[ns.GetName()] = ns.GetCreationTimestamp().Time
		}
		if opts.Continue = page.GetContinue(); opts.Continue == "" {
			break
		}
	}
	return out, nil
}

// check works out which of limited the identity may list in namespace:
// from the rules the API server says it has there, and, where they may be
// incomplete (another authorizer than RBAC can allow more), by listing.
func (f *finder) check(ctx context.Context, namespace string, limited []listed) map[string]bool {
	rules, incomplete, err := f.rules(ctx, namespace)
	if err != nil && ctx.Err() == nil {
		f.logger.Debug().Err(err).Str("namespace", namespace).Msg("Couldn't review the rules here; listing each kind to find out")
	}
	// Nil when it may list none of them, as in most namespaces of a large
	// cluster.
	var allowed map[string]bool
	allow := func(key string) {
		if allowed == nil {
			allowed = map[string]bool{}
		}
		allowed[key] = true
	}
	probed := map[schema.GroupVersionResource]bool{}
	for _, l := range limited {
		if err == nil && allows(rules, l.gvr, l.verbs) {
			allow(l.key)
			continue
		}
		if err == nil && !incomplete {
			continue
		}
		ok, done := probed[l.gvr]
		if !done {
			pctx, cancel := context.WithTimeout(ctx, probeTimeout)
			_, perr := f.client.Resource(l.gvr).Namespace(namespace).List(pctx, metav1.ListOptions{Limit: 1})
			cancel()
			ok = perr == nil
			probed[l.gvr] = ok
		}
		if ok {
			allow(l.key)
		}
	}
	return allowed
}

// rules are what the identity may do in namespace, as a
// SelfSubjectRulesReview says, and whether that may be incomplete.
func (f *finder) rules(ctx context.Context, namespace string) ([]authorizationv1.ResourceRule, bool, error) {
	rctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	status, err := rbac.ReviewRules(rctx, f.client, namespace)
	if err != nil {
		return nil, false, err
	}
	return status.ResourceRules, status.Incomplete || status.EvaluationError != "", nil
}

// allows reports whether rules grant every one of verbs on all of gvr's
// objects (rules naming objects don't grant a list).
func allows(rules []authorizationv1.ResourceRule, gvr schema.GroupVersionResource, verbs []string) bool {
	for _, verb := range verbs {
		if !slices.ContainsFunc(rules, func(r authorizationv1.ResourceRule) bool {
			return len(r.ResourceNames) == 0 && matches(r.Verbs, verb) && matches(r.APIGroups, gvr.Group) && matches(r.Resources, gvr.Resource)
		}) {
			return false
		}
	}
	return true
}

func matches(list []string, v string) bool {
	return slices.Contains(list, v) || slices.Contains(list, "*")
}
