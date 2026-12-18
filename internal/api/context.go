// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// Handlers for kube contexts. A context is a named (cluster, user, namespace)
// entry in the kubeconfig, and people usually have several (dev, staging,
// production).
//
// The frontend uses them to:
//   - List the contexts in the cluster switcher.
//   - Show the active cluster and its connection details.
//   - Switch clusters without restarting the server.
//
// Design notes:
//   - Switching changes the active Kubernetes client, so it is a PUT.
//   - Inside a cluster there is nothing to switch to, and the list has a
//     single "in-cluster" context.

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/session"
	"github.com/kubeglass/kubeglass/internal/util"
)

// ContextListItem represents a single kubeconfig context in the list response.
// It extends the k8s.ContextInfo with additional display-friendly fields.
type ContextListItem struct {
	// Name is the context name as defined in the kubeconfig file.
	Name string `json:"name"`

	Cluster string `json:"cluster"`

	// Namespace is the default namespace for this context (may be empty, which
	// typically means "default").
	Namespace string `json:"namespace,omitempty"`

	// IsCurrent indicates whether this is the currently active context.
	IsCurrent bool `json:"isCurrent"`

	// KubeconfigCurrent is set for the kubeconfig's current-context, the
	// one kubectl uses.
	KubeconfigCurrent bool `json:"kubeconfigCurrent,omitempty"`

	// Problem says why KubeGlass can't use the kubeconfig's current
	// context, when it started on another one: "the client certificate
	// ~/.kube/work.crt doesn't exist".
	Problem string `json:"problem,omitempty"`

	// DisplayName is the name the kubeconfig gives the context through
	// Headlamp's headlamp_info extension, shown until the user picks one.
	DisplayName string `json:"displayName,omitempty"`

	// AuthInfoType describes the authentication mechanism used by this context
	// (e.g., "token", "certificate", "oidc", "exec", "aws-exec", "gcp-exec", "azure-exec").
	AuthInfoType string `json:"authInfoType,omitempty"`

	// ServerURL is the Kubernetes API server URL for this context.
	ServerURL string `json:"serverUrl,omitempty"`
}

// SwitchContextResponse is the response body for a successful context switch.
type SwitchContextResponse struct {
	Name string `json:"name"`

	// Message is a human-readable confirmation message.
	Message string `json:"message"`
}

// maxContextNameLength is the longest context name KubeGlass takes, in
// characters. Kubeconfig doesn't limit it; this bounds the logs and headers
// a name goes in.
const maxContextNameLength = 253

// validateContextName checks name, a kubeconfig context's name from a
// request, before KubeGlass looks it up in the kubeconfig: it must not be
// empty or longer than maxContextNameLength, and must be UTF-8 without
// control characters. Kubeconfig doesn't limit a name otherwise, and real
// ones have spaces, + and ~ in them, and letters outside ASCII (本番). A
// name is only a key, in JSON and through the kubeconfig: KubeGlass never
// puts one on a command line or in a file's name, and a name that isn't in
// the kubeconfig names no cluster.
func validateContextName(name string) error {
	if name == "" {
		return fmt.Errorf("context name must not be empty")
	}
	if n := utf8.RuneCountInString(name); n > maxContextNameLength {
		return fmt.Errorf("context name must be at most %d characters, got %d", maxContextNameLength, n)
	}
	if !utf8.ValidString(name) {
		return fmt.Errorf("context name %q isn't UTF-8", name)
	}
	if strings.ContainsFunc(name, unicode.IsControl) {
		return fmt.Errorf("context name %q has a control character in it, such as a newline", name)
	}
	return nil
}

