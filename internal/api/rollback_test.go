// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
)

func rollbackFixture(t *testing.T) (*fake.Clientset, http.Handler) {
	t.Helper()
	labels := map[string]string{"app": "web"}
	template := func(hash string, env ...corev1.EnvVar) corev1.PodTemplateSpec {
		l := map[string]string{"app": "web"}
		if hash != "" {
			l[appsv1.DefaultDeploymentUniqueLabelKey] = hash
		}
		return corev1.PodTemplateSpec{
			ObjectMeta: metav1.ObjectMeta{Labels: l},
			Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Image: "web:1", Env: env}}},
		}
	}
	release := corev1.EnvVar{Name: "RELEASE", Value: "two"}
	owner := []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: types.UID("d1")}}
	rs := func(name, revision, hash string, env ...corev1.EnvVar) *appsv1.ReplicaSet {
		return &appsv1.ReplicaSet{
			ObjectMeta: metav1.ObjectMeta{
				Name: name, Namespace: "shop", Labels: labels, OwnerReferences: owner,
				Annotations: map[string]string{revisionAnnotation: revision},
			},
			Spec: appsv1.ReplicaSetSpec{Selector: &metav1.LabelSelector{MatchLabels: labels}, Template: template(hash, env...)},
		}
	}
	dep := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop", UID: types.UID("d1"), Annotations: map[string]string{revisionAnnotation: "2"}},
		Spec:       appsv1.DeploymentSpec{Selector: &metav1.LabelSelector{MatchLabels: labels}, Template: template("", release)},
	}
	h, router := testAPIRouter(t, dep, rs("web-aaa", "1", "aaa"), rs("web-bbb", "2", "bbb", release))
	return h.kubeManager.Clientset().(*fake.Clientset), router
}

// Rolling back to a revision without an env var removes it. A strategic
// merge of the old template would keep the current env, so nothing would
// change.
func TestRollbackDeployment_ReplacesTemplate(t *testing.T) {
	t.Parallel()
	cs, router := rollbackFixture(t)

	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/deployments/web/rollback", `{"revision":1}`), http.StatusOK)

	dep, err := cs.AppsV1().Deployments("shop").Get(context.Background(), "web", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if env := dep.Spec.Template.Spec.Containers[0].Env; len(env) != 0 {
		t.Errorf("env after rollback to revision 1 = %v, want none", env)
	}
	if _, ok := dep.Spec.Template.Labels[appsv1.DefaultDeploymentUniqueLabelKey]; ok {
		t.Error("the template kept the ReplicaSet's pod-template-hash label")
	}
}

func TestRollbackDeployment_RefusesCurrentRevision(t *testing.T) {
	t.Parallel()
	_, router := rollbackFixture(t)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/deployments/web/rollback", `{"revision":2}`), http.StatusConflict)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/deployments/web/rollback", `{"revision":9}`), http.StatusNotFound)
}

// A paused Deployment makes no new ReplicaSet, so a restart or a rollback
// would wait, unseen, until someone resumes it. Both are refused, as
// kubectl rollout restart and undo refuse them, and nothing is patched.
func TestPausedDeployment_RefusesRestartAndRollback(t *testing.T) {
	t.Parallel()
	cs, router := rollbackFixture(t)
	ctx := context.Background()
	dep, err := cs.AppsV1().Deployments("shop").Get(ctx, "web", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	dep.Spec.Paused = true
	if _, err := cs.AppsV1().Deployments("shop").Update(ctx, dep, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	cs.ClearActions()

	for _, path := range []string{"/api/v1/namespaces/shop/deployments/web/restart", "/api/v1/namespaces/shop/deployments/web/rollback"} {
		body := ""
		if strings.HasSuffix(path, "rollback") {
			body = `{"revision":1}`
		}
		rec := apiPost(t, router, path, body)
		requireStatus(t, rec, http.StatusConflict)
		var resp struct {
			Error, Message string
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &resp)
		if resp.Error != ErrCodeDeploymentPaused || !strings.Contains(resp.Message, "resume") {
			t.Errorf("%s: %s %q, want %s saying to resume it", path, resp.Error, resp.Message, ErrCodeDeploymentPaused)
		}
	}
	for _, a := range cs.Actions() {
		if a.GetVerb() == "patch" || a.GetVerb() == "update" {
			t.Errorf("a refused change still sent %s %s", a.GetVerb(), a.GetResource().Resource)
		}
	}
}
