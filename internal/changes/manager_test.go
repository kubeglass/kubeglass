// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package changes

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/dynamic"
	dynamicfake "k8s.io/client-go/dynamic/fake"
)

type memPersister struct {
	mu      sync.Mutex
	saved   map[string][]Change
	batches int
	started time.Time
	keep    time.Duration
	dropped Dropped
}

func (p *memPersister) Save(cluster string, c Change) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.saved[cluster] = append(p.saved[cluster], c)
}

func (p *memPersister) SaveAll(cluster string, list []Change) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.saved[cluster] = append(p.saved[cluster], list...)
	p.batches++
}

func (p *memPersister) Load(cluster string, _, _ int) ([]Change, Dropped) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]Change(nil), p.saved[cluster]...), p.dropped
}
func (p *memPersister) Started(string, time.Time) time.Time { return p.started }
func (p *memPersister) Retention() time.Duration            { return p.keep }

func fakeClient(string) (dynamic.Interface, error) {
	return dynamicfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKinds()), nil
}

func TestManagerKeepsOneLogPerClusterAndSavesWhatItRecords(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := &memPersister{saved: map[string][]Change{"prod": {{ID: 7, Name: "before-restart"}}}, started: time.Now().Add(-90 * 24 * time.Hour), keep: 30 * 24 * time.Hour}
	m := NewManager(ctx, fakeClient, p, zerolog.Nop())

	log := m.Use("prod")
	if log != m.Use("prod") {
		t.Fatal("a second use started another recorder")
	}
	if got, _ := log.Query(Filter{}, 10); len(got) != 1 || got[0].Name != "before-restart" {
		t.Fatalf("saved changes weren't loaded: %+v", got)
	}
	if c := log.Add(Change{Name: "new"}); c.ID != 8 {
		t.Fatalf("IDs go on from the saved ones: %d", c.ID)
	}
	if saved, _ := p.Load("prod", 10, 2); len(saved) != 2 {
		t.Fatal("the new change wasn't saved")
	}
	// Recorded for 90 days, but the store keeps 30.
	if since := m.Since("prod"); time.Since(since) > 31*24*time.Hour {
		t.Fatalf("since %v is before what the store keeps", since)
	}
}

func TestManagerStopsTheLeastRecentlyUsedWhenFull(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m := NewManager(ctx, fakeClient, nil, zerolog.Nop())
	for i := range maxRecorders {
		m.Use(fmt.Sprintf("c%d", i))
		time.Sleep(time.Millisecond)
	}
	m.Use("c0") // used again, so c1 is now the least recent
	m.Use("extra")
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.clusters["c1"]; ok || len(m.clusters) != maxRecorders {
		t.Fatalf("clusters: %d, c1 kept: %v", len(m.clusters), ok)
	}
	if _, ok := m.clusters["c0"]; !ok {
		t.Fatal("c0 was used recently and should stay")
	}
}

// A list across the clusters one tab shows (the current one and ten
// picked) uses each in turn; none of them is stopped and started again.
func TestManagerKeepsTheClustersOneTabsListsShow(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	m := NewManager(ctx, fakeClient, nil, zerolog.Nop())
	logs := map[string]*Log{}
	for round := range 3 {
		for i := range 11 {
			name := fmt.Sprintf("c%d", i)
			log := m.Use(name)
			if round == 0 {
				logs[name] = log
			} else if log != logs[name] {
				t.Fatalf("round %d: %s's recorder was stopped and started again", round, name)
			}
		}
	}
}

// slowPersister loads one cluster's changes only when released.
type slowPersister struct {
	*memPersister
	slow    string
	loading chan struct{}
	release chan struct{}
}

func (p *slowPersister) Load(cluster string, people, automatic int) ([]Change, Dropped) {
	if cluster == p.slow {
		close(p.loading)
		<-p.release
	}
	return p.memPersister.Load(cluster, people, automatic)
}

// Loading one cluster's saved changes doesn't hold up requests for others.
func TestManagerUseDoesNotWaitForAnotherClusterToLoad(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := &slowPersister{
		memPersister: &memPersister{saved: map[string][]Change{}, started: time.Now(), keep: time.Hour},
		slow:         "slow", loading: make(chan struct{}), release: make(chan struct{}),
	}
	m := NewManager(ctx, fakeClient, p, zerolog.Nop())
	m.Use("running")

	slowDone := make(chan *Log)
	go func() { slowDone <- m.Use("slow") }()
	<-p.loading

	done := make(chan struct{})
	go func() {
		m.Use("running")
		m.Use("fast")
		m.Log("running")
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		close(p.release)
		t.Fatal("other clusters' requests waited for one cluster's saved changes to load")
	}
	close(p.release)
	if log := <-slowDone; log == nil || log != m.Use("slow") {
		t.Fatal("the slow cluster's log should be kept once loaded")
	}
}

