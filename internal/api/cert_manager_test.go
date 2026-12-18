// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	fakedynamic "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

func cmCertificate(ns, name, secretName string, status map[string]interface{}) *unstructured.Unstructured {
	u := &unstructured.Unstructured{Object: map[string]interface{}{
		"apiVersion": "cert-manager.io/v1",
		"kind":       "Certificate",
		"metadata":   map[string]interface{}{"name": name, "namespace": ns},
		"spec": map[string]interface{}{
			"secretName": secretName,
			"dnsNames":   []interface{}{name + ".example.com"},
			"issuerRef":  map[string]interface{}{"kind": "ClusterIssuer", "name": "letsencrypt"},
		},
	}}
	if status != nil {
		u.Object["status"] = status
	}
	return u
}

func cond(typ, status, reason, message string) map[string]interface{} {
	return map[string]interface{}{"type": typ, "status": status, "reason": reason, "message": message}
}

func certTestHandler(t *testing.T, typed []runtime.Object, certificates ...runtime.Object) (*fake.Clientset, *http.ServeMux) {
	t.Helper()
	cs := fake.NewSimpleClientset(typed...)
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"}, certificates...)
	router := http.NewServeMux()
	NewCertHandler(cs, dyn).RegisterRoutes(router)
	return cs, router
}

func tlsSecret(t *testing.T, ns, name string) *corev1.Secret {
	t.Helper()
	now := time.Now()
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name},
		Type:       corev1.SecretTypeTLS,
		Data:       map[string][]byte{"tls.crt": generateSelfSignedCert(t, name+".example.com", now.Add(-24*time.Hour), now.Add(200*24*time.Hour))},
	}
}

