// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Helpers for handlers that work with any resource type through the dynamic
// client (/api/v1/objects, applying, editing YAML): checks for the group,
// version, resource and name in a path, Secret redaction, and the namespace
// of cluster-scoped kinds.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/dynamic"

	"github.com/kubeglass/kubeglass/internal/k8s"
)

// Input validation for dynamic resource path variables
//
// The group, version and resource of a path are checked as the API server
// checks them in a CustomResourceDefinition before they reach the
// Kubernetes API client: the group is a DNS-1123 subdomain, the version
// and the plural are DNS-1035 labels (apiextensions-apiserver's
// validation), so Azure Service Operator's v1api20230501 and a plural such
// as network-attachment-definitions pass. None of them can hold "/", "%"
// or "..". The dynamic client builds URLs itself; the checks give a clear
// 400 for malformed input.

// validateDynamicPathVars validates the group/version/resource path variables
// of /api/v1/objects. Returns an error if any value contains
// characters that could indicate injection or path traversal attempts.
func validateDynamicPathVars(group, version, resource string) error {
	if group != "" {
		if errs := validation.IsDNS1123Subdomain(group); len(errs) > 0 {
			return fmt.Errorf("invalid API group %q: %s", group, strings.Join(errs, "; "))
		}
	}
	if errs := validation.IsDNS1035Label(version); len(errs) > 0 {
		return fmt.Errorf("invalid API version %q: %s", version, strings.Join(errs, "; "))
	}
	if errs := validation.IsDNS1035Label(resource); len(errs) > 0 {
		return fmt.Errorf("invalid resource name %q: %s", resource, strings.Join(errs, "; "))
	}
	return nil
}

// Secret redaction for dynamic (unstructured) resources

// redactUnstructuredSecret replaces the values of an unstructured Secret
// with "REDACTED", in data, stringData and kubectl's last-applied copy,
// keeping the key names. Objects of other kinds are left alone.
func redactUnstructuredSecret(obj map[string]any) {
	k8s.RedactSecret(obj)
}

// errSecretValueRedacted reports an edited Secret that still holds a
// "REDACTED" placeholder for a key the live Secret doesn't have.
var errSecretValueRedacted = errors.New("secret value is still REDACTED")

// errSecretValueHashed reports a Secret value that is the hash KubeGlass
// shows in its place in a Helm release's manifest (k8s.DigestSecret):
// copied from there, it would become the value.
var errSecretValueHashed = errors.New("secret value is a hash")

// hashedSecretValue returns the first key, in order, whose value in data
// or stringData is a hash k8s.DigestSecret wrote, or "".
func hashedSecretValue(data, stringData map[string]any) string {
	var keys []string
	for _, m := range []map[string]any{data, stringData} {
		for k, v := range m {
			if s, ok := v.(string); ok && k8s.IsSecretDigest(s) {
				keys = append(keys, k)
			}
		}
	}
	if len(keys) == 0 {
		return ""
	}
	slices.Sort(keys)
	return keys[0]
}

