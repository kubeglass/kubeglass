// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"helm.sh/helm/v4/pkg/release/common"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	metadatafake "k8s.io/client-go/metadata/fake"
	k8stesting "k8s.io/client-go/testing"
)

// namespaceSet is the namespaces a test's identity has RoleBindings in.
type namespaceSet struct {
	mu  sync.Mutex
	set map[string]bool
}

func allowIn(namespaces ...string) *namespaceSet {
	s := &namespaceSet{set: map[string]bool{}}
	for _, ns := range namespaces {
		s.add(ns)
	}
	return s
}

func (s *namespaceSet) add(ns string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.set[ns] = true
}

func (s *namespaceSet) has(ns string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.set[ns]
}

// scopedClient is a cluster whose identity, like a kubeconfig made for one
// team, may do anything in the namespaces allowed holds and nothing across
// the cluster: RoleBindings there, and no ClusterRoleBinding. Its
// SelfSubjectRulesReviews say so. With namespaces it may list namespaces.
// reviews counts the reviews.
func scopedClient(allowed *namespaceSet, namespaces bool, reviews *atomic.Int32, objs ...runtime.Object) *dynamicfake.FakeDynamicClient {
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds(), objs...)
	refuse := func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetResource().Resource == "namespaces" && namespaces || a.GetNamespace() != "" && allowed.has(a.GetNamespace()) {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("bound in some namespaces only"))
	}
	client.PrependReactor("list", "*", refuse)
	client.PrependReactor("create", "selfsubjectrulesreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if reviews != nil {
			reviews.Add(1)
		}
		review := a.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured).DeepCopy()
		ns, _, _ := unstructured.NestedString(review.Object, "spec", "namespace")
		rules := []any{map[string]any{"verbs": []any{"create"}, "apiGroups": []any{"authorization.k8s.io"}, "resources": []any{"selfsubjectrulesreviews"}}}
		if allowed.has(ns) {
			rules = append(rules, map[string]any{"verbs": []any{"*"}, "apiGroups": []any{"*"}, "resources": []any{"*"}})
		}
		if err := unstructured.SetNestedSlice(review.Object, rules, "status", "resourceRules"); err != nil {
			return true, nil, err
		}
		return true, review, nil
	})
	return client
}

func namespaceObject(name string, made time.Time) *unstructured.Unstructured {
	return obj(map[string]any{"apiVersion": "v1", "kind": "Namespace", "metadata": map[string]any{"name": name, "creationTimestamp": made.Format(time.RFC3339)}})
}

// inNamespace is u moved to namespace.
func inNamespace(u *unstructured.Unstructured, namespace string) *unstructured.Unstructured {
	u.SetNamespace(namespace)
	return u
}

// rolledOut is a Deployment called name in namespace, made two days ago,
// with the ReplicaSets of its two revisions: the second rolled out an hour
// ago, setting image to app:2.
func rolledOut(name, namespace string) []runtime.Object {
	now := time.Now()
	return []runtime.Object{
		inNamespace(workloadObject("Deployment", name, "app:2", now.Add(-48*time.Hour), entry("kubectl-set", now.Add(-time.Hour), true)), namespace),
		inNamespace(replicaSet(name, name+"1", "app:1", now.Add(-48*time.Hour), now.Add(-time.Hour), "", "1"), namespace),
		inNamespace(replicaSet(name, name+"2", "app:2", now.Add(-time.Hour), time.Time{}, "", "2"), namespace),
	}
}

