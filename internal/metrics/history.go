// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

// Usage history for clusters without Prometheus.
//
// The sampler reads metrics-server every 30 s and the store keeps a day of
// it, one point a minute: the mean CPU and the peak memory of the samples
// that fell in the minute. There is a series per container and per node.
//
// Memory. A point is two uint16, CPU and memory on a log scale (see encode),
// so a series that holds a full day is 1,440 × 4 B = 5,760 B. With its
// bookkeeping (the series struct, map entries and names) it measures about
// 6.5 KB (TestHistoryMemoryPerSeries), and a pod that lived an hour costs
// under 1 KB. The store holds at most maxSeries series across all
// clusters: 20,000 by default, which bounds it at about 130 MB. When it is full, the series that stopped reporting go
// first, oldest first; while every series is still reporting, new ones are
// not kept. Series with nothing in the last day are dropped.

import (
	"math"
	"slices"
	"sync"
	"time"
)

const (
	// HistoryRetention is how much usage history the store keeps.
	HistoryRetention = 24 * time.Hour
	// historySlots is the number of one-minute points in a full series.
	historySlots = int(HistoryRetention / time.Minute)
	// DefaultMaxSeries is how many series a store holds by default.
	DefaultMaxSeries = 20000
	// staleAfter is how long a series goes without a sample before it may
	// be evicted to make room for a new one.
	staleAfter = 2 * time.Minute

	// noValue marks a minute with no sample.
	noValue = math.MaxUint16
	// The log2 ranges of the two encodings: CPU in millicores up to 2^24
	// (16,777 cores) and memory in bytes up to 2^50 (1 PiB).
	cpuLog2Range = 24.0
	memLog2Range = 50.0
)

// encode maps v ≥ 0 to 0…65534 on a log scale, so every value keeps the
// same relative precision: about 0.013 % for CPU and 0.03 % for memory.
func encode(v, log2Range float64) uint16 {
	if !(v > 0) { // also NaN
		return 0
	}
	u := math.Round(math.Log2(1+v) * (noValue - 1) / log2Range)
	if u > noValue-1 {
		u = noValue - 1
	}
	return uint16(u)
}

// decode is the inverse of encode; noValue decodes to NaN.
func decode(u uint16, log2Range float64) float64 {
	if u == noValue {
		return math.NaN()
	}
	return math.Exp2(float64(u)*log2Range/(noValue-1)) - 1
}

// series is one container's or node's usage, a point a minute, oldest
// first. Once it holds a full day it is a ring: head is where the oldest
// point is, and adding a point overwrites it.
type series struct {
	first int64 // the minute (Unix time / 60) of the oldest point
	head  int
	cpu   []uint16 // millicores, encoded
	mem   []uint16 // bytes, encoded
	// The newest minute's mean CPU and peak memory so far, kept as they
	// are so averaging another sample in doesn't round twice.
	lastCPU float64
	lastMem float64
	lastN   uint32
	updated int64 // Unix time of the newest sample
}

func (s *series) lastMinute() int64 { return s.first + int64(len(s.cpu)) - 1 }

// slot is where the i-th oldest point is stored.
func (s *series) slot(i int) int {
	if len(s.cpu) < historySlots {
		return i
	}
	return (s.head + i) % historySlots
}

func (s *series) push(cpu, mem uint16) {
	if len(s.cpu) < historySlots {
		if len(s.cpu) == cap(s.cpu) {
			// Grow to at most a day, so a full series holds no spare room.
			n := min(historySlots, max(16, 2*cap(s.cpu)))
			s.cpu = append(make([]uint16, 0, n), s.cpu...)
			s.mem = append(make([]uint16, 0, n), s.mem...)
		}
		s.cpu = append(s.cpu, cpu)
		s.mem = append(s.mem, mem)
		return
	}
	s.cpu[s.head], s.mem[s.head] = cpu, mem
	s.head = (s.head + 1) % historySlots
	s.first++
}

