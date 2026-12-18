// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// whyOf is the why of a check's answer, as the page reads it.
func whyOf(t *testing.T, v any) map[string]any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Why map[string]any `json:"why"`
	}
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out.Why
}

// caPEM is the PEM of srv's certificate, as a kubeconfig's
// certificate-authority-data holds it.
func caPEM(srv *httptest.Server) []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw})
}

// healthyServer answers /healthz and /version, and lists nothing.
func healthyServer(t *testing.T, tlsServer bool) *httptest.Server {
	t.Helper()
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = w.Write([]byte("ok"))
		case "/version":
			_, _ = w.Write([]byte(`{"gitVersion":"v1.35.0"}`))
		default:
			http.NotFound(w, r)
		}
	})
	var srv *httptest.Server
	if tlsServer {
		srv = httptest.NewTLSServer(h)
	} else {
		srv = httptest.NewServer(h)
	}
	t.Cleanup(srv.Close)
	return srv
}

// What kubectl says about a cluster it can't use, KubeGlass says too: a
// credential plugin that isn't installed (by name), a certificate for other
// names than the one checked, one no CA in the kubeconfig signed, and only
// then that nothing answered. Each was "the cluster didn't answer".
func TestAClusterSaysWhyItCantBeUsed(t *testing.T) {
	answering := healthyServer(t, false)
	secure := healthyServer(t, true)
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()

	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	for name, c := range map[string]struct {
		cfg    *rest.Config
		reason string
		says   []string
	}{
		"test-plugin-missing": {
			cfg: &rest.Config{Host: answering.URL, ExecProvider: &clientcmdapi.ExecConfig{
				Command: "kg-no-such-plugin", APIVersion: "client.authentication.k8s.io/v1beta1", InteractiveMode: clientcmdapi.NeverExecInteractiveMode,
				InstallHint: "Install kg-no-such-plugin with your package manager.",
			}},
			reason: "pluginMissing",
			says:   []string{"kg-no-such-plugin", "isn't installed"},
		},
		"test-wrong-name": {
			cfg:    &rest.Config{Host: secure.URL, TLSClientConfig: rest.TLSClientConfig{CAData: caPEM(secure), ServerName: "wrong-name.example"}},
			reason: "certificateHost",
			says:   []string{"certificate is for", "example.com", "not wrong-name.example"},
		},
		"test-untrusted": {
			cfg:    &rest.Config{Host: secure.URL},
			reason: "certificateAuthority",
			says:   []string{"certificate", "isn't signed by a CA the kubeconfig trusts"},
		},
		"test-no-answer": {cfg: &rest.Config{Host: down.URL}, reason: "noAnswer", says: []string{clusterNoAnswer}},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, c.cfg); err != nil {
			t.Fatal(err)
		}
		got := h.contextProblems(context.Background(), name)
		for _, s := range c.says {
			if got.Reachable || !strings.Contains(got.Error, s) {
				t.Errorf("%s problems: %+v, want it to say %q", name, got, s)
			}
		}
		if why := whyOf(t, got); why["reason"] != c.reason {
			t.Errorf("%s problems: why %v, want reason %s", name, why, c.reason)
		}
		health := fh.clusterHealth(context.Background(), name)
		if why := whyOf(t, health); health.Status != "unreachable" || why["reason"] != c.reason {
			t.Errorf("%s fleet health: %+v, why %v, want reason %s", name, health, why, c.reason)
		}
	}
	missing := whyOf(t, h.contextProblems(context.Background(), "test-plugin-missing"))
	if missing["program"] != "kg-no-such-plugin" || missing["detail"] != "Install kg-no-such-plugin with your package manager." {
		t.Errorf("a missing plugin's why: %v, want its name and the kubeconfig's install hint", missing)
	}
	wrong := whyOf(t, h.contextProblems(context.Background(), "test-wrong-name"))
	if wrong["host"] != "wrong-name.example" || !strings.Contains(fmt.Sprint(wrong["names"]), "example.com") {
		t.Errorf("a certificate for other names: why %v, want the name checked and the certificate's", wrong)
	}
}

