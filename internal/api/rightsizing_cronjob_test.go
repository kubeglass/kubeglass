// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/metadata"
	"k8s.io/client-go/rest"
	"k8s.io/utils/ptr"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// jobPod is a running pod of Job job.
func jobPod(ns, name, job string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name, OwnerReferences: []metav1.OwnerReference{{APIVersion: "batch/v1", Kind: "Job", Name: job, Controller: ptr.To(true)}}},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "app", Image: "busybox"}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

// job is Job name, a run of CronJob cron when it isn't empty.
func job(ns, name, cron string) *batchv1.Job {
	j := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name}}
	if cron != "" {
		j.OwnerReferences = []metav1.OwnerReference{{APIVersion: "batch/v1", Kind: "CronJob", Name: cron, Controller: ptr.To(true)}}
	}
	return j
}

// jobMeta is Job name's metadata, a run of CronJob cron when it isn't empty.
func jobMeta(ns, name, cron string) metav1.PartialObjectMetadata {
	j := job(ns, name, cron)
	return metav1.PartialObjectMetadata{TypeMeta: metav1.TypeMeta{APIVersion: "batch/v1", Kind: "Job"}, ObjectMeta: j.ObjectMeta}
}

// jobsInPages serves the Jobs' metadata two at a time, with continue
// tokens, as an API server pages a list; lists records the requests.
func jobsInPages(t *testing.T, jobs []metav1.PartialObjectMetadata) (lists *[]string) {
	t.Helper()
	var mu sync.Mutex
	asked := []string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		asked = append(asked, r.URL.Path+"?"+r.URL.RawQuery+" "+r.Header.Get("Accept"))
		mu.Unlock()
		from, _ := strconv.Atoi(r.URL.Query().Get("continue"))
		to := min(from+2, len(jobs))
		out := metav1.PartialObjectMetadataList{TypeMeta: metav1.TypeMeta{APIVersion: "meta.k8s.io/v1", Kind: "PartialObjectMetadataList"}, Items: jobs[from:to]}
		if to < len(jobs) {
			out.Continue = strconv.Itoa(to)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(out)
	}))
	t.Cleanup(srv.Close)
	old := metadataClientFor
	metadataClientFor = func(*k8s.Clients) (metadata.Interface, error) {
		return metadata.NewForConfig(&rest.Config{Host: srv.URL})
	}
	t.Cleanup(func() { metadataClientFor = old })
	return &asked
}

// Rightsizing listed every run of CronJob tick as a workload of its own
// (tick-29878934 / tick, tick-29878935 / tick, …), each "Job · No requests",
// though a Job's pod template can't be changed: the change to make is to
// the CronJob's jobTemplate. Its runs are one row for the CronJob; a Job of
// no CronJob keeps its own. The Jobs are read as metadata, a page at a
// time: a cluster that keeps thousands of finished Jobs sent megabytes.
func TestHandleRightsizing_GivesACronJobsRunsOneRow(t *testing.T) {
	// Not parallel: it replaces metadataClientFor.
	lists := jobsInPages(t, []metav1.PartialObjectMetadata{
		jobMeta("shop", "tick-29878934", "tick"), jobMeta("shop", "tick-29878935", "tick"), jobMeta("shop", "migrate", ""),
	})
	objs := []runtime.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
		jobPod("shop", "tick-29878934-abcde", "tick-29878934"), jobPod("shop", "tick-29878935-fghij", "tick-29878935"),
		jobPod("shop", "migrate-klmno", "migrate"),
	}
	h := testAPIHandler(t, objs...)
	rec := httptest.NewRecorder()
	h.HandleRightsizing(rec, httptest.NewRequest(http.MethodGet, "/api/v1/rightsizing?namespace=shop", nil))
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data RightsizingResponse `json:"data"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for _, r := range recsFor(resp.Data.Recommendations, "app", "no-requests") {
		if r.Owner == nil {
			t.Fatalf("a row without its workload: %+v", r)
		}
		got[r.Owner.Kind+"/"+r.Owner.Name] = r.Pods
	}
	if len(got) != 2 || got["CronJob/tick"] != 2 || got["Job/migrate"] != 1 {
		t.Errorf("rows = %v, want CronJob/tick with 2 pods and Job/migrate with 1", got)
	}
	if resp.Data.Summary.NoRequests != 2 {
		t.Errorf("summary = %+v, want 2 without requests", resp.Data.Summary)
	}
	// Metadata only, a page at a time.
	if len(*lists) != 2 || !strings.Contains((*lists)[0], "limit=500") || !strings.Contains((*lists)[1], "continue=2") || !strings.Contains((*lists)[0], "as=PartialObjectMetadataList") {
		t.Errorf("lists = %q, want two pages of metadata", *lists)
	}
}

// Without the Jobs, as for a user who may not list them, each run keeps its row.
func TestAnalyzeRightsizing_JobsOfNoKnownCronJob(t *testing.T) {
	t.Parallel()
	pods := []corev1.Pod{*jobPod("shop", "tick-1-a", "tick-1"), *jobPod("shop", "tick-2-b", "tick-2")}
	resp := analyzeRightsizing(pods, nil, nil, 50, nil)
	if n := len(recsFor(resp.Recommendations, "app", "no-requests")); n != 2 {
		t.Errorf("%d rows, want one per Job", n)
	}
	resp = analyzeRightsizing(pods, nil, nil, 50, map[string]string{"shop/tick-1": "tick", "shop/tick-2": "tick"})
	if rows := recsFor(resp.Recommendations, "app", "no-requests"); len(rows) != 1 || rows[0].Owner.Kind != "CronJob" || rows[0].Owner.APIVersion != "batch/v1" || rows[0].Pods != 2 {
		t.Errorf("rows = %+v, want one for CronJob tick", rows)
	}
}

// Each Rightsizing read built a metadata client of its own, with its own
// connections; the clients for an identity are kept, as userClients and
// userMetricsServer keep theirs.
func TestMetadataClientIsKeptPerIdentity(t *testing.T) {
	t.Parallel()
	mine := &k8s.Clients{Context: "kind", User: "jane", Config: &rest.Config{Host: "https://kind.invalid"}}
	first, err := userMetadataClient(mine)
	if err != nil {
		t.Fatal(err)
	}
	if again, _ := userMetadataClient(mine); again != first {
		t.Error("a second read built another client for the same identity")
	}
	other := &k8s.Clients{Context: "kind", User: "bob", Config: &rest.Config{Host: "https://kind.invalid"}}
	if theirs, _ := userMetadataClient(other); theirs == first {
		t.Error("another identity got jane's client")
	}
}