// Who made a change is asked a moment after it is seen, and again when
// it is listed; either way it is saved.
func TestManagerAttributesChanges(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	p := &memPersister{saved: map[string][]Change{}}
	m := NewManager(ctx, fakeClient, p, zerolog.Nop())
	m.attributeAfter = 10 * time.Millisecond
	var mu sync.Mutex
	authors := map[string]string{"web": "alice"}
	m.SetAttributor(func(cluster string, list []Change) []string {
		mu.Lock()
		defer mu.Unlock()
		users := make([]string, len(list))
		for i, c := range list {
			if cluster == "prod" {
				users[i] = authors[c.Name]
			}
		}
		return users
	})

	log := m.Use("prod")
	log.Add(Change{Name: "web", Manager: "kubeglass"})
	late := log.Add(Change{Name: "upgrade", Manager: "helm"})
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, _ := log.Query(Filter{Name: "web"}, 1)
		if len(got) == 1 && got[0].User == "alice" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("web not attributed: %+v", got)
		}
		time.Sleep(10 * time.Millisecond)
	}

	// The audit entry for a long request comes later; listing asks again.
	mu.Lock()
	authors["upgrade"] = "bob"
	mu.Unlock()
	list := []Change{late}
	m.Attribute("prod", list)
	if list[0].User != "bob" {
		t.Errorf("listed change user = %q", list[0].User)
	}
	if got, _ := log.Query(Filter{Name: "upgrade"}, 1); got[0].User != "bob" {
		t.Errorf("log kept %+v", got)
	}
	// A set user isn't replaced.
	if log.SetUser(late.ID, "carol") {
		t.Error("SetUser replaced a user")
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	saved := p.saved["prod"]
	if last := saved[len(saved)-1]; last.Name != "upgrade" || last.User != "bob" {
		t.Errorf("last save = %+v, want the attributed upgrade", last)
	}
}

// A bulk delete is attributed in one batch, not one change at a time:
// each batch reads the whole audit log.
func TestManagerAttributesABulkChangeInOneBatch(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// The test's clock: the changes come in while it stands still, and
	// the timers wait until the test fires them.
	var clockMu sync.Mutex
	at := time.Date(2026, 10, 7, 12, 0, 0, 0, time.UTC)
	var timers []func()
	m := NewManager(ctx, fakeClient, nil, zerolog.Nop())
	m.now = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return at
	}
	m.afterFunc = func(_ time.Duration, f func()) {
		clockMu.Lock()
		defer clockMu.Unlock()
		timers = append(timers, f)
	}
	var mu sync.Mutex
	calls, asked := 0, 0
	m.SetAttributor(func(_ string, list []Change) []string {
		mu.Lock()
		defer mu.Unlock()
		calls++
		asked += len(list)
		users := make([]string, len(list))
		for i := range users {
			users[i] = "alice"
		}
		return users
	})

	log := m.Use("prod")
	for i := range 200 {
		log.Add(Change{Action: "deleted", Kind: "ConfigMap", Name: fmt.Sprintf("cm-%d", i)})
	}
	clockMu.Lock()
	at = at.Add(m.attributeAfter)
	fire := timers
	timers = nil
	clockMu.Unlock()
	if len(fire) != 1 {
		t.Fatalf("%d timers set for one bulk change, want 1", len(fire))
	}
	fire[0]()

	mu.Lock()
	defer mu.Unlock()
	if calls != 1 || asked != 200 {
		t.Errorf("asked %d times about %d changes, want the 200 changes at once", calls, asked)
	}
	clockMu.Lock()
	defer clockMu.Unlock()
	if len(timers) != 0 {
		t.Errorf("a timer is set with nothing left to attribute")
	}
	if got, _ := log.Query(Filter{}, 500); len(got) != 200 || got[0].User != "alice" || got[199].User != "alice" {
		t.Errorf("changes not attributed: %d, first %+v", len(got), got[0])
	}
}

