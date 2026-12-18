// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package k8s

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"regexp"
	"strings"

	corev1 "k8s.io/api/core/v1"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"sigs.k8s.io/yaml"
)

// Redacted is what KubeGlass shows in place of a Secret value.
const Redacted = "REDACTED"

// LastAppliedAnnotation is where kubectl apply keeps a copy of the object
// it applied. For a Secret the copy holds the values, so it is redacted
// along with data and stringData.
const LastAppliedAnnotation = "kubectl.kubernetes.io/last-applied-configuration"

// RedactSecret replaces every value of an unstructured Secret with
// Redacted: data, stringData and the copies in the last-applied
// annotation. Key names stay. Objects of other kinds are left alone.
func RedactSecret(obj map[string]any) {
	if kind, _ := obj["kind"].(string); kind != "" && kind != "Secret" {
		return
	}
	mapSecretValues(obj, func(string) string { return Redacted })
	RedactLastAppliedAnnotation(obj)
}

// EmptySecretValues keeps an unstructured Secret's keys and empties their
// values, as lists and watches send Secrets: each data value becomes "",
// stringData goes and the last-applied copy is redacted. Revealing a value
// takes its own request, which checks access. The caller says obj is a
// Secret.
func EmptySecretValues(obj map[string]any) {
	if data, ok := obj["data"].(map[string]any); ok {
		for k := range data {
			data[k] = ""
		}
	}
	delete(obj, "stringData")
	RedactLastAppliedAnnotation(obj)
}

// DigestSecret replaces every value of an unstructured Secret with a short
// hash of it, so two Secrets can be compared without showing their values.
// The last-applied annotation is redacted.
func DigestSecret(obj map[string]any) {
	if kind, _ := obj["kind"].(string); kind != "" && kind != "Secret" {
		return
	}
	mapSecretValues(obj, func(v string) string {
		sum := sha256.Sum256([]byte(v))
		return fmt.Sprintf("sha256:%s", hex.EncodeToString(sum[:6]))
	})
	RedactLastAppliedAnnotation(obj)
}

// secretDigest is a hash DigestSecret writes.
var secretDigest = regexp.MustCompile(`^sha256:[0-9a-f]{12}$`)

// IsSecretDigest reports whether v is a hash DigestSecret writes in place
// of a Secret value, such as one copied from a Helm release's manifest.
func IsSecretDigest(v string) bool {
	return secretDigest.MatchString(v)
}

// RedactLastAppliedAnnotation redacts the values in the last-applied
// annotation of an unstructured Secret, if it has one.
func RedactLastAppliedAnnotation(obj map[string]any) {
	md, _ := obj["metadata"].(map[string]any)
	ann, _ := md["annotations"].(map[string]any)
	if s, ok := ann[LastAppliedAnnotation].(string); ok {
		ann[LastAppliedAnnotation] = RedactLastApplied(s)
	}
}

// RedactLastApplied returns the last-applied JSON of a Secret with its
// values replaced by Redacted, or Redacted itself when it can't be read.
func RedactLastApplied(s string) string {
	var obj map[string]any
	if err := json.Unmarshal([]byte(s), &obj); err != nil {
		return Redacted
	}
	mapSecretValues(obj, func(string) string { return Redacted })
	out, err := json.Marshal(obj)
	if err != nil {
		return Redacted
	}
	return string(out)
}

// RedactSecretAnnotations redacts the last-applied annotation of a typed
// Secret. Its data is the caller's business. s may be a copy that shares
// its annotations with a cached Secret, so it gets a new map rather than
// a write into that one, and only when the value changes.
func RedactSecretAnnotations(s *corev1.Secret) {
	v, ok := s.Annotations[LastAppliedAnnotation]
	if !ok {
		return
	}
	redacted := RedactLastApplied(v)
	if redacted == v {
		return
	}
	s.Annotations = maps.Clone(s.Annotations)
	s.Annotations[LastAppliedAnnotation] = redacted
}

// unreadableDocument stands in for a document MapManifestSecrets can't
// read: one that might be a Secret.
const unreadableDocument = "# KubeGlass couldn't read this document, so it is left out: it may hold Secret values.\n"

// MapManifestSecrets returns manifest, YAML documents such as a Helm
// release's, with f applied to each Secret in it, those in a List or any
// other *List included. f reports whether it changed the Secret: a
// document with one it changed is written out again after the document's
// leading comments, such as Helm's "# Source:" line, and every other
// document stays as it was, byte for byte.
//
// Documents are split as ManifestDocuments splits them, and read as
// Kubernetes reads them, every object of each (DecodeManifestDocument).
// A document is read only when it could hold a Secret: it has the word
// Secret, a \ or ! through which YAML can spell it otherwise (an escape,
// a !!binary tag), or a UTF-16 byte order mark. A document that could
// and doesn't read is left out, so values f would have hidden don't get
// through.
func MapManifestSecrets(manifest string, f func(secret map[string]any) bool) string {
	if !maySayKindSecret(manifest) {
		return manifest
	}
	var b strings.Builder
	for _, d := range splitManifest(manifest) {
		b.WriteString(d.separator)
		b.WriteString(mapManifestDocument(d.text, f))
	}
	return b.String()
}