func getCerts(t *testing.T, router http.Handler, path string) CertResponse {
	t.Helper()
	rec := apiGet(t, router, path)
	requireStatus(t, rec, http.StatusOK)
	var resp CertResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestCertificates_MatchedBySecretName(t *testing.T) {
	t.Parallel()
	ready := map[string]interface{}{"conditions": []interface{}{cond("Ready", "True", "Ready", "Certificate is up to date and has not expired")}}
	_, router := certTestHandler(t,
		[]runtime.Object{tlsSecret(t, "shop", "web-tls")},
		cmCertificate("shop", "web", "web-tls", ready),
	)

	resp := getCerts(t, router, "/api/v1/certificates")
	if len(resp.Certificates) != 1 {
		t.Fatalf("want the Secret and its Certificate as one entry, got %+v", resp.Certificates)
	}
	c := resp.Certificates[0]
	if c.Name != "web-tls" || c.CertificateName != "web" || c.Source != "cert-manager" || c.Status != "valid" {
		t.Errorf("got name %q, certificate %q, source %q, status %q", c.Name, c.CertificateName, c.Source, c.Status)
	}
	if c.CertManagerIssuerRef != "ClusterIssuer/letsencrypt" || c.CertManagerReady == nil || !*c.CertManagerReady {
		t.Errorf("cert-manager data missing: %+v", c)
	}
}

func TestCertificates_NotIssuedYet(t *testing.T) {
	t.Parallel()
	_, router := certTestHandler(t, nil,
		cmCertificate("shop", "issuing", "issuing-tls", map[string]interface{}{"conditions": []interface{}{
			cond("Ready", "False", "DoesNotExist", "Issuing certificate as Secret does not exist"),
			cond("Issuing", "True", "DoesNotExist", "Issuing certificate as Secret does not exist"),
		}}),
		cmCertificate("shop", "failed", "failed-tls", map[string]interface{}{
			"lastFailureTime": "2026-10-05T10:00:00Z",
			"conditions": []interface{}{
				cond("Ready", "False", "DoesNotExist", "Issuing certificate as Secret does not exist"),
				cond("Issuing", "False", "Failed", "The certificate request has failed to complete and will be retried: ACME challenge failed"),
			},
		}),
		cmCertificate("shop", "new", "new-tls", nil),
	)

	resp := getCerts(t, router, "/api/v1/certificates")
	byName := map[string]CertInfo{}
	for _, c := range resp.Certificates {
		byName[c.Name] = c
	}
	want := map[string][2]string{
		"issuing": {"issuing", "Issuing certificate as Secret does not exist"},
		"failed":  {"issue-failed", "The certificate request has failed to complete and will be retried: ACME challenge failed"},
		"new":     {"pending", ""},
	}
	for name, w := range want {
		c, ok := byName[name]
		if !ok {
			t.Errorf("%s missing", name)
			continue
		}
		if c.Status != w[0] || c.StatusReason != w[1] {
			t.Errorf("%s: status %q (%q), want %q (%q)", name, c.Status, c.StatusReason, w[0], w[1])
		}
		if c.SecretName != name+"-tls" || !c.NotAfter.IsZero() {
			t.Errorf("%s: secret %q, notAfter %v", name, c.SecretName, c.NotAfter)
		}
	}
	if resp.Summary.ParseErrors != 0 {
		t.Errorf("certificates not issued yet counted as parse errors: %+v", resp.Summary)
	}
	// The summary counts each of them, so its cards add up to the total.
	if s := resp.Summary; s.Issuing != 1 || s.IssueFailed != 1 || s.Pending != 1 || s.Total != 3 {
		t.Errorf("summary = %+v, want one issuing, one failed and one pending of 3", s)
	}

	// The failed issuance sorts before the ones in progress.
	if resp.Certificates[0].Name != "failed" {
		t.Errorf("first = %q, want failed", resp.Certificates[0].Name)
	}
}

func TestCertificates_EmptySecretOfACertificateBeingIssued(t *testing.T) {
	t.Parallel()
	empty := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: "shop", Name: "web-tls"},
		Type:       corev1.SecretTypeTLS,
		Data:       map[string][]byte{"tls.crt": nil, "tls.key": []byte("key")},
	}
	_, router := certTestHandler(t, []runtime.Object{empty},
		cmCertificate("shop", "web", "web-tls", map[string]interface{}{"conditions": []interface{}{
			cond("Ready", "False", "DoesNotExist", "Issuing certificate as Secret does not exist"),
			cond("Issuing", "True", "DoesNotExist", "Issuing certificate as Secret does not exist"),
		}}),
	)

	resp := getCerts(t, router, "/api/v1/certificates")
	if len(resp.Certificates) != 1 {
		t.Fatalf("want one entry, got %+v", resp.Certificates)
	}
	c := resp.Certificates[0]
	if c.Status != "issuing" || c.StatusReason != "Issuing certificate as Secret does not exist" || c.CertificateName != "web" {
		t.Errorf("got status %q (%q), certificate %q", c.Status, c.StatusReason, c.CertificateName)
	}
	if !slices.Equal(c.DNSNames, []string{"web.example.com"}) {
		t.Errorf("DNS names = %v, want the Certificate's", c.DNSNames)
	}
	if resp.Summary.ParseErrors != 0 {
		t.Errorf("counted as a parse error: %+v", resp.Summary)
	}

	// A Secret that no Certificate is issuing is still a parse error.
	_, router = certTestHandler(t, []runtime.Object{empty.DeepCopy()})
	if resp := getCerts(t, router, "/api/v1/certificates"); resp.Certificates[0].Status != "parse-error" {
		t.Errorf("plain Secret: status %q, want parse-error", resp.Certificates[0].Status)
	}
}

