// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

const promWithPassword = "https://scraper:s3cret@prom.example.com"

// A Prometheus URL may carry a user and password. Only admins, who may
// change it, see them; everyone else sees the URL without them.
func TestPrometheusCredentials_OnlyAdminsSeeThem(t *testing.T) {
	t.Run("cluster settings", func(t *testing.T) {
		env := newClusterSettingsEnv(t, false)
		if err := env.server.Set("prod", config.ClusterServerSettings{PrometheusURL: promWithPassword}); err != nil {
			t.Fatal(err)
		}
		env.admin = false
		body := env.do(t, http.MethodGet, "/api/v1/settings/clusters", "bob", "").Body.String()
		if strings.Contains(body, "s3cret") || !strings.Contains(body, "https://prom.example.com") {
			t.Errorf("a non-admin got %s", body)
		}
		env.admin = true
		if body := env.do(t, http.MethodGet, "/api/v1/settings/clusters", "root", "").Body.String(); !strings.Contains(body, "s3cret") {
			t.Errorf("an admin got %s, want the URL as set", body)
		}
	})

	t.Run("settings", func(t *testing.T) {
		mgr := config.NewSettingsManager(&config.AppConfig{DataDir: t.TempDir(), LogLevel: "info", PrometheusURL: promWithPassword, AlertmanagerURL: promWithPassword})
		admin := false
		router := http.NewServeMux()
		NewSettingsHandler(mgr, k8s.NewTestKubeManager(fake.NewClientset(), nil), nil, nil, func(string, []string) bool { return admin }).RegisterRoutes(router)
		if body := apiGet(t, router, "/api/v1/settings").Body.String(); strings.Contains(body, "s3cret") || !strings.Contains(body, "https://prom.example.com") {
			t.Errorf("a non-admin got %s", body)
		}
		admin = true
		if body := apiGet(t, router, "/api/v1/settings").Body.String(); !strings.Contains(body, "s3cret") {
			t.Errorf("an admin got %s, want the URL as set", body)
		}
	})

	t.Run("metrics source", func(t *testing.T) {
		pc, _ := fakePrometheus(t)
		h := testAPIHandler(t)
		h.config.AuthMode, h.config.AdminUsers = "oidc", "root"
		h.metricsProvider = metrics.NewSwitch(metrics.NewMixed(nil, pc, metrics.PrometheusInfo{Location: promWithPassword, ContainerMetrics: true}))
		cs := fake.NewClientset()
		cs.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
			review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
			review.Status.Allowed = true
			return true, review, nil
		})
		get := func(user string) *MetricsSource {
			t.Helper()
			req := httptest.NewRequest(http.MethodGet, "/api/v1/metrics/source", nil)
			ctx := context.WithValue(req.Context(), middleware.ContextKeyUserID, user)
			ctx = k8s.WithClients(ctx, &k8s.Clients{Context: "test-context", User: user, Clientset: cs})
			rec := httptest.NewRecorder()
			h.handleMetricsSource(rec, req.WithContext(ctx))
			var body struct{ Data MetricsSource }
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			return &body.Data
		}
		if src := get("carol-prom"); src.Prometheus == nil || src.Prometheus.Location != "https://prom.example.com" {
			t.Errorf("a non-admin who may list every pod got %+v", src.Prometheus)
		}
		if src := get("root"); src.Prometheus == nil || src.Prometheus.Location != promWithPassword {
			t.Errorf("an admin got %+v, want the URL as set", src.Prometheus)
		}
	})
}

// A webhook URL is what lets anyone post to it: only admins see it, and
// everyone else sees where alerts go.
func TestSettings_OnlyAdminsSeeWebhookURLs(t *testing.T) {
	t.Parallel()
	const slack = "https://hooks.slack.com/services/T000/B000/XXXXsecret"
	mgr := config.NewSettingsManager(&config.AppConfig{
		DataDir: t.TempDir(), LogLevel: "info", AlertSlackWebhookURL: slack, AlertWebhookURL: "https://alerts.example.com/hook?token=abc",
	})
	admin := false
	router := http.NewServeMux()
	NewSettingsHandler(mgr, k8s.NewTestKubeManager(fake.NewClientset(), nil), nil, nil, func(string, []string) bool { return admin }).RegisterRoutes(router)

	body := apiGet(t, router, "/api/v1/settings").Body.String()
	if strings.Contains(body, "XXXXsecret") || strings.Contains(body, "token=abc") {
		t.Errorf("a non-admin got the webhook URLs: %s", body)
	}
	if !strings.Contains(body, "https://hooks.slack.com/…") || !strings.Contains(body, "https://alerts.example.com/…") {
		t.Errorf("a non-admin should see where alerts go: %s", body)
	}
	admin = true
	if body := apiGet(t, router, "/api/v1/settings").Body.String(); !strings.Contains(body, "XXXXsecret") {
		t.Errorf("an admin got %s, want the URL as set", body)
	}
}