// The words for an error of the first request, without the request: a
// plugin that isn't installed or that failed, a certificate for another
// name, and a request that ran out of time are each said apart from no
// answer.
func TestUnansweredTextTellsWhyApart(t *testing.T) {
	missing := &url.Error{Op: "Get", URL: "https://gke.example/healthz", Err: errors.New("getting credentials: exec: executable gke-gcloud-auth-plugin not found\n\nIt looks like you are trying to use a client-go credential plugin that is not installed")}
	failed := &url.Error{Op: "Get", URL: "https://eks.example/healthz", Err: errors.New("getting credentials: exec: executable aws failed with exit code 255")}
	cert := &x509.Certificate{DNSNames: []string{"colima", "kubernetes"}}
	hostname := &url.Error{Op: "Get", URL: "https://127.0.0.1:6443/healthz", Err: fmt.Errorf("tls: failed to verify certificate: %w", x509.HostnameError{Certificate: cert, Host: "wrong-name.example"})}
	late := &url.Error{Op: "Get", URL: "https://127.0.0.1:6443/healthz", Err: context.DeadlineExceeded}
	for err, want := range map[error][]string{
		missing:  {"gke-gcloud-auth-plugin", "isn't installed"},
		failed:   {"credential plugin", "aws failed with exit code 255"},
		hostname: {"certificate is for colima, kubernetes, not wrong-name.example"},
		late:     {"too slow"},
	} {
		got := unansweredText(err)
		for _, w := range want {
			if got == clusterNoAnswer || !strings.Contains(got, w) {
				t.Errorf("unansweredText(%v) = %q, want it to say %q", err, got, w)
			}
		}
	}
}