// add records a sample taken at Unix time at: millicores and bytes.
func (s *series) add(at int64, cpuMillis, memBytes float64) {
	minute := at / 60
	if len(s.cpu) > 0 {
		last := s.lastMinute()
		switch {
		case minute == last:
			s.lastN++
			s.lastCPU += (cpuMillis - s.lastCPU) / float64(s.lastN)
			s.lastMem = max(s.lastMem, memBytes)
			j := s.slot(len(s.cpu) - 1)
			s.cpu[j], s.mem[j] = encode(s.lastCPU, cpuLog2Range), encode(s.lastMem, memLog2Range)
			s.updated = max(s.updated, at)
			return
		case minute < last:
			return // a late sample for a minute already past
		case minute-last > int64(historySlots):
			s.cpu, s.mem, s.head = s.cpu[:0], s.mem[:0], 0
			s.first = minute
		default:
			for gap := minute - last - 1; gap > 0; gap-- {
				s.push(noValue, noValue)
			}
		}
	} else {
		s.first = minute
	}
	s.push(encode(cpuMillis, cpuLog2Range), encode(memBytes, memLog2Range))
	s.lastCPU, s.lastMem, s.lastN = cpuMillis, memBytes, 1
	s.updated = max(s.updated, at)
}

// HistoryWindow is the time grid a query answers on: Points buckets of Step
// (a whole number of minutes), the first starting at Start.
type HistoryWindow struct {
	Start  time.Time
	Step   time.Duration
	Points int
}

// NewHistoryWindow returns the window of span ending with the bucket that
// holds end, in steps of step (rounded to whole minutes, at least one).
func NewHistoryWindow(end time.Time, span, step time.Duration) HistoryWindow {
	step = max(time.Minute, step.Round(time.Minute))
	points := max(1, int(span/step))
	last := end.Truncate(step)
	return HistoryWindow{Start: last.Add(-time.Duration(points-1) * step), Step: step, Points: points}
}

// Times returns the start of each bucket.
func (w HistoryWindow) Times() []time.Time {
	out := make([]time.Time, w.Points)
	for i := range out {
		out[i] = w.Start.Add(time.Duration(i) * w.Step)
	}
	return out
}

func (w HistoryWindow) minutes() (start, step int64) {
	return w.Start.Unix() / 60, max(1, int64(w.Step/time.Minute))
}

// UsageSeries is CPU in cores and memory in bytes on a window's grid, NaN
// where there is no data. CPU is the mean over each bucket and memory the
// peak.
type UsageSeries struct {
	CPU    []float64
	Memory []float64
}

func newUsageSeries(n int) UsageSeries {
	u := UsageSeries{CPU: make([]float64, n), Memory: make([]float64, n)}
	for i := range n {
		u.CPU[i], u.Memory[i] = math.NaN(), math.NaN()
	}
	return u
}

// HasData reports whether any bucket has a value.
func (u UsageSeries) HasData() bool {
	return slices.ContainsFunc(u.CPU, func(v float64) bool { return !math.IsNaN(v) })
}

// addTo adds s's window into the sums of a total: cpu and mem are summed
// per bucket and seen marks the buckets with data.
func (s *series) addTo(w HistoryWindow, cpu, mem []float64, seen []bool) bool {
	start, step := w.minutes()
	end := start + int64(w.Points)*step - 1
	lo, hi := max(start, s.first), min(end, s.lastMinute())
	if lo > hi {
		return false
	}
	// Per bucket: the mean of the minutes' CPU and the peak memory.
	b0 := int((lo - start) / step)
	nb := int((hi-start)/step) - b0 + 1
	sums := make([]float64, nb)
	counts := make([]int, nb)
	peaks := make([]float64, nb)
	for m := lo; m <= hi; m++ {
		j := s.slot(int(m - s.first))
		if s.cpu[j] == noValue {
			continue
		}
		b := int((m-start)/step) - b0
		sums[b] += decode(s.cpu[j], cpuLog2Range)
		counts[b]++
		peaks[b] = max(peaks[b], decode(s.mem[j], memLog2Range))
	}
	found := false
	for b := range nb {
		if counts[b] == 0 {
			continue
		}
		found = true
		cpu[b0+b] += sums[b] / float64(counts[b]) / 1000
		mem[b0+b] += peaks[b]
		seen[b0+b] = true
	}
	return found
}