// setImage changes the image of name in namespace, as kubectl edit does.
func setImage(t *testing.T, client *dynamicfake.FakeDynamicClient, namespace, name, image string) {
	t.Helper()
	u, err := client.Resource(gvrDeployments).Namespace(namespace).Get(context.Background(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if err := unstructured.SetNestedSlice(u.Object, []any{map[string]any{"name": "app", "image": image}}, "spec", "template", "spec", "containers"); err != nil {
		t.Fatal(err)
	}
	at := metav1.NewTime(time.Now())
	u.SetManagedFields(append(u.GetManagedFields(), metav1.ManagedFieldsEntry{Manager: "kubectl-edit", Operation: metav1.ManagedFieldsOperationUpdate, Time: &at}))
	u.SetResourceVersion(u.GetResourceVersion() + "1")
	if _, err := client.Resource(gvrDeployments).Namespace(namespace).Update(context.Background(), u, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
}

// running runs rec until the test ends, and waits for it to stop then, so
// that no recorder reads the tunables another test sets.
func running(t *testing.T, rec *Recorder) context.Context {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		rec.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return ctx
}

// eventually waits for ok, and fails with what says otherwise.
func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting: %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func recordedIn(l *Log, resource string) []string {
	for _, p := range l.PartlyRecorded() {
		if p.Resource == resource {
			return p.Namespaces
		}
	}
	return nil
}

func readIn(l *Log, resource string) []string {
	for _, p := range l.History().PartlyRead {
		if p.Resource == resource {
			return p.Namespaces
		}
	}
	return nil
}

// changeTo is the change to name the recorder saw (from != "") or the
// cluster's records told (from = "").
func changeTo(l *Log, name string, seen bool) (Change, bool) {
	list, _ := l.Query(Filter{Automatic: true}, 100)
	for _, c := range list {
		if c.Name == name && (c.Source == "") == seen {
			return c, true
		}
	}
	return Change{}, false
}

// An identity limited to one namespace, whose kubeconfig context names it,
// gets the changes there recorded, and its rollouts from before read, and
// none of another namespace's.
func TestRecorderRecordsTheNamespacesItMayListOneAtATime(t *testing.T) {
	objs := append(rolledOut("api", "shop"), rolledOut("billing", "other")...)
	client := scopedClient(allowIn("shop"), false, nil, objs...)
	log := NewLog(100)
	running(t, NewRecorder(client, log, zerolog.Nop()).WithHistory(24*time.Hour, nil).WithNamespaces(func() []string { return []string{"shop"} }, nil))

	h := historyRead(t, log)
	if len(h.Unread) != 0 || !slices.Equal(readIn(log, "replicasets"), []string{"shop"}) || !slices.Equal(readIn(log, "deployments"), []string{"shop"}) {
		t.Fatalf("history: %+v", h)
	}
	if got := log.Unrecorded(); got == nil || len(got) != 0 {
		t.Fatalf("unrecorded %v, want every kind recorded in shop", got)
	}
	for _, k := range watched {
		if got := recordedIn(log, k.gvr.Resource); !slices.Equal(got, []string{"shop"}) {
			t.Errorf("%s recorded in %v", k.gvr.Resource, got)
		}
	}
	if c, ok := changeTo(log, "api", false); !ok || c.Revision != 2 || c.Namespace != "shop" || len(c.Fields) != 1 || c.Fields[0].New != "app:2" {
		t.Fatalf("the rollout from before: %+v", c)
	}
	if c, ok := changeTo(log, "billing", false); ok {
		t.Fatalf("read another namespace's records: %+v", c)
	}

	setImage(t, client, "other", "billing", "bill:3")
	setImage(t, client, "shop", "api", "app:3")
	eventually(t, "the change in shop", func() bool { _, ok := changeTo(log, "api", true); return ok })
	if c, _ := changeTo(log, "api", true); c.Manager != "kubectl-edit" || c.Fields[0].New != "app:3" {
		t.Errorf("recorded %+v", c)
	}
	if c, ok := changeTo(log, "billing", true); ok {
		t.Fatalf("recorded a change in another namespace: %+v", c)
	}
}

// The set is bounded: the hints come first, then the namespaces listed,
// and those past the bound that could be recorded are said to be left out.
// Working it out again costs no new reviews.
func TestTheNamespacesRecordedAreBounded(t *testing.T) {
	defer func(n int) { maxNamespaces = n }(maxNamespaces)
	maxNamespaces = 2
	long := time.Now().Add(-30 * 24 * time.Hour)
	var reviews atomic.Int32
	// e is old and its identity may list nothing there; f is new, and its
	// RoleBinding can still come.
	client := scopedClient(allowIn("a", "b", "c", "d"), true, &reviews,
		namespaceObject("a", long), namespaceObject("b", long), namespaceObject("c", long), namespaceObject("d", long),
		namespaceObject("e", long), namespaceObject("f", time.Now()))
	f := &finder{client: client, hints: func() []string { return []string{"d", "gone", "d"} }, logger: zerolog.Nop()}
	limited := listedKinds(true, true)

	s := f.find(context.Background(), limited, false)
	if !slices.Equal(s.set, []string{"d", "a"}) {
		t.Fatalf("set %v", s.set)
	}
	none, partly := s.partly(resources(watched))
	if len(none) != 0 || len(partly) != len(watched) {
		t.Fatalf("none %v, partly %+v", none, partly)
	}
	if p := partly[0]; p.Resource != "deployments" || !slices.Equal(p.Namespaces, []string{"a", "d"}) || !slices.Equal(p.LeftOut, []string{"b", "c"}) || p.LeftOutCount != 2 {
		t.Fatalf("deployments: %+v", p)
	}
	if !slices.Equal(s.places(HelmResource), []string{"a", "d"}) {
		t.Errorf("Helm's records are read in %v", s.places(HelmResource))
	}
	if n := reviews.Load(); n != 6 {
		t.Errorf("%d reviews, want one for each namespace there", n)
	}

	reviews.Store(0)
	s = f.find(context.Background(), limited, false)
	if n := reviews.Load(); n != 1 || !slices.Equal(s.set, []string{"d", "a"}) {
		t.Errorf("again: %d reviews (want f's), set %v", n, s.set)
	}
}

// Each time the set is worked out, a bounded number of namespaces is
// checked, those never checked first, so in a cluster with many the
// others are reached on later rounds, and the set stays in order.
func TestNamespacesPastTheChecksAreCheckedLater(t *testing.T) {
	defer func(n int) { maxNamespaceChecks = n }(maxNamespaceChecks)
	maxNamespaceChecks = 2
	long := time.Now().Add(-30 * 24 * time.Hour)
	var reviews atomic.Int32
	client := scopedClient(allowIn("b", "e"), true, &reviews,
		namespaceObject("a", long), namespaceObject("b", long), namespaceObject("c", long), namespaceObject("d", long), namespaceObject("e", long))
	f := &finder{client: client, logger: zerolog.Nop()}
	limited := listedKinds(false, false)

	for round, want := range [][]string{{"b"}, {"b"}, {"b", "e"}, {"b", "e"}} {
		reviews.Store(0)
		s := f.find(context.Background(), limited, false)
		if !slices.Equal(s.set, want) {
			t.Errorf("round %d: set %v, want %v", round, s.set, want)
		}
		if n, most := reviews.Load(), int32(maxNamespaceChecks); n > most || (round < 2 && n != most) {
			t.Errorf("round %d: %d reviews", round, n)
		}
	}

	// A verdict past verdictKept is checked again, the oldest first.
	defer func(d time.Duration) { verdictKept = d }(verdictKept)
	verdictKept = 0
	reviews.Store(0)
	f.find(context.Background(), limited, false)
	if n := reviews.Load(); n != 2 {
		t.Errorf("%d reviews of out-of-date verdicts", n)
	}
}

// A namespace made while the recorder runs is recorded once the identity
// may list it, and its records are read.
func TestRecorderRecordsANamespaceMadeLater(t *testing.T) {
	// Put back once the recorder has stopped (cleanups run last first).
	t.Cleanup(func(d time.Duration) func() { return func() { rescopeEvery = d } }(rescopeEvery))
	rescopeEvery = 50 * time.Millisecond
	allowed := allowIn("shop")
	client := scopedClient(allowed, true, nil, append(rolledOut("api", "shop"), namespaceObject("shop", time.Now().Add(-48*time.Hour)))...)
	log := NewLog(100)
	ctx := running(t, NewRecorder(client, log, zerolog.Nop()).WithHistory(24*time.Hour, nil))
	historyRead(t, log)
	eventually(t, "shop recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"shop"}) })

	// The namespace is made first, and its RoleBinding a moment later.
	if _, err := client.Resource(gvrNamespaces).Create(ctx, namespaceObject("late", time.Now()), metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	for _, o := range rolledOut("web", "late") {
		u := o.(*unstructured.Unstructured)
		gvr := gvrDeployments
		if u.GetKind() == "ReplicaSet" {
			gvr = gvrReplicaSets
		}
		if _, err := client.Resource(gvr).Namespace("late").Create(ctx, u, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(3 * rescopeEvery)
	allowed.add("late")

	eventually(t, "late recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"late", "shop"}) })
	eventually(t, "late's records read", func() bool { return slices.Equal(readIn(log, "replicasets"), []string{"late", "shop"}) })
	if c, ok := changeTo(log, "web", false); !ok || c.Revision != 2 || c.Namespace != "late" {
		t.Fatalf("late's rollout from before: %+v", c)
	}
	setImage(t, client, "late", "web", "app:3")
	eventually(t, "the change in late", func() bool { _, ok := changeTo(log, "web", true); return ok })
}

// hintsFor are hints a test can change while a recorder reads them.
type hintsFor struct {
	mu   sync.Mutex
	list []string
}

func (h *hintsFor) get() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.list)
}

func (h *hintsFor) set(list ...string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.list = list
}

// When the hints change, the namespaces they add are recorded soon rather
// than at the next round, and their records read; the namespaces checked
// before aren't checked again then. An identity that may not list
// namespaces has only the hints.
func TestRecorderRecordsTheNamespacesHintsAddSoon(t *testing.T) {
	t.Cleanup(func(d time.Duration) func() { return func() { rescopeGap = d } }(rescopeGap))
	rescopeGap = 10 * time.Millisecond
	var reviews atomic.Int32
	client := scopedClient(allowIn("shop", "pay"), false, &reviews, append(rolledOut("api", "shop"), rolledOut("web", "pay")...)...)
	hints := &hintsFor{list: []string{"shop", "nothing-here"}}
	changed := make(chan struct{}, 1)
	log := NewLog(100)
	running(t, NewRecorder(client, log, zerolog.Nop()).WithHistory(24*time.Hour, nil).WithNamespaces(hints.get, changed))
	historyRead(t, log)
	eventually(t, "shop recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"shop"}) })

	reviews.Store(0)
	hints.set("pay", "shop", "nothing-here")
	changed <- struct{}{}
	eventually(t, "pay recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"pay", "shop"}) })
	eventually(t, "pay's records read", func() bool { return slices.Equal(readIn(log, "replicasets"), []string{"pay", "shop"}) })
	if c, ok := changeTo(log, "web", false); !ok || c.Namespace != "pay" || c.Revision != 2 {
		t.Fatalf("pay's rollout from before: %+v", c)
	}
	if n := reviews.Load(); n != 1 {
		t.Errorf("%d reviews, want one, of pay", n)
	}
	setImage(t, client, "pay", "web", "app:3")
	eventually(t, "the change in pay", func() bool { _, ok := changeTo(log, "web", true); return ok })

	// A namespace the hints no longer name stops being recorded.
	hints.set("pay")
	changed <- struct{}{}
	eventually(t, "shop dropped", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"pay"}) })
}

// Hints that change right after the set was worked out wait for
// rescopeGap, so a burst of changes costs one round.
func TestHintsChangedWaitForTheGap(t *testing.T) {
	t.Cleanup(func(d time.Duration) func() { return func() { rescopeGap = d } }(rescopeGap))
	rescopeGap = time.Hour
	client := scopedClient(allowIn("shop", "pay"), false, nil)
	hints := &hintsFor{list: []string{"shop"}}
	changed := make(chan struct{}, 1)
	log := NewLog(100)
	running(t, NewRecorder(client, log, zerolog.Nop()).WithNamespaces(hints.get, changed))
	eventually(t, "shop recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"shop"}) })
	hints.set("shop", "pay")
	changed <- struct{}{}
	time.Sleep(200 * time.Millisecond)
	if got := recordedIn(log, "deployments"); !slices.Equal(got, []string{"shop"}) {
		t.Errorf("recorded in %v before the gap", got)
	}
}

// Where the rules may be incomplete (an authorizer besides RBAC), each kind
// they don't grant is listed to find out.
func TestIncompleteRulesAreCheckedByListing(t *testing.T) {
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds())
	client.PrependReactor("create", "selfsubjectrulesreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*unstructured.Unstructured).DeepCopy()
		_ = unstructured.SetNestedField(review.Object, true, "status", "incomplete")
		_ = unstructured.SetNestedSlice(review.Object, []any{
			// A rule naming objects doesn't let anyone list.
			map[string]any{"verbs": []any{"list", "watch"}, "apiGroups": []any{"apps"}, "resources": []any{"deployments"}, "resourceNames": []any{"api"}},
			map[string]any{"verbs": []any{"list", "watch"}, "apiGroups": []any{""}, "resources": []any{"services"}},
		}, "status", "resourceRules")
		return true, review, nil
	})
	var listed []string
	client.PrependReactor("list", "*", func(a k8stesting.Action) (bool, runtime.Object, error) {
		listed = append(listed, a.GetResource().Resource)
		if a.GetResource().Resource == "configmaps" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("no"))
	})
	f := &finder{client: client, logger: zerolog.Nop()}
	got := f.check(context.Background(), "shop", listedKinds(false, false))
	if !got["services"] || !got["configmaps"] || got["deployments"] || len(got) != 2 {
		t.Errorf("allowed %v", got)
	}
	if slices.Contains(listed, "services") || !slices.Contains(listed, "deployments") {
		t.Errorf("listed %v: services are granted by the rules, deployments not", listed)
	}
}

func TestMissingIn(t *testing.T) {
	partly := []Partly{{Resource: "deployments", Namespaces: []string{"shop"}}, {Resource: "secrets", Namespaces: []string{"shop", "pay"}}}
	if got := MissingIn([]string{"configmaps"}, partly, ""); !slices.Equal(got, []string{"configmaps"}) {
		t.Errorf("for the cluster: %v", got)
	}
	if got := MissingIn([]string{"configmaps"}, partly, "shop"); !slices.Equal(got, []string{"configmaps"}) {
		t.Errorf("in shop: %v", got)
	}
	if got := MissingIn(nil, partly, "pay"); !slices.Equal(got, []string{"deployments"}) {
		t.Errorf("in pay: %v", got)
	}
	h := HistoryState{State: HistoryDone, PartlyRead: partly}
	if got := h.In("web").Unread; !slices.Equal(got, []string{"deployments", "secrets"}) {
		t.Errorf("history in web: %v", got)
	}
}

// Helm's records are found and read one namespace at a time where the
// identity may list Secrets there and not across the cluster.
func TestHistoryReadsHelmRecordsInTheNamespacesItMayListSecretsIn(t *testing.T) {
	start := time.Now().Add(-time.Hour)
	other := helmRelease("billing", 1, "1.0.0", start, common.StatusDeployed, nil)
	other.Namespace = "other"
	helm, _ := helmRecordsIn(t, fake.NewClientset(), helmRelease("web", 1, "6.5.0", start, common.StatusDeployed, nil), other)
	helm.Metadata.(*metadatafake.FakeMetadataClient).PrependReactor("list", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetNamespace() == "shop" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(gvrSecrets.GroupResource(), "", errors.New("bound in shop only"))
	})
	limited := listedKinds(true, true)
	sc := newScope(limited)
	all := map[string]bool{}
	for _, l := range limited {
		all[l.key] = true
	}
	sc.add("shop", all)
	h := &history{client: scopedClient(allowIn("shop"), false, nil), helm: helm, scope: sc, since: time.Now().Add(-24 * time.Hour), logger: zerolog.Nop()}
	got := h.read(context.Background())
	if len(got) != 1 || got[0].Name != "web" || got[0].Namespace != "shop" || got[0].Kind != HelmKind {
		t.Fatalf("got %+v", got)
	}
	if len(h.unread) != 0 || !slices.ContainsFunc(h.partly, func(p Partly) bool {
		return p.Resource == HelmResource && slices.Equal(p.Namespaces, []string{"shop"})
	}) {
		t.Fatalf("unread %v, partly %+v", h.unread, h.partly)
	}

	// Where Secrets may be listed across the cluster, a read of one
	// namespace the recorder has just begun to record leaves Helm's
	// records out: the read of the whole cluster had them.
	everywhere, _ := helmRecordsIn(t, fake.NewClientset(), helmRelease("web", 1, "6.5.0", start, common.StatusDeployed, nil))
	sc = newScope(listedKinds(true, false))
	sc.add("shop", map[string]bool{"replicasets": true})
	h = &history{client: scopedClient(allowIn("shop"), false, nil), helm: everywhere, scope: sc, only: "shop", since: time.Now().Add(-24 * time.Hour), logger: zerolog.Nop()}
	if got := h.read(context.Background()); len(got) != 0 {
		t.Errorf("read again: %+v", got)
	}
	if n := len(everywhere.Metadata.(*metadatafake.FakeMetadataClient).Actions()); n != 0 {
		t.Errorf("listed Helm's records %d times", n)
	}
}
