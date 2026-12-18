// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes/fake"
	ktesting "k8s.io/client-go/testing"
)

// Admission levels debugAdds' fake API server enforces.
const (
	admitAll        = "privileged" // Pod Security privileged, or none
	admitBaseline   = "baseline"   // root, but no SYS_PTRACE
	admitRestricted = "restricted" // non-root, no capabilities, no privilege escalation, RuntimeDefault seccomp
	admitNoRoot     = "no-root"    // a policy webhook that refuses root only
)

// debugAdds runs the debug endpoint against a fake API server that admits
// what level allows, and returns each ephemeral container it was asked to
// add and the response. It adds them as kubectl debug does, with a
// strategic merge patch of pods/ephemeralcontainers (RBAC's patch verb,
// which the UI's pod:debug check asks about); an update of the subresource
// fails the test.
func debugAdds(t *testing.T, level, body string) ([]corev1.EphemeralContainer, *httptest.ResponseRecorder) {
	t.Helper()
	return debugAddsTo(t, nil, level, body)
}

// debugAddsTo is debugAdds for pod (shop/app, its container app), or for
// testK8sObjects' web-frontend-abc12-x1 when pod is nil.
func debugAddsTo(t *testing.T, pod *corev1.Pod, level, body string) ([]corev1.EphemeralContainer, *httptest.ResponseRecorder) {
	t.Helper()
	objs, path := testK8sObjects(), "/api/v1/namespaces/default/pods/web-frontend-abc12-x1/debug"
	if pod != nil {
		objs, path = []runtime.Object{pod}, "/api/v1/namespaces/"+pod.Namespace+"/pods/"+pod.Name+"/debug"
	}
	h, r := testFullAPIRouter(t, objs...)
	cs, ok := h.kubeManager.Clientset().(*fake.Clientset)
	if !ok {
		t.Fatal("expected fake clientset")
	}
	var asked []corev1.EphemeralContainer
	cs.PrependReactor("update", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		if action.GetSubresource() == "ephemeralcontainers" {
			t.Error("the debug container was added with an update, which RBAC grants as update, not patch")
		}
		return false, nil, nil
	})
	cs.PrependReactor("patch", "pods", func(action ktesting.Action) (bool, runtime.Object, error) {
		if action.GetSubresource() != "ephemeralcontainers" {
			return false, nil, nil
		}
		p := action.(ktesting.PatchAction)
		if p.GetPatchType() != types.StrategicMergePatchType {
			t.Errorf("patch type %s, want a strategic merge patch", p.GetPatchType())
		}
		var patch struct {
			Spec struct {
				EphemeralContainers []corev1.EphemeralContainer `json:"ephemeralContainers"`
			} `json:"spec"`
		}
		if err := json.Unmarshal(p.GetPatch(), &patch); err != nil || len(patch.Spec.EphemeralContainers) != 1 {
			t.Fatalf("patch %s: want the one container to add (%v)", p.GetPatch(), err)
		}
		ec := patch.Spec.EphemeralContainers[0]
		asked = append(asked, ec)
		var podSC *corev1.PodSecurityContext
		if pod != nil {
			podSC = pod.Spec.SecurityContext
		}
		if err := admissionRefuses(level, p.GetName(), podSC, ec); err != nil {
			return true, nil, err
		}
		return true, &corev1.Pod{}, nil
	})
	return asked, apiPost(t, r, path, body)
}