func TestCertificates_SecretListErrors(t *testing.T) {
	t.Parallel()
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("no"))

	// Without cert-manager there is nothing else to read.
	t.Run("forbidden everywhere", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewClientset()
		cs.PrependReactor("list", "*", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, forbidden })
		dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"})
		dyn.PrependReactor("list", "certificates", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewNotFound(schema.GroupResource{Group: "cert-manager.io", Resource: "certificates"}, "")
		})
		router := http.NewServeMux()
		NewCertHandler(cs, dyn).RegisterRoutes(router)
		requireStatus(t, apiGet(t, router, "/api/v1/certificates"), http.StatusForbidden)
	})

	t.Run("forbidden in one namespace", func(t *testing.T) {
		t.Parallel()
		cs, router := certTestHandler(t, []runtime.Object{
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "vault"}},
			tlsSecret(t, "shop", "web-tls"),
		})
		cs.PrependReactor("list", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
			if a.GetNamespace() == "shop" {
				return false, nil, nil
			}
			return true, nil, forbidden
		})
		resp := getCerts(t, router, "/api/v1/certificates")
		if len(resp.Certificates) != 1 || !slices.Equal(resp.SkippedNamespaces, []string{"vault"}) {
			t.Errorf("got %d certificates, skipped %v", len(resp.Certificates), resp.SkippedNamespaces)
		}
	})

	t.Run("other errors", func(t *testing.T) {
		t.Parallel()
		cs, router := certTestHandler(t, nil)
		cs.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewInternalError(errors.New("etcd is down"))
		})
		if rec := apiGet(t, router, "/api/v1/certificates"); rec.Code < 500 {
			t.Errorf("status = %d, want a server error", rec.Code)
		}
	})

	t.Run("namespaces asked for", func(t *testing.T) {
		t.Parallel()
		_, router := certTestHandler(t, []runtime.Object{tlsSecret(t, "shop", "web-tls"), tlsSecret(t, "other", "x-tls")})
		resp := getCerts(t, router, "/api/v1/certificates?namespaces=shop")
		if len(resp.Certificates) != 1 || resp.Certificates[0].Namespace != "shop" {
			t.Errorf("got %+v", resp.Certificates)
		}
	})
}

