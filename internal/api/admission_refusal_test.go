// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

// A change the namespace's admission refuses is no RBAC problem: the
// error says which policy refused it and what it said, in one line.
func TestFormatResourceErrorSaysWhatAdmissionRefused(t *testing.T) {
	t.Parallel()
	pods := schema.GroupResource{Resource: "pods"}
	for _, tc := range []struct {
		err     error
		status  int
		code    string
		message string
	}{
		{
			apierrors.NewForbidden(pods, "app", errString(`violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "app" must set securityContext.allowPrivilegeEscalation=false)`)),
			http.StatusForbidden, ErrCodePodSecurityRefused,
			`Pod Security "restricted:latest" refused this change to pod "app": allowPrivilegeEscalation != false (container "app" must set securityContext.allowPrivilegeEscalation=false)`,
		},
		{
			apierrors.NewBadRequest("admission webhook \"validate.kyverno.svc-fail\" denied the request: \n\nresource Pod/shop/app was blocked due to the following policies \n\ndisallow-latest-tag:\n  validate-image-tag: 'validation error: Using a mutable image tag e.g. ''latest''\n    is not allowed.'"),
			http.StatusBadRequest, ErrCodeAdmissionRefused,
			`admission webhook "validate.kyverno.svc-fail" refused this change to pod "app": resource Pod/shop/app was blocked due to the following policies disallow-latest-tag: validate-image-tag: 'validation error: Using a mutable image tag e.g. ''latest'' is not allowed.'`,
		},
		{
			apierrors.NewForbidden(pods, "app", errString(`ValidatingAdmissionPolicy 'no-root' with binding 'no-root-binding' denied request: runAsUser 0`)),
			http.StatusForbidden, ErrCodeAdmissionRefused,
			`ValidatingAdmissionPolicy 'no-root' refused this change to pod "app": runAsUser 0`,
		},
		{
			apierrors.NewBadRequest(`admission webhook "validation.gatekeeper.sh" denied the request without explanation`),
			http.StatusBadRequest, ErrCodeAdmissionRefused,
			`admission webhook "validation.gatekeeper.sh" refused this change to pod "app"`,
		},
		{
			apierrors.NewForbidden(pods, "app", errString(`User "dev" cannot patch resource "pods/ephemeralcontainers" in API group "" in the namespace "shop"`)),
			http.StatusForbidden, ErrCodeForbidden,
			`your Kubernetes permissions do not allow access to pod "app"`,
		},
	} {
		rec := httptest.NewRecorder()
		formatResourceError(rec, httptest.NewRequest(http.MethodPost, "/", nil), tc.err, "pod", "app")
		var body ErrorResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if rec.Code != tc.status || body.Error != tc.code || body.Message != tc.message {
			t.Errorf("%v:\n got %d %s %q\nwant %d %s %q", tc.err, rec.Code, body.Error, body.Message, tc.status, tc.code, tc.message)
		}
	}
}

// When admission refuses every try, as Pod Security does for a pod whose
// own containers don't meet the namespace's level, the debug endpoint
// says what it said of the last.
func TestDebugContainerRefusedByAdmissionSaysWhy(t *testing.T) {
	t.Parallel()
	pod := restrictedPod(nil, nil)
	h, r := testFullAPIRouter(t, pod)
	cs, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}
	tries := 0
	cs.PrependReactor("patch", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		tries++
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "app",
			errString(`violates PodSecurity "restricted:latest": allowPrivilegeEscalation != false (container "app" must set securityContext.allowPrivilegeEscalation=false)`))
	})
	rec := apiPost(t, r, "/api/v1/namespaces/shop/pods/app/debug", `{"target":"app"}`)
	var body ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusForbidden || body.Error != ErrCodePodSecurityRefused || tries != len(debugSecurityContexts(pod, "app")) {
		t.Fatalf("status %d, %s after %d tries", rec.Code, rec.Body, tries)
	}
	if !strings.HasPrefix(body.Message, `Pod Security "restricted:latest" refused this change to pod "app": `) || !strings.Contains(body.Message, `container "app" must set securityContext.allowPrivilegeEscalation=false`) {
		t.Errorf("message %q", body.Message)
	}
}
