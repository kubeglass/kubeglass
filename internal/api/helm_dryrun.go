// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Helm's server dry run renders a chart (with lookups) and checks for
// objects another release owns, but sends nothing to the API server, so an
// invalid Service type or an immutable selector only shows on the real
// install. KubeGlass sends each rendered object as a server-side apply dry
// run, as the real install would apply it, so validation, admission
// webhooks, quotas, permissions and fields other field managers own
// answer first.

import (
	"bytes"
	"context"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sync/errgroup"
	"helm.sh/helm/v4/pkg/action"
	rv1 "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/cli-runtime/pkg/resource"
)

// helmCheckMinTime is the least time left in the request in which a dry
// run's objects are sent to be checked.
const helmCheckMinTime = 2 * time.Second

const (
	noTimeToCheck = "there was no time left in the request to check the objects; run the dry run again"
	ranOutOfTime  = "the request ran out of time before the API server checked every object; run the dry run again"
)

// HelmObjectProblem is a rendered object the API server refused.
type HelmObjectProblem struct {
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"`
	Message   string `json:"message"`
	// Conflicts are the fields the object sets that other field managers
	// own, when they are why it was refused: an upgrade takes them over
	// only with forceConflicts.
	Conflicts []HelmFieldConflict `json:"conflicts,omitempty"`
}

// HelmFieldConflict is a field another field manager owns.
type HelmFieldConflict struct {
	Field string `json:"field"`
	// Manager is the field manager that owns it, such as kubectl-scale; ""
	// when the API server's message didn't say.
	Manager string `json:"manager,omitempty"`
}

// HelmDryRunCheck is what the API server said of a dry run's objects.
type HelmDryRunCheck struct {
	// Checked counts the objects sent; Problems are those refused.
	Checked  int                 `json:"checked"`
	Problems []HelmObjectProblem `json:"problems"`
	// Skipped says why the objects, or some, weren't sent or checked:
	// "namespace" (it doesn't exist yet), "time" (the request had too
	// little left) or "error"; Unchecked says what went wrong.
	Skipped   string `json:"skipped,omitempty"`
	Unchecked string `json:"unchecked,omitempty"`
}

// conflictsForced reports whether applying a release takes over the fields
// other field managers own, as checkRendered must when it checks the
// release's objects: a release Helm applies server-side (ApplyMethod
// "ssa", as every release KubeGlass or Helm 4 installs) takes them only
// with forceConflicts, and fails on them otherwise; one Helm 3 installed
// ("csa", or none) is upgraded with a three-way merge, which overwrites
// them.
func conflictsForced(applyMethod string, forceConflicts bool) bool {
	return applyMethod != string(rv1.ApplyMethodServerSideApply) || forceConflicts
}

// upgradeForcesConflicts is the ForceConflicts of an upgrade of release
// name whose request asks for it: Helm takes over fields only when it
// applies server-side, and for a release it upgrades with a three-way
// merge it refuses the option once it has recorded the new revision,
// which then fails.
func upgradeForcesConflicts(ac *action.Configuration, name string, asked bool) bool {
	if !asked {
		return false
	}
	last, err := asRelease(ac.Releases.Last(name))
	return err == nil && last.ApplyMethod == string(rv1.ApplyMethodServerSideApply)
}