// A user who may not read Secrets, as with the built-in view role, still
// gets cert-manager's Certificates, whose status has the dates; only when
// both were refused everywhere is the answer a refusal.
func TestCertificates_FromCertManagerWithoutSecrets(t *testing.T) {
	t.Parallel()
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("no"))
	now := time.Now()
	ready := map[string]interface{}{
		"notBefore":  now.Add(-80 * 24 * time.Hour).Format(time.RFC3339),
		"notAfter":   now.Add(10 * 24 * time.Hour).Format(time.RFC3339),
		"conditions": []interface{}{cond("Ready", "True", "Ready", "Certificate is up to date and has not expired")},
	}
	type answer struct {
		CertResponse
		SecretsRefused bool   `json:"secretsRefused"`
		CertManager    string `json:"certManager"`
	}
	get := func(t *testing.T, router http.Handler, path string) answer {
		t.Helper()
		rec := apiGet(t, router, path)
		requireStatus(t, rec, http.StatusOK)
		var resp answer
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	t.Run("secrets refused everywhere", func(t *testing.T) {
		t.Parallel()
		cs, router := certTestHandler(t, []runtime.Object{&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}}},
			cmCertificate("shop", "web", "web-tls", ready))
		cs.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, forbidden })
		resp := get(t, router, "/api/v1/certificates")
		if len(resp.Certificates) != 1 || resp.Certificates[0].Source != "cert-manager" || resp.Certificates[0].Status != "expiring-soon" {
			t.Fatalf("certificates = %+v, want web from cert-manager, expiring soon", resp.Certificates)
		}
		if !resp.SecretsRefused || resp.CertManager != scannerOK {
			t.Errorf("secretsRefused %v, certManager %q; want true and ok", resp.SecretsRefused, resp.CertManager)
		}
		// One namespace asked about: the same.
		if resp := get(t, router, "/api/v1/certificates?namespace=shop"); len(resp.Certificates) != 1 || !resp.SecretsRefused {
			t.Errorf("namespace=shop: %d certificates, secretsRefused %v", len(resp.Certificates), resp.SecretsRefused)
		}
	})

	t.Run("secrets refused in one namespace", func(t *testing.T) {
		t.Parallel()
		cs, router := certTestHandler(t, []runtime.Object{
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "vault"}},
			tlsSecret(t, "shop", "web-tls"),
		}, cmCertificate("vault", "vault", "vault-tls", ready))
		cs.PrependReactor("list", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
			if a.GetNamespace() == "shop" {
				return false, nil, nil
			}
			return true, nil, forbidden
		})
		resp := get(t, router, "/api/v1/certificates")
		var names []string
		for _, c := range resp.Certificates {
			names = append(names, c.Namespace+"/"+c.Name+":"+c.Source)
		}
		slices.Sort(names)
		if want := []string{"shop/web-tls:secret", "vault/vault:cert-manager"}; !slices.Equal(names, want) {
			t.Errorf("certificates = %v, want %v", names, want)
		}
		if !slices.Equal(resp.SkippedNamespaces, []string{"vault"}) || resp.SecretsRefused {
			t.Errorf("skipped %v, secretsRefused %v; want [vault] and false", resp.SkippedNamespaces, resp.SecretsRefused)
		}
	})

	// Where cert-manager's Certificates were refused too, nothing of the
	// namespace was read: the answer names it apart.
	t.Run("certificates refused in some namespaces too", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name                  string
			secretsOK             func(ns string) bool
			wantRows, wantSkipped []string
			wantCertManagerSkip   []string
			wantSecretsRefused    bool
		}{
			{
				name:      "secrets and certificates refused in vault",
				secretsOK: func(ns string) bool { return ns == "shop" || ns == "billing" },
				wantRows:  []string{"billing/inv-tls:cert-manager", "shop/web-tls:cert-manager"}, wantSkipped: []string{"vault"},
				wantCertManagerSkip: []string{"vault"},
			},
			{
				name:      "secrets refused everywhere, certificates in vault",
				secretsOK: func(string) bool { return false },
				wantRows:  []string{"billing/inv:cert-manager", "shop/web:cert-manager"}, wantSecretsRefused: true,
				wantCertManagerSkip: []string{"vault"},
			},
		}
		for _, tc := range cases {
			cs := fake.NewClientset(
				&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}},
				&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "vault"}},
				&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "billing"}},
				tlsSecret(t, "shop", "web-tls"), tlsSecret(t, "billing", "inv-tls"),
			)
			cs.PrependReactor("list", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
				if a.GetNamespace() != "" && tc.secretsOK(a.GetNamespace()) {
					return false, nil, nil
				}
				return true, nil, forbidden
			})
			dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
				map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"},
				cmCertificate("shop", "web", "web-tls", ready), cmCertificate("vault", "vault", "vault-tls", ready), cmCertificate("billing", "inv", "inv-tls", ready))
			// Refused across the cluster and in vault.
			dyn.PrependReactor("list", "certificates", func(a k8stesting.Action) (bool, runtime.Object, error) {
				if ns := a.GetNamespace(); ns != "" && ns != "vault" {
					return false, nil, nil
				}
				return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "cert-manager.io", Resource: "certificates"}, "", nil)
			})
			router := http.NewServeMux()
			NewCertHandler(cs, dyn).RegisterRoutes(router)
			resp := getCerts(t, router, "/api/v1/certificates")
			var rows []string
			for _, c := range resp.Certificates {
				rows = append(rows, c.Namespace+"/"+c.Name+":"+c.Source)
			}
			slices.Sort(rows)
			if !slices.Equal(rows, tc.wantRows) {
				t.Errorf("%s: certificates = %v, want %v", tc.name, rows, tc.wantRows)
			}
			if !slices.Equal(resp.SkippedNamespaces, tc.wantSkipped) || resp.SecretsRefused != tc.wantSecretsRefused || resp.CertManager != scannerOK {
				t.Errorf("%s: skipped %v, secretsRefused %v, certManager %q; want %v, %v and ok",
					tc.name, resp.SkippedNamespaces, resp.SecretsRefused, resp.CertManager, tc.wantSkipped, tc.wantSecretsRefused)
			}
			if !slices.Equal(resp.CertManagerSkippedNamespaces, tc.wantCertManagerSkip) {
				t.Errorf("%s: certManagerSkippedNamespaces = %v, want %v", tc.name, resp.CertManagerSkippedNamespaces, tc.wantCertManagerSkip)
			}
		}
	})

	t.Run("both refused", func(t *testing.T) {
		t.Parallel()
		cs := fake.NewClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}})
		cs.PrependReactor("list", "secrets", func(k8stesting.Action) (bool, runtime.Object, error) { return true, nil, forbidden })
		dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
			map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"}, cmCertificate("shop", "web", "web-tls", ready))
		dyn.PrependReactor("list", "certificates", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "cert-manager.io", Resource: "certificates"}, "", nil)
		})
		router := http.NewServeMux()
		NewCertHandler(cs, dyn).RegisterRoutes(router)
		requireStatus(t, apiGet(t, router, "/api/v1/certificates"), http.StatusForbidden)
	})
}