// restoreRedactedSecretData puts the live values back into an edited Secret
// wherever a value still reads "REDACTED". Secrets are shown redacted, so
// without this, saving one after changing only a label would replace every
// value with the bytes that "REDACTED" decodes to. Values the user changed
// are kept.
func restoreRedactedSecretData(ctx context.Context, dyn dynamic.Interface, namespace string, obj *unstructured.Unstructured) error {
	data, _, _ := unstructured.NestedMap(obj.Object, "data")
	stringData, _, _ := unstructured.NestedMap(obj.Object, "stringData")
	if key := hashedSecretValue(data, stringData); key != "" {
		return fmt.Errorf("%w: %s", errSecretValueHashed, key)
	}
	var redacted []string
	for k, v := range data {
		if v == "REDACTED" {
			redacted = append(redacted, k)
		}
	}
	for k, v := range stringData {
		if v == "REDACTED" {
			delete(stringData, k) // stringData would override the restored value
			if _, ok := data[k]; !ok {
				redacted = append(redacted, k)
			}
		}
	}
	lastApplied, hasLastApplied := obj.GetAnnotations()[k8s.LastAppliedAnnotation]
	lastAppliedRedacted := hasLastApplied && strings.Contains(lastApplied, k8s.Redacted)
	if len(redacted) == 0 && !lastAppliedRedacted {
		return nil
	}

	gvr := schema.GroupVersionResource{Version: "v1", Resource: "secrets"}
	live, err := dyn.Resource(gvr).Namespace(namespace).Get(ctx, obj.GetName(), metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		if len(redacted) == 0 {
			return nil
		}
		return fmt.Errorf("%w: %s", errSecretValueRedacted, redacted[0])
	}
	if err != nil {
		return err
	}
	// The annotation was shown redacted; if it came back unchanged, the
	// live copy goes back in, so kubectl apply's next diff stays right.
	if liveApplied, ok := live.GetAnnotations()[k8s.LastAppliedAnnotation]; lastAppliedRedacted && ok && k8s.RedactLastApplied(liveApplied) == lastApplied {
		ann := obj.GetAnnotations()
		ann[k8s.LastAppliedAnnotation] = liveApplied
		obj.SetAnnotations(ann)
	}
	if len(redacted) == 0 {
		return nil
	}
	liveData, _, _ := unstructured.NestedMap(live.Object, "data")
	if data == nil {
		data = map[string]any{}
	}
	for _, k := range redacted {
		v, ok := liveData[k]
		if !ok {
			return fmt.Errorf("%w: %s", errSecretValueRedacted, k)
		}
		data[k] = v
	}
	if err := unstructured.SetNestedMap(obj.Object, data, "data"); err != nil {
		return err
	}
	if len(stringData) == 0 {
		unstructured.RemoveNestedField(obj.Object, "stringData")
		return nil
	}
	return unstructured.SetNestedMap(obj.Object, stringData, "stringData")
}

// writeRedactedSecretError reports a failure from restoreRedactedSecretData.
func writeRedactedSecretError(w http.ResponseWriter, r *http.Request, err error, name string) {
	if errors.Is(err, errSecretValueRedacted) || errors.Is(err, errSecretValueHashed) {
		writeError(w, r, http.StatusUnprocessableEntity, ErrCodeBadRequest, redactedSecretMessage(err))
		return
	}
	formatResourceError(w, r, err, "secrets", name)
}

// redactedSecretMessage says why restoreRedactedSecretData failed.
func redactedSecretMessage(err error) string {
	if errors.Is(err, errSecretValueRedacted) {
		key := strings.TrimPrefix(err.Error(), errSecretValueRedacted.Error()+": ")
		return fmt.Sprintf("The value of %q is still REDACTED and the Secret has no saved value for it. Enter the new value.", key)
	}
	if errors.Is(err, errSecretValueHashed) {
		key := strings.TrimPrefix(err.Error(), errSecretValueHashed.Error()+": ")
		// A real value can have that form; under data it is base64 text,
		// which never does.
		return fmt.Sprintf("The value of %q has the form of the hash KubeGlass shows in place of a Secret value, as in a Helm release's manifest "+
			"(sha256: and 12 hex digits), so it isn't saved. Enter the value. If that is the value, give it base64-encoded under data, which isn't checked.", key)
	}
	return "reading the Secret's saved values failed: " + err.Error()
}

// dynamicNamespace drops a namespace given for a cluster-scoped resource,
// so a UI that sends the selected namespace with every request still lists
// cluster-scoped custom resources. Unknown resources keep the namespace.
func (h *Handler) dynamicNamespace(ctx context.Context, group, resource, namespace string) string {
	if namespace == "" {
		return ""
	}
	if res, err := h.resolveResource(ctx, resource, group); err == nil && !res.namespaced {
		return ""
	}
	return namespace
}

// isSecretResource returns true if the resource is "secrets" in the core API
// group - the combination that stores Kubernetes Secret objects.
func isSecretResource(group, resource string) bool {
	return resource == "secrets" && group == ""
}
