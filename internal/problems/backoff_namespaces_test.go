// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package problems

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
)

// For a user who may not list events across the cluster, the BackOff
// events are listed in each namespace with a pod that backs off, the
// first 25 in name order, eight at a time, as the other lists for such
// users are. The crash loops of an all-namespaces Problems were dated
// from the status's bound alone.
func TestCollectDatesBackOffsNamespaceByNamespaceWhenTheClusterWideListIsRefused(t *testing.T) {
	t.Parallel()
	const namespaces = 30
	var pods []runtime.Object
	for i := range namespaces {
		p := crashLoopingSince("api", 12*24*time.Hour)
		p.Namespace, p.UID = fmt.Sprintf("ns-%02d", i), types.UID(fmt.Sprintf("uid-api-%02d", i))
		pods = append(pods, p)
	}
	var mu sync.Mutex
	var asked []string
	inFlight, most := 0, 0
	events := func(_ context.Context, namespace, _ string) ([]corev1.Event, error) {
		if namespace == "" {
			return nil, apierrors.NewForbidden(schema.GroupResource{Resource: "events"}, "", nil)
		}
		mu.Lock()
		asked = append(asked, namespace)
		inFlight++
		most = max(most, inFlight)
		mu.Unlock()
		time.Sleep(10 * time.Millisecond)
		mu.Lock()
		inFlight--
		mu.Unlock()
		return []corev1.Event{{
			ObjectMeta:     metav1.ObjectMeta{Name: "api.1", Namespace: namespace},
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Namespace: namespace, Name: "api", FieldPath: "spec.containers{app}"},
			Reason:         "BackOff", FirstTimestamp: metav1.NewTime(now.Add(-6 * time.Minute)),
		}}, nil
	}
	res := Collect(context.Background(), fixture(nil, pods...), Options{Now: now, Events: events})

	dated := now.Add(-6 * time.Minute).Format(time.RFC3339)
	for _, r := range res.Rows {
		var n int
		if _, err := fmt.Sscanf(r.Namespace, "ns-%02d", &n); err != nil {
			continue
		}
		if (r.Summary.Since == dated) != (n < 25) {
			t.Errorf("%s: since %s; want its BackOff event's %s for the first 25 namespaces only", r.Namespace, r.Summary.Since, dated)
		}
	}
	if len(asked) != 25 || most > 8 {
		t.Errorf("listed events in %d namespaces, %d at most at a time; want 25, at most 8", len(asked), most)
	}
}