// ContainerRef names a container of a pod.
type ContainerRef struct {
	Namespace, Pod, Container string
}

// ContainerSample is one reading of a container's usage.
type ContainerSample struct {
	ContainerRef
	At          time.Time
	CPUCores    float64
	MemoryBytes float64
}

// NodeSample is one reading of a node's usage.
type NodeSample struct {
	Node        string
	At          time.Time
	CPUCores    float64
	MemoryBytes float64
}

// UsagePercentile is a percentile of a container's CPU (cores) and memory
// (bytes) over the minutes it has data for.
type UsagePercentile struct {
	CPUCores    float64
	MemoryBytes float64
	Minutes     int
}

type clusterHistory struct {
	since time.Time
	pods  map[string]map[string]map[string]*series // namespace -> pod -> container
	nodes map[string]*series
}

// evictCandidate is a series that stopped reporting, with where it is.
type evictCandidate struct {
	cluster string
	node    string // set for a node's series
	ref     ContainerRef
	s       *series
}

// HistoryStore keeps CPU and memory usage per container and node, per
// cluster, a point a minute for a day. It is safe for concurrent use.
type HistoryStore struct {
	mu        sync.RWMutex
	clusters  map[string]*clusterHistory
	count     int
	maxSeries int
	evict     []evictCandidate
	evictScan int64
}

// NewHistoryStore returns an empty store that holds at most maxSeries
// series (DefaultMaxSeries when maxSeries ≤ 0).
func NewHistoryStore(maxSeries int) *HistoryStore {
	if maxSeries <= 0 {
		maxSeries = DefaultMaxSeries
	}
	return &HistoryStore{clusters: map[string]*clusterHistory{}, maxSeries: maxSeries}
}

func (h *HistoryStore) cluster(name string, at time.Time) *clusterHistory {
	c := h.clusters[name]
	if c == nil {
		c = &clusterHistory{since: at, pods: map[string]map[string]map[string]*series{}, nodes: map[string]*series{}}
		h.clusters[name] = c
	}
	if at.Before(c.since) {
		c.since = at
	}
	return c
}

// AddContainers records container samples for cluster.
func (h *HistoryStore) AddContainers(cluster string, samples []ContainerSample) {
	if len(samples) == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.cluster(cluster, samples[0].At)
	for _, smp := range samples {
		s := c.pods[smp.Namespace][smp.Pod][smp.Container]
		if s == nil {
			// Making room may remove this pod's other series, and with
			// them its map, so the maps are looked up after it.
			if !h.makeRoom(smp.At.Unix()) {
				continue
			}
			s = &series{}
			c.containers(smp.Namespace, smp.Pod)[smp.Container] = s
			h.count++
		}
		s.add(smp.At.Unix(), smp.CPUCores*1000, smp.MemoryBytes)
	}
}

// containers returns the map of a pod's series, making it if need be.
func (c *clusterHistory) containers(namespace, pod string) map[string]*series {
	pods := c.pods[namespace]
	if pods == nil {
		pods = map[string]map[string]*series{}
		c.pods[namespace] = pods
	}
	containers := pods[pod]
	if containers == nil {
		containers = map[string]*series{}
		pods[pod] = containers
	}
	return containers
}

// AddNodes records node samples for cluster.
func (h *HistoryStore) AddNodes(cluster string, samples []NodeSample) {
	if len(samples) == 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.cluster(cluster, samples[0].At)
	for _, smp := range samples {
		s := c.nodes[smp.Node]
		if s == nil {
			if !h.makeRoom(smp.At.Unix()) {
				continue
			}
			s = &series{}
			c.nodes[smp.Node] = s
			h.count++
		}
		s.add(smp.At.Unix(), smp.CPUCores*1000, smp.MemoryBytes)
	}
}

