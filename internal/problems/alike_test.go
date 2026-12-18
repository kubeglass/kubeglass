// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"

	"github.com/kubeglass/kubeglass/internal/changes"
)

const noNodeMatches = "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector. preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling."

// unschedulable is a pod no workload owns that no node can run, since
// the given time, for the scheduler's message.
func unschedulable(name string, since time.Duration, message string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "batch", UID: types.UID("uid-" + name)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "work"}}},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{
			Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable,
			Message: message, LastTransitionTime: metav1.NewTime(now.Add(-since)),
		}}},
	}
}

// 600 bare pods that can't be scheduled for one reason were 600 rows, each
// with the scheduler's message, and Needs attention said "706 things".
// They are one row now, counting them, with their names; one with another
// reason keeps its own.
func TestCollectFoldsLikeProblemsOfObjectsWithNoOwner(t *testing.T) {
	t.Parallel()
	var objs []runtime.Object
	for i := range 30 {
		objs = append(objs, unschedulable(fmt.Sprintf("job-%02d", i), time.Duration(i+1)*time.Minute, noNodeMatches))
	}
	objs = append(objs,
		// The same reason on a cluster of three nodes: only the numbers differ.
		unschedulable("job-30", 90*time.Second, strings.ReplaceAll(noNodeMatches, "1", "3")),
		unschedulable("big", 2*time.Minute, "0/1 nodes are available: 1 Insufficient memory."),
	)
	res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
	if len(res.Rows) != 2 {
		t.Fatalf("got %d rows, want the 31 pods that no node matches in one and the one short of memory in another", len(res.Rows))
	}
	big, group := res.Rows[0], res.Rows[1]
	if big.Name != "big" || big.Count != 1 || big.Alike != nil {
		t.Errorf("first row = %s count %d alike %+v, want big alone, the newest", big.Name, big.Count, big.Alike)
	}
	// The longest-standing pod speaks for them, as in a workload's row.
	if group.Kind != "Pod" || group.Namespace != "batch" || group.Name != "job-29" || group.Count != 31 || group.Owner != nil {
		t.Fatalf("second row = %+v, want job-29 standing for 31 pods", group)
	}
	if group.Summary.Since != now.Add(-30*time.Minute).Format(time.RFC3339) {
		t.Errorf("since = %s, want the longest-standing pod's", group.Summary.Since)
	}
	if group.Alike == nil || group.Alike.Key == "" || len(group.Alike.Names) != 31 || !slices.IsSorted(group.Alike.Names) || !slices.Contains(group.Alike.Names, "job-30") {
		t.Errorf("alike = %+v, want the 31 names in order", group.Alike)
	}
}

// A few like rows stay apart: their names say more than a count.
func TestCollectKeepsAFewLikeProblemsApart(t *testing.T) {
	t.Parallel()
	var objs []runtime.Object
	for i := range minAlike - 1 {
		objs = append(objs, unschedulable(fmt.Sprintf("p-%d", i), time.Duration(i+1)*time.Minute, noNodeMatches))
	}
	res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
	if len(res.Rows) != minAlike-1 || slices.ContainsFunc(res.Rows, func(r Row) bool { return r.Alike != nil }) {
		t.Errorf("rows = %+v, want each pod on its own", res.Rows)
	}
}

// A fold names its first maxAlikeNames objects (enough for a list of
// exactly them to open) and counts them all, and keeps its key while pods
// come and go.
func TestCollectNamesTheFirstOfALargeFold(t *testing.T) {
	t.Parallel()
	if maxAlikeNames < 1000 {
		t.Errorf("a fold names %d pods, too few for the list of a batch run's", maxAlikeNames)
	}
	pods := func(from, n int) []runtime.Object {
		var objs []runtime.Object
		for i := range n {
			objs = append(objs, unschedulable(fmt.Sprintf("p-%04d", from+i), time.Duration(from+i+1)*time.Second, noNodeMatches))
		}
		return objs
	}
	many := maxAlikeNames + 200
	first := Collect(context.Background(), fixture(nil, pods(0, many)...), Options{Now: now})
	if len(first.Rows) != 1 || first.Rows[0].Count != many || len(first.Rows[0].Alike.Names) != maxAlikeNames {
		t.Fatalf("rows = %d, count %d, names %d; want one row of %d naming %d", len(first.Rows), first.Rows[0].Count, len(first.Rows[0].Alike.Names), many, maxAlikeNames)
	}
	later := Collect(context.Background(), fixture(nil, pods(100, many)...), Options{Now: now})
	if later.Rows[0].Alike.Key != first.Rows[0].Alike.Key {
		t.Errorf("key %q became %q as pods came and went", first.Rows[0].Alike.Key, later.Rows[0].Alike.Key)
	}
}

