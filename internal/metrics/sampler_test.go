// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/rs/zerolog"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// fakeReader serves usage like metrics-server would, with errors to order.
type fakeReader struct {
	mu        sync.Mutex
	nodeErr   error
	allErr    error           // for the cluster-wide pod read
	nsAllowed map[string]bool // namespaces readable one by one
	reads     []string
}

func (f *fakeReader) NodeSamples(context.Context) ([]NodeSample, error) {
	if f.nodeErr != nil {
		return nil, f.nodeErr
	}
	return []NodeSample{{Node: "n1", At: time.Now(), CPUCores: 1, MemoryBytes: 1 << 30}}, nil
}

func (f *fakeReader) ContainerSamples(_ context.Context, namespace string) ([]ContainerSample, error) {
	f.mu.Lock()
	f.reads = append(f.reads, namespace)
	f.mu.Unlock()
	if namespace == "" {
		if f.allErr != nil {
			return nil, f.allErr
		}
		return []ContainerSample{
			{ContainerRef: ContainerRef{"shop", "web-1", "app"}, At: time.Now(), CPUCores: 0.1, MemoryBytes: 1 << 20},
			{ContainerRef: ContainerRef{"bank", "api-1", "app"}, At: time.Now(), CPUCores: 0.2, MemoryBytes: 2 << 20},
		}, nil
	}
	if !f.nsAllowed[namespace] {
		return nil, forbidden("pods")
	}
	return []ContainerSample{{ContainerRef: ContainerRef{namespace, "only-1", "app"}, At: time.Now(), CPUCores: 0.3, MemoryBytes: 3 << 20}}, nil
}

func forbidden(resource string) error {
	return apierrors.NewForbidden(schema.GroupResource{Group: "metrics.k8s.io", Resource: resource}, "", errors.New("no"))
}

func newTestSampler(reader UsageReader, skip func(string) bool) *Sampler {
	return NewSampler(context.Background(), NewHistoryStore(0), func(string) (UsageReader, error) { return reader, nil }, nil, skip, nil, zerolog.Nop())
}

func TestSamplerRecordsNodesAndPods(t *testing.T) {
	t.Parallel()
	s := newTestSampler(&fakeReader{}, nil)
	r := &sampling{wanted: map[string]time.Time{}}
	s.clusters["c"] = r
	s.sampleOnce(context.Background(), "c", r, &fakeReader{})
	if got := s.Store().Len(); got != 3 {
		t.Fatalf("series = %d, want 3 (a node and two containers)", got)
	}
	if st := s.Status("c"); st.State != SamplerOK || !st.Pods || st.LastSample.IsZero() {
		t.Fatalf("status = %+v", st)
	}
}

func TestSamplerReadsWantedNamespacesWhenForbiddenClusterWide(t *testing.T) {
	t.Parallel()
	reader := &fakeReader{allErr: forbidden("pods"), nsAllowed: map[string]bool{"team-a": true}}
	s := newTestSampler(reader, nil)
	r := &sampling{wanted: map[string]time.Time{"team-a": time.Now(), "team-b": time.Now()}}
	s.clusters["c"] = r
	s.sampleOnce(context.Background(), "c", r, reader)
	if got := s.Store().Containers("c", "team-a", "only-1", NewHistoryWindow(time.Now(), time.Minute, time.Minute)); len(got) != 1 {
		t.Fatalf("team-a containers = %v, want one", got)
	}
	if len(reader.reads) != 3 || reader.reads[0] != "" {
		t.Fatalf("reads = %q, want the cluster, then team-a and team-b", reader.reads)
	}
	if st := s.Status("c"); st.State != SamplerOK {
		t.Fatalf("state = %q, want ok", st.State)
	}
}

// A namespace asked for is read at once, not at the next round, and is
// pending until it has been.
func TestSamplerReadsANamespaceAskedForAtOnce(t *testing.T) {
	t.Parallel()
	reader := &fakeReader{nodeErr: forbidden("nodes"), allErr: forbidden("pods"), nsAllowed: map[string]bool{"team-a": true}}
	s := NewSampler(t.Context(), NewHistoryStore(0), func(string) (UsageReader, error) { return reader, nil }, nil, nil, nil, zerolog.Nop())
	s.Use("c")
	deadline := time.Now().Add(5 * time.Second)
	for s.Status("c").State != SamplerForbidden && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if s.Pending("c", "team-a") {
		t.Fatal("team-a isn't asked for yet")
	}
	s.Want("c", "team-a")
	for s.Status("c").State != SamplerOK && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if st := s.Status("c"); st.State != SamplerOK || s.Pending("c", "team-a") {
		t.Fatalf("status = %+v, pending = %v: want team-a read within the round's interval", st, s.Pending("c", "team-a"))
	}
}

func TestSamplerSkipsPodsPrometheusHas(t *testing.T) {
	t.Parallel()
	reader := &fakeReader{}
	s := newTestSampler(reader, func(cluster string) bool { return cluster == "c" })
	r := &sampling{wanted: map[string]time.Time{}}
	s.clusters["c"] = r
	s.sampleOnce(context.Background(), "c", r, reader)
	if len(reader.reads) != 0 || s.Store().Len() != 1 {
		t.Fatalf("reads %q, series %d: want nodes only", reader.reads, s.Store().Len())
	}
	if s.Status("c").Pods {
		t.Error("status should say pods aren't sampled")
	}
}

