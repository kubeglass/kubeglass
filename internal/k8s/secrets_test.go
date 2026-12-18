// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"strings"
	"testing"
	"unicode/utf16"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const lastApplied = `{"apiVersion":"v1","kind":"Secret","metadata":{"name":"db"},"stringData":{"password":"hunter2"},"data":{"user":"YXBw"}}`

func secretObject() map[string]any {
	return map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"metadata": map[string]any{
			"name":        "db",
			"annotations": map[string]any{LastAppliedAnnotation: lastApplied, "team": "data"},
		},
		"data":       map[string]any{"password": "aHVudGVyMg==", "user": "YXBw"},
		"stringData": map[string]any{"extra": "plain"},
	}
}

func TestRedactSecret(t *testing.T) {
	t.Parallel()
	obj := secretObject()
	RedactSecret(obj)
	for _, field := range []string{"data", "stringData"} {
		for k, v := range obj[field].(map[string]any) {
			if v != Redacted {
				t.Errorf("%s.%s = %v, want %s", field, k, v, Redacted)
			}
		}
	}
	ann := obj["metadata"].(map[string]any)["annotations"].(map[string]any)
	got := ann[LastAppliedAnnotation].(string)
	if strings.Contains(got, "hunter2") || strings.Contains(got, "YXBw") {
		t.Errorf("last-applied still holds a value: %s", got)
	}
	if !strings.Contains(got, `"password":"REDACTED"`) || !strings.Contains(got, `"user":"REDACTED"`) {
		t.Errorf("last-applied = %s, want its keys kept with REDACTED values", got)
	}
	if ann["team"] != "data" {
		t.Errorf("other annotations changed: %v", ann)
	}
}

// Lists and watches send a Secret's keys with empty values, and nothing
// of the values in its last-applied copy.
func TestEmptySecretValues(t *testing.T) {
	t.Parallel()
	obj := secretObject()
	EmptySecretValues(obj)
	data := obj["data"].(map[string]any)
	if len(data) != 2 || data["password"] != "" || data["user"] != "" {
		t.Errorf("data = %v, want both keys with empty values", data)
	}
	if _, ok := obj["stringData"]; ok {
		t.Error("stringData should go")
	}
	got := obj["metadata"].(map[string]any)["annotations"].(map[string]any)[LastAppliedAnnotation].(string)
	if strings.Contains(got, "hunter2") || strings.Contains(got, "YXBw") {
		t.Errorf("last-applied still holds a value: %s", got)
	}
}

func TestRedactSecretLeavesOtherKinds(t *testing.T) {
	t.Parallel()
	obj := secretObject()
	obj["kind"] = "ConfigMap"
	RedactSecret(obj)
	if obj["data"].(map[string]any)["password"] != "aHVudGVyMg==" {
		t.Error("a ConfigMap's data was redacted")
	}
}

func TestDigestSecret(t *testing.T) {
	t.Parallel()
	a, b := secretObject(), secretObject()
	b["data"].(map[string]any)["password"] = "b3RoZXI="
	DigestSecret(a)
	DigestSecret(b)
	da, db := a["data"].(map[string]any), b["data"].(map[string]any)
	if da["user"] != db["user"] {
		t.Errorf("equal values got different digests: %v, %v", da["user"], db["user"])
	}
	if da["password"] == db["password"] {
		t.Error("different values got the same digest")
	}
	if p, _ := da["password"].(string); !strings.HasPrefix(p, "sha256:") || strings.Contains(p, "aHVudGVyMg") {
		t.Errorf("password = %q, want a sha256 digest", p)
	}
}

func TestRedactLastAppliedNotJSON(t *testing.T) {
	t.Parallel()
	if got := RedactLastApplied("password: hunter2"); got != Redacted {
		t.Errorf("RedactLastApplied(non-JSON) = %q, want %q", got, Redacted)
	}
}

func TestTrimForCacheRedactsLastApplied(t *testing.T) {
	t.Parallel()
	s := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Annotations: map[string]string{LastAppliedAnnotation: lastApplied}},
		Data:       map[string][]byte{"password": []byte("hunter2")},
	}
	if _, err := trimForCache(s); err != nil {
		t.Fatal(err)
	}
	if got := s.Annotations[LastAppliedAnnotation]; strings.Contains(got, "hunter2") {
		t.Errorf("cached Secret's last-applied = %s, want values redacted", got)
	}
	if s.Data["password"] != nil {
		t.Errorf("cached Secret kept its value: %q", s.Data["password"])
	}
}

