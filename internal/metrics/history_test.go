// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"math"
	"runtime"
	"strconv"
	"testing"
	"time"
)

// base is a whole hour, so minute and five-minute buckets start on it.
var base = time.Date(2026, 10, 6, 12, 0, 0, 0, time.UTC)

func at(minutes, seconds int) time.Time {
	return base.Add(time.Duration(minutes)*time.Minute + time.Duration(seconds)*time.Second)
}

func near(t *testing.T, what string, got, want float64) {
	t.Helper()
	if math.IsNaN(want) {
		if !math.IsNaN(got) {
			t.Errorf("%s = %v, want no data", what, got)
		}
		return
	}
	if math.IsNaN(got) || math.Abs(got-want) > math.Abs(want)*0.001+1e-9 {
		t.Errorf("%s = %v, want %v", what, got, want)
	}
}

func container(pod, name string, t time.Time, cores, bytes float64) ContainerSample {
	return ContainerSample{ContainerRef: ContainerRef{"shop", pod, name}, At: t, CPUCores: cores, MemoryBytes: bytes}
}

func TestEncodeKeepsRelativePrecision(t *testing.T) {
	t.Parallel()
	for _, v := range []float64{0.2, 1, 48, 250, 3999, 96000} { // millicores
		got := decode(encode(v, cpuLog2Range), cpuLog2Range)
		if math.Abs(got-v) > 0.0002*(1+v) {
			t.Errorf("cpu %v decodes to %v", v, got)
		}
	}
	for _, v := range []float64{1 << 10, 64 << 20, 1536 << 20, 512 << 30} { // bytes
		got := decode(encode(v, memLog2Range), memLog2Range)
		if math.Abs(got-v)/v > 0.0004 {
			t.Errorf("memory %v decodes to %v", v, got)
		}
	}
	if encode(0, cpuLog2Range) != 0 || encode(math.NaN(), cpuLog2Range) != 0 || encode(-3, cpuLog2Range) != 0 {
		t.Error("zero, NaN and negative values should encode as 0")
	}
	if encode(math.Inf(1), memLog2Range) != noValue-1 {
		t.Error("values past the range should saturate below noValue")
	}
	if !math.IsNaN(decode(noValue, cpuLog2Range)) {
		t.Error("noValue should decode to NaN")
	}
}

func TestHistoryDownsamplesToMinutes(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	// Two 30 s samples a minute: CPU is their mean and memory their peak.
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(0, 5), 0.010, 100<<20)})
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(0, 35), 0.030, 120<<20)})
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(1, 5), 0.050, 90<<20)})
	// Nothing in minute 2, then minute 3.
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(3, 5), 0.070, 80<<20)})

	w := HistoryWindow{Start: at(0, 0), Step: time.Minute, Points: 5}
	got := h.Containers("c", "shop", "web-1", w)["app"]
	for i, want := range []float64{0.020, 0.050, math.NaN(), 0.070, math.NaN()} {
		near(t, "cpu", got.CPU[i], want)
	}
	for i, want := range []float64{120 << 20, 90 << 20, math.NaN(), 80 << 20, math.NaN()} {
		near(t, "memory", got.Memory[i], want)
	}

	// Five-minute buckets: the mean of the minutes, the peak memory.
	w5 := HistoryWindow{Start: at(0, 0), Step: 5 * time.Minute, Points: 1}
	got = h.Containers("c", "shop", "web-1", w5)["app"]
	near(t, "5 min cpu", got.CPU[0], (0.020+0.050+0.070)/3)
	near(t, "5 min memory", got.Memory[0], 120<<20)

	// A late sample for a past minute changes nothing.
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(1, 50), 9, 9<<30)})
	near(t, "after a late sample", h.Containers("c", "shop", "web-1", w)["app"].CPU[1], 0.050)
}