// makeRoom reports whether a new series may be added at Unix time now,
// evicting the series that stopped reporting longest ago if the store is
// full. Must be called with the write lock held.
func (h *HistoryStore) makeRoom(now int64) bool {
	if h.count < h.maxSeries {
		return true
	}
	stale := now - int64(staleAfter/time.Second)
	for {
		if len(h.evict) == 0 {
			// Look again at most every half minute, so a store full of
			// live series doesn't scan for every sample it turns away.
			if now-h.evictScan < 30 {
				return false
			}
			h.scanStale(now, stale)
			if len(h.evict) == 0 {
				return false
			}
		}
		c := h.evict[0]
		h.evict = h.evict[1:]
		if c.s.updated <= stale && h.remove(c) {
			return true
		}
	}
}

// scanStale lists the series not updated since stale, oldest first.
func (h *HistoryStore) scanStale(now, stale int64) {
	h.evictScan = now
	h.evict = h.evict[:0]
	for name, c := range h.clusters {
		for node, s := range c.nodes {
			if s.updated <= stale {
				h.evict = append(h.evict, evictCandidate{cluster: name, node: node, s: s})
			}
		}
		for ns, pods := range c.pods {
			for pod, containers := range pods {
				for container, s := range containers {
					if s.updated <= stale {
						h.evict = append(h.evict, evictCandidate{cluster: name, ref: ContainerRef{ns, pod, container}, s: s})
					}
				}
			}
		}
	}
	slices.SortFunc(h.evict, func(a, b evictCandidate) int { return int(a.s.updated - b.s.updated) })
}

// remove deletes the candidate's series if it is still there.
func (h *HistoryStore) remove(e evictCandidate) bool {
	c := h.clusters[e.cluster]
	if c == nil {
		return false
	}
	if e.node != "" {
		if c.nodes[e.node] != e.s {
			return false
		}
		delete(c.nodes, e.node)
	} else {
		containers := c.pods[e.ref.Namespace][e.ref.Pod]
		if containers[e.ref.Container] != e.s {
			return false
		}
		delete(containers, e.ref.Container)
		if len(containers) == 0 {
			delete(c.pods[e.ref.Namespace], e.ref.Pod)
			if len(c.pods[e.ref.Namespace]) == 0 {
				delete(c.pods, e.ref.Namespace)
			}
		}
	}
	h.count--
	return true
}

// Prune drops the series with nothing in the day before now.
func (h *HistoryStore) Prune(now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	oldest := now.Add(-HistoryRetention)
	cut := oldest.Unix() / 60
	for name, c := range h.clusters {
		for node, s := range c.nodes {
			if s.lastMinute() < cut {
				delete(c.nodes, node)
				h.count--
			}
		}
		for ns, pods := range c.pods {
			for pod, containers := range pods {
				for container, s := range containers {
					if s.lastMinute() < cut {
						delete(containers, container)
						h.count--
					}
				}
				if len(containers) == 0 {
					delete(pods, pod)
				}
			}
			if len(pods) == 0 {
				delete(c.pods, ns)
			}
		}
		if len(c.nodes) == 0 && len(c.pods) == 0 {
			delete(h.clusters, name)
		} else if c.since.Before(oldest) {
			c.since = oldest
		}
	}
	h.evict = h.evict[:0]
}

// Since is the time of cluster's oldest sample, or zero without any.
func (h *HistoryStore) Since(cluster string) time.Time {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if c := h.clusters[cluster]; c != nil {
		return c.since
	}
	return time.Time{}
}

// Len is the number of series held.
func (h *HistoryStore) Len() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.count
}

