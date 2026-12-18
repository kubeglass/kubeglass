// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	ktesting "k8s.io/client-go/testing"
)

// rolloutPatch is one patch the handler sent: the subresource ("status" or
// none) and the body.
type rolloutPatch struct {
	subresource string
	body        string
}

// rolloutActions is a RolloutHandler over a fake dynamic client holding
// ro, with every patch to rollouts recorded. statusErr, when set, is what
// a patch of the status subresource answers.
type rolloutActions struct {
	client  *fakedynamic.FakeDynamicClient
	router  *http.ServeMux
	mu      sync.Mutex
	patches []rolloutPatch
}

func newRolloutActions(t *testing.T, statusErr error, ro *unstructured.Unstructured) *rolloutActions {
	t.Helper()
	objs := []runtime.Object{}
	if ro != nil {
		objs = append(objs, ro)
	}
	client := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{argoRolloutGVR: "RolloutList", argoAnalysisRunGVR: "AnalysisRunList"},
		objs...)
	ra := &rolloutActions{client: client}
	client.PrependReactor("patch", "rollouts", func(a ktesting.Action) (bool, runtime.Object, error) {
		p := a.(ktesting.PatchAction)
		ra.mu.Lock()
		ra.patches = append(ra.patches, rolloutPatch{subresource: p.GetSubresource(), body: string(p.GetPatch())})
		ra.mu.Unlock()
		if p.GetSubresource() == "status" && statusErr != nil {
			return true, nil, statusErr
		}
		// The tracker applies it to the stored object (subresource or not).
		return false, nil, nil
	})
	ra.router = http.NewServeMux()
	NewRolloutHandler(client).RegisterRoutes(ra.router)
	return ra
}

// stored is the Rollout as the fake holds it now.
func (ra *rolloutActions) stored(t *testing.T) map[string]any {
	t.Helper()
	obj, err := ra.client.Tracker().Get(argoRolloutGVR, "shop", "web")
	if err != nil {
		t.Fatalf("get rollout: %v", err)
	}
	u, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		t.Fatalf("to unstructured: %v", err)
	}
	return u
}

// canaryRollout is a Rollout "web" in "shop" with three canary steps at
// stepIndex, with the given spec.paused and status fields.
func canaryRollout(paused bool, stepIndex int64, status map[string]any) *unstructured.Unstructured {
	st := map[string]any{"currentStepIndex": stepIndex, "currentPodHash": "new", "stableRS": "old"}
	for k, v := range status {
		st[k] = v
	}
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Rollout",
		"metadata":   map[string]any{"name": "web", "namespace": "shop"},
		"spec": map[string]any{
			"paused": paused,
			"strategy": map[string]any{"canary": map[string]any{"steps": []any{
				map[string]any{"setWeight": int64(20)},
				map[string]any{"pause": map[string]any{}},
				map[string]any{"setWeight": int64(60)},
			}}},
		},
		"status": st,
	}}
}

func pausedAtStep() map[string]any {
	return map[string]any{"pauseConditions": []any{map[string]any{"reason": "CanaryPauseStep", "startTime": "2026-10-15T00:00:00Z"}}}
}

func samePatches(t *testing.T, got, want []rolloutPatch) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("patches = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i].subresource != want[i].subresource {
			t.Errorf("patch %d subresource = %q, want %q", i, got[i].subresource, want[i].subresource)
		}
		var g, w any
		if err := json.Unmarshal([]byte(got[i].body), &g); err != nil {
			t.Fatalf("patch %d: %v", i, err)
		}
		_ = json.Unmarshal([]byte(want[i].body), &w)
		gb, _ := json.Marshal(g)
		wb, _ := json.Marshal(w)
		if !bytes.Equal(gb, wb) {
			t.Errorf("patch %d = %s, want %s", i, gb, wb)
		}
	}
}

// Abort and Retry set status.abort, which is what the Argo Rollouts
// controller reads, on the status subresource, as kubectl argo rollouts
// abort and retry do.
func TestRolloutAbortAndRetryPatchStatusAbort(t *testing.T) {
	t.Parallel()
	ra := newRolloutActions(t, nil, canaryRollout(false, 1, pausedAtStep()))

	rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/abort", "")
	requireStatus(t, rec, http.StatusOK)
	samePatches(t, ra.patches, []rolloutPatch{{"status", `{"status":{"abort":true}}`}})
	if abort, _, _ := unstructured.NestedBool(ra.stored(t), "status", "abort"); !abort {
		t.Errorf("status.abort not set after abort")
	}
	if ann, _, _ := unstructured.NestedStringMap(ra.stored(t), "metadata", "annotations"); len(ann) > 0 {
		t.Errorf("abort wrote annotations %v, which the controller doesn't read", ann)
	}

	ra.patches = nil
	rec = apiPost(t, ra.router, "/api/v1/rollouts/shop/web/retry", "")
	requireStatus(t, rec, http.StatusOK)
	samePatches(t, ra.patches, []rolloutPatch{{"status", `{"status":{"abort":false}}`}})
	if abort, found, _ := unstructured.NestedBool(ra.stored(t), "status", "abort"); !found || abort {
		t.Errorf("status.abort = %v (found %v) after retry, want false", abort, found)
	}
}