func TestHistoryKeepsADay(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	minutes := historySlots + 90
	for m := range minutes {
		h.AddNodes("c", []NodeSample{{Node: "n1", At: at(m, 0), CPUCores: float64(m + 1), MemoryBytes: 1 << 30}})
	}
	s := h.clusters["c"].nodes["n1"]
	if len(s.cpu) != historySlots || cap(s.cpu) != historySlots {
		t.Fatalf("len %d cap %d, want both %d", len(s.cpu), cap(s.cpu), historySlots)
	}
	if want := base.Unix()/60 + 90; s.first != want {
		t.Fatalf("first minute = %d, want %d", s.first, want)
	}
	// The window reaches back before what is kept: those minutes are empty.
	w := HistoryWindow{Start: at(80, 0), Step: time.Minute, Points: 20}
	got, ok := h.Node("c", "n1", w)
	if !ok {
		t.Fatal("no data")
	}
	near(t, "dropped minute", got.CPU[9], math.NaN())
	near(t, "oldest kept minute", got.CPU[10], 91)
	near(t, "later minute", got.CPU[19], 100)
	// The newest minute is the last one.
	last := HistoryWindow{Start: at(minutes-1, 0), Step: time.Minute, Points: 1}
	got, _ = h.Node("c", "n1", last)
	near(t, "newest", got.CPU[0], float64(minutes))

	// After more than a day without samples, the series starts over.
	h.AddNodes("c", []NodeSample{{Node: "n1", At: at(minutes+historySlots+5, 0), CPUCores: 2, MemoryBytes: 1 << 30}})
	if len(s.cpu) != 1 || s.head != 0 {
		t.Fatalf("after a long gap len %d head %d, want 1 and 0", len(s.cpu), s.head)
	}
}

func TestHistoryEvictsSeriesThatStoppedFirst(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(3)
	h.AddContainers("c", []ContainerSample{
		container("old-1", "app", at(0, 0), 0.1, 1<<20),
		container("old-2", "app", at(1, 0), 0.1, 1<<20),
		container("live", "app", at(1, 0), 0.1, 1<<20),
	})
	// While every series reports, a new one is turned away.
	h.AddContainers("c", []ContainerSample{container("new-1", "app", at(1, 30), 0.1, 1<<20)})
	if _, kept := h.clusters["c"].pods["shop"]["new-1"]; h.Len() != 3 || kept {
		t.Fatalf("len %d, new-1 kept %v; want 3 and new-1 turned away", h.Len(), kept)
	}
	// Later, old-1 and old-2 have stopped; live goes on. The one that
	// stopped first makes room.
	h.AddContainers("c", []ContainerSample{container("live", "app", at(5, 0), 0.1, 1<<20)})
	h.AddContainers("c", []ContainerSample{container("new-2", "app", at(5, 0), 0.2, 1<<20)})
	pods := h.clusters["c"].pods["shop"]
	if _, ok := pods["old-1"]; ok {
		t.Error("old-1 should have been evicted")
	}
	for _, name := range []string{"old-2", "live", "new-2"} {
		if _, ok := pods[name]; !ok {
			t.Errorf("%s should be kept", name)
		}
	}
	if h.Len() != 3 {
		t.Fatalf("len = %d, want 3", h.Len())
	}
}

func TestHistoryEvictingAPodsOtherContainerKeepsTheNewOne(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(1)
	h.AddContainers("c", []ContainerSample{container("web-1", "old", at(0, 0), 0.1, 1<<20)})
	// The only series to evict is the same pod's other container.
	h.AddContainers("c", []ContainerSample{container("web-1", "new", at(10, 0), 0.2, 2<<20)})
	got := h.Containers("c", "shop", "web-1", HistoryWindow{Start: at(10, 0), Step: time.Minute, Points: 1})
	if len(got) != 1 || h.Len() != 1 {
		t.Fatalf("containers %v len %d, want only new", got, h.Len())
	}
	near(t, "new container", got["new"].CPU[0], 0.2)
}

func TestHistoryPrune(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	h.AddContainers("c", []ContainerSample{container("gone", "app", at(0, 0), 0.1, 1<<20)})
	h.AddNodes("c", []NodeSample{{Node: "n1", At: at(0, 0), CPUCores: 1, MemoryBytes: 1}})
	h.AddContainers("c", []ContainerSample{container("live", "app", at(historySlots, 0), 0.1, 1<<20)})
	h.Prune(at(historySlots+1, 0))
	if h.Len() != 1 {
		t.Fatalf("len = %d, want 1", h.Len())
	}
	if _, ok := h.clusters["c"].pods["shop"]["gone"]; ok {
		t.Error("a pod with nothing in the last day should be pruned")
	}
	if got := h.Since("c"); got.Before(at(1, 0)) {
		t.Errorf("since = %v, want no earlier than a day back", got)
	}
	h.Prune(at(3*historySlots, 0))
	if h.Len() != 0 || len(h.Clusters()) != 0 {
		t.Fatalf("len %d clusters %v, want nothing left", h.Len(), h.Clusters())
	}
}

