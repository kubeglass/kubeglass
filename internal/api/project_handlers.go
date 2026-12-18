// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// A project is the namespaces that carry the same kubeglass.io/project
// label. Namespaces Headlamp put in a project (headlamp.dev/project-id)
// count too, so the projects a Headlamp user made show up as they are. The
// UI finds projects in the namespace list; this endpoint changes which
// namespaces a project has, as the signed-in user, so Kubernetes RBAC
// decides who may.

const (
	// ProjectLabel names the project a namespace is in.
	ProjectLabel = "kubeglass.io/project"
	// HeadlampProjectLabel is Headlamp's label for the same thing.
	HeadlampProjectLabel = "headlamp.dev/project-id"

	maxProjectNamespaces = 100
	maxProjectBody       = 64 << 10
)

// projectNameRegex is a label value: up to 63 characters, alphanumeric at
// both ends, dashes, underscores and dots between.
var projectNameRegex = regexp.MustCompile(`^[A-Za-z0-9]([-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$`)

// ProjectApplyRequest is the body of POST /api/v1/projects/apply.
type ProjectApplyRequest struct {
	Project string `json:"project"`
	// Add puts existing namespaces in the project.
	Add []string `json:"add,omitempty"`
	// Create makes new namespaces in the project.
	Create []string `json:"create,omitempty"`
	// Remove takes namespaces out of the project; it doesn't delete them.
	Remove []string `json:"remove,omitempty"`
}

// ProjectResult is what happened, or with dryRun would happen, to one namespace.
type ProjectResult struct {
	Namespace string `json:"namespace"`
	// Action is create, label, unlabel, unchanged or error.
	Action string `json:"action"`
	// Change is what was asked: create, add or remove.
	Change string `json:"change"`
	// Before and After are the namespace's labels.
	Before map[string]string `json:"before,omitempty"`
	After  map[string]string `json:"after,omitempty"`
	// FromProject is the project the namespace was in before, when another.
	FromProject string `json:"fromProject,omitempty"`
	Message     string `json:"message,omitempty"`
	Reason      string `json:"reason,omitempty"`
}

// ProjectApplyResponse is the result of POST /api/v1/projects/apply.
type ProjectApplyResponse struct {
	DryRun  bool            `json:"dryRun"`
	Project string          `json:"project"`
	Results []ProjectResult `json:"results"`
	Failed  int             `json:"failed"`
}

// namespaceProject is the project a namespace's labels put it in, and
// whether only Headlamp's label says so.
func namespaceProject(labels map[string]string) (string, bool) {
	if p := labels[ProjectLabel]; p != "" {
		return p, false
	}
	if p := labels[HeadlampProjectLabel]; p != "" {
		return p, true
	}
	return "", false
}

func (req *ProjectApplyRequest) validate() error {
	if !projectNameRegex.MatchString(req.Project) {
		return errors.New("project must be 1 to 63 letters, digits, dashes, underscores or dots, starting and ending with a letter or digit")
	}
	total := len(req.Add) + len(req.Create) + len(req.Remove)
	if total == 0 {
		return errors.New("name at least one namespace to add, create or remove")
	}
	if total > maxProjectNamespaces {
		return fmt.Errorf("change at most %d namespaces at a time", maxProjectNamespaces)
	}
	seen := map[string]bool{}
	for _, list := range [][]string{req.Add, req.Create, req.Remove} {
		for _, ns := range list {
			if err := validateK8sNamespace(ns); err != nil {
				return err
			}
			if seen[ns] {
				return fmt.Errorf("namespace %q is named twice", ns)
			}
			seen[ns] = true
		}
	}
	return nil
}