// slowServers are an API server slow to answer its first /healthz and
// /version only, and one that never answers, counting what it is asked.
func slowServers(t *testing.T) (slowOnce, stuck string, asked *atomic.Int32) {
	t.Helper()
	var first, firstVersion atomic.Bool
	once := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if (r.URL.Path == "/healthz" && !first.Swap(true)) || (r.URL.Path == "/version" && !firstVersion.Swap(true)) {
			time.Sleep(400 * time.Millisecond)
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = w.Write([]byte("ok"))
		case "/version":
			_, _ = w.Write([]byte(`{"gitVersion":"v1.35.0"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(once.Close)
	release := make(chan struct{})
	asked = &atomic.Int32{}
	never := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(never.Close)
	t.Cleanup(func() { close(release) })
	return once.URL, never.URL, asked
}

// within reports whether ok holds within 3 seconds.
func within(ok func() bool) bool {
	return withinFor(3*time.Second, ok)
}

// withinFor reports whether ok holds within d.
func withinFor(d time.Duration, ok func() bool) bool {
	for deadline := time.Now().Add(d); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if ok() {
			return true
		}
	}
	return false
}

// A cluster slow to answer its first check under load isn't one that is
// down, and no request waits for it: the check answers "slow" when its
// first try runs out of time and asks again in the background, whose
// answer the next request gets. A slow answer is kept for a short while
// like the others, so a page's other requests don't each wait for it.
func TestASlowClusterIsCheckedAgainNotCalledDown(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 100*time.Millisecond, 2*time.Second
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	slowOnce, stuck, asked := slowServers(t)
	h := testAPIHandler(t)
	for name, host := range map[string]string{"test-slow-once": slowOnce, "test-stuck": stuck} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: host}); err != nil {
			t.Fatal(err)
		}
	}

	start := time.Now()
	got := h.contextProblems(context.Background(), "test-slow-once")
	if took := time.Since(start); took > time.Second || got.Reachable || whyOf(t, got)["reason"] != "slow" {
		t.Errorf("a cluster slow to its first check: %+v after %v, want slow at once", got, took)
	}
	if !within(func() bool { return h.contextProblems(context.Background(), "test-slow-once").Reachable }) {
		t.Error("the check asked again in the background never answered reachable")
	}

	start = time.Now()
	got = h.contextProblems(context.Background(), "test-stuck")
	if took := time.Since(start); took > time.Second || got.Reachable || whyOf(t, got)["reason"] != "slow" || !strings.Contains(got.Error, "too slow") {
		t.Errorf("a cluster that stays slow: %+v after %v, want slow at once", got, took)
	}
	before := asked.Load()
	start = time.Now()
	h.contextProblems(context.Background(), "test-stuck")
	if took := time.Since(start); took > 50*time.Millisecond || asked.Load() > before+1 {
		t.Errorf("the next request took %v and asked %d more times, want the kept slow answer", took, asked.Load()-before)
	}
}

// /fleet/health and the health summary don't wait for a slow cluster
// either: they answer "slow" when the first try runs out of time, keep it,
// and ask again in the background.
func TestFleetHealthAndSummaryDontWaitForASlowCluster(t *testing.T) {
	oldProbe := contextProbeTimeout
	contextProbeTimeout = 100 * time.Millisecond
	t.Cleanup(func() { contextProbeTimeout = oldProbe })
	slowOnce, stuck, asked := slowServers(t)
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	for name, host := range map[string]string{"test-fleet-slow-once": slowOnce, "test-fleet-stuck": stuck} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: host}); err != nil {
			t.Fatal(err)
		}
	}
	start := time.Now()
	got := fh.clusterHealth(context.Background(), "test-fleet-slow-once")
	if took := time.Since(start); took > time.Second || whyOf(t, got)["reason"] != "slow" {
		t.Errorf("fleet health of a cluster slow to its first check: %+v after %v, want slow at once", got, took)
	}
	if !within(func() bool {
		return fh.clusterHealth(context.Background(), "test-fleet-slow-once").Version == "v1.35.0"
	}) {
		t.Error("fleet health asked again in the background never got the version")
	}
	for _, check := range []func() any{
		func() any { return fh.clusterHealth(context.Background(), "test-fleet-stuck") },
		func() any { return fh.probeContextHealthz(context.Background(), "test-fleet-stuck") },
	} {
		start = time.Now()
		if why := whyOf(t, check()); why["reason"] != "slow" || time.Since(start) > time.Second {
			t.Errorf("a stuck cluster: why %v after %v, want slow at once", why, time.Since(start))
		}
		before := asked.Load()
		start = time.Now()
		check()
		if took := time.Since(start); took > 50*time.Millisecond || asked.Load() > before+1 {
			t.Errorf("asked again: took %v and %d more requests, want the kept slow answer", took, asked.Load()-before)
		}
	}
}

// A node list that ran out of time isn't the user not being allowed to
// list nodes, which the page says for "cannot list nodes".
func TestFleetHealthSaysCannotListNodesOnlyWhenRefused(t *testing.T) {
	status := func(code int, reason string) *httptest.Server {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if r.URL.Path == "/version" {
				_, _ = w.Write([]byte(`{"gitVersion":"v1.35.0"}`))
				return
			}
			w.WriteHeader(code)
			_, _ = fmt.Fprintf(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":%q,"code":%d}`, reason, code)
		}))
		t.Cleanup(srv.Close)
		return srv
	}
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	for name, c := range map[string]struct {
		host, want string
	}{
		"test-nodes-forbidden": {status(http.StatusForbidden, "Forbidden").URL, "cannot list nodes"},
		"test-nodes-timeout":   {status(http.StatusGatewayTimeout, "Timeout").URL, "the cluster was too slow to list nodes"},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: c.host}); err != nil {
			t.Fatal(err)
		}
		if got := fh.clusterHealth(context.Background(), name); got.Error != c.want {
			t.Errorf("%s: %+v, want %q", name, got, c.want)
		}
	}
}

// clientCertificate is a client certificate and its key, in PEM, valid
// until notAfter.
func clientCertificate(t *testing.T, notAfter time.Time) (certPEM, keyPEM []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "kg-cert-user"},
		NotBefore: notAfter.AddDate(-1, 0, 0), NotAfter: notAfter,
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
}