// Each manager goes by its own attribution clock: a test that sets its
// manager's clock shares nothing with a manager whose timer is still to
// fire, as the test before it can leave one. go test -race found
// TestManagerAttributesABulkChangeInOneBatch setting a package-wide clock
// while such a timer read it.
func TestManagerAttributionGoesByItsOwnClock(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// A manager on the real clock, whose timer fires while the test
	// runs, without the test waiting for it.
	onTime := NewManager(ctx, fakeClient, nil, zerolog.Nop())
	onTime.attributeAfter = time.Millisecond
	onTime.SetAttributor(func(_ string, list []Change) []string {
		users := make([]string, len(list))
		for i := range users {
			users[i] = "alice"
		}
		return users
	})
	onTimeLog := onTime.Use("prod")
	onTimeLog.Add(Change{Name: "web"})
	time.Sleep(20 * time.Millisecond)

	// Another manager, on a clock that stands still.
	var clockMu sync.Mutex
	var timers []func()
	still := NewManager(ctx, fakeClient, nil, zerolog.Nop())
	still.now = func() time.Time { return time.Date(2026, 10, 7, 12, 0, 0, 0, time.UTC) }
	still.afterFunc = func(_ time.Duration, f func()) {
		clockMu.Lock()
		defer clockMu.Unlock()
		timers = append(timers, f)
	}
	still.SetAttributor(func(_ string, list []Change) []string { return make([]string, len(list)) })
	still.Use("prod").Add(Change{Name: "api"})
	clockMu.Lock()
	if len(timers) != 1 {
		t.Errorf("the still manager set %d timers, want 1", len(timers))
	}
	clockMu.Unlock()

	// The first manager's timer went by the real clock.
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, _ := onTimeLog.Query(Filter{Name: "web"}, 1)
		if len(got) == 1 && got[0].User == "alice" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("web not attributed on the real clock: %+v", got)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// NamespacesChanged has a cluster's recorder record the namespaces the
// hints add soon, and starts none for a cluster nobody uses.
func TestManagerTellsTheRecorderTheNamespacesChanged(t *testing.T) {
	t.Cleanup(func(d time.Duration) func() { return func() { rescopeGap = d } }(rescopeGap))
	rescopeGap = 10 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	client := scopedClient(allowIn("shop", "pay"), false, nil)
	m := NewManager(ctx, func(string) (dynamic.Interface, error) { return client, nil }, nil, zerolog.Nop())
	hints := &hintsFor{list: []string{"shop"}}
	m.SetNamespaceHints(func(cluster string) []string {
		if cluster != "prod" {
			t.Errorf("hints asked for %q", cluster)
		}
		return hints.get()
	})
	log := m.Use("prod")
	eventually(t, "shop recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"shop"}) })

	hints.set("shop", "pay")
	m.NamespacesChanged("prod")
	eventually(t, "pay recorded", func() bool { return slices.Equal(recordedIn(log, "deployments"), []string{"pay", "shop"}) })

	m.NamespacesChanged("unused")
	if m.Log("unused") != nil {
		t.Error("NamespacesChanged started a recorder")
	}
}

// A recorder kept the client of its cluster's kubeconfig entry as it was
// when it started: after minikube came back on another port, it listed the
// old address for good and recorded nothing. Restart makes a new client and
// keeps the log; Stop ends a cluster that left the kubeconfig.
func TestManagerRestartsARecorderOnANewClient(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var mu sync.Mutex
	made := map[string]int{}
	newClient := func(cluster string) (dynamic.Interface, error) {
		mu.Lock()
		made[cluster]++
		mu.Unlock()
		return fakeClient(cluster)
	}
	clients := func(cluster string) int {
		mu.Lock()
		defer mu.Unlock()
		return made[cluster]
	}
	m := NewManager(ctx, newClient, nil, zerolog.Nop())
	log := m.Use("prod")
	log.Add(Change{Name: "before"})
	waitUntil(t, func() bool { return clients("prod") == 1 })

	m.Restart("prod")
	waitUntil(t, func() bool { return clients("prod") == 2 })
	if m.Use("prod") != log {
		t.Fatal("Restart started another log")
	}
	if got, _ := log.Query(Filter{}, 10); len(got) != 1 || got[0].Name != "before" {
		t.Errorf("the log after Restart has %+v, want the change from before", got)
	}
	m.Restart("staging") // not recorded: nothing to do
	if clients("staging") != 0 {
		t.Error("Restart started a recorder for a cluster nobody used")
	}

	m.Stop("prod")
	m.mu.Lock()
	_, kept := m.clusters["prod"]
	m.mu.Unlock()
	if kept {
		t.Error("Stop kept the cluster's recorder")
	}
}

func waitUntil(t *testing.T, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
