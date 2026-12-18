// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	ktesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// oneContextKubeconfig points KUBECONFIG at a kubeconfig with these contexts.
func oneContextKubeconfig(t *testing.T, names ...string) {
	t.Helper()
	var contexts []struct {
		Context, Cluster, User, ServerURL, Namespace string
	}
	for _, n := range names {
		contexts = append(contexts, struct{ Context, Cluster, User, ServerURL, Namespace string }{n, n, n, "https://" + n + ".example.com", "default"})
	}
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(testCoverage2026MultiContextKubeconfig(contexts)), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
}

func readyNode(name string) *corev1.Node {
	return &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: name}, Status: corev1.NodeStatus{Conditions: []corev1.NodeCondition{{Type: corev1.NodeReady, Status: corev1.ConditionTrue}}}}
}

// A check is kept for the identity it ran as: someone who may list nodes
// and someone who may not each see their own.
func TestFleetHealthIsKeptPerIdentity(t *testing.T) {
	oneContextKubeconfig(t, "prod")
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	h := NewFleetHandler(km, nil, nil)

	admin := fake.NewSimpleClientset(readyNode("a"), readyNode("b"), readyNode("c"))
	var adminLists atomic.Int32
	admin.PrependReactor("list", "nodes", func(ktesting.Action) (bool, runtime.Object, error) {
		adminLists.Add(1)
		return false, nil, nil
	})
	limited := fake.NewSimpleClientset(readyNode("a"))
	limited.PrependReactor("list", "nodes", func(ktesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Resource: "nodes"}, "", errors.New("no"))
	})
	as := func(user string, cs *fake.Clientset) context.Context {
		return k8s.WithClients(context.Background(), &k8s.Clients{Context: "prod", Clientset: cs, User: user})
	}

	check := func(ctx context.Context) ClusterHealth {
		t.Helper()
		resp, err := h.buildFleetHealth(ctx)
		if err != nil || len(resp.Clusters) != 1 {
			t.Fatalf("%v, %+v", err, resp)
		}
		return resp.Clusters[0]
	}
	if got := check(as("admin", admin)); got.NodeCount != 3 || got.Status != "healthy" {
		t.Fatalf("admin: %+v", got)
	}
	if got := check(as("dev", limited)); got.NodeCount != 0 || got.Error != "cannot list nodes" {
		t.Fatalf("the limited user saw %+v", got)
	}
	if got := check(as("admin", admin)); got.NodeCount != 3 || adminLists.Load() != 1 {
		t.Fatalf("admin again: %+v, nodes listed %d times", got, adminLists.Load())
	}
}

