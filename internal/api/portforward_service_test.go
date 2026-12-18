// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

func servicePod(name string, ready bool) *corev1.Pod {
	status := corev1.ConditionFalse
	if ready {
		status = corev1.ConditionTrue
	}
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop", Labels: map[string]string{"app": "web"}},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: "web", Ports: []corev1.ContainerPort{{Name: "http", ContainerPort: 8080}}}}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning, Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: status}}},
	}
}

// Forwarding to a Service sent the Service name as a pod name. Now it goes
// to a ready pod behind the Service, on the port the Service targets.
func TestPodForService(t *testing.T) {
	t.Parallel()
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"},
		Spec: corev1.ServiceSpec{
			Selector: map[string]string{"app": "web"},
			Ports: []corev1.ServicePort{
				{Name: "http", Port: 80, TargetPort: intstr.FromString("http")},
				{Name: "metrics", Port: 9090, TargetPort: intstr.FromInt32(9100)},
				{Name: "same", Port: 7000},
			},
		},
	}
	cs := fake.NewClientset(svc, servicePod("web-starting", false), servicePod("web-ready", true))

	for port, want := range map[int]int{80: 8080, 9090: 9100, 7000: 7000} {
		pod, got, err := podForService(context.Background(), cs, "shop", "web", port)
		if err != nil || pod != "web-ready" || got != want {
			t.Errorf("port %d: got %s:%d, %v; want web-ready:%d", port, pod, got, err, want)
		}
	}
	var bad *servicePortError
	if _, _, err := podForService(context.Background(), cs, "shop", "web", 443); !errors.As(err, &bad) {
		t.Errorf("unknown port: err = %v, want a servicePortError", err)
	}
}

func TestPortForward_ServiceWithoutReadyPods(t *testing.T) {
	t.Parallel()
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop"},
		Spec:       corev1.ServiceSpec{Selector: map[string]string{"app": "web"}, Ports: []corev1.ServicePort{{Port: 80}}},
	}
	_, router := testAPIRouter(t, svc, servicePod("web-starting", false))
	rec := apiPost(t, router, "/api/v1/namespaces/shop/portforward", `{"serviceName":"web","remotePort":80,"localPort":0}`)
	requireStatus(t, rec, http.StatusUnprocessableEntity)
	requireStatus(t, apiPost(t, router, "/api/v1/namespaces/shop/portforward", `{"remotePort":80}`), http.StatusBadRequest)
}

// A forward belongs to who started it: other users neither see nor stop
// it, KubeGlass admins do both.
func TestPortForwards_BelongToWhoStartedThem(t *testing.T) {
	t.Parallel()
	h := testAPIHandler(t)
	h.config.AuthMode = "oidc"
	h.config.AdminGroups = "kubeglass-admins"
	for _, owner := range []string{"alice", "bob"} {
		h.portForwardRegistry["pf-"+owner] = &activePortForward{ID: "pf-" + owner, Owner: owner, stopChan: make(chan struct{})}
	}
	as := func(r *http.Request, user string, groups ...string) *http.Request {
		ctx := context.WithValue(r.Context(), middleware.ContextKeyUserID, user)
		return r.WithContext(context.WithValue(ctx, middleware.ContextKeyUserGroups, groups))
	}
	list := func(user string, groups ...string) []string {
		rec := httptest.NewRecorder()
		h.handleListPortForwards(rec, as(httptest.NewRequest(http.MethodGet, "/api/v1/portforwards", nil), user, groups...))
		var body struct{ Data []portForwardView }
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		var ids []string
		for _, f := range body.Data {
			ids = append(ids, f.ID+"@"+f.Owner)
		}
		slices.Sort(ids)
		return ids
	}
	stop := func(id, user string, groups ...string) int {
		r := as(httptest.NewRequest(http.MethodDelete, "/api/v1/portforward/"+id, nil), user, groups...)
		r.SetPathValue("id", id)
		rec := httptest.NewRecorder()
		h.handleStopPortForward(rec, r)
		return rec.Code
	}

	if got := list("alice"); !slices.Equal(got, []string{"pf-alice@alice"}) {
		t.Errorf("alice lists %v, want only her own", got)
	}
	if code := stop("pf-bob", "alice"); code != http.StatusNotFound {
		t.Errorf("alice stopping bob's forward = %d, want 404", code)
	}
	if _, ok := h.portForwardRegistry["pf-bob"]; !ok {
		t.Fatal("alice stopped bob's forward")
	}
	if got := list("root", "kubeglass-admins"); !slices.Equal(got, []string{"pf-alice@alice", "pf-bob@bob"}) {
		t.Errorf("an admin lists %v, want every forward", got)
	}
	if code := stop("pf-bob", "root", "kubeglass-admins"); code != http.StatusOK {
		t.Errorf("an admin stopping bob's forward = %d, want 200", code)
	}
	if code := stop("pf-alice", "alice"); code != http.StatusOK {
		t.Errorf("alice stopping her own forward = %d, want 200", code)
	}
	if len(h.portForwardRegistry) != 0 {
		t.Errorf("forwards left: %v", h.portForwardRegistry)
	}
}
