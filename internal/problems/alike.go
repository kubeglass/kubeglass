// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"fmt"
	"hash/fnv"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/kubeglass/kubeglass/internal/podstatus"
	"github.com/kubeglass/kubeglass/internal/status"
)

const (
	// minAlike is how many objects with the same problem, for the same
	// reason, and no owner to roll up to make one row (Row.Alike); fewer
	// keep a row each, with their names, as the Timeline folds five or
	// more like changes.
	minAlike = 5
	// maxAlikeNames is the most objects such a row names, enough for the
	// list of exactly them that the UI opens; its Count counts them all.
	maxAlikeNames = 1000
)

// Alike is set on a row that stands for Count objects of its kind in its
// namespace that have the same problem for the same reason and no owner
// in common, such as bare pods that can't be scheduled because no node
// matches their selector (batch systems and CI runners make hundreds).
// The row's object is the longest-standing of them, which speaks for the
// rest, with its message, as in a workload's row.
type Alike struct {
	// Key tells the row apart from others of its kind and namespace, and
	// stays while objects join it and leave and while their states and
	// messages change between polls: their problem, the container and
	// what causes it (alikeCause).
	Key string `json:"key"`
	// Names are the objects' names in name order, the first maxAlikeNames.
	Names []string `json:"names"`
}

// counted is a count in the scheduler's message ("0/3 nodes are
// available: 2 Insufficient cpu"), which changes with the cluster and not
// with the reason.
var counted = regexp.MustCompile(`^\d+(/\d+)? `)

// reasonBreak is where one of the scheduler's reasons ends: a comma, or a
// period with a space after it ("node.kubernetes.io" keeps its dots).
var reasonBreak = regexp.MustCompile(`(,|\.)\s+`)

// noClaims is the dynamic resource allocation note Kubernetes 1.34 and
// later put among the reasons, which says nothing of why.
const noClaims = "no new claims to deallocate"

// schedulingReasons are the reasons the scheduler gives for a pod no node
// can run, without their counts, in order: "0/3 nodes are available: 1
// Insufficient cpu, 2 node(s) didn't match Pod's node affinity/selector.
// preemption: ..." gives "Insufficient cpu" and "node(s) didn't match
// Pod's node affinity/selector". What preemption would do comes after
// "preemption:", after ". " before Kubernetes 1.34 and ", " since, with
// counts of its own, and is left out.
func schedulingReasons(message string) string {
	_, rest, ok := strings.Cut(message, "available: ")
	if !ok {
		return ""
	}
	rest, _, _ = strings.Cut(rest, "preemption:")
	var reasons []string
	for _, part := range reasonBreak.Split(rest, -1) {
		part = counted.ReplaceAllString(strings.TrimSuffix(strings.TrimSpace(part), "."), "")
		if part != "" && part != noClaims {
			reasons = append(reasons, part)
		}
	}
	slices.Sort(reasons)
	return strings.Join(reasons, "; ")
}

// hexIDs are the container and sandbox IDs a runtime's message names,
// which are each container's own.
var hexIDs = regexp.MustCompile(`[0-9a-f]{12,}`)

// podFacts are what alikeCause reads of a row's pod besides the row.
type podFacts struct {
	// image gives the image of a pod's container, by the pod's UID.
	image func(uid, container string) string
	// exit gives how a pod's container last ended (its exit code), by
	// the pod's UID; false when it hasn't.
	exit func(uid, container string) (int32, bool)
	// waiting gives why a failing init container waits to start, by the
	// pod's UID: InitFailing stands for its pull and config errors too.
	waiting func(uid, container string) string
}

// exitProblems are the problems of a container that ran and ended, whose
// exit code tells one cause from another.
var exitProblems = map[podstatus.Problem]bool{podstatus.CrashLoop: true, podstatus.Failed: true, podstatus.OOMKilled: true, podstatus.InitFailing: true}