// checkRendered sends the objects of manifest to the API server as a
// server-side apply dry run under Helm's field manager, forcing conflicts
// as the install or upgrade will (conflictsForced), and reports those it
// refuses. It checks before ctx, the request's answerBy, ends; with little
// time left it skips the check and says so.
func (h *HelmHandler) checkRendered(ctx context.Context, ac *action.Configuration, namespace, manifest string, force bool) *HelmDryRunCheck {
	out := &HelmDryRunCheck{Problems: []HelmObjectProblem{}}
	if strings.TrimSpace(manifest) == "" {
		return out
	}
	if dl, ok := ctx.Deadline(); ctx.Err() != nil || ok && time.Until(dl) < helmCheckMinTime {
		out.Skipped, out.Unchecked = "time", noTimeToCheck
		return out
	}
	infos, err := ac.KubeClient.Build(bytes.NewBufferString(manifest), false)
	if err != nil {
		// A kind the cluster doesn't serve yet, such as one from the
		// chart's own CRDs, which the install creates first.
		out.Skipped, out.Unchecked = "error", err.Error()
		return out
	}

	nsMissing := false
	if _, err := h.kubeManager.Request(ctx).Clientset.CoreV1().Namespaces().Get(ctx, namespace, metav1.GetOptions{}); apierrors.IsNotFound(err) {
		nsMissing = true
	}

	var mu sync.Mutex
	var g errgroup.Group
	g.SetLimit(4)
	for _, info := range infos {
		if nsMissing && info.Namespaced() && info.Namespace == namespace {
			mu.Lock()
			out.Skipped = "namespace"
			mu.Unlock()
			continue
		}
		out.Checked++
		g.Go(func() error {
			// What the object's check found goes into out; the group's
			// error stays nil, so one object's end doesn't stop the rest.
			err := ctx.Err()
			if err == nil {
				err = applyDryRun(ctx, info, force)
			}
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
			case ctx.Err() != nil:
				// The request's time, not the object, ended the check.
				out.Skipped, out.Unchecked = "time", ranOutOfTime
			default:
				out.Problems = append(out.Problems, HelmObjectProblem{
					Kind: info.Mapping.GroupVersionKind.Kind, Name: info.Name, Namespace: info.Namespace, Message: objectProblem(err),
					Conflicts: fieldConflicts(err),
				})
			}
			return nil
		})
	}
	_ = g.Wait()
	return out
}

// applyDryRun applies one object as a server-side apply dry run, before
// ctx ends: resource.Helper's Patch, which takes no context.
func applyDryRun(ctx context.Context, info *resource.Info, force bool) error {
	data, err := runtime.Encode(unstructured.UnstructuredJSONScheme, info.Object)
	if err != nil {
		return err
	}
	opts := &metav1.PatchOptions{
		Force: &force, DryRun: []string{metav1.DryRunAll}, FieldManager: "helm", FieldValidation: metav1.FieldValidationStrict,
	}
	return info.Client.Patch(types.ApplyPatchType).
		NamespaceIfScoped(info.Namespace, info.Mapping.Scope.Name() == meta.RESTScopeNameNamespace).
		Resource(info.Mapping.Resource.Resource).
		Name(info.Name).
		VersionedParams(opts, metav1.ParameterCodec).
		Body(data).
		Do(ctx).
		Error()
}

// objectProblem is the API server's message for a refused object.
func objectProblem(err error) string {
	var status apierrors.APIStatus
	if errors.As(err, &status) && status.Status().Message != "" {
		return status.Status().Message
	}
	return err.Error()
}

// conflictManager reads the field manager from a conflict's message, as
// the API server words it: conflict with "kubectl-scale" using apps/v1,
// the name quoted as Go quotes it (%q), so quotes in it are escaped. It is
// "" when the message isn't worded so.
func conflictManager(message string) string {
	rest, ok := strings.CutPrefix(message, "conflict with ")
	if !ok {
		return ""
	}
	quoted, err := strconv.QuotedPrefix(rest)
	if err != nil {
		return ""
	}
	manager, _ := strconv.Unquote(quoted)
	return manager
}

// fieldConflicts are the fields other field managers own that a refused
// server-side apply would have changed, or nil when that isn't why.
func fieldConflicts(err error) []HelmFieldConflict {
	var status apierrors.APIStatus
	if !errors.As(err, &status) || status.Status().Details == nil {
		return nil
	}
	var out []HelmFieldConflict
	for _, c := range status.Status().Details.Causes {
		if c.Type != metav1.CauseTypeFieldManagerConflict {
			continue
		}
		out = append(out, HelmFieldConflict{Field: c.Field, Manager: conflictManager(c.Message)})
	}
	return out
}
