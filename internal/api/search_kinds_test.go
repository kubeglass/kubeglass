// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
)

// kindsAnswer is POST /api/v1/search's answer with how many matched, in all and of each kind.
type kindsAnswer struct {
	Data []SearchResult `json:"data"`
	Meta struct {
		Total int            `json:"total"`
		Kinds map[string]int `json:"kinds"`
	} `json:"meta"`
}

func searchKindsAnswer(t *testing.T, router http.Handler, body string, total int) kindsAnswer {
	t.Helper()
	var got kindsAnswer
	// The cache loads on first use; a search waits a little for each kind.
	for deadline := time.Now().Add(5 * time.Second); ; {
		rec := apiPost(t, router, "/api/v1/search", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", body, rec.Code, rec.Body)
		}
		got = kindsAnswer{}
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatal(err)
		}
		if got.Meta.Total == total || time.Now().After(deadline) {
			return got
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// "billing" matched 140 objects whose names all start with it: the first
// 50 were Deployments, CronJobs and Services, the first kinds of
// searchKinds, and no ConfigMap showed. "billing cm", kubectl's name for
// ConfigMaps, found nothing.
func TestSearchShowsEveryKindThatMatches(t *testing.T) {
	var objs []runtime.Object
	for i := range 60 {
		objs = append(objs, &appsv1.Deployment{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("billing-api-%02d", i), Namespace: "billing", UID: types.UID(fmt.Sprintf("d-%d", i))}})
	}
	for i := range 2 {
		objs = append(objs, &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("billing-config-%d", i), Namespace: "billing", UID: types.UID(fmt.Sprintf("c-%d", i))}})
	}
	_, router := testAPIRouter(t, objs...)

	got := searchKindsAnswer(t, router, `{"query":"billing"}`, 62)
	if len(got.Data) != defaultSearchResults || got.Meta.Total != 62 {
		t.Fatalf("billing: %d results of %d", len(got.Data), got.Meta.Total)
	}
	if got.Meta.Kinds["Deployment"] != 60 || got.Meta.Kinds["ConfigMap"] != 2 {
		t.Errorf("billing: kinds = %v", got.Meta.Kinds)
	}
	configMaps := 0
	for i, r := range got.Data {
		if r.Resource.Kind == "ConfigMap" {
			configMaps++
		}
		if i > 0 && r.Score > got.Data[i-1].Score {
			t.Errorf("billing: %s after a worse match", r.Resource.Name)
		}
	}
	if configMaps != 2 {
		t.Errorf("billing: %d ConfigMaps among %v", configMaps, names(got.Data))
	}

	for _, q := range []string{"billing cm", "cm billing", "billing configmap"} {
		got = searchKindsAnswer(t, router, fmt.Sprintf(`{"query":%q}`, q), 2)
		if n := names(got.Data); len(n) != 2 || n[0] != "ConfigMap/billing-config-0" || n[1] != "ConfigMap/billing-config-1" {
			t.Errorf("%s: %v", q, n)
		}
	}
}

// pickResults keeps every exact name, gives each kind up to searchPerKind
// of the first results, fills the rest best first, and keeps them best first.
func TestPickResults(t *testing.T) {
	result := func(kind, name string, score float64) SearchResult {
		return SearchResult{Score: score, Resource: &ResourceResult{Kind: kind, Name: name}}
	}
	var in []SearchResult
	in = append(in, result("Pod", "web", 1), result("Service", "web", 1))
	for i := range 20 {
		in = append(in, result("Deployment", fmt.Sprintf("web-%02d", i), 0.9))
	}
	for i := range 3 {
		in = append(in, result("Secret", fmt.Sprintf("web-s%d", i), 0.7))
	}
	got := pickResults(in, 15)
	if len(got) != 15 {
		t.Fatalf("%d results", len(got))
	}
	count := map[string]int{}
	for i, r := range got {
		count[r.Resource.Kind]++
		if i > 0 && r.Score > got[i-1].Score {
			t.Errorf("%s after a worse match", r.Resource.Name)
		}
	}
	// 2 exact names, 3 Secrets, and the 10 best Deployments the room left.
	if count["Pod"] != 1 || count["Service"] != 1 || count["Secret"] != 3 || count["Deployment"] != 10 {
		t.Errorf("kinds = %v", count)
	}
	if got := pickResults(in[:5], 15); len(got) != 5 {
		t.Errorf("fewer than the limit: %d", len(got))
	}
}

// kubectl's short names name their kind: "cm" is a ConfigMap, not a Pod.
func TestScoreMatch_ShortName(t *testing.T) {
	t.Parallel()
	entry := func(kind string) indexEntry {
		e := indexEntry{kind: kind, name: "settings", namespace: "shop"}
		e.searchText = buildSearchText(e)
		return e
	}
	for word, kind := range map[string]string{"cm": "ConfigMap", "svc": "Service", "deploy": "Deployment", "sts": "StatefulSet", "pvc": "PersistentVolumeClaim", "netpol": "NetworkPolicy"} {
		if s := scoreMatch(word, entry(kind)); s < 0.25 {
			t.Errorf("%s for a %s: %f", word, kind, s)
		}
		if s := scoreMatch(word, entry("Pod")); s != 0 {
			t.Errorf("%s for a Pod: %f", word, s)
		}
	}
}