// pullFailing is a bare pod whose image can't be pulled, in the kubelet's
// state of the moment: ErrImagePull and ImagePullBackOff alternate, each
// with a message of its own.
func pullFailing(name, image, reason, message string, since time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "batch", UID: types.UID("uid-" + name), CreationTimestamp: metav1.NewTime(now.Add(-since))},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: image}}},
		Status: corev1.PodStatus{Phase: corev1.PodPending, StartTime: ptrTime(now.Add(-since)), ContainerStatuses: []corev1.ContainerStatus{{
			Name: "app", Image: image, State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: reason, Message: message}},
		}}},
	}
}

// crashing is a bare pod whose container keeps exiting, between restarts
// (Error, with no message) or waiting for the next (CrashLoopBackOff).
func crashing(name string, waiting bool, since time.Duration) *corev1.Pod {
	state := corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error", FinishedAt: metav1.NewTime(now.Add(-time.Second))}}
	if waiting {
		state = corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff", Message: "back-off 40s restarting failed container=app pod=" + name + "_batch(uid-" + name + ")"}}
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "batch", UID: types.UID("uid-" + name)},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "busybox"}}},
		Status: corev1.PodStatus{
			Phase:      corev1.PodRunning,
			StartTime:  ptrTime(now.Add(-since)),
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: corev1.ConditionFalse, LastTransitionTime: metav1.NewTime(now.Add(-since))}},
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: "app", RestartCount: 5, State: state,
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 1, Reason: "Error", FinishedAt: metav1.NewTime(now.Add(-time.Minute))}},
			}},
		},
	}
}

func ptrTime(t time.Time) *metav1.Time { mt := metav1.NewTime(t); return &mt }

// The kubelet's state and message for a pod change between polls
// (ErrImagePull and ImagePullBackOff, Error and CrashLoopBackOff). A fold
// keyed on them changed its key and broke into rows from one poll to the
// next, and the bell called the pods New again. A fold is keyed on the
// problem and what causes it: the image a pull fails for.
func TestCollectKeepsAFoldWhileItsPodsStatesChange(t *testing.T) {
	t.Parallel()
	const image = "busybox:no-such-tag"
	keyOf := func(objs ...runtime.Object) (int, string, int) {
		res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
		rows, key, count := 0, "", 0
		for _, r := range res.Rows {
			if r.Namespace == "batch" {
				rows++
				if r.Alike != nil {
					key, count = r.Alike.Key, r.Count
				}
			}
		}
		return rows, key, count
	}
	pullPoll := func(backOff map[int]bool) []runtime.Object {
		var objs []runtime.Object
		for i := range 6 {
			name := fmt.Sprintf("pull-%d", i)
			if backOff[i] {
				objs = append(objs, pullFailing(name, image, "ImagePullBackOff", `Back-off pulling image "`+image+`"`, time.Duration(i+1)*time.Minute))
			} else {
				objs = append(objs, pullFailing(name, image, "ErrImagePull", `rpc error: code = NotFound desc = failed to pull and unpack image "docker.io/library/`+image+`": not found`, time.Duration(i+1)*time.Minute))
			}
		}
		return objs
	}
	rows1, key1, count1 := keyOf(pullPoll(map[int]bool{0: true, 2: true})...)
	rows2, key2, count2 := keyOf(pullPoll(map[int]bool{1: true, 3: true, 4: true, 5: true})...)
	if rows1 != 1 || rows2 != 1 || count1 != 6 || count2 != 6 || key1 == "" || key1 != key2 {
		t.Errorf("image pulls: %d rows (%s, %d) then %d rows (%s, %d), want one fold of 6 with the same key", rows1, key1, count1, rows2, key2, count2)
	}
	// Another image is another cause.
	other := append(pullPoll(nil), pullFailing("pull-x", "busybox:other-missing", "ErrImagePull", "not found", time.Minute))
	if rows, _, count := keyOf(other...); rows != 2 || count != 6 {
		t.Errorf("another image: %d rows, fold of %d; want the fold of 6 and pull-x on its own", rows, count)
	}
	crashPoll := func(waiting map[int]bool) []runtime.Object {
		var objs []runtime.Object
		for i := range 6 {
			objs = append(objs, crashing(fmt.Sprintf("crash-%d", i), waiting[i], time.Duration(i+1)*time.Minute))
		}
		return objs
	}
	rows1, key1, count1 = keyOf(crashPoll(map[int]bool{0: true})...)
	rows2, key2, count2 = keyOf(crashPoll(map[int]bool{1: true, 2: true, 5: true})...)
	if rows1 != 1 || rows2 != 1 || count1 != 6 || count2 != 6 || key1 == "" || key1 != key2 {
		t.Errorf("crash loops: %d rows (%s, %d) then %d rows (%s, %d), want one fold of 6 with the same key", rows1, key1, count1, rows2, key2, count2)
	}
}