// An API server that refuses a client certificate that expired says only
// Unauthorized; KubeGlass has the certificate and says that it expired, and
// when, which is what tells the user to get a new one. A refusal of one
// that hasn't expired is still refused credentials.
func TestAnExpiredClientCertificateSaysSo(t *testing.T) {
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
	}))
	t.Cleanup(refusing.Close)
	expiredCert, expiredKey := clientCertificate(t, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC))
	validCert, validKey := clientCertificate(t, time.Now().AddDate(1, 0, 0))
	dir := t.TempDir()
	certFile, keyFile := filepath.Join(dir, "user.crt"), filepath.Join(dir, "user.key")
	if err := os.WriteFile(certFile, expiredCert, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, expiredKey, 0o600); err != nil {
		t.Fatal(err)
	}

	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	for name, c := range map[string]struct {
		tls          rest.TLSClientConfig
		want, reason string
	}{
		"test-expired-data": {rest.TLSClientConfig{CertData: expiredCert, KeyData: expiredKey}, "the client certificate expired on 2025-01-01T00:00:00Z", "clientCertificateExpired"},
		"test-expired-file": {rest.TLSClientConfig{CertFile: certFile, KeyFile: keyFile}, "the client certificate expired on 2025-01-01T00:00:00Z", "clientCertificateExpired"},
		"test-valid":        {rest.TLSClientConfig{CertData: validCert, KeyData: validKey}, clusterRefusedCredentials, "credentials"},
	} {
		if err := k8s.RegisterTestCluster(h.kubeManager, name, &rest.Config{Host: refusing.URL, TLSClientConfig: c.tls}); err != nil {
			t.Fatal(err)
		}
		got := h.contextProblems(context.Background(), name)
		why := whyOf(t, got)
		if got.Reachable || got.Error != c.want || why["reason"] != c.reason {
			t.Errorf("%s problems: %+v, why %v, want %q (%s)", name, got, why, c.want, c.reason)
		}
		if c.reason == "clientCertificateExpired" && why["date"] != "2025-01-01T00:00:00Z" {
			t.Errorf("%s: why %v, want the date it expired", name, why)
		}
		if health := fh.clusterHealth(context.Background(), name); health.Error != c.want {
			t.Errorf("%s fleet health: %+v, want %q", name, health, c.want)
		}
	}
}

// Other clusters showed a context whose kubeconfig entry KubeGlass can't
// build clients from as "Doesn't answer"; the check says it can't use the
// entry, and why, in the words the setup screen uses (k8s.ContextProblem).
func TestAnEntryKubeGlassCantUseSaysWhy(t *testing.T) {
	answering := healthyServer(t, false)
	missing := filepath.Join(t.TempDir(), "gone.crt")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: \"" + answering.URL + "\"}\n" +
		"users:\n- name: gone\n  user: {client-certificate: \"" + missing + "\", client-key: \"" + missing + "\"}\n" +
		"contexts:\n- name: test-gone\n  context: {cluster: c, user: gone}\ncurrent-context: test-gone\n"
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)

	h := testAPIHandler(t)
	got := h.contextProblems(context.Background(), "test-gone")
	why := whyOf(t, got)
	if got.Reachable || why["reason"] != "badEntry" || !strings.Contains(fmt.Sprint(why["detail"]), "gone.crt doesn't exist") {
		t.Errorf("problems: %+v, why %v, want a bad entry whose certificate file doesn't exist", got, why)
	}
	if !strings.HasPrefix(got.Error, "KubeGlass can't use the context's kubeconfig entry: ") {
		t.Errorf("problems error %q, want it to say KubeGlass can't use the entry", got.Error)
	}
	health := NewFleetHandler(h.kubeManager, nil, nil).clusterHealth(context.Background(), "test-gone")
	if why := whyOf(t, health); why["reason"] != "badEntry" {
		t.Errorf("fleet health: %+v, why %v, want a bad entry", health, why)
	}
}

// A check was kept for 15 seconds (problems) and 30 (fleet health) by the
// context's name and identity: with the kubeconfig entry changed, and the
// context's clients built again for it, the old entry's answer came back.
// It is kept for the clients it ran with.
func TestAChangedEntryIsCheckedAgain(t *testing.T) {
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()
	answering := healthyServer(t, false)
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-moved", &rest.Config{Host: down.URL}); err != nil {
		t.Fatal(err)
	}
	if got := h.contextProblems(context.Background(), "test-moved"); got.Reachable {
		t.Fatalf("a cluster that isn't there: %+v", got)
	}
	if got := fh.clusterHealth(context.Background(), "test-moved"); got.Status != "unreachable" {
		t.Fatalf("fleet health of a cluster that isn't there: %+v", got)
	}
	// The entry now points at a server that answers, and has new clients.
	k8s.UnregisterTestClusterClient(h.kubeManager, "test-moved")
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-moved", &rest.Config{Host: answering.URL}); err != nil {
		t.Fatal(err)
	}
	if got := h.contextProblems(context.Background(), "test-moved"); !got.Reachable {
		t.Errorf("problems after the entry changed: %+v, want the new server's answer", got)
	}
	if got := fh.clusterHealth(context.Background(), "test-moved"); got.Status == "unreachable" {
		t.Errorf("fleet health after the entry changed: %+v, want the new server's answer", got)
	}
}

