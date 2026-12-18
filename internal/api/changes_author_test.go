// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/rs/zerolog"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/changes"
)

func TestChangeAuthor(t *testing.T) {
	t.Parallel()
	ring := audit.NewRing(20)
	ring.Push(audit.Event{UserID: "alice", Context: "prod", Action: audit.ActionScale, Resource: "deployments", Namespace: "shop", Name: "web", Result: audit.ResultSuccess, Duration: 200 * time.Millisecond})
	ring.Push(audit.Event{UserID: "erin", Context: "prod", Action: audit.ActionDelete, Resource: "configmaps", Namespace: "shop", Name: "old", Result: audit.ResultSuccess})
	ring.Push(audit.Event{UserID: "bob", Context: "prod", Action: audit.ActionUpdate, Resource: "helm/releases", Namespace: "shop", Name: "store", Result: audit.ResultSuccess, Duration: 30 * time.Second})
	ring.Push(audit.Event{UserID: "mallory", Context: "prod", Action: audit.ActionUpdate, Resource: "services", Namespace: "shop", Name: "web", Result: audit.ResultDenied})
	ring.Push(audit.Event{UserID: "carol", Context: "dev", Action: audit.ActionApplyYAML, Resource: "apply", Result: audit.ResultSuccess})
	ring.Push(audit.Event{UserID: "frank", Context: "prod", Action: audit.ActionDelete, Resource: "helm/releases", Namespace: "web", Name: "podinfo", Result: audit.ResultSuccess, Duration: 5 * time.Second})
	ring.Push(audit.Event{UserID: "grace", Context: "prod", Action: audit.ActionCreate, Resource: "helm/releases", Namespace: "blog", Name: "ghost", Result: audit.ResultSuccess, Duration: 20 * time.Second})
	ring.Push(audit.Event{UserID: "heidi", ActAsUser: "deployer", ActAsGroups: []string{"ci"}, Context: "prod", Action: audit.ActionRestart, Resource: "deployments", Namespace: "shop", Name: "cart", Result: audit.ResultSuccess})
	now := time.Now()
	who := ChangeAuthor(ring)
	var batch []changes.Change
	var wants, clusters []string

	for _, tc := range []struct {
		name    string
		cluster string
		change  changes.Change
		want    string
	}{
		{"scale through KubeGlass", "prod", changes.Change{Time: now, Action: "updated", Resource: "deployments", Namespace: "shop", Name: "web", Manager: "kubeglass"}, "alice"},
		{"same object, another tool", "prod", changes.Change{Time: now, Action: "updated", Resource: "deployments", Namespace: "shop", Name: "web", Manager: "kubectl-edit"}, ""},
		{"same object, another cluster", "staging", changes.Change{Time: now, Action: "updated", Resource: "deployments", Namespace: "shop", Name: "web", Manager: "kubeglass"}, ""},
		{"long after the request", "prod", changes.Change{Time: now.Add(time.Minute), Action: "updated", Resource: "deployments", Namespace: "shop", Name: "web", Manager: "kubeglass"}, ""},
		{"delete has no manager", "prod", changes.Change{Time: now, Action: "deleted", Resource: "configmaps", Namespace: "shop", Name: "old"}, "erin"},
		{"delete isn't a scale", "prod", changes.Change{Time: now, Action: "deleted", Resource: "deployments", Namespace: "shop", Name: "web"}, ""},
		{"Helm upgrade covers its namespace", "prod", changes.Change{Time: now.Add(-20 * time.Second), Action: "updated", Resource: "deployments", Namespace: "shop", Name: "store-api", Manager: "helm"}, "bob"},
		{"Helm elsewhere", "prod", changes.Change{Time: now, Action: "updated", Resource: "deployments", Namespace: "other", Name: "x", Manager: "helm"}, ""},
		{"denied requests change nothing", "prod", changes.Change{Time: now, Action: "updated", Resource: "services", Namespace: "shop", Name: "web", Manager: "kubeglass"}, ""},
		{"apply", "dev", changes.Change{Time: now, Action: "created", Resource: "configmaps", Namespace: "a", Name: "b", Manager: "kubeglass"}, "carol"},
		{"user in the field manager", "prod", changes.Change{Time: now, Action: "created", Resource: "widgets", Namespace: "a", Name: "w", Manager: "kubeglass:dave"}, "dave"},
		{"Helm uninstall deletes the release's objects", "prod", changes.Change{Time: now.Add(-2 * time.Second), Action: "deleted", Resource: "services", Namespace: "web", Name: "podinfo", Release: "podinfo"}, "frank"},
		{"not another release's", "prod", changes.Change{Time: now.Add(-2 * time.Second), Action: "deleted", Resource: "services", Namespace: "web", Name: "redis", Release: "redis"}, ""},
		{"nor an object of no release", "prod", changes.Change{Time: now.Add(-2 * time.Second), Action: "deleted", Resource: "configmaps", Namespace: "web", Name: "cfg"}, ""},
		{"Helm install names the user", "prod", changes.Change{Time: now.Add(-10 * time.Second), Action: "created", Group: changes.HelmGroup, Resource: changes.HelmResource, Kind: changes.HelmKind, Namespace: "blog", Name: "ghost", Manager: "helm"}, "grace"},
		// As the Audit log says it, and actorName for Argo CD and Alertmanager.
		{"made with Act As names both", "prod", changes.Change{Time: now, Action: "updated", Resource: "deployments", Namespace: "shop", Name: "cart", Manager: "kubeglass"}, "heidi as deployer"},
	} {
		if got := who(tc.cluster, []changes.Change{tc.change}); len(got) != 1 || got[0] != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
		batch = append(batch, tc.change)
		wants = append(wants, tc.want)
		clusters = append(clusters, tc.cluster)
	}

	// Asked together, each change still gets its own author.
	var prod []changes.Change
	var prodWants []string
	for i, c := range batch {
		if clusters[i] == "prod" {
			prod = append(prod, c)
			prodWants = append(prodWants, wants[i])
		}
	}
	if got := who("prod", prod); !slices.Equal(got, prodWants) {
		t.Errorf("together: got %q, want %q", got, prodWants)
	}
}