func TestSchedulingReasons(t *testing.T) {
	t.Parallel()
	for message, want := range map[string]string{
		noNodeMatches: "node(s) didn't match Pod's node affinity/selector",
		"0/5 nodes are available: 2 Insufficient cpu, 3 node(s) had untolerated taint {gpu: true}. preemption: 0/5 nodes are available: 5 No preemption victims found for incoming pod.": "Insufficient cpu; node(s) had untolerated taint {gpu: true}",
		"0/3 nodes are available: 3 node(s) had untolerated taint {gpu: true}, 1 Insufficient cpu.":                                                                                      "Insufficient cpu; node(s) had untolerated taint {gpu: true}",
		// Kubernetes 1.34 and later (k3s v1.35.0 on colima): ", preemption:", after a DRA note.
		"0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector. no new claims to deallocate, preemption: 0/1 nodes are available: 1 Preemption is not helpful for scheduling.":                                                                                         "node(s) didn't match Pod's node affinity/selector",
		"0/4 nodes are available: 4 node(s) didn't match Pod's node affinity/selector. no new claims to deallocate, preemption: 0/4 nodes are available: 4 Preemption is not helpful for scheduling.":                                                                                         "node(s) didn't match Pod's node affinity/selector",
		"0/12 nodes are available: 2 Insufficient memory, 10 node(s) had untolerated taint {node.kubernetes.io/not-ready: }. no new claims to deallocate, preemption: 0/12 nodes are available: 2 No preemption victims found for incoming pod, 10 Preemption is not helpful for scheduling.": "Insufficient memory; node(s) had untolerated taint {node.kubernetes.io/not-ready: }",
		// Kubernetes 1.30.
		"0/6 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 5 Insufficient cpu. preemption: 0/6 nodes are available: 1 Preemption is not helpful for scheduling, 5 No preemption victims found for incoming pod.": "Insufficient cpu; node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }",
		"": "",
	} {
		if got := schedulingReasons(message); got != want {
			t.Errorf("schedulingReasons(%q) = %q, want %q", message, got, want)
		}
	}
}

