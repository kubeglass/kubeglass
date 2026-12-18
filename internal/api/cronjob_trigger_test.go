// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Every run by hand gets its own valid name, however long the CronJob's
// name is (up to the 52 characters Kubernetes allows): the CronJob's name
// is cut, never the time.
func TestManualJobName(t *testing.T) {
	t.Parallel()
	now := time.Unix(1_760_000_000, 0)
	for n := 1; n <= 52; n++ {
		// With dots, the cut can fall right after one.
		for _, cron := range []string{strings.Repeat("a", n), strings.Repeat("ab.", n)[:n]} {
			cron = strings.TrimRight(cron, ".")
			first, second := manualJobName(cron, now), manualJobName(cron, now.Add(time.Second))
			if first == second {
				t.Errorf("%q: runs a second apart share the name %q", cron, first)
			}
			for _, name := range []string{first, second} {
				if len(name) > validation.DNS1123LabelMaxLength {
					t.Errorf("%q: %q is %d characters, more than 63", cron, name, len(name))
				}
				if errs := validation.IsDNS1123Subdomain(name); len(errs) > 0 {
					t.Errorf("%q: %q is not a valid name: %v", cron, name, errs)
				}
			}
		}
	}
	if got := manualJobName("nightly", now); got != "nightly-manual-1760000000" {
		t.Errorf("short name = %q, want nightly-manual-1760000000", got)
	}
}

func TestTriggerCronJob_LongName(t *testing.T) {
	t.Parallel()
	name := strings.Repeat("backup-", 7) + "abc" // 52 characters
	cron := &batchv1.CronJob{
		TypeMeta:   metav1.TypeMeta{APIVersion: "batch/v1", Kind: "CronJob"},
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"},
	}
	_, router := testAPIRouter(t, cron)
	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/"+name+"/trigger", "")
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data struct {
			Job string `json:"job"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^backup-.*-manual-\d{10}$`).MatchString(resp.Data.Job) || len(resp.Data.Job) > 63 {
		t.Errorf("job = %q, want the CronJob's name cut and the whole time kept", resp.Data.Job)
	}
}

// Run now makes the Job kubectl create job --from=cronjob makes: the
// template's labels and annotations, cronjob.kubernetes.io/instantiate:
// manual, and the CronJob as its controller, so the CronJob controller
// counts it in its history limits and selectors on the template's labels
// find it. BlockOwnerDeletion stays unset, as kubectl leaves it: it would
// need update on cronjobs/finalizers where OwnerReferencesPermissionEnforcement
// is on.
func TestTriggerCronJob_MakesTheJobKubectlMakes(t *testing.T) {
	t.Parallel()
	cron := &batchv1.CronJob{
		ObjectMeta: metav1.ObjectMeta{Name: "report", Namespace: "default", UID: "uid-cron"},
		Spec: batchv1.CronJobSpec{JobTemplate: batchv1.JobTemplateSpec{
			ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"team": "billing"}, Annotations: map[string]string{"owner": "ops"}},
		}},
	}
	h, router := testAPIRouter(t, cron)
	rec := apiPost(t, router, "/api/v1/namespaces/default/cronjobs/report/trigger", "")
	requireStatus(t, rec, http.StatusOK)
	var resp struct {
		Data struct {
			Job string `json:"job"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	job, err := h.kubeManager.Clientset().BatchV1().Jobs("default").Get(context.Background(), resp.Data.Job, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if job.Labels["team"] != "billing" || job.Labels["kubeglass.io/cronjob"] != "report" {
		t.Errorf("labels = %v, want the template's and kubeglass.io/cronjob", job.Labels)
	}
	if job.Annotations["owner"] != "ops" || job.Annotations["cronjob.kubernetes.io/instantiate"] != "manual" {
		t.Errorf("annotations = %v, want the template's and cronjob.kubernetes.io/instantiate: manual", job.Annotations)
	}
	ref := metav1.GetControllerOf(job)
	if ref == nil || ref.UID != "uid-cron" || ref.Kind != "CronJob" || ref.BlockOwnerDeletion != nil {
		t.Errorf("controller = %+v, want the CronJob, without BlockOwnerDeletion", ref)
	}
}