// ManifestDocuments returns the YAML documents of manifest, split where
// k8s.io/apimachinery's YAMLReader splits them, which is how kubectl and
// Helm read a manifest: at each line that starts with --- and has
// nothing after it but white space (as strings.TrimSpace sees it, NEL
// and the Unicode line and paragraph separators too) or a comment. The
// separator lines go.
func ManifestDocuments(manifest string) []string {
	parts := splitManifest(manifest)
	docs := make([]string, len(parts))
	for i, d := range parts {
		docs[i] = d.text
	}
	return docs
}

// manifestPart is a document of a manifest with the separator line
// before it, both as the manifest has them.
type manifestPart struct{ separator, text string }

// splitManifest splits manifest as ManifestDocuments does. The parts
// join back into manifest.
func splitManifest(manifest string) []manifestPart {
	var parts []manifestPart
	start, sep := 0, ""
	for pos := 0; pos < len(manifest); {
		end := len(manifest)
		if nl := strings.IndexByte(manifest[pos:], '\n'); nl >= 0 {
			end = pos + nl + 1
		}
		if line := manifest[pos:end]; isDocumentSeparator(line) {
			parts = append(parts, manifestPart{sep, manifest[start:pos]})
			sep, start = line, end
		}
		pos = end
	}
	return append(parts, manifestPart{sep, manifest[start:]})
}

// isDocumentSeparator reports whether line is one YAMLReader splits at.
func isDocumentSeparator(line string) bool {
	rest, ok := strings.CutPrefix(line, "---")
	if !ok {
		return false
	}
	rest = strings.TrimSpace(rest)
	return rest == "" || rest[0] == '#'
}

// DecodeManifestDocument reads each object in one document of a manifest
// as kubectl and Helm read it (k8s.io/apimachinery's NewYAMLOrJSONDecoder):
// a document that starts with a JSON object can go on with more, JSON or
// YAML, without a --- line. Empty documents and nulls give nothing.
// Numbers stay json.Number, so writing the objects out again keeps them.
func DecodeManifestDocument(doc string) ([]any, error) {
	d := utilyaml.NewYAMLOrJSONDecoder(strings.NewReader(doc), 4096)
	var objs []any
	for {
		var raw json.RawMessage
		err := d.Decode(&raw)
		if errors.Is(err, io.EOF) {
			return objs, nil
		}
		if err != nil {
			return nil, err
		}
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 || string(raw) == "null" {
			continue
		}
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		var obj any
		if err := dec.Decode(&obj); err != nil {
			return nil, err
		}
		objs = append(objs, obj)
	}
}

// maySayKindSecret reports whether a document could have kind Secret.
func maySayKindSecret(doc string) bool {
	return strings.Contains(doc, "Secret") || strings.ContainsAny(doc, `\!`) ||
		strings.Contains(doc, "\xfe\xff") || strings.Contains(doc, "\xff\xfe")
}

// mapManifestDocument is MapManifestSecrets for one document.
func mapManifestDocument(doc string, f func(map[string]any) bool) string {
	if !maySayKindSecret(doc) {
		return doc
	}
	// The blank and comment lines the document starts with.
	lead := 0
	for lead < len(doc) {
		end := strings.IndexByte(doc[lead:], '\n')
		if end < 0 {
			break
		}
		if line := strings.TrimSpace(doc[lead : lead+end]); line != "" && !strings.HasPrefix(line, "#") {
			break
		}
		lead += end + 1
	}
	objs, err := DecodeManifestDocument(doc)
	if err != nil {
		return doc[:lead] + unreadableDocument
	}
	changed := false
	for _, obj := range objs {
		if m, ok := obj.(map[string]any); ok {
			changed = mapObjectSecrets(m, "", f) || changed
		}
	}
	if !changed {
		return doc
	}
	// Each object of the document in a document of its own.
	var b strings.Builder
	b.WriteString(doc[:lead])
	for i, obj := range objs {
		out, err := yaml.Marshal(obj)
		if err != nil {
			return doc[:lead] + unreadableDocument
		}
		if i > 0 {
			b.WriteString("---\n")
		}
		b.Write(out)
	}
	return b.String()
}

// mapObjectSecrets applies f to obj if it is a Secret, or to each Secret
// among its items if it is a list, and reports whether f changed one. An
// item without a kind has the list's kind without "List", as the API
// machinery reads a SecretList; kind is that default.
func mapObjectSecrets(obj map[string]any, kind string, f func(map[string]any) bool) bool {
	if k, _ := obj["kind"].(string); k != "" {
		kind = k
	}
	if kind == "Secret" {
		return f(obj)
	}
	items, ok := obj["items"].([]any)
	if !ok || !strings.HasSuffix(kind, "List") {
		return false
	}
	changed := false
	for _, item := range items {
		if m, ok := item.(map[string]any); ok {
			changed = mapObjectSecrets(m, strings.TrimSuffix(kind, "List"), f) || changed
		}
	}
	return changed
}

// mapSecretValues replaces each value in data and stringData with f of it.
// data values are base64 text; f sees them as they are.
func mapSecretValues(obj map[string]any, f func(string) string) {
	for _, field := range []string{"data", "stringData"} {
		data, ok := obj[field].(map[string]any)
		if !ok {
			continue
		}
		for k, v := range data {
			s, _ := v.(string)
			data[k] = f(s)
		}
	}
}