// A check whose request went away (the page reloaded, a query was
// canceled) failed with "context canceled", which was kept for 15 seconds
// as the cluster not answering: the next page showed every cluster still
// being checked then as "Doesn't answer".
func TestACheckCutShortIsNotKept(t *testing.T) {
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			time.Sleep(200 * time.Millisecond)
			_, _ = w.Write([]byte("ok"))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(slow.Close)
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-cut-short", &rest.Config{Host: slow.URL}); err != nil {
		t.Fatal(err)
	}
	gone, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	h.contextProblems(gone, "test-cut-short")
	if got := h.contextProblems(context.Background(), "test-cut-short"); !got.Reachable {
		t.Errorf("the check after one cut short: %+v, want the cluster's own answer", got)
	}
}

// A cluster that refuses the credentials answered: /fleet/health, and the
// MCP fleet_health tool that reads it, counted it with the unreachable
// ones.
func TestFleetHealthDoesntCountARefusalAsUnreachable(t *testing.T) {
	oneContextKubeconfig(t, "test-fleet-refusing", "test-fleet-down")
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))
	}))
	t.Cleanup(refusing.Close)
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()
	km := k8s.NewTestKubeManager(fake.NewSimpleClientset(), nil)
	for name, host := range map[string]string{"test-fleet-refusing": refusing.URL, "test-fleet-down": down.URL} {
		if err := k8s.RegisterTestCluster(km, name, &rest.Config{Host: host}); err != nil {
			t.Fatal(err)
		}
	}
	resp, err := NewFleetHandler(km, nil, nil).buildFleetHealth(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if resp.Summary.UnreachableClusters != 1 {
		t.Errorf("unreachable %d of %+v, want only the one that doesn't answer", resp.Summary.UnreachableClusters, resp.Clusters)
	}
	for _, c := range resp.Clusters {
		if c.Context == "test-fleet-refusing" && (c.Status == "unreachable" || c.Why == nil || c.Why.Reason != reasonCredentials) {
			t.Errorf("the refusing cluster: %+v, want it not unreachable, saying it refused", c)
		}
	}
}

// The API server fails a request on an expired client certificate before
// anonymous or token authentication (union.NewFailOnError): it answers
// 401, never 403. A 403 for an entry with an expired certificate and a
// working token is the user being refused, not the certificate.
func TestARefusedUserIsntAnExpiredCertificate(t *testing.T) {
	forbidden := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusForbidden)
		_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Forbidden","code":403}`))
	}))
	t.Cleanup(forbidden.Close)
	expiredCert, expiredKey := clientCertificate(t, time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC))
	h := testAPIHandler(t)
	cfg := &rest.Config{Host: forbidden.URL, BearerToken: "works", TLSClientConfig: rest.TLSClientConfig{CertData: expiredCert, KeyData: expiredKey}}
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-forbidden-token", cfg); err != nil {
		t.Fatal(err)
	}
	if why := whyOf(t, h.contextProblems(context.Background(), "test-forbidden-token")); why["reason"] != "refusedUser" {
		t.Errorf("why %v, want the user refused", why)
	}
}

// An expiry was the UTC day in the API's words ("expired on 2025-01-01")
// and the local date and time on the page: a certificate that expired at
// 00:00 UTC read as the day before in America. The API says the instant,
// in RFC 3339, as the diagnosis's TLS step does.
func TestAnExpiryIsSaidAsTheInstant(t *testing.T) {
	for _, u := range []Unreached{
		{Reason: reasonClientCertificateExpired, Date: "2025-01-01T00:00:00Z"},
		{Reason: reasonCertificateExpired, Date: "2025-01-01T00:00:00Z"},
	} {
		if got := u.Text(); !strings.HasSuffix(got, " expired on 2025-01-01T00:00:00Z") {
			t.Errorf("%s: %q, want the RFC 3339 instant", u.Reason, got)
		}
	}
}

