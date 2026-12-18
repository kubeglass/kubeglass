// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//
// A bulk change floods the timeline: deleting 3,000 ConfigMaps records
// 3,000 changes in a row, and deleting a namespace's pods leaves as many
// events. Runs like these are folded into their newest entry, which keeps
// how many there were and the names of the objects (TimelineGroup).
//

import (
	"strconv"
	"strings"
	"time"
)

const (
	// timelineRunMin is the shortest run that is folded; shorter ones read
	// fine row by row.
	timelineRunMin = 5

	// timelineRunGap is how far apart two neighbors in a run may be. A bulk
	// change makes its entries in quick succession; the same change made
	// twice an hour apart is two things that happened.
	timelineRunGap = time.Minute
)

// TimelineGroup is a run of like entries shown as one: the same change to
// many objects of a kind in a namespace, or the same event about them.
type TimelineGroup struct {
	// Count is how many entries the run holds, this one included.
	Count int `json:"count"`

	// Since is when the run's oldest entry happened.
	Since time.Time `json:"since"`

	// Names are the objects the run is about, newest first, each once.
	Names []string `json:"names"`
}

// runKey is what the entries of one run share: the same change, made by
// the same hands, to objects of one kind in one namespace; or the same
// event about them from the same component. It is empty for an entry
// about no object, which is never folded.
func runKey(e *TimelineEntry) string {
	r := e.Resource
	if r == nil || r.Name == "" {
		return ""
	}
	parts := []string{string(e.Source), r.Kind, r.Namespace, e.Title, e.Severity}
	if c := e.Change; c != nil {
		parts = append(parts, c.Group, c.Manager, c.User, strconv.FormatBool(c.Automatic))
	} else {
		parts = append(parts, e.Actor)
	}
	return strings.Join(parts, "\x00")
}

// foldRuns folds each run of timelineRunMin or more like entries into the
// newest of them; entries are newest first and stay in that order. A run
// is like entries from one source with nothing else from that source
// between them, so the events a bulk delete causes don't break the run of
// its changes.
func foldRuns(entries []TimelineEntry) []TimelineEntry {
	type run struct {
		key    string
		oldest int // index of the run's oldest entry so far
		size   int
	}
	var runs []run
	runOf := make([]int, len(entries))
	open := map[TimelineEntrySource]int{}
	for i := range entries {
		e := &entries[i]
		key := runKey(e)
		if id, ok := open[e.Source]; ok && key != "" && runs[id].key == key &&
			entries[runs[id].oldest].Timestamp.Sub(e.Timestamp) <= timelineRunGap {
			runs[id].oldest = i
			runs[id].size++
			runOf[i] = id
			continue
		}
		open[e.Source] = len(runs)
		runOf[i] = len(runs)
		runs = append(runs, run{key: key, oldest: i, size: 1})
	}

	type folded struct {
		at   int // index in out of the run's entry
		seen map[string]bool
	}
	out := make([]TimelineEntry, 0, len(entries))
	heads := map[int]*folded{}
	for i := range entries {
		e := entries[i]
		id := runOf[i]
		if runs[id].size < timelineRunMin {
			out = append(out, e)
			continue
		}
		f := heads[id]
		if f == nil {
			e.Group = &TimelineGroup{Count: runs[id].size, Since: e.Timestamp}
			f = &folded{at: len(out), seen: map[string]bool{}}
			heads[id] = f
			out = append(out, e)
		}
		g := out[f.at].Group
		g.Since = e.Timestamp
		if name := e.Resource.Name; !f.seen[name] {
			f.seen[name] = true
			g.Names = append(g.Names, name)
		}
	}
	return out
}