// handleListContexts returns all available kubeconfig contexts.
//
// GET /api/v1/contexts
//
// When running in-cluster, this returns a single entry with name="in-cluster".
func (h *Handler) handleListContexts(w http.ResponseWriter, r *http.Request) {
	userID, _ := getUserFromContext(r)
	h.logger.Debug().Str("user", userID).Msg("Listing kubeconfig contexts")

	// Determine the session's active context. If per-session tracking is
	// available, IsCurrent is evaluated against the session's context rather
	// than the global server context. This ensures each user sees their own
	// active context highlighted in the cluster switcher.
	sc := session.GetSessionFromContext(r.Context())
	activeContext := ""
	if sc != nil {
		activeContext = sc.ActiveContext
	} else {
		// Graceful fallback: no session middleware -> use global context.
		activeContext = h.kubeManager.CurrentContext()
	}

	// Delegate to KubeManager which handles the in-cluster vs kubeconfig cases.
	contexts, err := h.kubeManager.ListContexts()
	if err != nil {
		h.logger.Error().Err(err).Msg("Failed to list kubeconfig contexts")
		writeError(w, r, http.StatusInternalServerError, ErrCodeContextListFailed,
			"failed to list kubeconfig contexts")
		return
	}

	// Transform k8s.ContextInfo to our API-specific ContextListItem.
	// Override IsCurrent based on the session's active context.
	items := make([]ContextListItem, 0, len(contexts))
	for _, ctx := range contexts {
		// Its files as the viewer may see them: someone other than the
		// local user gets a file outside the home folder by its name.
		if ctx.Problem != "" && !k8s.IsLocalUser(userID) {
			if p := k8s.ContextProblemNow(ctx.Name, false); p != "" {
				ctx.Problem = p
			}
		}
		items = append(items, ContextListItem{
			Name:              ctx.Name,
			Cluster:           ctx.Cluster,
			Namespace:         ctx.Namespace,
			IsCurrent:         ctx.Name == activeContext,
			KubeconfigCurrent: ctx.KubeconfigCurrent,
			Problem:           ctx.Problem,
			DisplayName:       ctx.DisplayName,
			AuthInfoType:      ctx.AuthInfoType,
		})
	}

	writeJSON(w, http.StatusOK, Response{
		Data: items,
		Meta: &ResponseMeta{Total: len(items)},
	})
}

// FollowCurrentClients points what the server keeps for the current
// context at its clients as they are now: provider detection, API
// discovery and the WebSocket handlers' clients. A switch of the server's
// own context calls it, and so does KubeManager when the current
// context's entry in the kubeconfig changed (k8s OnCurrentChanged). The
// manager's clients, not a request's: those are from before the switch.
func (h *Handler) FollowCurrentClients() {
	km := h.kubeManager
	// Re-detect provider and capabilities for the new cluster.
	if h.providerDetector != nil {
		h.providerDetector.UpdateClient(km.Clientset())
		util.SafeGoNamed("provider-redetect", func() {
			// It outlives the request that switched, if one did.
			detectCtx, detectCancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer detectCancel()
			if _, err := h.providerDetector.Detect(detectCtx); err != nil {
				h.logger.Warn().Err(err).Msg("Provider re-detection failed after the cluster's clients changed")
			}
		})
	}

	// Refresh the discovery cache for the new cluster's API resources.
	if h.discovery != nil {
		h.discovery.UpdateClient(km.Clientset())
		util.SafeGoNamed("discovery-refresh", func() {
			h.logger.Info().Msg("Refreshing discovery cache for the cluster's new clients")
			refreshCtx, refreshCancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer refreshCancel()
			if err := h.discovery.Refresh(refreshCtx); err != nil {
				h.logger.Warn().Err(err).Msg("Discovery cache refresh failed after the cluster's clients changed")
			}
		})
	}

	// Update WebSocket handler clients so new terminals/logs/watches use the new cluster.
	if h.wsUpdateFunc != nil {
		h.wsUpdateFunc(km.Clientset(), km.StreamClientset(), km.RESTConfig(), km.DynamicClient())
	}
}