// A bulk delete through kubectl asks about thousands of changes that no
// request made, against a full audit ring. Reading the ring once for them
// all, as the timeline does, rather than once a change:
//
//	go test ./internal/api -run '^$' -bench ChangeAuthor -benchmem
func BenchmarkChangeAuthor(b *testing.B) {
	ring := audit.NewRing(authorScan)
	for i := range authorScan {
		ring.Push(audit.Event{UserID: "bob", Context: "prod", Action: audit.ActionDelete, Resource: "secrets", Namespace: "other", Name: fmt.Sprintf("s-%d", i), Result: audit.ResultSuccess})
	}
	now := time.Now()
	deleted := make([]changes.Change, 3000)
	for i := range deleted {
		deleted[i] = changes.Change{Time: now, Action: "deleted", Resource: "configmaps", Namespace: "shop", Name: fmt.Sprintf("cm-%d", i)}
	}
	who := ChangeAuthor(ring)
	b.Run("once a change", func(b *testing.B) {
		for b.Loop() {
			for i := range deleted {
				who("prod", deleted[i:i+1])
			}
		}
	})
	b.Run("once a request", func(b *testing.B) {
		for b.Loop() {
			who("prod", deleted)
		}
	})
}

// What KubeGlass's audit log tells the change log: deletes of any kind by
// the user who made them, and Helm uninstalls; nothing else.
func TestAuditedChanges(t *testing.T) {
	t.Parallel()
	mgr := changes.NewManager(t.Context(), func(string) (dynamic.Interface, error) { return nil, errors.New("no cluster in this test") }, nil, zerolog.Nop())
	record := AuditedChanges(mgr)
	at := time.Date(2026, 10, 11, 9, 0, 0, 0, time.UTC)
	ev := func(e audit.Event) audit.StoredEvent {
		e.Context, e.UserID = "prod", "alice"
		if e.Result == "" {
			e.Result = audit.ResultSuccess
		}
		return audit.StoredEvent{Timestamp: at, Event: e}
	}
	record(ev(audit.Event{Action: audit.ActionDelete, Resource: "pods", Namespace: "shop", Name: "web-1", Details: map[string]string{"kind": "Pod", "group": ""}}))
	record(ev(audit.Event{Action: audit.ActionDelete, APIGroup: "batch", Resource: "jobs", Namespace: "shop", Name: "backup", Details: map[string]string{"kind": "Job", "group": "batch"}}))
	record(ev(audit.Event{Action: audit.ActionDelete, Resource: "helm/releases", Namespace: "shop", Name: "podinfo"}))
	record(ev(audit.Event{Action: audit.ActionDelete, Resource: "configmaps", Namespace: "shop", Name: "cfg", ActAsUser: "bob", ActAsGroups: []string{"developers"}, Details: map[string]string{"kind": "ConfigMap", "group": ""}}))
	// Not deletes of objects, or not done.
	record(ev(audit.Event{Action: audit.ActionDelete, Resource: "pods", Namespace: "shop", Name: "web-2", Result: audit.ResultDenied, Details: map[string]string{"kind": "Pod"}}))
	record(ev(audit.Event{Action: audit.ActionDelete, Resource: "portforward/abc"}))
	record(ev(audit.Event{Action: "cancel_drain", Resource: "nodes", Name: "n1"}))
	record(ev(audit.Event{Action: audit.ActionScale, Resource: "deployments", Namespace: "shop", Name: "web"}))

	got, total := mgr.Log("prod").Query(changes.Filter{}, 10)
	if total != 4 {
		t.Fatalf("got %d changes: %+v, want four", total, got)
	}
	byName := map[string]changes.Change{}
	for _, c := range got {
		want := "alice"
		if c.Name == "cfg" {
			// Made with Act As: the Audit log's "alice as bob".
			want = "alice as bob"
		}
		if c.Action != "deleted" || c.User != want || c.Source != changes.SourceAudit || !c.Time.Equal(at) {
			t.Errorf("change = %+v, want a delete by %s from the audit log", c, want)
		}
		byName[c.Name] = c
	}
	if c := byName["web-1"]; c.Kind != "Pod" || c.Resource != "pods" || c.Group != "" || c.Manager != "kubeglass" {
		t.Errorf("pod = %+v", c)
	}
	if c := byName["backup"]; c.Kind != "Job" || c.Group != "batch" {
		t.Errorf("job = %+v", c)
	}
	if c := byName["podinfo"]; c.Kind != changes.HelmKind || c.Group != changes.HelmGroup || c.Resource != changes.HelmResource || c.Manager != "helm" || c.NoRevert != changes.NoRevertHelm {
		t.Errorf("uninstall = %+v", c)
	}
}