func TestSamplerStates(t *testing.T) {
	t.Parallel()
	notFound := apierrors.NewNotFound(schema.GroupResource{Group: "metrics.k8s.io", Resource: "nodes"}, "")
	unavailable := apierrors.NewServiceUnavailable("the server is currently unable to handle the request")
	tests := map[string]struct {
		node, pods error
		want       string
	}{
		"no metrics-server":  {notFound, notFound, SamplerNotInstalled},
		"forbidden":          {forbidden("nodes"), forbidden("pods"), SamplerForbidden},
		"down":               {unavailable, unavailable, SamplerUnavailable},
		"nodes only allowed": {nil, forbidden("pods"), SamplerOK},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			reader := &fakeReader{nodeErr: tt.node, allErr: tt.pods}
			s := newTestSampler(reader, nil)
			r := &sampling{wanted: map[string]time.Time{}}
			s.clusters["c"] = r
			s.sampleOnce(context.Background(), "c", r, reader)
			if got := s.Status("c").State; got != tt.want {
				t.Fatalf("state = %q, want %q", got, tt.want)
			}
		})
	}
}

// memPersister keeps saved history in memory.
type memPersister struct {
	mu   sync.Mutex
	data map[string][]byte
}

func (m *memPersister) SaveUsageHistory(cluster string, data []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.data[cluster] = data
	return nil
}

func (m *memPersister) LoadUsageHistory(cluster string) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data[cluster], nil
}

func TestSamplerUseLoadsSavedHistoryAndSaves(t *testing.T) {
	t.Parallel()
	old := NewHistoryStore(0)
	old.AddNodes("c", []NodeSample{{Node: "saved", At: time.Now().Add(-time.Hour), CPUCores: 2, MemoryBytes: 1 << 30}})
	data, err := old.Marshal("c")
	if err != nil {
		t.Fatal(err)
	}
	persist := &memPersister{data: map[string][]byte{"c": data}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := NewSampler(ctx, NewHistoryStore(0), func(string) (UsageReader, error) { return &fakeReader{}, nil }, persist, nil, nil, zerolog.Nop())
	s.Use("c")
	deadline := time.Now().Add(5 * time.Second)
	for s.Store().Len() < 4 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := s.Store().Len(); got != 4 {
		t.Fatalf("series = %d, want the saved node and three sampled", got)
	}
	s.Save()
	again := NewHistoryStore(0)
	if err := again.Unmarshal("c", persist.data["c"], time.Now()); err != nil || again.Len() != 4 {
		t.Fatalf("saved: err %v len %d", err, again.Len())
	}
}

func TestSamplerStopsIdleClustersButKeepsTheDefault(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := NewSampler(ctx, NewHistoryStore(0), func(string) (UsageReader, error) { return &fakeReader{}, nil }, nil, nil, func() string { return "default" }, zerolog.Nop())
	s.Use("default")
	s.Use("other")
	s.Want("other", "shop")
	s.stopIdle(time.Now().Add(samplerIdle + time.Minute))
	if s.Status("default").State == "" {
		t.Error("the default cluster should still be sampled")
	}
	if s.Status("other").State != "" {
		t.Error("an idle cluster should stop")
	}
}

// A list across the clusters one tab shows (the current one and ten
// picked) uses each in turn; none of them stops being sampled.
func TestSamplerKeepsTheClustersOneTabsListsShow(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := NewSampler(ctx, NewHistoryStore(0), func(string) (UsageReader, error) { return &fakeReader{}, nil }, nil, nil, nil, zerolog.Nop())
	for range 3 {
		for i := range 11 {
			s.Use(fmt.Sprintf("c%d", i))
		}
	}
	for i := range 11 {
		if s.Status(fmt.Sprintf("c%d", i)).State == "" {
			t.Errorf("c%d stopped being sampled", i)
		}
	}
}

func TestSamplerWantForgetsTheOldestNamespace(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := NewSampler(ctx, NewHistoryStore(0), func(string) (UsageReader, error) { return &fakeReader{}, nil }, nil, nil, nil, zerolog.Nop())
	for i := range maxWanted + 1 {
		s.Want("c", "ns-"+string(rune('a'+i%26))+string(rune('a'+i/26)))
	}
	if got := len(s.wantedNamespaces(s.clusters["c"])); got != maxWanted {
		t.Fatalf("wanted = %d, want %d", got, maxWanted)
	}
}

// A context removed from the kubeconfig went on being sampled for a day,
// each round asking for its clients and so reading the kubeconfig. Stop
// ends its sampling at once, the default cluster's too, which is no longer
// the default once it is removed.
func TestSamplerStopsARemovedCluster(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s := NewSampler(ctx, NewHistoryStore(0), func(string) (UsageReader, error) { return &fakeReader{}, nil }, nil, nil, func() string { return "default" }, zerolog.Nop())
	s.Use("rv")
	s.Use("default")
	s.Stop("rv")
	s.Stop("default")
	if st := s.Status("rv").State; st != "" {
		t.Errorf("rv is sampled (%q) after it was stopped", st)
	}
	if st := s.Status("default").State; st != "" {
		t.Errorf("the default cluster is sampled (%q) after it was stopped", st)
	}
	s.Stop("never-used") // nothing to stop
}