// Pods that read different ConfigMaps, one changed before their crash
// loop, made one fold with the first pod's change, so each pod's page
// offered to revert an edit that had nothing to do with it. The change
// doesn't move between polls: pods with another change fold apart.
func TestCollectFoldsPodsWithTheirOwnChange(t *testing.T) {
	t.Parallel()
	var objs []runtime.Object
	for i := range 10 {
		p := crashing(fmt.Sprintf("crash-%d", i), i%3 == 0, time.Duration(20-i)*time.Minute)
		cm := []string{"cm-a", "cm-b"}[i%2]
		p.Spec.Containers[0].EnvFrom = []corev1.EnvFromSource{{ConfigMapRef: &corev1.ConfigMapEnvSource{LocalObjectReference: corev1.LocalObjectReference{Name: cm}}}}
		objs = append(objs, p)
	}
	find := func(objects []ObjectKey, _, _ time.Time, _ bool) *changes.Change {
		for _, o := range objects {
			if o.Name == "cm-a" {
				return &changes.Change{ID: 7, Resource: "configmaps", Namespace: "batch", Name: "cm-a"}
			}
		}
		return nil
	}
	res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now, Changes: find})
	byChange := map[string]int{}
	for _, r := range res.Rows {
		change := "none"
		if r.Change != nil {
			change = r.Change.Name
		}
		byChange[change] += r.Count
		if r.Alike == nil {
			t.Errorf("%s isn't in a fold", r.Name)
		}
		for _, name := range r.Alike.Names {
			n := 0
			_, _ = fmt.Sscanf(name, "crash-%d", &n)
			if (n%2 == 0) != (change == "cm-a") {
				t.Errorf("%s is in the fold with change %s", name, change)
			}
		}
	}
	if len(res.Rows) != 2 || byChange["cm-a"] != 5 || byChange["none"] != 5 {
		t.Errorf("rows = %d, by change %v; want a fold of 5 with cm-a's change and one of 5 with none", len(res.Rows), byChange)
	}
}

// configMissing is a bare pod whose container can't be created for a
// ConfigMap that isn't there.
func configMissing(name, configMap string, since time.Duration) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "batch", UID: types.UID("uid-" + name), CreationTimestamp: metav1.NewTime(now.Add(-since))},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "busybox"}}},
		Status: corev1.PodStatus{Phase: corev1.PodPending, StartTime: ptrTime(now.Add(-since)), ContainerStatuses: []corev1.ContainerStatus{{
			Name: "app", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CreateContainerConfigError", Message: `configmap "` + configMap + `" not found`}},
		}}},
	}
}

// Pods each missing another ConfigMap made one fold quoting the first
// one's: the entry said all of them missed "settings-0". A fold's quote
// is true of every pod in it: container problems fold on what causes
// them, the missing ConfigMap, Secret or key, or the exit code.
func TestCollectFoldsContainerProblemsOnTheirCause(t *testing.T) {
	t.Parallel()
	folds := func(objs ...runtime.Object) map[string]int {
		res := Collect(context.Background(), fixture(nil, objs...), Options{Now: now})
		out := map[string]int{}
		for _, r := range res.Rows {
			out[r.Summary.Message] += 0
			if r.Alike != nil {
				out[r.Summary.Message] = r.Count
			}
		}
		return out
	}
	var each, same []runtime.Object
	for i := range 6 {
		each = append(each, configMissing(fmt.Sprintf("cfg-%d", i), fmt.Sprintf("settings-%d", i), time.Duration(i+1)*time.Minute))
		same = append(same, configMissing(fmt.Sprintf("cfg-%d", i), "settings", time.Duration(i+1)*time.Minute))
	}
	if got := folds(each...); len(got) != 6 {
		t.Errorf("each missing another ConfigMap: %v, want 6 rows and no fold", got)
	}
	if got := folds(same...); len(got) != 1 || got[`configmap "settings" not found`] != 6 {
		t.Errorf("all missing one ConfigMap: %v, want one fold of 6", got)
	}
	var crashes []runtime.Object
	for i := range 10 {
		p := crashing(fmt.Sprintf("crash-%d", i), i%3 == 0, time.Duration(i+1)*time.Minute)
		code := int32(1 + i%2)
		cs := &p.Status.ContainerStatuses[0]
		cs.LastTerminationState.Terminated.ExitCode = code
		if cs.State.Terminated != nil {
			cs.State.Terminated.ExitCode = code
		}
		crashes = append(crashes, p)
	}
	res := Collect(context.Background(), fixture(nil, crashes...), Options{Now: now})
	if len(res.Rows) != 2 || res.Rows[0].Count != 5 || res.Rows[1].Count != 5 {
		t.Errorf("crash loops with exit codes 1 and 2: %d rows, want a fold of 5 for each code", len(res.Rows))
	}
	// Evicted pods fold on what the node ran short of, not on how much
	// each pod used.
	var evicted []runtime.Object
	for i := range 10 {
		msg := fmt.Sprintf("The node was low on resource: memory. Threshold quantity: 100Mi, available: %dMi. Container app was using %dMi, request is 0.", 40+i, 200+i)
		if i%2 == 1 {
			msg = "The node had condition: [DiskPressure]. "
		}
		evicted = append(evicted, &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("ev-%d", i), Namespace: "batch", UID: types.UID(fmt.Sprintf("uid-ev-%d", i)), CreationTimestamp: metav1.NewTime(now.Add(-time.Hour))},
			Status:     corev1.PodStatus{Phase: corev1.PodFailed, Reason: "Evicted", Message: msg},
		})
	}
	res = Collect(context.Background(), fixture(nil, evicted...), Options{Now: now})
	if len(res.Rows) != 2 || res.Rows[0].Count != 5 || res.Rows[1].Count != 5 {
		t.Errorf("evicted for memory and for disk: %d rows, want a fold of 5 for each", len(res.Rows))
	}
}

