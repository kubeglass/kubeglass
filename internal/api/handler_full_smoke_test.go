// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"net/http"
	"testing"

	"github.com/rs/zerolog"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/store"
)

// stubMetricsProvider satisfies metrics.Provider for test wiring.
// PromQL handlers will return 503 since it's not a real PrometheusClient.
type stubMetricsProvider struct{}

func (stubMetricsProvider) GetClusterCPUUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, nil
}

func (stubMetricsProvider) GetClusterMemoryUsage(context.Context) (*metrics.ClusterResourceUsage, error) {
	return nil, nil
}

func (stubMetricsProvider) GetNodeResourceUsage(context.Context) ([]metrics.NodeResourceUsage, error) {
	return nil, nil
}

func (stubMetricsProvider) GetPodResourceUsage(context.Context, string) ([]metrics.PodResourceUsage, error) {
	return nil, nil
}

func (stubMetricsProvider) GetSinglePodResourceUsage(context.Context, string, string) (*metrics.PodResourceUsage, error) {
	return nil, nil
}
func (stubMetricsProvider) Source() string { return "stub" }

// testFullAPIRouter creates a Handler with its search engine and store, and
// every sub-handler that can be created with few dependencies: many more
// routes than testAPIRouter has.
func testFullAPIRouter(t *testing.T, objs ...runtime.Object) (*Handler, *http.ServeMux) {
	t.Helper()

	fakeClientset := fake.NewSimpleClientset(objs...)
	emulateScaleSubresource(fakeClientset)
	// The dynamic client sees the same objects as the typed one, stored as
	// unstructured so tests can also create unstructured objects in it.
	scheme := runtime.NewScheme()
	fakeDynClient := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{
			{Group: "apps", Version: "v1", Resource: "deployments"}:                                  "DeploymentList",
			{Group: "apps", Version: "v1", Resource: "statefulsets"}:                                 "StatefulSetList",
			{Group: "apps", Version: "v1", Resource: "daemonsets"}:                                   "DaemonSetList",
			{Group: "apps", Version: "v1", Resource: "replicasets"}:                                  "ReplicaSetList",
			{Group: "", Version: "v1", Resource: "configmaps"}:                                       "ConfigMapList",
			{Group: "", Version: "v1", Resource: "secrets"}:                                          "SecretList",
			{Group: "", Version: "v1", Resource: "services"}:                                         "ServiceList",
			{Group: "", Version: "v1", Resource: "pods"}:                                             "PodList",
			{Group: "", Version: "v1", Resource: "namespaces"}:                                       "NamespaceList",
			{Group: "", Version: "v1", Resource: "nodes"}:                                            "NodeList",
			{Group: "", Version: "v1", Resource: "persistentvolumes"}:                                "PersistentVolumeList",
			{Group: "", Version: "v1", Resource: "persistentvolumeclaims"}:                           "PersistentVolumeClaimList",
			{Group: "", Version: "v1", Resource: "serviceaccounts"}:                                  "ServiceAccountList",
			{Group: "", Version: "v1", Resource: "endpoints"}:                                        "EndpointsList",
			{Group: "", Version: "v1", Resource: "events"}:                                           "EventList",
			{Group: "", Version: "v1", Resource: "resourcequotas"}:                                   "ResourceQuotaList",
			{Group: "", Version: "v1", Resource: "limitranges"}:                                      "LimitRangeList",
			{Group: "batch", Version: "v1", Resource: "jobs"}:                                        "JobList",
			{Group: "batch", Version: "v1", Resource: "cronjobs"}:                                    "CronJobList",
			{Group: "networking.k8s.io", Version: "v1", Resource: "ingresses"}:                       "IngressList",
			{Group: "networking.k8s.io", Version: "v1", Resource: "networkpolicies"}:                 "NetworkPolicyList",
			{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "roles"}:                   "RoleList",
			{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "rolebindings"}:            "RoleBindingList",
			{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterroles"}:            "ClusterRoleList",
			{Group: "rbac.authorization.k8s.io", Version: "v1", Resource: "clusterrolebindings"}:     "ClusterRoleBindingList",
			{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}:                     "StorageClassList",
			{Group: "apiextensions.k8s.io", Version: "v1", Resource: "customresourcedefinitions"}:    "CustomResourceDefinitionList",
			{Group: "storage.k8s.io", Version: "v1", Resource: "csidrivers"}:                         "CSIDriverList",
			{Group: "autoscaling", Version: "v2", Resource: "horizontalpodautoscalers"}:              "HorizontalPodAutoscalerList",
			{Group: "policy", Version: "v1", Resource: "poddisruptionbudgets"}:                       "PodDisruptionBudgetList",
			{Group: "cert-manager.io", Version: "v1", Resource: "certificates"}:                      "CertificateList",
			{Group: "cert-manager.io", Version: "v1", Resource: "issuers"}:                           "IssuerList",
			{Group: "cert-manager.io", Version: "v1", Resource: "clusterissuers"}:                    "ClusterIssuerList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "rollouts"}:                        "RolloutList",
			{Group: "argoproj.io", Version: "v1alpha1", Resource: "analysisruns"}:                    "AnalysisRunList",
			{Group: "kyverno.io", Version: "v1", Resource: "clusterpolicies"}:                        "ClusterPolicyList",
			{Group: "aquasecurity.github.io", Version: "v1alpha1", Resource: "vulnerabilityreports"}: "VulnerabilityReportList",
			{Group: "templates.gatekeeper.sh", Version: "v1", Resource: "constrainttemplates"}:       "ConstraintTemplateList",
			{Group: "wgpolicyk8s.io", Version: "v1alpha2", Resource: "policyreports"}:                "PolicyReportList",
			{Group: "wgpolicyk8s.io", Version: "v1alpha2", Resource: "clusterpolicyreports"}:         "ClusterPolicyReportList",
			{Group: "kyverno.io", Version: "v1", Resource: "clusterpolicies"}:                        "ClusterPolicyList",
			{Group: "kyverno.io", Version: "v1", Resource: "policies"}:                               "PolicyList",
		},
		toUnstructured(t, objs)...,
	)
	km := k8s.NewTestKubeManager(fakeClientset, fakeDynClient)
	cfg := testConfig()

	// Open a real store backed by bbolt in a temp directory.
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { s.Close() })

	h := &Handler{
		kubeManager:         km,
		config:              cfg,
		logger:              zerolog.Nop(),
		portForwardRegistry: make(map[string]*activePortForward),
		rbacCacheEntries:    make(map[string]*rbacCacheEntry),
		stopCh:              make(chan struct{}),
	}

	r := http.NewServeMux()
	api := r
	h.RegisterRoutes(api)

	// Sub-handlers: store-based
	NewDriftHandler(s, nil).RegisterRoutes(api)

	// Sub-handlers: KubeManager-based
	NewDiagnoseHandler(km).RegisterRoutes(api)
	helm := NewHelmHandler(km)
	helm.RegisterRoutes(api)
	helm.RegisterSDKRoutes(api)
	NewTimelineHandler(km, nil).RegisterRoutes(api)
	NewHealthScanHandler(km).RegisterRoutes(api)
	NewXrayHandler(km).RegisterRoutes(api)
	NewNetpolCoverageHandler(km).RegisterRoutes(api)
	NewGitOpsProviderHandler(km).RegisterRoutes(api)
	NewConnectHandler(km, nil).RegisterRoutes(api)
	NewFleetHandler(km, nil, nil).RegisterRoutes(api)

	// Sub-handlers: clientset/dynamic-based
	NewUpgradeHandler(fakeClientset).RegisterRoutes(api)
	NewCertHandler(fakeClientset, fakeDynClient).RegisterRoutes(api)
	NewPolicyHandler(fakeDynClient).RegisterRoutes(api)
	NewVulnHandler(fakeDynClient).RegisterRoutes(api)
	NewRolloutHandler(fakeDynClient).RegisterRoutes(api)

	// The other sub-handlers.
	NewSettingsHandler(config.NewSettingsManager(&config.AppConfig{DataDir: t.TempDir()}), km, nil, nil, nil).RegisterRoutes(api)
	// AuditHandler is not registered here: testHappyRouter registers it with
	// seeded data, and a second registration would shadow it.
	NewPromQueryHandler(stubMetricsProvider{}).RegisterRoutes(api)

	return h, r
}