// Rollouts before v0.10 had no status subresource: its 404 sends the same
// patch to the Rollout itself.
func TestRolloutAbortWithoutStatusSubresource(t *testing.T) {
	t.Parallel()
	notFound := apierrors.NewNotFound(schema.GroupResource{Group: "argoproj.io", Resource: "rollouts/status"}, "web")
	ra := newRolloutActions(t, notFound, canaryRollout(false, 1, nil))
	rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/abort", "")
	requireStatus(t, rec, http.StatusOK)
	samePatches(t, ra.patches, []rolloutPatch{
		{"status", `{"status":{"abort":true}}`},
		{"", `{"status":{"abort":true}}`},
	})
}

// A refusal keeps its status: 403 is the user's RBAC, not a server fault,
// and isn't retried on the main resource.
func TestRolloutAbortForbiddenAnswers403(t *testing.T) {
	t.Parallel()
	forbidden := apierrors.NewForbidden(schema.GroupResource{Group: "argoproj.io", Resource: "rollouts/status"}, "web", nil)
	ra := newRolloutActions(t, forbidden, canaryRollout(false, 1, nil))
	rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/abort", "")
	requireStatus(t, rec, http.StatusForbidden)
	if len(ra.patches) != 1 {
		t.Errorf("patches = %+v, want only the refused one", ra.patches)
	}
}

func TestRolloutPromoteMissingRolloutAnswers404(t *testing.T) {
	t.Parallel()
	ra := newRolloutActions(t, nil, nil)
	rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/promote", "")
	requireStatus(t, rec, http.StatusNotFound)
	rec = apiPost(t, ra.router, "/api/v1/rollouts/shop/web/retry", "")
	requireStatus(t, rec, http.StatusNotFound)
}

// Promote sends the patches kubectl argo rollouts promote picks for the
// Rollout's state (pkg/kubectl-argo-rollouts/cmd/promote getPatches).
func TestRolloutPromotePatches(t *testing.T) {
	t.Parallel()
	notFound := apierrors.NewNotFound(schema.GroupResource{Group: "argoproj.io", Resource: "rollouts/status"}, "web")
	cases := []struct {
		name      string
		ro        *unstructured.Unstructured
		body      string
		statusErr error
		want      []rolloutPatch
	}{
		{
			name: "paused at a pause step",
			ro:   canaryRollout(true, 1, pausedAtStep()),
			want: []rolloutPatch{
				{"status", `{"status":{"pauseConditions":null}}`},
				{"", `{"spec":{"paused":false}}`},
			},
		},
		{
			name: "running analysis, no pause",
			ro:   canaryRollout(false, 1, nil),
			want: []rolloutPatch{{"status", `{"status":{"pauseConditions":null,"currentStepIndex":2}}`}},
		},
		{
			name: "past the last step",
			ro:   canaryRollout(false, 3, nil),
			want: []rolloutPatch{{"status", `{"status":{"pauseConditions":null,"currentStepIndex":3}}`}},
		},
		{
			name: "inconclusive analysis",
			ro: canaryRollout(false, 1, map[string]any{
				"pauseConditions": []any{map[string]any{"reason": "InconclusiveAnalysisRun"}},
				"controllerPause": true,
				"canary":          map[string]any{"currentStepAnalysisRunStatus": map[string]any{"status": "Inconclusive"}},
			}),
			want: []rolloutPatch{{"status", `{"status":{"pauseConditions":null,"controllerPause":false,"currentStepIndex":2}}`}},
		},
		{
			name: "full",
			ro:   canaryRollout(true, 1, pausedAtStep()),
			body: `{"full":true}`,
			want: []rolloutPatch{
				{"status", `{"status":{"promoteFull":true}}`},
				{"", `{"spec":{"paused":false}}`},
			},
		},
		{
			name:      "no status subresource",
			ro:        canaryRollout(true, 1, pausedAtStep()),
			statusErr: notFound,
			want: []rolloutPatch{
				{"status", `{"status":{"pauseConditions":null}}`},
				{"", `{"spec":{"paused":false},"status":{"pauseConditions":null}}`},
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ra := newRolloutActions(t, tc.statusErr, tc.ro)
			rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/promote", tc.body)
			requireStatus(t, rec, http.StatusOK)
			samePatches(t, ra.patches, tc.want)
		})
	}
}

// A promote that leaves the Rollout paused at a pause step would say it
// promoted it: after it, nothing holds the rollout back.
func TestRolloutPromoteUnpausesTheRollout(t *testing.T) {
	t.Parallel()
	ra := newRolloutActions(t, nil, canaryRollout(true, 1, pausedAtStep()))
	rec := apiPost(t, ra.router, "/api/v1/rollouts/shop/web/promote", "")
	requireStatus(t, rec, http.StatusOK)
	obj := ra.stored(t)
	if paused, _, _ := unstructured.NestedBool(obj, "spec", "paused"); paused {
		t.Errorf("spec.paused still true")
	}
	if conds, found, _ := unstructured.NestedSlice(obj, "status", "pauseConditions"); found && len(conds) > 0 {
		t.Errorf("pauseConditions still %v", conds)
	}
}