// The check goes on when the request that started it ends, and the next
// request gets its answer rather than a list cut short.
func TestFleetHealthOutlivesTheRequest(t *testing.T) {
	oneContextKubeconfig(t, "slow")
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/version":
			_, _ = io.WriteString(w, `{"gitVersion":"v1.34.1"}`)
		case "/api/v1/nodes":
			time.Sleep(300 * time.Millisecond)
			_, _ = io.WriteString(w, `{"kind":"NodeList","apiVersion":"v1","items":[{"metadata":{"name":"n"},"status":{"conditions":[{"type":"Ready","status":"True"}]}}]}`)
		case "/api/v1/pods":
			_, _ = io.WriteString(w, `{"kind":"PodList","apiVersion":"v1","items":[]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	if err := k8s.RegisterTestCluster(km, "slow", &rest.Config{Host: api.URL}); err != nil {
		t.Fatal(err)
	}
	h := NewFleetHandler(km, nil, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if _, err := h.buildFleetHealth(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the request that went away: %v", err)
	}
	resp, err := h.buildFleetHealth(context.Background())
	if err != nil || len(resp.Clusters) != 1 {
		t.Fatalf("%v %+v", err, resp)
	}
	if got := resp.Clusters[0]; got.Status != "healthy" || got.NodeCount != 1 || got.Error != "" {
		t.Fatalf("the check was cut short: %+v", got)
	}
}

// A cluster whose check takes longer than the budget says so, and the
// answer comes in time.
func TestFleetHealthAnswersWithinItsBudget(t *testing.T) {
	oneContextKubeconfig(t, "stuck")
	release := make(chan struct{})
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		<-release
		http.Error(w, "late", http.StatusServiceUnavailable)
	}))
	defer api.Close()
	defer close(release)
	old := fleetHealthBudget
	fleetHealthBudget = 200 * time.Millisecond
	t.Cleanup(func() { fleetHealthBudget = old })
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	if err := k8s.RegisterTestCluster(km, "stuck", &rest.Config{Host: api.URL}); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	resp, err := NewFleetHandler(km, nil, nil).buildFleetHealth(context.Background())
	if err != nil || time.Since(start) > 2*time.Second {
		t.Fatalf("%v after %v", err, time.Since(start))
	}
	if got := resp.Clusters[0]; got.Status != "unknown" || got.Error != notCheckedInTime {
		t.Fatalf("got %+v", got)
	}
}

// Every pod counts, page by page, and a pod with several containers in
// trouble counts once against the share that makes a cluster critical.
func TestFleetHealthCountsEveryPodOnce(t *testing.T) {
	old := fleetHealthPodPage
	fleetHealthPodPage = 2
	t.Cleanup(func() { fleetHealthPodPage = old })
	troubled := corev1.ContainerStatus{State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}}, RestartCount: 30}
	var pods []runtime.Object
	for i := range 5 {
		p := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("p%d", i), Namespace: "shop"}, Status: corev1.PodStatus{Phase: corev1.PodRunning}}
		if i == 0 {
			// Three containers crash-looping with many restarts: one pod in trouble.
			p.Status.ContainerStatuses = []corev1.ContainerStatus{troubled, troubled, troubled}
		}
		pods = append(pods, p)
	}
	cs := fake.NewSimpleClientset(append(pods, readyNode("n"))...)
	var pages atomic.Int32
	cs.PrependReactor("list", "pods", func(a ktesting.Action) (bool, runtime.Object, error) {
		pages.Add(1)
		all := &corev1.PodList{}
		for _, o := range pods {
			all.Items = append(all.Items, *o.(*corev1.Pod))
		}
		from := 0
		if c := a.(ktesting.ListActionImpl).GetListOptions().Continue; c != "" {
			_, _ = fmt.Sscan(c, &from)
		}
		page := &corev1.PodList{Items: all.Items[from:min(from+2, len(all.Items))]}
		if from+2 < len(all.Items) {
			page.Continue = fmt.Sprint(from + 2)
		}
		return true, page, nil
	})
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(km, "big", cs, nil)
	got := NewFleetHandler(km, nil, nil).clusterHealth(context.Background(), "big")
	if got.PodCount != 5 || pages.Load() != 3 {
		t.Fatalf("counted %d pods in %d pages", got.PodCount, pages.Load())
	}
	// One pod of five is 20%, not over it: a warning, not critical.
	if got.WarningCount != 1 || got.CrashLoopCount != 1 || got.Status != "warning" {
		t.Fatalf("got %+v", got)
	}
}

// A pod list that fails after its first page, for whatever reason, counts
// what it listed and says so.
func TestFleetHealthSaysWhenALaterPageOfPodsFailed(t *testing.T) {
	old := fleetHealthPodPage
	fleetHealthPodPage = 2
	t.Cleanup(func() { fleetHealthPodPage = old })
	cs := fake.NewSimpleClientset(readyNode("n"))
	cs.PrependReactor("list", "pods", func(a ktesting.Action) (bool, runtime.Object, error) {
		if a.(ktesting.ListActionImpl).GetListOptions().Continue != "" {
			return true, nil, apierrors.NewResourceExpired("the continue token expired")
		}
		running := corev1.PodStatus{Phase: corev1.PodRunning}
		return true, &corev1.PodList{ListMeta: metav1.ListMeta{Continue: "2"}, Items: []corev1.Pod{
			{ObjectMeta: metav1.ObjectMeta{Name: "a", Namespace: "shop"}, Status: running},
			{ObjectMeta: metav1.ObjectMeta{Name: "b", Namespace: "shop"}, Status: running},
		}}, nil
	})
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	k8s.RegisterTestClusterClient(km, "big", cs, nil)
	got := NewFleetHandler(km, nil, nil).clusterHealth(context.Background(), "big")
	if got.PodCount != 2 || got.Error != "counted only the pods listed before the pod list failed" {
		t.Fatalf("got %+v", got)
	}
}

// actingAs is a request context of local-user acting as asUser, with the
// request's clients for the current cluster.
func actingAs(t *testing.T, km *k8s.KubeManager, asUser string) context.Context {
	t.Helper()
	return userActingAs(t, km, "local-user", asUser)
}

// userActingAs is actingAs for user, signed in. The current cluster's
// clients of a user other than local-user act as asUser without asking
// whether the user may.
func userActingAs(t *testing.T, km *k8s.KubeManager, user, asUser string) context.Context {
	t.Helper()
	var ctx context.Context
	h := middleware.ImpersonationMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) { ctx = r.Context() }))
	req := httptest.NewRequest(http.MethodGet, "/api/v1/contexts/problems", nil)
	req.Header.Set("X-Impersonate-User", asUser)
	req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
	h.ServeHTTP(httptest.NewRecorder(), req)
	if user != "local-user" {
		return k8s.WithClients(ctx, &k8s.Clients{Context: km.CurrentContext(), User: asUser})
	}
	clients, err := clusterClients(ctx, km, "")
	if err != nil {
		t.Fatal(err)
	}
	return k8s.WithClients(ctx, clients)
}

// Act As is the current cluster's: other clusters are checked as the user,
// whose kubeconfig credentials there may not act as anyone, and answer.
func TestOtherClustersAreCheckedAsTheUserNotWhoTheyActAs(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Impersonate-User") != "" || r.URL.Path != "/healthz" {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`)
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer other.Close()
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-other", &rest.Config{Host: other.URL}); err != nil {
		t.Fatal(err)
	}
	got := h.contextProblems(actingAs(t, h.kubeManager, "system:serviceaccount:shop:viewer"), "test-other")
	if !got.Reachable || got.Error != "" {
		t.Fatalf("got %+v", got)
	}
}