// handleProjectApply adds namespaces to a project, creates new ones in it,
// and takes namespaces out of it. With dryRun=true the API server checks
// every change, admission included, and nothing is saved, so the UI can
// show what would happen.
//
//	POST /api/v1/projects/apply[?dryRun=true]
//
// Adding sets kubeglass.io/project, and headlamp.dev/project-id too when
// the namespace has that label, so both tools agree. Removing takes away
// either label where it names this project. One namespace failing doesn't stop the others; the answer is
// 422 when every one failed.
func (h *Handler) handleProjectApply(w http.ResponseWriter, r *http.Request) {
	var req ProjectApplyRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, maxProjectBody)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}
	if err := req.validate(); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, err.Error())
		return
	}
	dryRun := r.URL.Query().Get("dryRun") == "true" || r.URL.Query().Get("dryRun") == metav1.DryRunAll
	p := projectApply{h: h, r: r, cs: h.kubeManager.Request(r.Context()).Clientset, project: req.Project}
	if dryRun {
		p.dryRun = []string{metav1.DryRunAll}
	}

	resp := ProjectApplyResponse{DryRun: dryRun, Project: req.Project, Results: []ProjectResult{}}
	for _, ns := range req.Create {
		resp.Results = append(resp.Results, p.create(r.Context(), ns))
	}
	for _, ns := range req.Add {
		resp.Results = append(resp.Results, p.label(r.Context(), ns, true))
	}
	for _, ns := range req.Remove {
		resp.Results = append(resp.Results, p.label(r.Context(), ns, false))
	}
	for _, res := range resp.Results {
		if res.Action == "error" {
			resp.Failed++
		}
	}
	userID, _ := getUserFromContext(r)
	h.logger.Info().Str("user", userID).Str("project", req.Project).Bool("dryRun", dryRun).
		Int("namespaces", len(resp.Results)).Int("failed", resp.Failed).Msg("Changing a project's namespaces")
	status := http.StatusOK
	if resp.Failed == len(resp.Results) {
		status = http.StatusUnprocessableEntity
	}
	writeJSON(w, status, Response{Data: resp})
}

type projectApply struct {
	h       *Handler
	r       *http.Request
	cs      kubernetes.Interface
	project string
	dryRun  []string
}

func (p *projectApply) create(ctx context.Context, name string) ProjectResult {
	res := ProjectResult{Namespace: name, Change: "create", Action: "create"}
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{ProjectLabel: p.project}}}
	created, err := p.cs.CoreV1().Namespaces().Create(ctx, ns, metav1.CreateOptions{DryRun: p.dryRun, FieldManager: "kubeglass"})
	if err != nil {
		p.fail(&res, err)
		return res
	}
	res.After = created.Labels
	if p.dryRun == nil {
		p.h.auditLog(p.r, "create", "namespaces", "", name, "created in project "+p.project)
	}
	return res
}

// label puts the namespace in the project, or takes it out.
func (p *projectApply) label(ctx context.Context, name string, add bool) ProjectResult {
	res := ProjectResult{Namespace: name, Change: "remove"}
	if add {
		res.Change = "add"
	}
	ns, err := p.cs.CoreV1().Namespaces().Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		p.fail(&res, err)
		return res
	}
	res.Before = maps.Clone(ns.Labels)
	if from, _ := namespaceProject(ns.Labels); add && from != "" && from != p.project {
		res.FromProject = from
	}

	patch := map[string]any{}
	if add {
		if ns.Labels[ProjectLabel] != p.project {
			patch[ProjectLabel] = p.project
		}
		if v, ok := ns.Labels[HeadlampProjectLabel]; ok && v != p.project {
			patch[HeadlampProjectLabel] = p.project
		}
	} else {
		// Only the labels that name this project: one naming another stays.
		if ns.Labels[ProjectLabel] == p.project {
			patch[ProjectLabel] = nil
		}
		if ns.Labels[HeadlampProjectLabel] == p.project {
			patch[HeadlampProjectLabel] = nil
		}
	}
	if len(patch) == 0 {
		res.Action, res.After = "unchanged", res.Before
		return res
	}
	body, err := json.Marshal(map[string]any{"metadata": map[string]any{"labels": patch}})
	if err != nil {
		p.fail(&res, err)
		return res
	}
	patched, err := p.cs.CoreV1().Namespaces().Patch(ctx, name, types.MergePatchType, body, metav1.PatchOptions{DryRun: p.dryRun, FieldManager: "kubeglass"})
	if err != nil {
		p.fail(&res, err)
		return res
	}
	res.Action, res.After = "unlabel", patched.Labels
	if add {
		res.Action = "label"
	}
	if p.dryRun == nil {
		p.h.auditLog(p.r, "patch", "namespaces", "", name, res.Action+" for project "+p.project)
	}
	return res
}

// fail records the API server's own words for an error, as the apply does.
func (p *projectApply) fail(res *ProjectResult, err error) {
	res.Action = "error"
	var status apierrors.APIStatus
	switch {
	case errors.As(err, &status):
		s := status.Status()
		res.Reason, res.Message = string(s.Reason), s.Message
		if res.Message == "" {
			res.Message = fmt.Sprintf("the API server answered %d %s", s.Code, s.Reason)
		}
	case isNetworkError(err):
		res.Message = "the Kubernetes API server is unreachable"
	default:
		p.h.logger.Error().Err(err).Str("namespace", res.Namespace).Msg("Changing a project's namespace failed")
		res.Message = "it failed; the KubeGlass server log has the details"
	}
}
