// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	chart "helm.sh/helm/v4/pkg/chart/v2"
	"helm.sh/helm/v4/pkg/release/common"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	"helm.sh/helm/v4/pkg/storage/driver"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// dbManifest is a release's manifest with a Secret whose data holds
// dataValue (base64) and whose stringData holds plain, and a Service.
func dbManifest(dataValue, plain, port string) string {
	return `---
# Source: db/templates/secret.yaml
apiVersion: v1
kind: Secret
metadata:
  name: db-auth
type: Opaque
data:
  postgres-password: ` + dataValue + `
stringData:
  admin-password: ` + plain + `
---
# Source: db/templates/svc.yaml
apiVersion: v1
kind: Service
metadata:
  name: db
spec:
  ports:
    - port: ` + port + `
`
}

// helmReleaseServer is an API server holding release db in shop with
// these revisions' manifests, the last one deployed, as Helm stores them.
func helmReleaseServer(t *testing.T, manifests ...string) string {
	t.Helper()
	store := fake.NewClientset()
	d := driver.NewSecrets(store.CoreV1().Secrets("shop"))
	for i, m := range manifests {
		status := common.StatusSuperseded
		if i == len(manifests)-1 {
			status = common.StatusDeployed
		}
		rel := &rv1.Release{
			Name: "db", Namespace: "shop", Version: i + 1, Manifest: m,
			Info:  &rv1.Info{Status: status},
			Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "db", Version: "1.0.0", APIVersion: "v2"}},
		}
		if err := d.Create(fmt.Sprintf("sh.helm.release.v1.db.v%d", i+1), rel); err != nil {
			t.Fatal(err)
		}
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		secrets := store.CoreV1().Secrets("shop")
		switch {
		case r.URL.Path == "/version":
			_, _ = io.WriteString(w, `{"major":"1","minor":"37","gitVersion":"v1.37.0"}`)
		case r.URL.Path == "/api/v1/namespaces/shop/secrets":
			l, err := secrets.List(r.Context(), metav1.ListOptions{LabelSelector: r.URL.Query().Get("labelSelector")})
			if err != nil {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			l.APIVersion, l.Kind = "v1", "SecretList"
			_ = json.NewEncoder(w).Encode(l)
		case strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/shop/secrets/"):
			s, err := secrets.Get(r.Context(), strings.TrimPrefix(r.URL.Path, "/api/v1/namespaces/shop/secrets/"), metav1.GetOptions{})
			if err != nil {
				w.WriteHeader(http.StatusNotFound)
				_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`)
				return
			}
			s.APIVersion, s.Kind = "v1", "Secret"
			_ = json.NewEncoder(w).Encode(s)
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"NotFound","code":404}`)
		}
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// getReleaseManifest asks for a release's manifest as dev, who may read
// Secrets in shop when readSecrets is true.
func getReleaseManifest(t *testing.T, host, query string, readSecrets bool) (string, http.Header) {
	t.Helper()
	access := fake.NewClientset()
	access.PrependReactor("create", "selfsubjectaccessreviews", func(a k8stesting.Action) (bool, runtime.Object, error) {
		review := a.(k8stesting.CreateAction).GetObject().(*authorizationv1.SelfSubjectAccessReview)
		attrs := review.Spec.ResourceAttributes
		review.Status.Allowed = readSecrets && attrs.Resource == "secrets" && attrs.Namespace == "shop"
		return true, review, nil
	})
	router := http.NewServeMux()
	NewHelmHandler(k8s.NewTestKubeManager(fake.NewClientset(), nil)).RegisterRoutes(router)
	req := httptest.NewRequest(http.MethodGet, "/api/v1/helm/releases/shop/db"+query, nil)
	req = req.WithContext(k8s.WithClients(req.Context(), &k8s.Clients{
		Context: fmt.Sprintf("helm-secrets-%v", readSecrets), User: "dev", Clientset: access, Config: &rest.Config{Host: host},
	}))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET %s: %d %s", req.URL, rec.Code, rec.Body.String())
	}
	var body struct {
		Data struct{ Manifest string } `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rec.Body.String(), "c3VwZXItc2VjcmV0LXB3") != strings.Contains(body.Data.Manifest, "c3VwZXItc2VjcmV0LXB3") {
		t.Fatal("a value outside the manifest")
	}
	return body.Data.Manifest, rec.Header()
}

// secretDoc is the Secret's document of a manifest.
func secretDoc(manifest string) string {
	for doc := range strings.SplitSeq(manifest, "\n---\n") {
		if strings.Contains(doc, "kind: Secret") {
			return doc
		}
	}
	return ""
}

// A release's manifest hides its Secrets' values, as every other read
// does, behind a short hash of each: two revisions compare equal where a
// value didn't change and differ where it did.
func TestHelmRelease_ManifestHidesSecretValues(t *testing.T) {
	t.Parallel()
	host := helmReleaseServer(t,
		dbManifest("c3VwZXItc2VjcmV0LXB3", "plain-text-admin-pw", "5432"),
		dbManifest("c3VwZXItc2VjcmV0LXB3", "plain-text-admin-pw", "5433"),
		dbManifest("bmV3LXNlY3JldA==", "plain-text-admin-pw", "5433"),
	)
	current, _ := getReleaseManifest(t, host, "", false)
	for _, value := range []string{"c3VwZXItc2VjcmV0LXB3", "super-secret-pw", "bmV3LXNlY3JldA==", "plain-text-admin-pw"} {
		if strings.Contains(current, value) {
			t.Errorf("the manifest holds %q:\n%s", value, current)
		}
	}
	if !strings.Contains(current, "postgres-password: sha256:") || !strings.Contains(current, "# Source: db/templates/secret.yaml") ||
		!strings.Contains(current, "# Source: db/templates/svc.yaml\napiVersion: v1\nkind: Service\nmetadata:\n  name: db\nspec:\n  ports:\n    - port: 5433\n") {
		t.Errorf("want the Secret's keys with hashes and the rest as Helm wrote it:\n%s", current)
	}

	first, _ := getReleaseManifest(t, host, "?revision=1", false)
	second, _ := getReleaseManifest(t, host, "?revision=2", false)
	if first == second || secretDoc(first) == "" || secretDoc(first) != secretDoc(second) {
		t.Errorf("revisions 1 and 2 have the same Secret and another Service; their Secrets should compare equal:\n%s\n---\n%s", first, second)
	}
	if secretDoc(second) == secretDoc(current) {
		t.Errorf("revision 3 changed the password; its Secret should differ:\n%s", current)
	}
}

// showValues=true shows the values to someone who may read the Secrets,
// and to no one else.
func TestHelmRelease_ShowValuesNeedsSecretAccess(t *testing.T) {
	t.Parallel()
	host := helmReleaseServer(t, dbManifest("c3VwZXItc2VjcmV0LXB3", "plain-text-admin-pw", "5432"))
	shown, header := getReleaseManifest(t, host, "?showValues=true", true)
	if !strings.Contains(shown, "postgres-password: c3VwZXItc2VjcmV0LXB3") || !strings.Contains(shown, "admin-password: plain-text-admin-pw") {
		t.Errorf("a user who may read Secrets asked for the values:\n%s", shown)
	}
	if header.Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q; values asked for stay out of caches", header.Get("Cache-Control"))
	}
	if hidden, _ := getReleaseManifest(t, host, "?showValues=true", false); strings.Contains(hidden, "c3VwZXItc2VjcmV0LXB3") || strings.Contains(hidden, "plain-text-admin-pw") {
		t.Errorf("a user who may not read Secrets got the values:\n%s", hidden)
	}
}

// A dry run's manifest and hooks hide Secret values the same way, so the
// upgrade preview compares them with the release's.
func TestHelmRunResult_HidesSecretValues(t *testing.T) {
	t.Parallel()
	manifest := dbManifest("c3VwZXItc2VjcmV0LXB3", "plain-text-admin-pw", "5432")
	rel := &rv1.Release{
		Name: "db", Namespace: "shop", Manifest: manifest, Info: &rv1.Info{Status: common.StatusPendingUpgrade},
		Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "db", Version: "1.0.0"}},
		Hooks: []*rv1.Hook{{Path: "db/templates/hook.yaml", Manifest: manifest, Events: []rv1.HookEvent{rv1.HookPreUpgrade}}},
	}
	out := helmRunResult("upgraded", rel, true)
	b, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), "c3VwZXItc2VjcmV0LXB3") || strings.Contains(string(b), "plain-text-admin-pw") {
		t.Errorf("the dry run's answer holds Secret values: %s", b)
	}
	host := helmReleaseServer(t, manifest)
	current, _ := getReleaseManifest(t, host, "", false)
	if secretDoc(out["manifest"].(string)) != secretDoc(current) {
		t.Errorf("the dry run's Secret should compare equal with the release's:\n%s\n---\n%s", out["manifest"], current)
	}
}

// oddSecretManifests write a Secret in ways other than Helm's usual
// block YAML, each with the value LEAKME, before a Service.
var oddSecretManifests = map[string]string{
	"crlf template":               "---\n# Source: db/templates/secret.yaml\napiVersion: v1\r\nkind: Secret\r\nmetadata:\r\n  name: x\r\nstringData:\r\n  password: LEAKME\r\n",
	"json":                        "---\n# Source: db/templates/secret.yaml\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"data\":{\"password\":\"TEVBS01F\"},\"stringData\":{\"token\":\"LEAKME\"}}\n",
	"SecretList":                  "---\n# Source: db/templates/secrets.yaml\napiVersion: v1\nkind: SecretList\nitems:\n- metadata:\n    name: x\n  stringData:\n    password: LEAKME\n",
	"comment after the separator": "---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n--- # the Secret\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"comment right after ---":     "---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---#c\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"NEL after ---":               "---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u0085\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"LS after ---":                "---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u2028\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"PS after ---":                "---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u2029\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"json stream":                 "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\"}}\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}\n",
	// One hook to Helm, which creates both objects.
	"hook that starts with json": "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"pre\",\"annotations\":{\"helm.sh/hook\":\"pre-upgrade\"}}}\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
}

// The release, a revision of it, a dry run and its hooks hide a Secret's
// values however the manifest writes the Secret.
func TestHelmRelease_HidesSecretValuesWrittenAnyWay(t *testing.T) {
	t.Parallel()
	for name, secret := range oddSecretManifests {
		manifest := secret + "---\n# Source: db/templates/svc.yaml\napiVersion: v1\nkind: Service\nmetadata:\n  name: db\n"
		host := helmReleaseServer(t, manifest, manifest)
		current, _ := getReleaseManifest(t, host, "", false)
		first, _ := getReleaseManifest(t, host, "?revision=1", false)
		rel := &rv1.Release{
			Name: "db", Namespace: "shop", Manifest: manifest, Info: &rv1.Info{Status: common.StatusPendingUpgrade},
			Chart: &chart.Chart{Metadata: &chart.Metadata{Name: "db", Version: "1.0.0"}},
			Hooks: []*rv1.Hook{{Path: "db/templates/hook.yaml", Manifest: secret, Events: []rv1.HookEvent{rv1.HookPreUpgrade}}},
		}
		run := helmRunResult("upgraded", rel, true)
		hooks := run["hooks"].([]HelmHook)
		for path, got := range map[string]string{"release": current, "revision 1": first, "dry run": run["manifest"].(string), "hook": hooks[0].Manifest} {
			if strings.Contains(got, "LEAKME") || strings.Contains(got, "TEVBS01F") || !strings.Contains(got, "sha256:") {
				t.Errorf("%s, %s: want the values hashed:\n%s", name, path, got)
			}
		}
		if !strings.Contains(current, "# Source: db/templates/svc.yaml\napiVersion: v1\nkind: Service\nmetadata:\n  name: db\n") {
			t.Errorf("%s: the Service should stay as Helm wrote it:\n%s", name, current)
		}
		if current != run["manifest"] {
			t.Errorf("%s: the dry run should compare equal with the release:\n%s\n---\n%s", name, current, run["manifest"])
		}
	}
}