// manifest is a release's manifest as Helm writes it: a Secret, a
// ConfigMap whose data mentions a Secret, and a List with a Secret.
const manifest = `---
# Source: db/templates/secret.yaml
apiVersion: v1
kind: Secret
metadata:
  name: db
data:
  password: aHVudGVyMg==   # hunter2
stringData:
  extra: plain
---
# Source: db/templates/cm.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: example
data:
  secret.yaml: |
    kind: Secret
    stringData:
      token: not-a-secret-value
---
# Source: db/templates/list.yaml
apiVersion: v1
kind: List
items:
  - apiVersion: v1
    kind: Secret
    metadata:
      name: in-a-list
    stringData:
      key: listed-value
`

// Each Secret in a manifest goes through f and is written out again after
// Helm's comment line; everything else stays as Helm wrote it.
func TestMapManifestSecrets(t *testing.T) {
	t.Parallel()
	var seen []string
	out := MapManifestSecrets(manifest, func(s map[string]any) bool {
		seen = append(seen, s["metadata"].(map[string]any)["name"].(string))
		RedactSecret(s)
		return true
	})
	if strings.Join(seen, ",") != "db,in-a-list" {
		t.Errorf("f saw %v, want db and in-a-list", seen)
	}
	for _, value := range []string{"aHVudGVyMg==", "hunter2", "plain", "listed-value"} {
		if strings.Contains(out, value) {
			t.Errorf("%q is still there:\n%s", value, out)
		}
	}
	for _, kept := range []string{
		"---\n# Source: db/templates/secret.yaml\napiVersion: v1\ndata:\n  password: REDACTED\nkind: Secret\n",
		"---\n# Source: db/templates/cm.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: example\ndata:\n  secret.yaml: |\n    kind: Secret\n    stringData:\n      token: not-a-secret-value\n---\n",
		"---\n# Source: db/templates/list.yaml\n",
	} {
		if !strings.Contains(out, kept) {
			t.Errorf("want\n%s\nin\n%s", kept, out)
		}
	}
	if same := MapManifestSecrets(manifest, func(map[string]any) bool { return false }); same != manifest {
		t.Errorf("a manifest f doesn't change should stay as it was:\n%s", same)
	}
}

// A document that says it is a Secret but can't be read is left out,
// after its leading comments. So is one with content after ---, which
// Kubernetes refuses to read, and a JSON stream that ends in something
// else.
func TestMapManifestSecrets_LeavesOutWhatItCantRead(t *testing.T) {
	t.Parallel()
	const source = "---\n# Source: db/templates/secret.yaml\n"
	for broken, want := range map[string]string{
		source + "kind: Secret\nstringData:\n  password: hunter2\n  : [\n":                                                                                           source + unreadableDocument,
		source + "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n--- {apiVersion: v1, kind: Secret, metadata: {name: x}, stringData: {password: hunter2}}\n": source + unreadableDocument,
		"{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\"}\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"stringData\":{\"password\":\"hunter2\"}}\n: [\n":               unreadableDocument,
	} {
		if out := MapManifestSecrets(broken, func(s map[string]any) bool { RedactSecret(s); return true }); out != want {
			t.Errorf("got\n%s\nwant\n%s", out, want)
		}
	}
}