func TestHistoryPodsTotalSumsMatchingPods(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	h.AddContainers("c", []ContainerSample{
		container("web-a", "app", at(0, 0), 0.1, 100<<20),
		container("web-a", "proxy", at(0, 0), 0.05, 20<<20),
		container("web-b", "app", at(0, 0), 0.2, 110<<20),
		container("db-0", "db", at(0, 0), 1, 1<<30),
	})
	// web-b is replaced by web-c a minute later.
	h.AddContainers("c", []ContainerSample{
		container("web-a", "app", at(1, 0), 0.1, 100<<20),
		container("web-a", "proxy", at(1, 0), 0.05, 20<<20),
		container("web-c", "app", at(1, 0), 0.3, 120<<20),
	})
	w := HistoryWindow{Start: at(0, 0), Step: time.Minute, Points: 3}
	total, pods := h.PodsTotal("c", "shop", func(p string) bool { return p != "db-0" }, w)
	if pods != 3 {
		t.Errorf("pods = %d, want 3", pods)
	}
	near(t, "minute 0 cpu", total.CPU[0], 0.35)
	near(t, "minute 1 cpu", total.CPU[1], 0.45)
	near(t, "minute 0 memory", total.Memory[0], 230<<20)
	near(t, "minute 2", total.CPU[2], math.NaN())
	if total.HasData() != true {
		t.Error("HasData should be true")
	}
	empty, n := h.PodsTotal("other", "shop", func(string) bool { return true }, w)
	if n != 0 || empty.HasData() {
		t.Error("a cluster without history has no data")
	}
}

func TestHistoryPercentiles(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	// 100 minutes using 1m to 100m CPU, and memory going up with it.
	for m := range 100 {
		h.AddContainers("c", []ContainerSample{container("web-1", "app", at(m, 0), float64(m+1)/1000, float64((m+1)<<20))})
	}
	got := h.Percentiles("c", nil, 0.95, at(0, 0))
	p, ok := got[ContainerRef{"shop", "web-1", "app"}]
	if !ok {
		t.Fatalf("no percentile in %v", got)
	}
	if p.Minutes != 100 {
		t.Errorf("minutes = %d, want 100", p.Minutes)
	}
	near(t, "p95 cpu", p.CPUCores, 0.095)
	near(t, "p95 memory", p.MemoryBytes, 95<<20)
	// Only the last 20 minutes.
	p = h.Percentiles("c", []string{"shop"}, 0.95, at(80, 0))[ContainerRef{"shop", "web-1", "app"}]
	if p.Minutes != 20 {
		t.Errorf("minutes = %d, want 20", p.Minutes)
	}
	near(t, "p95 of the last 20 min", p.CPUCores, 0.099)
	if len(h.Percentiles("c", []string{"other"}, 0.95, at(0, 0))) != 0 {
		t.Error("another namespace has no percentiles")
	}
}

func TestHistoryWindow(t *testing.T) {
	t.Parallel()
	w := NewHistoryWindow(at(59, 40), time.Hour, time.Minute)
	if w.Points != 60 || !w.Start.Equal(at(0, 0)) || w.Step != time.Minute {
		t.Fatalf("window = %+v", w)
	}
	w = NewHistoryWindow(at(59, 40), 24*time.Hour, 5*time.Minute)
	if w.Points != 288 || !w.Start.Equal(at(55, 0).Add(-287*5*time.Minute)) {
		t.Fatalf("24 h window = %+v", w)
	}
	if times := w.Times(); len(times) != 288 || !times[287].Equal(at(55, 0)) {
		t.Fatalf("last time = %v", times[len(times)-1])
	}
}