// Containers returns a pod's usage per container on w.
func (h *HistoryStore) Containers(cluster, namespace, pod string, w HistoryWindow) map[string]UsageSeries {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := map[string]UsageSeries{}
	c := h.clusters[cluster]
	if c == nil {
		return out
	}
	for name, s := range c.pods[namespace][pod] {
		u := newUsageSeries(w.Points)
		cpu, mem, seen := make([]float64, w.Points), make([]float64, w.Points), make([]bool, w.Points)
		if s.addTo(w, cpu, mem, seen) {
			for i := range seen {
				if seen[i] {
					u.CPU[i], u.Memory[i] = cpu[i], mem[i]
				}
			}
		}
		out[name] = u
	}
	return out
}

// PodsTotal returns the summed usage of the pods in namespace whose names
// match, and how many of them have data on w.
func (h *HistoryStore) PodsTotal(cluster, namespace string, match func(pod string) bool, w HistoryWindow) (UsageSeries, int) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	u := newUsageSeries(w.Points)
	c := h.clusters[cluster]
	if c == nil {
		return u, 0
	}
	cpu, mem, seen := make([]float64, w.Points), make([]float64, w.Points), make([]bool, w.Points)
	pods := 0
	for pod, containers := range c.pods[namespace] {
		if !match(pod) {
			continue
		}
		counted := false
		for _, s := range containers {
			if s.addTo(w, cpu, mem, seen) {
				counted = true
			}
		}
		if counted {
			pods++
		}
	}
	for i := range seen {
		if seen[i] {
			u.CPU[i], u.Memory[i] = cpu[i], mem[i]
		}
	}
	return u, pods
}

// Node returns a node's usage on w, and whether there is any.
func (h *HistoryStore) Node(cluster, node string, w HistoryWindow) (UsageSeries, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	u := newUsageSeries(w.Points)
	c := h.clusters[cluster]
	if c == nil || c.nodes[node] == nil {
		return u, false
	}
	cpu, mem, seen := make([]float64, w.Points), make([]float64, w.Points), make([]bool, w.Points)
	if !c.nodes[node].addTo(w, cpu, mem, seen) {
		return u, false
	}
	for i := range seen {
		if seen[i] {
			u.CPU[i], u.Memory[i] = cpu[i], mem[i]
		}
	}
	return u, true
}

// Percentiles returns the q-th quantile (0 < q ≤ 1) of each container's
// per-minute CPU and memory since from, for the containers in namespaces
// (every namespace when namespaces is empty).
func (h *HistoryStore) Percentiles(cluster string, namespaces []string, q float64, from time.Time) map[ContainerRef]UsagePercentile {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := map[ContainerRef]UsagePercentile{}
	c := h.clusters[cluster]
	if c == nil {
		return out
	}
	if len(namespaces) == 0 {
		for ns := range c.pods {
			namespaces = append(namespaces, ns)
		}
	}
	fromMin := from.Unix() / 60
	var cpus, mems []uint16
	for _, ns := range namespaces {
		for pod, containers := range c.pods[ns] {
			for name, s := range containers {
				cpus, mems = cpus[:0], mems[:0]
				for i := range s.cpu {
					if s.first+int64(i) < fromMin {
						continue
					}
					j := s.slot(i)
					if s.cpu[j] != noValue {
						cpus = append(cpus, s.cpu[j])
						mems = append(mems, s.mem[j])
					}
				}
				if len(cpus) == 0 {
					continue
				}
				// The encoding keeps order, so the quantile of the codes is
				// the code of the quantile.
				out[ContainerRef{ns, pod, name}] = UsagePercentile{
					// To a tenth of a millicore, below which the encoding's
					// rounding would show.
					CPUCores:    math.Round(decode(quantile(cpus, q), cpuLog2Range)*10) / 10000,
					MemoryBytes: decode(quantile(mems, q), memLog2Range),
					Minutes:     len(cpus),
				}
			}
		}
	}
	return out
}

// quantile returns the nearest-rank q-th quantile of v, sorting it.
func quantile(v []uint16, q float64) uint16 {
	slices.Sort(v)
	rank := int(math.Ceil(q*float64(len(v)))) - 1
	return v[min(len(v)-1, max(0, rank))]
}