// Why an entry can't be used named its files with KubeGlass's folders to
// every signed-in user of a shared KubeGlass. Under the home folder they
// are written with ~, as before; outside it a signed-in user sees the
// file's name only, and only the local user the whole path.
func TestABadEntryShowsPathsAsTheViewerMaySee(t *testing.T) {
	home, elsewhere := t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	answering := healthyServer(t, false)
	inHome, outside := filepath.Join(home, ".kube", "home.crt"), filepath.Join(elsewhere, "certs", "shared.crt")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: \"" + answering.URL + "\"}\n" +
		"users:\n- name: home\n  user: {client-certificate: \"" + inHome + "\", client-key: \"" + inHome + "\"}\n" +
		"- name: outside\n  user: {client-certificate: \"" + outside + "\", client-key: \"" + outside + "\"}\n" +
		"contexts:\n- name: test-path-home\n  context: {cluster: c, user: home}\n- name: test-path-outside\n  context: {cluster: c, user: outside}\ncurrent-context: test-path-home\n"
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	h := testAPIHandler(t)
	alice := context.WithValue(context.Background(), middleware.ContextKeyUserID, "alice")
	for _, c := range []struct {
		ctx              context.Context
		name, has, hasnt string
	}{
		{context.Background(), "test-path-home", "~/.kube/home.crt", home},
		{alice, "test-path-home", "~/.kube/home.crt", home},
		{context.Background(), "test-path-outside", outside, ""},
		{alice, "test-path-outside", "the client certificate shared.crt doesn't exist", elsewhere},
	} {
		detail := fmt.Sprint(whyOf(t, h.contextProblems(c.ctx, c.name))["detail"])
		if !strings.Contains(detail, c.has) || (c.hasnt != "" && strings.Contains(detail, c.hasnt)) {
			t.Errorf("%s as %v: %q, want %q and not %q", c.name, c.ctx.Value(middleware.ContextKeyUserID), detail, c.has, c.hasnt)
		}
	}
}

// The health summary isn't kept, so one cluster whose handshake hangs held
// every summary for its 3 seconds. A failed check is kept for a short
// while, as a slow one is; one that answers isn't.
func TestTheHealthSummaryKeepsAFailedCheckAWhile(t *testing.T) {
	oldProbe := contextProbeTimeout
	contextProbeTimeout = 200 * time.Millisecond
	t.Cleanup(func() { contextProbeTimeout = oldProbe })
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-summary-hang", &rest.Config{Host: "https://" + silentListener(t), TLSClientConfig: rest.TLSClientConfig{Insecure: true}}); err != nil {
		t.Fatal(err)
	}
	if got := fh.probeContextHealthz(context.Background(), "test-summary-hang"); got.Reachable || got.Why == nil || got.Why.Reason != reasonNoAnswer {
		t.Fatalf("a hanging handshake: %+v", got)
	}
	start := time.Now()
	fh.probeContextHealthz(context.Background(), "test-summary-hang")
	if took := time.Since(start); took > 50*time.Millisecond {
		t.Errorf("the next summary took %v, want the kept answer", took)
	}
}