func TestHistoryMarshalRoundTrip(t *testing.T) {
	t.Parallel()
	h := NewHistoryStore(0)
	for m := range historySlots + 30 { // a full ring that has wrapped
		h.AddNodes("c", []NodeSample{{Node: "n1", At: at(m, 0), CPUCores: float64(m%7 + 1), MemoryBytes: float64(m+1) * (1 << 20)}})
	}
	h.AddContainers("c", []ContainerSample{container("web-1", "app", at(historySlots+29, 10), 0.25, 64<<20)})
	data, err := h.Marshal("c")
	if err != nil {
		t.Fatal(err)
	}

	now := at(historySlots+30, 0)
	restored := NewHistoryStore(0)
	if err := restored.Unmarshal("c", data, now); err != nil {
		t.Fatal(err)
	}
	if restored.Len() != 2 {
		t.Fatalf("len = %d, want 2", restored.Len())
	}
	w := HistoryWindow{Start: at(historySlots-10, 0), Step: time.Minute, Points: 40}
	want, _ := h.Node("c", "n1", w)
	got, _ := restored.Node("c", "n1", w)
	for i := range want.CPU {
		near(t, "cpu", got.CPU[i], want.CPU[i])
		near(t, "memory", got.Memory[i], want.Memory[i])
	}
	// The newest minute keeps averaging where it left off.
	restored.AddContainers("c", []ContainerSample{container("web-1", "app", at(historySlots+29, 40), 0.75, 32<<20)})
	last := HistoryWindow{Start: at(historySlots+29, 0), Step: time.Minute, Points: 1}
	near(t, "averaged after restore", restored.Containers("c", "shop", "web-1", last)["app"].CPU[0], 0.5)

	// Loading again adds nothing the store already has.
	if err := restored.Unmarshal("c", data, now); err != nil || restored.Len() != 2 {
		t.Fatalf("second load: err %v len %d", err, restored.Len())
	}
	// Saved history older than a day is left out.
	late := NewHistoryStore(0)
	if err := late.Unmarshal("c", data, now.Add(25*time.Hour)); err != nil || late.Len() != 0 {
		t.Fatalf("stale load: err %v len %d", err, late.Len())
	}
	if err := late.Unmarshal("c", []byte("not gzip"), now); err == nil {
		t.Error("garbage should not load")
	}
	empty, err := NewHistoryStore(0).Marshal("none")
	if err != nil {
		t.Fatal(err)
	}
	if err := late.Unmarshal("none", empty, now); err != nil || late.Len() != 0 {
		t.Fatalf("empty load: err %v len %d", err, late.Len())
	}
}

// TestHistoryMemoryPerSeries measures what a full day costs per series,
// the figure the package comment gives.
func TestHistoryMemoryPerSeries(t *testing.T) {
	if testing.Short() {
		t.Skip("fills 2,000 day-long series")
	}
	const n = 2000
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	h := NewHistoryStore(0)
	samples := make([]ContainerSample, n)
	for m := range historySlots {
		for i := range samples {
			samples[i] = ContainerSample{
				ContainerRef: ContainerRef{"namespace-" + string(rune('a'+i%20)), "deployment-7c9f8b6d5-" + strconv.Itoa(i), "app"},
				At:           at(m, 0), CPUCores: 0.05, MemoryBytes: 200 << 20,
			}
		}
		h.AddContainers("c", samples)
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	perSeries := float64(after.HeapAlloc-before.HeapAlloc) / n
	t.Logf("a day-long series takes %.0f bytes; %d series take %.1f MB", perSeries, DefaultMaxSeries, perSeries*DefaultMaxSeries/1e6)
	if perSeries > 7000 {
		t.Errorf("a series takes %.0f bytes, more than the 7,000 the docs allow", perSeries)
	}
	runtime.KeepAlive(h)
}

// Saving a cluster's history doesn't hold a second, uncompressed copy of
// it while compressing.
func TestHistoryMarshalHoldsNoSecondCopy(t *testing.T) {
	const n = 2000
	h := NewHistoryStore(0)
	c := h.cluster("c", time.Unix(60, 0))
	for i := range n {
		c.nodes["node-"+strconv.Itoa(i)] = &series{first: 1, cpu: make([]uint16, historySlots), mem: make([]uint16, historySlots), lastN: 1, updated: int64(historySlots) * 60}
		h.count++
	}
	raw := n * 4 * historySlots // two codes of two bytes a minute

	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	data, err := h.Marshal("c")
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	if alloc := after.TotalAlloc - before.TotalAlloc; alloc > uint64(raw/2) {
		t.Errorf("Marshal allocated %d bytes for %d bytes of history", alloc, raw)
	}
	restored := NewHistoryStore(0)
	if err := restored.Unmarshal("c", data, time.Unix(int64(historySlots)*60, 0)); err != nil || restored.Len() != n {
		t.Fatalf("restored: err %v, %d series, want %d", err, restored.Len(), n)
	}
}