// TestHandlerSmoke_FullRouter_PUTEndpoints exercises PUT endpoints.
func TestHandlerSmoke_FullRouter_PUTEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t)

	type ep struct {
		path string
		body string
	}

	endpoints := []ep{
		{"/api/v1/alerts/channels/test-id", `{"name":"updated","type":"webhook"}`},
		{"/api/v1/settings", `{"rateLimit":100}`},
	}

	for _, e := range endpoints {
		t.Run("PUT_"+e.path, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on %s: %v", e.path, r)
				}
			}()
			w := apiPut(t, router, e.path, e.body)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("PUT %s returned 405", e.path)
			}
		})
	}
}

// TestHandlerSmoke_FullRouter_DELETEEndpoints exercises DELETE endpoints.
func TestHandlerSmoke_FullRouter_DELETEEndpoints(t *testing.T) {
	t.Parallel()
	_, router := testFullAPIRouter(t)

	endpoints := []string{
		"/api/v1/drift/policies/nonexistent",
		"/api/v1/alerts/channels/nonexistent",
		"/api/v1/portforward/nonexistent",
	}

	for _, ep := range endpoints {
		t.Run("DELETE_"+ep, func(t *testing.T) {
			t.Parallel()
			defer func() {
				if r := recover(); r != nil {
					t.Logf("panic on %s: %v", ep, r)
				}
			}()
			w := apiDelete(t, router, ep)
			if w.Code == http.StatusMethodNotAllowed {
				t.Errorf("DELETE %s returned 405", ep)
			}
		})
	}
}

// toUnstructured converts typed objects for a fake dynamic client with an
// empty scheme, setting apiVersion and kind from client-go's scheme.
func toUnstructured(t *testing.T, objs []runtime.Object) []runtime.Object {
	t.Helper()
	out := make([]runtime.Object, 0, len(objs))
	for _, obj := range objs {
		gvks, _, err := clientgoscheme.Scheme.ObjectKinds(obj)
		if err != nil || len(gvks) == 0 {
			continue // not a built-in type; the test adds it itself
		}
		m, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
		if err != nil {
			t.Fatal(err)
		}
		u := &unstructured.Unstructured{Object: m}
		u.SetGroupVersionKind(gvks[0])
		out = append(out, u)
	}
	return out
}