// Most clusters don't run cert-manager. Discovery says so before anything
// is listed: a namespace-limited user made a list of Certificates in each
// namespace, refused by RBAC before the API server looked for the type,
// and was told they may not list them.
func TestCertificates_AskDiscoveryForCertManager(t *testing.T) {
	t.Parallel()
	forbidden := apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "", errors.New("no"))
	typed := []runtime.Object{tlsSecret(t, "shop", "web-tls")}
	for i := range 10 {
		typed = append(typed, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("team-%02d", i)}})
	}
	typed = append(typed, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop"}})
	cs := fake.NewClientset(typed...)
	cs.PrependReactor("list", "secrets", func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetNamespace() == "" {
			return true, nil, forbidden
		}
		return false, nil, nil
	})
	cs.Resources = []*metav1.APIResourceList{{GroupVersion: "v1", APIResources: []metav1.APIResource{{Name: "secrets", Namespaced: true, Kind: "Secret"}}}}
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"})
	var lists atomic.Int32
	dyn.PrependReactor("list", "certificates", func(k8stesting.Action) (bool, runtime.Object, error) {
		lists.Add(1)
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "cert-manager.io", Resource: "certificates"}, "", nil)
	})
	router := http.NewServeMux()
	NewCertHandler(cs, dyn).RegisterRoutes(router)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/certificates", nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "c", User: "viewer", Clientset: cs, Dynamic: dyn}))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	requireStatus(t, rec, http.StatusOK)
	var resp CertResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if resp.CertManager != scannerNotInstalled || len(resp.Certificates) != 1 {
		t.Errorf("certManager %q, %d certificates; want notInstalled and web-tls", resp.CertManager, len(resp.Certificates))
	}
	if n := lists.Load(); n != 0 {
		t.Errorf("%d lists of Certificates, want none", n)
	}
}

// Most namespace-limited users may not list namespaces. Under All
// namespaces they get the certificates of their kubeconfig context's
// namespace, as on Policies, rather than a refusal.
func TestCertificates_ContextNamespaceForAUserWhoMayNotListNamespaces(t *testing.T) {
	t.Parallel()
	forbidden := func(a k8stesting.Action) (bool, runtime.Object, error) {
		if a.GetNamespace() == "shop" {
			return false, nil, nil
		}
		return true, nil, apierrors.NewForbidden(a.GetResource().GroupResource(), "", errors.New("RBAC"))
	}
	cs := fake.NewClientset(tlsSecret(t, "shop", "web-tls"), tlsSecret(t, "billing", "api-tls"))
	cs.PrependReactor("list", "namespaces", forbidden)
	cs.PrependReactor("list", "secrets", forbidden)
	cs.Resources = []*metav1.APIResourceList{{GroupVersion: "cert-manager.io/v1", APIResources: []metav1.APIResource{{Name: "certificates", Namespaced: true, Kind: "Certificate"}}}}
	dyn := fakedynamic.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{certManagerGVR: "CertificateList"}, cmCertificate("shop", "web", "web-tls", nil))
	dyn.PrependReactor("list", "certificates", forbidden)

	for _, tc := range []struct {
		name    string
		handler *CertHandler
		status  int
	}{
		{"the context's namespace", NewCertHandler(cs, dyn).WithContextNamespace(func(string) string { return "shop" }), http.StatusOK},
		{"no context namespace", NewCertHandler(cs, dyn), http.StatusForbidden},
	} {
		router := http.NewServeMux()
		tc.handler.RegisterRoutes(router)
		req := httptest.NewRequest(http.MethodGet, "/api/v1/certificates", nil)
		req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{Context: "certs", User: "viewer", Clientset: cs, Dynamic: dyn}))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		requireStatus(t, rec, tc.status)
		if tc.status != http.StatusOK {
			continue
		}
		var resp CertResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		if len(resp.Certificates) != 1 || resp.Certificates[0].Namespace != "shop" || resp.CertManager != scannerOK {
			t.Errorf("%s: certificates %+v, cert-manager %q; want shop's, read", tc.name, resp.Certificates, resp.CertManager)
		}
	}
}