// oddSecretManifests are manifests with a Secret written in the other ways
// YAML and Helm allow, each holding the value LEAKME.
var oddSecretManifests = map[string]string{
	"json":              "---\n# Source: db/templates/secret.yaml\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}\n",
	"flow":              "---\n# Source: db/templates/secret.yaml\n{apiVersion: v1, kind: Secret, metadata: {name: x}, stringData: {password: LEAKME}}\n",
	"separator comment": "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n--- # next\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"crlf":              "---\r\n# Source: a.yaml\r\napiVersion: v1\r\nkind: ConfigMap\r\nmetadata:\r\n  name: c\r\n---\r\napiVersion: v1\r\nkind: Secret\r\nmetadata:\r\n  name: x\r\nstringData:\r\n  password: LEAKME\r\n",
	"crlf template":     "---\n# Source: db/templates/secret.yaml\napiVersion: v1\r\nkind: Secret\r\nmetadata:\r\n  name: x\r\nstringData:\r\n  password: LEAKME\r\n",
	"crlf alone":        "---\r\napiVersion: v1\r\nkind: Secret\r\nmetadata:\r\n  name: x\r\nstringData:\r\n  password: LEAKME\r\n",
	"quoted key":        "---\napiVersion: v1\n\"kind\": Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"document end":      "---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n...\n---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"list, flow items":  "---\napiVersion: v1\nkind: List\nitems: [{apiVersion: v1, kind: Secret, metadata: {name: x}, stringData: {password: LEAKME}}]\n",
	"SecretList":        "---\napiVersion: v1\nkind: SecretList\nitems:\n- metadata:\n    name: x\n  stringData:\n    password: LEAKME\n",
	"list of lists":     "---\napiVersion: v1\nkind: List\nitems:\n- apiVersion: v1\n  kind: SecretList\n  items:\n  - metadata: {name: x}\n    stringData: {password: LEAKME}\n",
	"last applied":      "---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\n  annotations:\n    kubectl.kubernetes.io/last-applied-configuration: '{\"stringData\":{\"password\":\"LEAKME\"}}'\n",
	"tag":               "---\napiVersion: v1\nkind: !!str Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"escaped kind":      "---\napiVersion: v1\nkind: \"S\\u0065cret\"\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"binary kind":       "---\napiVersion: v1\nkind: !!binary U2VjcmV0\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	// A document that starts with a JSON object can go on with more
	// objects, JSON or YAML, without a --- line, and Kubernetes creates
	// each of them. Helm keeps such a template as one hook.
	"json, then yaml":      "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\",\"annotations\":{\"helm.sh/hook\":\"pre-install\"}}}\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"json stream":          "---\n{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\"}}\n{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}\n",
	"json on one line":     "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\"}}{\"apiVersion\":\"v1\",\"kind\":\"Secret\",\"metadata\":{\"name\":\"x\"},\"stringData\":{\"password\":\"LEAKME\"}}",
	"json, then a comment": "{\"apiVersion\":\"v1\",\"kind\":\"ConfigMap\",\"metadata\":{\"name\":\"c\"}}\n---#c\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	// After ---, Kubernetes skips what strings.TrimSpace does, NEL and the
	// Unicode line and paragraph separators included, and a comment needs
	// no space before it.
	"NEL after ---":           "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u0085\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"LS after ---":            "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u2028\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"PS after ---":            "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\u2029\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"form feed after ---":     "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---\f\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"comment right after ---": "---\n# Source: a.yaml\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: c\n---#c\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n",
	"utf-16":                  utf16BE("---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: x\nstringData:\n  password: LEAKME\n"),
}

// utf16BE is s in UTF-16, big-endian, after a byte order mark, which YAML
// reads as it reads UTF-8.
func utf16BE(s string) string {
	b := []byte{0xfe, 0xff}
	for _, r := range utf16.Encode([]rune(s)) {
		b = append(b, byte(r>>8), byte(r))
	}
	return string(b)
}

// However a manifest writes a Secret, its values don't get through, and
// the documents around it stay as they were.
func TestMapManifestSecrets_EveryWayToWriteASecret(t *testing.T) {
	t.Parallel()
	for name, m := range oddSecretManifests {
		seen := 0
		out := MapManifestSecrets(m, func(s map[string]any) bool { seen++; RedactSecret(s); return true })
		if strings.Contains(out, "LEAKME") || seen != 1 {
			t.Errorf("%s: f saw %d Secrets, want 1; got\n%s", name, seen, out)
		}
		if strings.Contains(m, "kind: ConfigMap") {
			cm := m[strings.Index(m, "apiVersion"):strings.Index(m, "name: c")]
			if !strings.Contains(out, cm) {
				t.Errorf("%s: the ConfigMap changed:\n%q\nin\n%q", name, cm, out)
			}
		}
		if strings.Contains(m, "# Source: ") && !strings.Contains(out, m[strings.Index(m, "# Source: "):strings.Index(m, ".yaml")+5]) {
			t.Errorf("%s: the Source line went:\n%s", name, out)
		}
	}
}

// A manifest with no Secret comes back byte for byte, CRLF line ends and
// comments on separators included.
func TestMapManifestSecrets_LeavesOtherDocumentsAsTheyAre(t *testing.T) {
	t.Parallel()
	for _, m := range []string{
		"---\r\n# Source: a.yaml\r\napiVersion: v1\r\nkind: ConfigMap\r\nmetadata:\r\n  name: c\r\ndata:\r\n  run.sh: \"#!/bin/sh\\necho \\\"secretName\\\"\"\r\n--- # next\r\nkind: Service\r\n",
		"apiVersion: v1\nkind: ConfigMap\ndata:\n  note: Secret rotation runs at night\n...\n---\nkind: Pod\nspec:\n  volumes: [{secret: {secretName: db}}]\n",
		"---\n# Source: a/list.yaml\n- kind: Secret\n  name: not-an-object\n---\n# Source: a/scalar.yaml\nSecret\n---\n# Source: a/empty.yaml\n# about the Secret\n",
		"",
	} {
		if out := MapManifestSecrets(m, func(s map[string]any) bool { RedactSecret(s); return true }); out != m {
			t.Errorf("got\n%q\nwant\n%q", out, m)
		}
	}
}