// admissionRefuses is what the fake API server's admission says of ec at
// level, worded as Pod Security and a Kyverno webhook word it, or nil.
// Pod Security reads runAsNonRoot, runAsUser and seccompProfile from the
// pod too.
func admissionRefuses(level, pod string, podSC *corev1.PodSecurityContext, ec corev1.EphemeralContainer) error {
	sc := ec.SecurityContext
	if sc == nil {
		sc = &corev1.SecurityContext{}
	}
	if podSC == nil {
		podSC = &corev1.PodSecurityContext{}
	}
	added := sc.Capabilities != nil && len(sc.Capabilities.Add) > 0
	uid := sc.RunAsUser
	if uid == nil {
		uid = podSC.RunAsUser
	}
	root := uid != nil && *uid == 0
	pods := schema.GroupResource{Resource: "pods"}
	var why []string
	switch level {
	case admitBaseline:
		if added {
			why = append(why, `non-default capabilities (container "`+ec.Name+`" must not include "SYS_PTRACE" in securityContext.capabilities.add)`)
		}
	case admitRestricted:
		if sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation {
			why = append(why, `allowPrivilegeEscalation != false (container "`+ec.Name+`" must set securityContext.allowPrivilegeEscalation=false)`)
		}
		if added || sc.Capabilities == nil || len(sc.Capabilities.Drop) != 1 || sc.Capabilities.Drop[0] != "ALL" {
			why = append(why, `unrestricted capabilities (container "`+ec.Name+`" must set securityContext.capabilities.drop=["ALL"])`)
		}
		nonRoot := sc.RunAsNonRoot
		if nonRoot == nil {
			nonRoot = podSC.RunAsNonRoot
		}
		if nonRoot == nil || !*nonRoot {
			why = append(why, `runAsNonRoot != true (pod or container "`+ec.Name+`" must set securityContext.runAsNonRoot=true)`)
		}
		if root {
			why = append(why, `runAsUser=0 (container "`+ec.Name+`" must not set runAsUser=0)`)
		}
		seccomp := sc.SeccompProfile
		if seccomp == nil {
			seccomp = podSC.SeccompProfile
		}
		if seccomp == nil || seccomp.Type != corev1.SeccompProfileTypeRuntimeDefault && seccomp.Type != corev1.SeccompProfileTypeLocalhost {
			why = append(why, `seccompProfile (pod or container "`+ec.Name+`" must set securityContext.seccompProfile.type to "RuntimeDefault" or "Localhost")`)
		}
	case admitNoRoot:
		if root {
			return apierrors.NewBadRequest(`admission webhook "validate.kyverno.svc-fail" denied the request: running as root is not allowed`)
		}
	}
	if len(why) > 0 {
		return apierrors.NewForbidden(pods, pod, errString(`violates PodSecurity "`+level+`:latest": `+strings.Join(why, ", ")))
	}
	return nil
}

type errString string

func (e errString) Error() string { return string(e) }