// handleSwitchContext switches the active Kubernetes context to the specified one.
//
// PUT /api/v1/contexts/{name}/switch
func (h *Handler) handleSwitchContext(w http.ResponseWriter, r *http.Request) {
	contextName := r.PathValue("name")
	userID, _ := getUserFromContext(r)

	// Validate the context name is safe (not empty, no injection characters).
	if err := validateContextName(contextName); err != nil {
		writeError(w, r, http.StatusBadRequest, "invalid_context_name", err.Error())
		return
	}

	// Check if running in-cluster (context switching is meaningless in-pod).
	if h.kubeManager.IsInCluster() {
		writeError(w, r, http.StatusBadRequest, "context_switch_not_supported",
			"context switching is not supported when running in-cluster")
		return
	}

	// Attempt per-session context switch.
	sc := session.GetSessionFromContext(r.Context())
	if sc != nil && h.sessionRegistry != nil {
		// Per-session path: only this session's context changes.
		updatedSession, err := h.sessionRegistry.SwitchContext(sc.SessionID, contextName)
		if err != nil {
			errMsg := err.Error()
			if util.ContainsIgnoreCase(errMsg, "not found") {
				writeError(w, r, http.StatusNotFound, "context_not_found",
					fmt.Sprintf("context %q not found in kubeconfig", contextName))
			} else {
				h.logger.Error().Err(err).
					Str("session_id", sc.SessionID).
					Str("context", contextName).
					Msg("Per-session context switch failed")
				writeError(w, r, http.StatusInternalServerError, ErrCodeContextSwitchFailed,
					"failed to switch context due to an internal error")
			}
			return
		}

		h.logger.Info().
			Str("user", userID).
			Str("session_id", sc.SessionID).
			Str("context", contextName).
			Msg("Per-session context switch completed")

		// Propagate the updated session state into the session registry
		// (the pointer is shared - updates are visible to future requests).
		h.logger.Debug().
			Str("session_id", sc.SessionID).
			Str("new_context", updatedSession.ActiveContext).
			Msg("Session context updated")

		writeJSON(w, http.StatusOK, Response{
			Data: SwitchContextResponse{
				Name:    contextName,
				Message: fmt.Sprintf("Switched to context '%s'", contextName),
			},
		})
		return
	}

	// Fallback: no session available - switch the global context.
	// This path is hit when the session middleware is not installed or session
	// initialization failed. It changes the cluster for every user, so only
	// an admin may take it.
	if user, groups := getUserFromContext(r); h.config == nil || !h.config.IsAdmin(user, groups) {
		writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
			"KubeGlass couldn't keep a session for this tab, and switching without one would change the cluster for everyone. Reload the page and try again.")
		return
	}
	h.logger.Warn().
		Str("user", userID).
		Str("target_context", contextName).
		Msg("No session available - falling back to global context switch (affects all users)")

	if err := h.kubeManager.SwitchContext(contextName); err != nil {
		errMsg := err.Error()
		if util.ContainsIgnoreCase(errMsg, "in-cluster") {
			writeError(w, r, http.StatusBadRequest, "context_switch_not_supported",
				"context switching is not supported when running in-cluster")
		} else if util.ContainsIgnoreCase(errMsg, "not found") {
			writeError(w, r, http.StatusNotFound, "context_not_found",
				fmt.Sprintf("context %q not found in kubeconfig", contextName))
		} else {
			h.logger.Error().Err(err).Str("context", contextName).Msg("Context switch failed")
			writeError(w, r, http.StatusInternalServerError, ErrCodeContextSwitchFailed,
				"failed to switch context due to an internal error")
		}
		return
	}

	h.FollowCurrentClients()

	h.logger.Info().
		Str("user", userID).
		Str("context", contextName).
		Msg("Global context switch completed (no session)")

	writeJSON(w, http.StatusOK, Response{
		Data: SwitchContextResponse{
			Name:    contextName,
			Message: fmt.Sprintf("Switched to context '%s'", contextName),
		},
	})
}
