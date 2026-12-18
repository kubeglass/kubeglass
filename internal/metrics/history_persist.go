// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package metrics

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"time"
)

// A cluster's history is saved as gzip of: the magic "KGUH1", the node
// series (a count, then name and series each), then the container series
// (a count, then namespace, pod, container and series each). A series is
// its first minute, its points oldest first (CPU codes, then memory
// codes), the newest minute's unencoded CPU and memory and sample count,
// and when it was last updated. Integers are varints, strings
// length-prefixed and floats their IEEE 754 bits.

const historyMagic = "KGUH1"

var errBadHistory = errors.New("not a saved usage history")

// Clusters lists the clusters the store has history for.
func (h *HistoryStore) Clusters() []string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	out := make([]string, 0, len(h.clusters))
	for name := range h.clusters {
		out = append(out, name)
	}
	slices.Sort(out)
	return out
}

// Marshal encodes cluster's history for saving. Series are compressed one
// at a time, so what it holds besides the result is a list of them rather
// than a second copy of the history, and the store is locked only while a
// series is read.
func (h *HistoryStore) Marshal(cluster string) ([]byte, error) {
	type entry struct {
		names []string // the node, or namespace, pod and container
		s     *series
	}
	var nodes, containers []entry
	h.mu.RLock()
	if c := h.clusters[cluster]; c != nil {
		nodes = make([]entry, 0, len(c.nodes))
		for name, s := range c.nodes {
			nodes = append(nodes, entry{[]string{name}, s})
		}
		for ns, pods := range c.pods {
			for pod, list := range pods {
				for name, s := range list {
					containers = append(containers, entry{[]string{ns, pod, name}, s})
				}
			}
		}
	}
	h.mu.RUnlock()

	var out bytes.Buffer
	zw, err := gzip.NewWriterLevel(&out, gzip.BestSpeed)
	if err != nil {
		return nil, err
	}
	buf := []byte(historyMagic)
	for _, group := range [][]entry{nodes, containers} {
		buf = binary.AppendUvarint(buf, uint64(len(group)))
		for _, e := range group {
			for _, name := range e.names {
				buf = appendString(buf, name)
			}
			// A series that left the store meanwhile is still whole.
			h.mu.RLock()
			buf = e.s.appendTo(buf)
			h.mu.RUnlock()
			if _, err := zw.Write(buf); err != nil {
				return nil, err
			}
			buf = buf[:0]
		}
	}
	if _, err := zw.Write(buf); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// Unmarshal adds saved history for cluster to the store, leaving out what
// is older than a day before now and the series the store already has.
func (h *HistoryStore) Unmarshal(cluster string, data []byte, now time.Time) error {
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("%w: %w", errBadHistory, err)
	}
	r := bufio.NewReader(io.LimitReader(zr, 512<<20))
	magic := make([]byte, len(historyMagic))
	if _, err := io.ReadFull(r, magic); err != nil || string(magic) != historyMagic {
		return errBadHistory
	}
	type nodeSeries struct {
		name string
		s    *series
	}
	type podSeries struct {
		ref ContainerRef
		s   *series
	}
	var nodes []nodeSeries
	var pods []podSeries
	n, err := binary.ReadUvarint(r)
	if err != nil {
		return fmt.Errorf("%w: %w", errBadHistory, err)
	}
	for range n {
		name, err := readString(r)
		if err != nil {
			return err
		}
		s, err := readSeries(r)
		if err != nil {
			return err
		}
		nodes = append(nodes, nodeSeries{name, s})
	}
	if n, err = binary.ReadUvarint(r); err != nil {
		return fmt.Errorf("%w: %w", errBadHistory, err)
	}
	for range n {
		var ref ContainerRef
		for _, f := range []*string{&ref.Namespace, &ref.Pod, &ref.Container} {
			if *f, err = readString(r); err != nil {
				return err
			}
		}
		s, err := readSeries(r)
		if err != nil {
			return err
		}
		pods = append(pods, podSeries{ref, s})
	}

	cut := now.Add(-HistoryRetention).Unix() / 60
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.clusters[cluster]
	clusterOf := func(s *series) *clusterHistory {
		since := time.Unix(max(s.first, cut)*60, 0)
		if c == nil {
			c = h.cluster(cluster, since)
		} else if since.Before(c.since) {
			c.since = since
		}
		return c
	}
	for _, ns := range nodes {
		if ns.s.lastMinute() < cut || (c != nil && c.nodes[ns.name] != nil) || !h.makeRoom(now.Unix()) {
			continue
		}
		clusterOf(ns.s).nodes[ns.name] = ns.s
		h.count++
	}
	for _, ps := range pods {
		if ps.s.lastMinute() < cut || (c != nil && c.pods[ps.ref.Namespace][ps.ref.Pod][ps.ref.Container] != nil) || !h.makeRoom(now.Unix()) {
			continue
		}
		clusterOf(ps.s).containers(ps.ref.Namespace, ps.ref.Pod)[ps.ref.Container] = ps.s
		h.count++
	}
	return nil
}

func appendString(b []byte, s string) []byte {
	b = binary.AppendUvarint(b, uint64(len(s)))
	return append(b, s...)
}

func readString(r *bufio.Reader) (string, error) {
	n, err := binary.ReadUvarint(r)
	if err != nil || n > 1024 {
		return "", errBadHistory
	}
	b := make([]byte, n)
	if _, err := io.ReadFull(r, b); err != nil {
		return "", errBadHistory
	}
	return string(b), nil
}

// appendTo encodes s with its points oldest first.
func (s *series) appendTo(b []byte) []byte {
	b = binary.AppendVarint(b, s.first)
	b = binary.AppendUvarint(b, uint64(len(s.cpu)))
	for _, codes := range [][]uint16{s.cpu, s.mem} {
		for i := range codes {
			b = binary.LittleEndian.AppendUint16(b, codes[s.slot(i)])
		}
	}
	b = binary.LittleEndian.AppendUint64(b, math.Float64bits(s.lastCPU))
	b = binary.LittleEndian.AppendUint64(b, math.Float64bits(s.lastMem))
	b = binary.AppendUvarint(b, uint64(s.lastN))
	return binary.AppendVarint(b, s.updated)
}

func readSeries(r *bufio.Reader) (*series, error) {
	var s series
	var err error
	if s.first, err = binary.ReadVarint(r); err != nil {
		return nil, errBadHistory
	}
	n, err := binary.ReadUvarint(r)
	if err != nil || n == 0 || n > uint64(historySlots) {
		return nil, errBadHistory
	}
	buf := make([]byte, 4*n)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, errBadHistory
	}
	s.cpu, s.mem = make([]uint16, n), make([]uint16, n)
	for i := range n {
		s.cpu[i] = binary.LittleEndian.Uint16(buf[2*i:])
		s.mem[i] = binary.LittleEndian.Uint16(buf[2*(n+i):])
	}
	var f [16]byte
	if _, err := io.ReadFull(r, f[:]); err != nil {
		return nil, errBadHistory
	}
	s.lastCPU = math.Float64frombits(binary.LittleEndian.Uint64(f[:8]))
	s.lastMem = math.Float64frombits(binary.LittleEndian.Uint64(f[8:]))
	lastN, err := binary.ReadUvarint(r)
	if err != nil || lastN > math.MaxUint32 {
		return nil, errBadHistory
	}
	s.lastN = uint32(lastN)
	if s.updated, err = binary.ReadVarint(r); err != nil {
		return nil, errBadHistory
	}
	return &s, nil
}