// alikeCause is what causes a row's problem, where its problem alone
// doesn't say, so that what the fold quotes of its first pod is true of
// all of them: the image a pull fails for; for a pod no node can run, the
// scheduler's reasons; for a container that can't be created, the
// kubelet's message, which names the missing ConfigMap, Secret or key and
// stays put; for one that ran and ended, its exit code; for a failing init
// container, whichever of those it fails on; for an evicted pod, what the
// node ran short of; the message of a pod not ready or stuck deleting (the
// containers, the finalizers). Never the state or the message where they
// change between polls (ErrImagePull and ImagePullBackOff, Error and
// CrashLoopBackOff, back-off times).
func alikeCause(r Row, facts podFacts) string {
	problem := podstatus.Problem(r.Summary.Problem)
	switch {
	case problem == podstatus.ImagePull:
		return facts.image(r.UID, r.Summary.Container)
	case problem == podstatus.Unschedulable:
		return schedulingReasons(r.Summary.Message)
	case problem == podstatus.ConfigError || problem == podstatus.RuntimeError || problem == podstatus.NotReady || problem == podstatus.StuckDeleting:
		return ownless(r)
	case problem == podstatus.Evicted:
		// What the node ran short of; the amounts after are each pod's.
		first, _, _ := strings.Cut(ownless(r), ". ")
		return first
	case problem == podstatus.InitFailing && facts.waiting != nil:
		switch facts.waiting(r.UID, r.Summary.Container) {
		case "ImagePullBackOff", "ErrImagePull", "InvalidImageName", "ErrImageNeverPull":
			return facts.image(r.UID, r.Summary.Container)
		case "CreateContainerConfigError", "CreateContainerError", "RunContainerError":
			return ownless(r)
		}
		if code, ok := facts.exit(r.UID, r.Summary.Container); ok {
			return "exit " + strconv.Itoa(int(code))
		}
	case exitProblems[problem]:
		if code, ok := facts.exit(r.UID, r.Summary.Container); ok {
			return "exit " + strconv.Itoa(int(code))
		}
	}
	return ""
}

// ownless is a row's message without what is the row's own: its pod's
// name and UID, and the container and sandbox IDs it names.
func ownless(r Row) string {
	message := r.Summary.Message
	for _, own := range []string{r.UID, r.Name} {
		if own != "" {
			message = strings.ReplaceAll(message, own, "*")
		}
	}
	return hexIDs.ReplaceAllString(message, "#")
}

// alikeKey is what rows that fold into one share, or false for a row that
// stays on its own: one that rolls objects up to their owner, a node
// (other rows name it), an alert's, and one that has more to say than its
// problem (other problems, alerts, a failed run's log). Rows fold on their
// kind, namespace, problem, container, cause, the node they wait for and
// the change before their problem, which is the fold's to revert and
// doesn't move between polls.
func alikeKey(r Row, facts podFacts) (string, bool) {
	s := r.Summary
	if r.Owner != nil || r.Kind == "Node" || s.Problem == "" || s.Problem == status.AlertFiring || len(r.Also) > 0 || len(r.Alerts) > 0 || r.LastRun != nil {
		return "", false
	}
	var change uint64
	if r.Change != nil {
		change = r.Change.ID
	}
	return strings.Join([]string{r.Group, r.Kind, r.Namespace, s.Problem, s.Container, alikeCause(r, facts), r.NodeNotReady, strconv.FormatUint(change, 10)}, "\x00"), true
}

// foldAlike puts rows that alikeKey gives the same key, minAlike or more
// of them, into one row: the longest-standing one's (the first without a
// time when none has one), with its message, counting them all and naming
// them (Alike). The row takes the place of the first of them; the order is
// set again after. facts are what it reads of the rows' pods.
func foldAlike(rows []Row, facts podFacts) []Row {
	byKey := map[string][]int{}
	for i, r := range rows {
		if key, ok := alikeKey(r, facts); ok {
			byKey[key] = append(byKey[key], i)
		}
	}
	folded := map[int]Row{} // the first row of each fold, by index
	gone := map[int]bool{}  // the other rows of the folds
	for key, at := range byKey {
		if len(at) < minAlike {
			continue
		}
		lead := at[0]
		names := make([]string, 0, len(at))
		for _, i := range at {
			names = append(names, rows[i].Name)
			if since := rows[i].Summary.Since; since != "" && (rows[lead].Summary.Since == "" || since < rows[lead].Summary.Since) {
				lead = i
			}
			gone[i] = true
		}
		slices.Sort(names)
		row := rows[lead]
		row.Count = len(at)
		h := fnv.New64a()
		_, _ = h.Write([]byte(key))
		row.Alike = &Alike{Key: fmt.Sprintf("%s/%x", row.Summary.Problem, h.Sum64()), Names: names[:min(len(names), maxAlikeNames)]}
		folded[at[0]] = row
	}
	if len(folded) == 0 {
		return rows
	}
	out := make([]Row, 0, len(rows)-len(gone)+len(folded))
	for i, r := range rows {
		if row, ok := folded[i]; ok {
			out = append(out, row)
		} else if !gone[i] {
			out = append(out, r)
		}
	}
	return out
}