// notActingAs is an API server that refuses every request acting as
// someone, as one whose credentials may not impersonate does. It has one
// ConfigMap, shop/web, whose key a is value.
func notActingAs(t *testing.T, value string) *httptest.Server {
	t.Helper()
	web := fmt.Sprintf(`{"kind":"ConfigMap","apiVersion":"v1","metadata":{"name":"web","namespace":"shop","uid":"u-web"},"data":{"a":%q}}`, value)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Header.Get("Impersonate-User") != "":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`)
		case r.URL.Path == "/version":
			_, _ = io.WriteString(w, `{"gitVersion":"v1.31.0","platform":"linux/arm64"}`)
		case r.URL.Path == "/api/v1/namespaces", r.URL.Path == "/api/v1/pods", r.URL.Path == "/api/v1/nodes":
			_, _ = io.WriteString(w, `{"kind":"List","apiVersion":"v1","metadata":{},"items":[]}`)
		case r.URL.Path == "/apis/apps/v1/deployments":
			_, _ = io.WriteString(w, `{"kind":"DeploymentList","apiVersion":"apps/v1","metadata":{},"items":[]}`)
		case r.URL.Path == "/apis/rbac.authorization.k8s.io/v1/clusterrolebindings":
			_, _ = io.WriteString(w, `{"kind":"ClusterRoleBindingList","apiVersion":"rbac.authorization.k8s.io/v1","metadata":{},"items":[]}`)
		case r.URL.Path == "/apis/rbac.authorization.k8s.io/v1/namespaces/shop/rolebindings":
			_, _ = io.WriteString(w, `{"kind":"RoleBindingList","apiVersion":"rbac.authorization.k8s.io/v1","metadata":{},"items":[]}`)
		case r.URL.Path == "/api/v1/namespaces/shop/configmaps/web":
			_, _ = io.WriteString(w, web)
		case r.URL.Path == "/api/v1/namespaces/shop/configmaps", r.URL.Path == "/api/v1/configmaps":
			_, _ = io.WriteString(w, `{"kind":"ConfigMapList","apiVersion":"v1","metadata":{},"items":[`+web+`]}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// Diagnosing another cluster under Act As checks it as the user, as the
// rest of Other clusters does: its credentials may not act as anyone.
func TestDiagnosingAnotherClusterChecksItAsTheUser(t *testing.T) {
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-diagnosed", &rest.Config{Host: notActingAs(t, "1").URL}); err != nil {
		t.Fatal(err)
	}
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	ctx := actingAs(t, h.kubeManager, "system:serviceaccount:shop:viewer")
	if got := fh.diagnoseAuth(ctx, "test-diagnosed"); got.Status != "pass" {
		t.Errorf("auth: %+v", got)
	}
	if got := fh.diagnoseRBAC(ctx, "test-diagnosed"); got.Status != "pass" {
		t.Errorf("rbac: %+v", got)
	}
}