// A cluster that always answers between the first try and the budget (an
// API server under load, a far one) flapped: each poll after the kept
// answers expired ran a new first try and said "slow" until the background
// check answered again. The last answer that wasn't slow is the cluster's
// last known state: it is given while the background check refreshes it,
// and "slow" only when there is none.
func TestASlowClusterKeepsItsLastKnownState(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 100*time.Millisecond, 2*time.Second
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/healthz":
			_, _ = w.Write([]byte("ok"))
		case "/version":
			_, _ = w.Write([]byte(`{"gitVersion":"v1.35.0"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(slow.Close)
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-always-slow", &rest.Config{Host: slow.URL}); err != nil {
		t.Fatal(err)
	}
	// The kept answers expire; the last known state stays.
	expire := func() {
		contextProblemsCache.Clear()
		problemsRetry.kept.Clear()
		fh.fleetProbes.Clear()
		fh.fleetRetry.kept.Clear()
		fh.summaryRetry.kept.Clear()
	}
	checks := map[string]func() bool{
		"problems": func() bool { return h.contextProblems(context.Background(), "test-always-slow").Reachable },
		"fleet":    func() bool { return fh.clusterHealth(context.Background(), "test-always-slow").Version != "" },
		"summary":  func() bool { return fh.probeContextHealthz(context.Background(), "test-always-slow").Reachable },
	}
	for name, ok := range checks {
		if ok() {
			t.Fatalf("%s: the first check answered at once, want slow", name)
		}
		if !within(ok) {
			t.Fatalf("%s: the background check never answered", name)
		}
		for i := range 3 {
			expire()
			if !ok() {
				t.Errorf("%s, poll %d after the kept answers expired: slow, want the last known state", name, i)
			}
			time.Sleep(400 * time.Millisecond)
		}
	}
}

// While any cluster was slow the pages asked again every 5 s, for as long
// as it stayed slow, though once the background check with the whole time
// said slow too, there was nothing new to fetch. An answer given while a
// background check runs says so (rechecking), and only that one.
func TestAnAnswerSaysWhileItIsCheckedAgain(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 100*time.Millisecond, 400*time.Millisecond
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	_, stuck, _ := slowServers(t)
	h := testAPIHandler(t)
	fh := NewFleetHandler(h.kubeManager, nil, nil)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-rechecking", &rest.Config{Host: stuck}); err != nil {
		t.Fatal(err)
	}
	rechecking := func(v any) bool {
		t.Helper()
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		var out struct {
			Rechecking bool `json:"rechecking"`
		}
		_ = json.Unmarshal(b, &out)
		return out.Rechecking
	}
	for name, check := range map[string]func() any{
		"problems": func() any { return h.contextProblems(context.Background(), "test-rechecking") },
		"summary":  func() any { return fh.probeContextHealthz(context.Background(), "test-rechecking") },
	} {
		if !rechecking(check()) {
			t.Errorf("%s: the first, slow answer doesn't say it is checked again", name)
		}
		// The summary's background check has fleetHealthSummaryTimeout.
		if !withinFor(fleetHealthSummaryTimeout+2*time.Second, func() bool { return !rechecking(check()) }) {
			t.Errorf("%s: still rechecking after the background check, which was slow too, ended", name)
		}
	}
}

// A slow cluster's background check whose clients were retired while it
// probed (the entry changed or left the kubeconfig) went on listing the
// old server with the old entry's credentials, and started informers that
// watched it for 10 minutes.
func TestARetiredClientsBackgroundCheckListsNothing(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 100*time.Millisecond, 2*time.Second
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	var healthz, afterRetire atomic.Int32
	var retired atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if retired.Load() && r.URL.Path != "/healthz" {
			afterRetire.Add(1)
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/healthz":
			if healthz.Add(1) <= 2 {
				time.Sleep(300 * time.Millisecond)
			}
			_, _ = w.Write([]byte("ok"))
		case r.URL.Query().Get("watch") == "true":
			<-r.Context().Done()
		default:
			_, _ = w.Write([]byte(`{"kind":"List","apiVersion":"v1","metadata":{"resourceVersion":"1"},"items":[]}`))
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(srv.CloseClientConnections)
	h := testAPIHandler(t)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-retired", &rest.Config{Host: srv.URL}); err != nil {
		t.Fatal(err)
	}
	cc, err := everyClusterClients(context.Background(), h.kubeManager, "test-retired")
	if err != nil {
		t.Fatal(err)
	}
	if why := whyOf(t, h.contextProblems(context.Background(), "test-retired")); why["reason"] != "slow" {
		t.Fatalf("first try: %v, want slow", why)
	}
	// The background check's probe is waiting: the context leaves now.
	time.Sleep(50 * time.Millisecond)
	k8s.UnregisterTestClusterClient(h.kubeManager, "test-retired")
	k8s.RetireForTest(h.kubeManager, k8s.RetiredClients{ID: cc.BaseID(), Context: "test-retired", Removed: true})
	retired.Store(true)
	time.Sleep(time.Second)
	if n := afterRetire.Load(); n != 0 {
		t.Errorf("the retired clients sent the old server %d lists and watches, want none", n)
	}
}

// /api/v1/contexts named the files of the kubeconfig's current context
// that can't be used by their whole paths to every signed-in user, which
// the Clusters banner and MCP list_clusters show; the other pages name a
// file outside the home folder by its name only, for anyone but the
// local user.
func TestTheContextsListShowsPathsAsTheViewerMaySee(t *testing.T) {
	answering := healthyServer(t, false)
	elsewhere := t.TempDir()
	missing := filepath.Join(elsewhere, "certs", "work.crt")
	kubeconfig := "apiVersion: v1\nkind: Config\nclusters:\n- name: c\n  cluster: {server: \"" + answering.URL + "\"}\n" +
		"users:\n- name: gone\n  user: {client-certificate: \"" + missing + "\", client-key: \"" + missing + "\"}\n- name: ok\n  user: {token: abc}\n" +
		"contexts:\n- name: test-work\n  context: {cluster: c, user: gone}\n- name: test-context\n  context: {cluster: c, user: ok}\ncurrent-context: test-work\n"
	path := filepath.Join(t.TempDir(), "config")
	if err := os.WriteFile(path, []byte(kubeconfig), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KUBECONFIG", path)
	h := testAPIHandler(t)
	problemFor := func(user string) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/contexts", nil)
		req = req.WithContext(context.WithValue(req.Context(), middleware.ContextKeyUserID, user))
		rec := httptest.NewRecorder()
		h.handleListContexts(rec, req)
		var items []ContextListItem
		decodeAPIResponse(t, rec, &items)
		for _, c := range items {
			if c.Name == "test-work" {
				return c.Problem
			}
		}
		t.Fatalf("no test-work in %s", rec.Body)
		return ""
	}
	if got := problemFor("local-user"); !strings.Contains(got, missing) {
		t.Errorf("the local user's problem %q, want the whole path", got)
	}
	if got := problemFor("alice"); strings.Contains(got, elsewhere) || !strings.Contains(got, "work.crt") {
		t.Errorf("alice's problem %q, want the file's name only", got)
	}
}

// A background check ran on a bare goroutine: a panic in a problems scan
// ended the process. It runs as the codebase's other background work
// does, whose panics are logged.
func TestABackgroundCheckThatPanicsDoesntEndTheProcess(t *testing.T) {
	r := newSlowRetry(func(int) bool { return false }, func(i int) int { return i })
	r.again("test-panics", 0, func() int { panic("a scan failed") })
	time.Sleep(100 * time.Millisecond)
}

// Background checks ran on context.WithoutCancel, so the server's shutdown
// didn't end them: they ran on for up to their budget, unwaited, past the
// store's closing. They end with the handler's lifetime.
func TestABackgroundCheckEndsWithTheServer(t *testing.T) {
	oldProbe, oldAll := contextProbeTimeout, contextProblemsTimeout
	contextProbeTimeout, contextProblemsTimeout = 100*time.Millisecond, 5*time.Second
	t.Cleanup(func() { contextProbeTimeout, contextProblemsTimeout = oldProbe, oldAll })
	var inFlight atomic.Int32
	stuck := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		inFlight.Add(1)
		defer inFlight.Add(-1)
		<-r.Context().Done()
	}))
	t.Cleanup(stuck.Close)
	h := testAPIHandler(t)
	life, end := context.WithCancel(context.Background())
	defer end()
	h.SetLifetime(life)
	if err := k8s.RegisterTestCluster(h.kubeManager, "test-shutdown", &rest.Config{Host: stuck.URL}); err != nil {
		t.Fatal(err)
	}
	h.contextProblems(context.Background(), "test-shutdown")
	if !within(func() bool { return inFlight.Load() == 1 }) {
		t.Fatal("no background check started")
	}
	end()
	if !withinFor(time.Second, func() bool { return inFlight.Load() == 0 }) {
		t.Error("the background check went on after the server's lifetime ended")
	}
}
