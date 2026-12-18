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
	"slices"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/alert"
	"github.com/kubeglass/kubeglass/internal/config"
	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// maxSettingsBodySize limits the request body for settings updates.
const maxSettingsBodySize = 64 << 10 // 64 KiB

// SettingsHandler serves the runtime settings API.
type SettingsHandler struct {
	manager          *config.SettingsManager
	kubeManager      *k8s.KubeManager
	configurableKeys map[string]bool
	envKeys          map[string]bool
	isAdmin          func(user string, groups []string) bool
	logger           zerolog.Logger
}

// NewSettingsHandler creates the settings API. Only admins can change
// settings, and in cluster mode only the keys in configurableKeys
// (KUBEGLASS_UI_CONFIGURABLE). A nil isAdmin treats everyone as an admin.
func NewSettingsHandler(
	mgr *config.SettingsManager,
	km *k8s.KubeManager,
	configurableKeys map[string]bool,
	envKeys map[string]bool,
	isAdmin func(user string, groups []string) bool,
) *SettingsHandler {
	if isAdmin == nil {
		isAdmin = func(string, []string) bool { return true }
	}
	return &SettingsHandler{
		manager:          mgr,
		kubeManager:      km,
		configurableKeys: configurableKeys,
		envKeys:          envKeys,
		isAdmin:          isAdmin,
		logger:           log.With().Str("component", "settings-api").Logger(),
	}
}

// RegisterRoutes mounts the settings endpoints on the given router.
func (h *SettingsHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/settings", h.handleGet)
	r.HandleFunc("PUT /api/v1/settings", h.handleUpdate)
	r.HandleFunc("POST /api/v1/settings/test-webhook", h.handleTestWebhook)
}

// canEdit reports whether key may be changed. Running locally, the user owns
// the process and can change anything; in a cluster the operator decides.
func (h *SettingsHandler) canEdit(key string) bool {
	return !h.kubeManager.IsInCluster() || h.configurableKeys[key]
}

// response lists the settings, marking them read-only for non-admins. A
// user and password written into a URL (a Prometheus behind basic auth)
// are left out for them too, and a webhook URL, which is what lets anyone
// post to it, shows only its site.
func (h *SettingsHandler) response(r *http.Request) config.SettingsResponse {
	admin := h.isAdmin(getUserFromContext(r))
	resp := h.manager.Response(!h.kubeManager.IsInCluster(), func(key string) bool { return admin && h.canEdit(key) }, h.envKeys)
	if !admin {
		for i := range resp.Settings {
			e := &resp.Settings[i]
			hide := withoutUserinfo
			if config.SecretSetting(e.Key) {
				hide = util.SiteOf
			}
			if v, ok := e.Value.(string); ok {
				e.Value = hide(v)
			}
			if v, ok := e.Default.(string); ok {
				e.Default = hide(v)
			}
		}
	}
	return resp
}

// GET /api/v1/settings
func (h *SettingsHandler) handleGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, Response{Data: h.response(r)})
}

// PUT /api/v1/settings
//
// The body is a JSON object of setting keys to new values. An optional
// "reset" array lists keys whose saved override should be removed.
func (h *SettingsHandler) handleUpdate(w http.ResponseWriter, r *http.Request) {
	var body map[string]json.RawMessage
	if err := json.NewDecoder(io.LimitReader(r.Body, maxSettingsBodySize)).Decode(&body); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}
	var reset []string
	if raw, ok := body["reset"]; ok {
		if err := json.Unmarshal(raw, &reset); err != nil {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, `"reset" must be a list of setting keys`)
			return
		}
		delete(body, "reset")
	}

	changed := append(slices.Sorted(maps.Keys(body)), reset...)
	for _, key := range changed {
		if config.IsSetting(key) && !h.canEdit(key) {
			writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
				"Setting '"+key+"' is managed by the operator. Add it to KUBEGLASS_UI_CONFIGURABLE to allow changes from the UI.")
			return
		}
	}

	if err := h.manager.Update(body, reset); err != nil {
		if settingErr, ok := errors.AsType[*config.SettingError](err); ok {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "Invalid setting "+settingErr.Error())
			return
		}
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "Failed to save settings", err.Error())
		return
	}

	userID, groups := getUserFromContext(r)
	h.logger.Info().
		Str("audit", "settings").
		Str("user", userID).
		Strs("groups", groups).
		Strs("changed", changed).
		Str("request_id", middleware.GetRequestID(r.Context())).
		Msg("Settings updated")

	writeJSON(w, http.StatusOK, Response{Data: h.response(r)})
}

// testWebhookRequest is the JSON body for POST /api/v1/settings/test-webhook.
type testWebhookRequest struct {
	Channel string `json:"channel"` // "webhook" or "slack"
}

// handleTestWebhook sends a test alert to the configured webhook or Slack channel.
//
// POST /api/v1/settings/test-webhook
func (h *SettingsHandler) handleTestWebhook(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, 4<<10))
	if err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeReadError, "Failed to read request body")
		return
	}

	var req testWebhookRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeInvalidJSON, "Invalid JSON")
		return
	}

	testPayload := alert.Payload{
		ID:        "test-" + fmt.Sprintf("%d", time.Now().UnixMilli()),
		Timestamp: time.Now(),
		Severity:  "info",
		Type:      "test",
		Title:     "KubeGlass Test Alert",
		Message:   "This is a test alert from KubeGlass to verify your notification channel configuration.",
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	switch req.Channel {
	case "webhook":
		url := h.manager.Current().AlertWebhookURL
		if url == "" {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "No webhook URL configured")
			return
		}
		ch := &alert.WebhookChannel{URL: url, Logger: h.logger}
		if err := ch.Send(ctx, testPayload); err != nil {
			writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Webhook test failed", err.Error())
			return
		}
	case "slack":
		url := h.manager.Current().AlertSlackWebhookURL
		if url == "" {
			writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "No Slack webhook URL configured")
			return
		}
		ch := &alert.SlackChannel{WebhookURL: url, Logger: h.logger}
		if err := ch.Send(ctx, testPayload); err != nil {
			writeDetailedError(w, r, http.StatusBadGateway, ErrCodeInternalError, "Slack test failed", err.Error())
			return
		}
	default:
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "Invalid channel: must be 'webhook' or 'slack'")
		return
	}

	h.logger.Info().
		Str("channel", req.Channel).
		Str("request_id", middleware.GetRequestID(r.Context())).
		Msg("Test alert sent successfully")

	writeJSON(w, http.StatusOK, Response{Data: map[string]string{"status": "ok", "channel": req.Channel}})
}