// Under Act As, the cross-cluster views (diff, compare, drift and RBAC
// diff) reach other clusters as the user, as the banner says: those
// clusters' credentials may not act as anyone.
func TestCrossClusterViewsCheckOtherClustersAsTheUser(t *testing.T) {
	h := testAPIHandler(t)
	for name, value := range map[string]string{"test-source": "1", "test-target": "2"} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: notActingAs(t, value).URL}); err != nil {
			t.Fatal(err)
		}
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	post := func(path, body string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req = req.WithContext(actingAs(t, h.kubeManager, "system:serviceaccount:shop:viewer"))
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	rec := post("/api/v1/cross-cluster/diff", `{"sourceContext":"test-source","targetContext":"test-target","version":"v1","resource":"configmaps","namespace":"shop","name":"web"}`)
	requireStatus(t, rec, http.StatusOK)
	var diff CrossClusterDiffResponse
	decodeAPIResponse(t, rec, &diff)
	if diff.Summary.Changed == 0 {
		t.Errorf("diff: %+v", diff.Summary)
	}

	rec = post("/api/v1/cross-cluster/compare", `{"contexts":["test-source","test-target"],"version":"v1","resource":"configmaps","namespace":"shop"}`)
	requireStatus(t, rec, http.StatusOK)
	var compare CrossClusterCompareResponse
	decodeAPIResponse(t, rec, &compare)
	for _, name := range []string{"test-source", "test-target"} {
		if got := compare.Results[name]; got == nil || got.Error != "" || got.ItemCount != 1 {
			t.Errorf("compare %s: %+v", name, got)
		}
	}

	rec = post("/api/v1/cross-cluster/drift", `{"referenceContext":"test-source","targetContexts":["test-target"],"resources":[{"version":"v1","resource":"configmaps"}],"namespaces":["shop"]}`)
	requireStatus(t, rec, http.StatusOK)
	var drift CrossClusterDriftResponse
	decodeAPIResponse(t, rec, &drift)
	if len(drift.DriftItems) == 0 {
		t.Errorf("drift found nothing: %+v", drift.Summary)
	}

	rec = post("/api/v1/cross-cluster/rbac-diff", `{"sourceContext":"test-source","targetContext":"test-target","subjectKind":"User","subjectName":"alice","namespace":"shop"}`)
	requireStatus(t, rec, http.StatusOK)
}