// A pod from the API server, not the cache, comes unstructured.
func TestLastExitCode(t *testing.T) {
	t.Parallel()
	u := &unstructured.Unstructured{Object: map[string]any{"status": map[string]any{"containerStatuses": []any{
		map[string]any{"name": "side", "state": map[string]any{"running": map[string]any{}}},
		map[string]any{"name": "app", "state": map[string]any{"waiting": map[string]any{"reason": "CrashLoopBackOff"}}, "lastState": map[string]any{"terminated": map[string]any{"exitCode": int64(3)}}},
	}}}}
	if code, ok := lastExitCode(u, "app"); !ok || code != 3 {
		t.Errorf("unstructured app: %d %t, want 3", code, ok)
	}
	if _, ok := lastExitCode(u, "side"); ok {
		t.Error("a running container that never ended has no exit code")
	}
	if code, ok := lastExitCode(crashing("c", false, time.Minute), "app"); !ok || code != 1 {
		t.Errorf("typed: %d %t, want 1", code, ok)
	}
}

// An init container that can't pull its image, or misses a ConfigMap, is
// InitFailing with no exit code: pods each pulling another image made one
// fold quoting the first one's image. They fold on the image, or the
// kubelet's message, as other containers do; on the exit code otherwise.
func TestCollectFoldsInitContainersOnTheirCause(t *testing.T) {
	t.Parallel()
	initPod := func(i int, image string, waiting *corev1.ContainerStateWaiting, ended *corev1.ContainerStateTerminated) runtime.Object {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("ip-%d", i), Namespace: "batch", UID: types.UID(fmt.Sprintf("uid-ip-%d", i)), CreationTimestamp: metav1.NewTime(now.Add(-time.Hour))},
			Spec:       corev1.PodSpec{InitContainers: []corev1.Container{{Name: "init", Image: image}}, Containers: []corev1.Container{{Name: "app", Image: "busybox"}}},
			Status: corev1.PodStatus{Phase: corev1.PodPending, StartTime: ptrTime(now.Add(-time.Hour)), InitContainerStatuses: []corev1.ContainerStatus{{
				Name: "init", Image: image, State: corev1.ContainerState{Waiting: waiting, Terminated: ended},
			}}},
		}
	}
	rows := func(objs ...runtime.Object) []int {
		var counts []int
		for _, r := range Collect(context.Background(), fixture(nil, objs...), Options{Now: now}).Rows {
			counts = append(counts, r.Count)
		}
		slices.Sort(counts)
		return counts
	}
	var pulls, configs, exits []runtime.Object
	for i := range 10 {
		image := fmt.Sprintf("registry.example/tool-%d:1", i%2)
		pulls = append(pulls, initPod(i, image, &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: fmt.Sprintf("Back-off pulling image %q", image)}, nil))
		configs = append(configs, initPod(i, "busybox", &corev1.ContainerStateWaiting{Reason: "CreateContainerConfigError", Message: fmt.Sprintf(`configmap "settings-%d" not found`, i%2)}, nil))
		exits = append(exits, initPod(i, "busybox", nil, &corev1.ContainerStateTerminated{ExitCode: int32(1 + i%2)}))
	}
	for name, objs := range map[string][]runtime.Object{"two images": pulls, "two ConfigMaps": configs, "two exit codes": exits} {
		if got := rows(objs...); !slices.Equal(got, []int{5, 5}) {
			t.Errorf("init containers with %s: rows of %v, want a fold of 5 for each", name, got)
		}
	}
}