func readsTargetFiles(t *testing.T, rec *httptest.ResponseRecorder) bool {
	t.Helper()
	var resp struct {
		Data DebugPodResponse `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || resp.Data.ContainerName == "" {
		t.Fatalf("response %s: %v", rec.Body, err)
	}
	return resp.Data.ReadsTargetFiles
}

// Where admission allows it, the debug container runs as root with
// SYS_PTRACE: a pod-level runAsUser (65532 in distroless images) would
// otherwise apply to it and keep the capability from working, and its
// shell couldn't read the target's files.
func TestDebugContainerRunsAsRootWithPtraceWhereAllowed(t *testing.T) {
	t.Parallel()
	asked, rec := debugAdds(t, admitAll, `{"target":"web"}`)
	if rec.Code != http.StatusCreated || len(asked) != 1 {
		t.Fatalf("status %d, %d tries", rec.Code, len(asked))
	}
	sc := asked[0].SecurityContext
	if sc == nil || sc.RunAsUser == nil || *sc.RunAsUser != 0 || sc.RunAsNonRoot == nil || *sc.RunAsNonRoot {
		t.Fatalf("security context %+v, want runAsUser 0 and runAsNonRoot false", sc)
	}
	if caps := sc.Capabilities.Add; len(caps) != 1 || caps[0] != "SYS_PTRACE" {
		t.Errorf("capabilities %v, want SYS_PTRACE", caps)
	}
	if !readsTargetFiles(t, rec) {
		t.Error("the response should say the debug container reads the target's files")
	}
}

// Where admission refuses that, the debug container asks for less, as far
// as what Pod Security restricted allows, and the response says it may not
// read the files.
func TestDebugContainerAsksForLessWhereAdmissionRefuses(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		level string
		tries int
		last  string
	}{
		{admitBaseline, 3, "none"},
		{admitRestricted, 4, "restricted"},
		{admitNoRoot, 2, "ptrace"},
	} {
		asked, rec := debugAdds(t, tc.level, `{"target":"web"}`)
		if rec.Code != http.StatusCreated || len(asked) != tc.tries {
			t.Errorf("%s: status %d after %d tries, want 201 after %d", tc.level, rec.Code, len(asked), tc.tries)
			continue
		}
		last := asked[len(asked)-1]
		got := "none"
		if sc := last.SecurityContext; sc != nil {
			got = "other"
			if sc.RunAsUser == nil && sc.Capabilities != nil && len(sc.Capabilities.Add) == 1 && sc.Capabilities.Add[0] == "SYS_PTRACE" {
				got = "ptrace"
			}
			if sc.Capabilities != nil && len(sc.Capabilities.Drop) == 1 && sc.Capabilities.Drop[0] == "ALL" {
				got = "restricted"
			}
		}
		if got != tc.last || last.TargetContainerName != "web" {
			t.Errorf("%s: last try %+v, want %s", tc.level, last, tc.last)
		}
		if readsTargetFiles(t, rec) {
			t.Errorf("%s: the response says it reads the target's files", tc.level)
		}
	}
}

func restrictedPod(podSC *corev1.PodSecurityContext, appSC *corev1.SecurityContext) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "app", Namespace: "shop"},
		Spec: corev1.PodSpec{
			SecurityContext: podSC,
			Containers:      []corev1.Container{{Name: "app", Image: "gcr.io/distroless/static:nonroot", SecurityContext: appSC}},
		},
	}
}

// Pod Security restricted admits a debug container that runs as a user
// other than root, with no capabilities, no privilege escalation and the
// runtime's seccomp profile. It runs as the target's user and group where
// the pod's spec names them, and can then read the target's files (the
// kernel lets a process of the same user and group read /proc/1/root);
// otherwise as 65532, the nonroot user of distroless and Chainguard images,
// since an image such as busybox runs as root and runAsNonRoot would keep
// it from starting.
func TestDebugContainerUnderPodSecurityRestricted(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name       string
		pod        *corev1.Pod
		body       string
		tries      int
		uid, gid   *int64
		readsFiles bool
	}{
		{"no user in the spec", restrictedPod(nil, nil), `{"target":"app"}`, 4, int64Ptr(65532), int64Ptr(65532), false},
		{"the pod's user and group", restrictedPod(&corev1.PodSecurityContext{RunAsUser: int64Ptr(1000), RunAsGroup: int64Ptr(1000)}, nil), `{"target":"app"}`, 4, int64Ptr(1000), int64Ptr(1000), true},
		{"the target's own user", restrictedPod(&corev1.PodSecurityContext{RunAsUser: int64Ptr(1000), RunAsGroup: int64Ptr(3000)}, &corev1.SecurityContext{RunAsUser: int64Ptr(2000)}), `{"target":"app"}`, 4, int64Ptr(2000), int64Ptr(3000), true},
		// The group then comes from the image, as the target's does.
		{"a user but no group", restrictedPod(&corev1.PodSecurityContext{RunAsUser: int64Ptr(1000)}, nil), `{"target":"app"}`, 4, int64Ptr(1000), nil, false},
		{"no target", restrictedPod(nil, nil), `{}`, 2, int64Ptr(65532), int64Ptr(65532), false},
	} {
		asked, rec := debugAddsTo(t, tc.pod, admitRestricted, tc.body)
		if rec.Code != http.StatusCreated || len(asked) != tc.tries {
			t.Errorf("%s: status %d after %d tries, want 201 after %d (%s)", tc.name, rec.Code, len(asked), tc.tries, rec.Body)
			continue
		}
		sc := asked[len(asked)-1].SecurityContext
		if sc == nil || sc.AllowPrivilegeEscalation == nil || *sc.AllowPrivilegeEscalation || sc.RunAsNonRoot == nil || !*sc.RunAsNonRoot ||
			sc.SeccompProfile == nil || sc.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault ||
			sc.Capabilities == nil || len(sc.Capabilities.Add) != 0 || len(sc.Capabilities.Drop) != 1 || sc.Capabilities.Drop[0] != "ALL" {
			t.Errorf("%s: security context %+v, want what restricted allows", tc.name, sc)
			continue
		}
		if !sameID(sc.RunAsUser, tc.uid) || !sameID(sc.RunAsGroup, tc.gid) {
			t.Errorf("%s: runs as %s:%s, want %s:%s", tc.name, idText(sc.RunAsUser), idText(sc.RunAsGroup), idText(tc.uid), idText(tc.gid))
		}
		if got := readsTargetFiles(t, rec); got != tc.readsFiles {
			t.Errorf("%s: readsTargetFiles %v, want %v", tc.name, got, tc.readsFiles)
		}
	}
}

// Under baseline the debug container runs as the pod's user, and so reads
// the target's files when the pod names the user and group they share.
func TestDebugContainerReadsFilesAsThePodsUser(t *testing.T) {
	t.Parallel()
	pod := restrictedPod(&corev1.PodSecurityContext{RunAsUser: int64Ptr(1000), RunAsGroup: int64Ptr(1000)}, nil)
	asked, rec := debugAddsTo(t, pod, admitBaseline, `{"target":"app"}`)
	if rec.Code != http.StatusCreated || len(asked) != 3 || asked[2].SecurityContext != nil {
		t.Fatalf("status %d, tries %+v", rec.Code, asked)
	}
	if !readsTargetFiles(t, rec) {
		t.Error("it runs as the target's user and group, so it reads the target's files")
	}
	pod.Spec.Containers[0].SecurityContext = &corev1.SecurityContext{RunAsUser: int64Ptr(2000)}
	if _, rec := debugAddsTo(t, pod, admitBaseline, `{"target":"app"}`); readsTargetFiles(t, rec) {
		t.Error("the target runs as another user, so it can't read the target's files")
	}
}

func sameID(a, b *int64) bool { return a == nil && b == nil || a != nil && b != nil && *a == *b }

func idText(v *int64) string {
	if v == nil {
		return "unset"
	}
	return strconv.FormatInt(*v, 10)
}

// Without a target there is nothing to read, so nothing is asked for.
func TestDebugContainerWithoutATargetAsksForNothing(t *testing.T) {
	t.Parallel()
	asked, rec := debugAdds(t, admitAll, `{}`)
	if rec.Code != http.StatusCreated || len(asked) != 1 || asked[0].SecurityContext != nil {
		t.Fatalf("status %d, tries %+v", rec.Code, asked)
	}
}

func TestRefusedByAdmission(t *testing.T) {
	t.Parallel()
	pods := schema.GroupResource{Resource: "pods"}
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{apierrors.NewForbidden(pods, "web", errString(`violates PodSecurity "baseline:latest": non-default capabilities`)), true},
		{apierrors.NewBadRequest(`admission webhook "validation.gatekeeper.sh" denied the request: [psp-capabilities] SYS_PTRACE`), true},
		{apierrors.NewForbidden(pods, "web", errString(`ValidatingAdmissionPolicy 'no-root' with binding 'b' denied request: runAsUser 0`)), true},
		{apierrors.NewForbidden(pods, "web", errString(`User "dev" cannot patch resource "pods/ephemeralcontainers"`)), false},
		{errString("connection refused"), false},
		{nil, false},
	} {
		if got := refusedByAdmission(tc.err); got != tc.want {
			t.Errorf("refusedByAdmission(%v) = %v, want %v", tc.err, got, tc.want)
		}
	}
}