// The diagnosis's auth step and the search across clusters say what the
// API server refused, as the fleet does: a user named x509-… refused isn't
// a certificate failure, and credentials that may not act for you aren't
// a cluster that didn't answer.
func TestDiagnosisAndSearchNameTheRefusal(t *testing.T) {
	status := func(code int, reason, more string) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":%q,"code":%d%s}`, reason, code, more)
		}))
		t.Cleanup(srv.Close)
		return srv
	}
	tlsOnly := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(tlsOnly.Close)
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	for name, c := range map[string]struct {
		host, auth, search string
	}{
		"test-diag-401": {status(http.StatusUnauthorized, "Unauthorized", "").URL, "Authentication failed", "error: " + clusterRefusedCredentials},
		"test-diag-user": {
			status(http.StatusForbidden, "Forbidden", `,"message":"forbidden: User \"x509-reader\" cannot get path \"/version\""`).URL,
			"The cluster refused this user", "error: " + clusterRefusedUser,
		},
		"test-diag-act": {
			status(http.StatusForbidden, "Forbidden", `,"message":"users \"x509-reader\" is forbidden: User \"kg\" cannot impersonate resource \"users\" in API group \"\" at the cluster scope","details":{"name":"x509-reader","kind":"users"}`).URL,
			"KubeGlass's credentials for the cluster may not act for you", "error: " + clusterMayNotActForYou,
		},
		// A certificate no CA the kubeconfig has signed is said to be that.
		"test-diag-tls": {tlsOnly.URL, "Certificate verification failed", "error: " + Unreached{Reason: reasonCertificateAuthority}.Text()},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: c.host}); err != nil {
			t.Fatal(err)
		}
		if got := fh.diagnoseAuth(context.Background(), name); got.Status != "fail" || !strings.HasPrefix(got.Message, c.auth) {
			t.Errorf("%s auth step: %+v, want %q", name, got, c.auth)
		}
		clients, err := everyClusterClients(context.Background(), h.kubeManager, name)
		if _, why, _, _ := h.searchSingleCluster(context.Background(), name, clients, err, CrossClusterSearchRequest{Query: "web"}); why != c.search {
			t.Errorf("%s search: %q, want %q", name, why, c.search)
		}
	}
}

// A cluster that answers with a refusal says which, and one that doesn't
// answer says that.
func TestAClusterThatRefusesSaysSo(t *testing.T) {
	refusing := func(code int, reason, more string) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(code)
			_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":%q,"code":%d%s}`, reason, code, more)
		}))
		t.Cleanup(srv.Close)
		return srv
	}
	unauthorized, forbidden := refusing(http.StatusUnauthorized, "Unauthorized", ""), refusing(http.StatusForbidden, "Forbidden", "")
	// What an API server says when the credentials may not impersonate the
	// user, or one of their groups.
	mayNotActAsUser := refusing(http.StatusForbidden, "Forbidden",
		`,"message":"users \"alice\" is forbidden: User \"system:serviceaccount:kg:kubeglass\" cannot impersonate resource \"users\" in API group \"\" at the cluster scope","details":{"name":"alice","kind":"users"}`)
	mayNotActAsGroup := refusing(http.StatusForbidden, "Forbidden", `,"details":{"name":"devs","kind":"groups"}`)
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()

	h := testAPIHandler(t)
	for name, c := range map[string]struct{ host, want string }{
		"test-unauthorized": {unauthorized.URL, clusterRefusedCredentials},
		"test-forbidden":    {forbidden.URL, clusterRefusedUser},
		"test-not-as-user":  {mayNotActAsUser.URL, clusterMayNotActForYou},
		"test-not-as-group": {mayNotActAsGroup.URL, clusterMayNotActForYou},
		"test-down":         {down.URL, clusterNoAnswer},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: c.host}); err != nil {
			t.Fatal(err)
		}
		if got := h.contextProblems(context.Background(), name); got.Reachable || got.Error != c.want {
			t.Errorf("%s: %+v, want %q", name, got, c.want)
		}
		// A refusal is an answer: fleet health doesn't count it unreachable.
		status := "unknown"
		if c.want == clusterNoAnswer {
			status = "unreachable"
		}
		fh := NewFleetHandler(h.kubeManager, nil, nil)
		if got := fh.clusterHealth(context.Background(), name); got.Status != status || got.Error != c.want {
			t.Errorf("%s fleet health: %+v, want %s, %q", name, got, status, c.want)
		}
	}
}
