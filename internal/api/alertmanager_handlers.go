// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/metrics"
)

// alertManagerHTTPClient is a shared, timeout-aware HTTP client used for all
// outbound requests to AlertManager. Using a shared client reuses the
// underlying TCP connection pool instead of creating one per request.
var alertManagerHTTPClient = &http.Client{
	Timeout: 15 * time.Second,
	Transport: &http.Transport{
		MaxIdleConns:        10,
		MaxIdleConnsPerHost: 5,
		IdleConnTimeout:     90 * time.Second,
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
	},
}

// silenceIDRegex validates AlertManager silence IDs (UUID format).
var silenceIDRegex = regexp.MustCompile(`^[a-fA-F0-9\-]{1,64}$`)

// AlertSilence represents an AlertManager silence.
type AlertSilence struct {
	ID        string           `json:"id"`
	Status    SilenceStatus    `json:"status"`
	Matchers  []SilenceMatcher `json:"matchers"`
	CreatedBy string           `json:"createdBy"`
	Comment   string           `json:"comment"`
	StartsAt  time.Time        `json:"startsAt"`
	EndsAt    time.Time        `json:"endsAt"`
	UpdatedAt time.Time        `json:"updatedAt"`
}

// SilenceStatus holds the state of a silence.
type SilenceStatus struct {
	State string `json:"state"` // "active", "pending", "expired"
}

// SilenceMatcher represents a label matcher for a silence.
type SilenceMatcher struct {
	Name    string `json:"name"`
	Value   string `json:"value"`
	IsRegex bool   `json:"isRegex"`
	IsEqual bool   `json:"isEqual"`
}

// CreateSilenceRequest represents a request to create a silence.
type CreateSilenceRequest struct {
	Matchers []SilenceMatcher `json:"matchers"`
	StartsAt time.Time        `json:"startsAt"`
	EndsAt   time.Time        `json:"endsAt"`
	// CreatedBy is always set to the signed-in user (actorName); a value
	// in the request is replaced.
	CreatedBy string `json:"createdBy"`
	Comment   string `json:"comment"`
}

// AlertManagerStatus represents the AlertManager instance status.
type AlertManagerStatus struct {
	Uptime      string `json:"uptime"`
	ClusterInfo struct {
		Name   string            `json:"name"`
		Status string            `json:"status"`
		Peers  []json.RawMessage `json:"peers"` // only counted
	} `json:"cluster"`
	VersionInfo struct {
		Version   string `json:"version"`
		Branch    string `json:"branch"`
		BuildDate string `json:"buildDate"`
	} `json:"versionInfo"`
}

// Reading silences and the status goes through KubeGlass's own identity,
// for whoever may list pods in every namespace, as the firing alerts do.
// Creating and expiring a silence goes as the user (alertmanagerForWrite).
func (h *Handler) registerAlertManagerRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/alertmanager/silences", clusterWide(h.handleListSilences))
	r.HandleFunc("POST /api/v1/alertmanager/silences", clusterWide(h.handleCreateSilence))
	r.HandleFunc("DELETE /api/v1/alertmanager/silences/{id}", clusterWide(h.handleExpireSilence))
	r.HandleFunc("GET /api/v1/alertmanager/status", clusterWide(h.handleAlertManagerStatus))
}

// alertmanagerElsewhere returns the cluster whose Alertmanager KubeGlass
// uses, its current context, when the request is for another cluster, and
// "" otherwise. Requests without clients (the alert poller) are for the
// current context.
func (h *Handler) alertmanagerElsewhere(ctx context.Context) string {
	c := k8s.ClientsFrom(ctx)
	if c == nil || h.kubeManager == nil {
		return ""
	}
	if current := h.kubeManager.CurrentContext(); c.Context != current {
		return current
	}
	return ""
}

// alertmanagerEndpoint returns the Alertmanager to use: the configured URL,
// or one found in the cluster. It returns nil when there is neither, and
// for a request about a cluster other than the one KubeGlass uses the
// Alertmanager of, so that cluster never shows another's alerts.
func (h *Handler) alertmanagerEndpoint(ctx context.Context) (*k8s.Endpoint, error) {
	if h.alertmanagerElsewhere(ctx) != "" {
		return nil, nil
	}
	if url := h.currentConfig().AlertmanagerURL; url != "" {
		return &k8s.Endpoint{BaseURL: strings.TrimRight(url, "/"), Client: alertManagerHTTPClient}, nil
	}
	if h.alertmanagerLocator == nil {
		return nil, nil
	}
	return h.alertmanagerLocator.Locate(ctx)
}

// AlertmanagerEndpointFunc adapts alertmanagerEndpoint for the firing-alert
// poller in the metrics package.
func (h *Handler) AlertmanagerEndpointFunc() metrics.AlertmanagerEndpoint {
	return func(ctx context.Context) (string, *http.Client, error) {
		ep, err := h.alertmanagerEndpoint(ctx)
		if err != nil || ep == nil {
			return "", nil, err
		}
		return ep.BaseURL, ep.Client, nil
	}
}

// withAlertmanager resolves the Alertmanager for a request and writes an
// error response when there is none.
func (h *Handler) withAlertmanager(w http.ResponseWriter, r *http.Request) (*k8s.Endpoint, bool) {
	ep, err := h.alertmanagerEndpoint(r.Context())
	if err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to look for Alertmanager", err.Error())
		return nil, false
	}
	if ep == nil {
		msg := "No Alertmanager found. Install one in the cluster or set the Alertmanager URL in Settings."
		if other := h.alertmanagerElsewhere(r.Context()); other != "" {
			msg = "No Alertmanager for this cluster. KubeGlass uses the Alertmanager of " + other + "."
		}
		writeError(w, r, http.StatusNotFound, ErrCodeDependencyUnavailable, msg)
		return nil, false
	}
	return ep, true
}

// alertmanagerForWrite resolves the Alertmanager for creating or expiring
// a silence, which is done as the user rather than as KubeGlass. One found
// in the cluster is reached through the service proxy with the request's
// own clients, so Kubernetes decides: the user needs create (to add) or
// delete (to expire) on services/proxy for that Service. A configured URL
// has no Kubernetes object to check the user's access against, so only
// KubeGlass admins may change silences there. In local mode the user is
// KubeGlass itself and an admin, as before.
func (h *Handler) alertmanagerForWrite(w http.ResponseWriter, r *http.Request) (*k8s.Endpoint, bool) {
	ep, ok := h.withAlertmanager(w, r)
	if !ok {
		return nil, false
	}
	if ep.Service == nil {
		if user, groups := getUserFromContext(r); h.config == nil || !h.config.IsAdmin(user, groups) {
			writeError(w, r, http.StatusForbidden, ErrCodeForbidden,
				"Only KubeGlass admins can create or expire silences in the Alertmanager set in Settings, because KubeGlass can't check your access to it. Ask an admin, or see admin_users and admin_groups in the configuration docs.")
			return nil, false
		}
		return ep, true
	}
	c := k8s.ClientsFrom(r.Context())
	if c == nil || c.Config == nil {
		writeError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "no Kubernetes clients for this request")
		return nil, false
	}
	asUser, err := ep.As(c.Config)
	if err != nil {
		writeDetailedError(w, r, http.StatusInternalServerError, ErrCodeInternalError, "failed to reach Alertmanager as you", err.Error())
		return nil, false
	}
	return asUser, true
}

// refusedByProxy answers a write the API server's service proxy refused
// for the user's RBAC and reports whether it was one. verb is the
// services/proxy verb the write needs.
func refusedByProxy(w http.ResponseWriter, r *http.Request, ep *k8s.Endpoint, resp *http.Response, body []byte, verb string) bool {
	if ep.Service == nil || (resp.StatusCode != http.StatusForbidden && resp.StatusCode != http.StatusUnauthorized) {
		return false
	}
	writeDetailedError(w, r, http.StatusForbidden, ErrCodeForbidden,
		fmt.Sprintf("Your Kubernetes access doesn't allow this: it needs %s on services/proxy for %s/%s.", verb, ep.Service.Namespace, ep.Service.Name),
		strings.TrimSpace(string(body)))
	return true
}

func (h *Handler) handleListSilences(w http.ResponseWriter, r *http.Request) {
	ep, ok := h.withAlertmanager(w, r)
	if !ok {
		return
	}
	resp, err := alertmanagerDo(r.Context(), ep, http.MethodGet, "/api/v2/silences", nil)
	if err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to contact Alertmanager", err.Error())
		return
	}
	defer drainClose(resp)

	body, err := io.ReadAll(io.LimitReader(resp.Body, 5<<20))
	if err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to read Alertmanager response", err.Error())
		return
	}
	if resp.StatusCode != http.StatusOK {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "Alertmanager returned an error", fmt.Sprintf("HTTP %d", resp.StatusCode))
		return
	}

	var silences []AlertSilence
	if err := json.Unmarshal(body, &silences); err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to parse Alertmanager response", err.Error())
		return
	}

	writeJSON(w, http.StatusOK, Response{Data: ensureSlice(silences)})
}

func (h *Handler) handleCreateSilence(w http.ResponseWriter, r *http.Request) {
	var req CreateSilenceRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&req); err != nil {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid request body")
		return
	}
	if len(req.Matchers) == 0 {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "at least one matcher is required")
		return
	}
	ep, ok := h.alertmanagerForWrite(w, r)
	if !ok {
		return
	}

	if req.StartsAt.IsZero() {
		req.StartsAt = time.Now()
	}
	if req.EndsAt.IsZero() {
		req.EndsAt = req.StartsAt.Add(2 * time.Hour)
	}
	// Alertmanager shows who created a silence; it is whoever is signed
	// in, never what the request says.
	req.CreatedBy = actorName(r)

	reqBody, _ := json.Marshal(req)
	resp, err := alertmanagerDo(r.Context(), ep, http.MethodPost, "/api/v2/silences", reqBody)
	if err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to create silence", err.Error())
		return
	}
	defer drainClose(resp)

	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if refusedByProxy(w, r, ep, resp, body, "create") {
		return
	}
	if resp.StatusCode >= 400 {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeBadRequest, "Alertmanager rejected the silence", strings.TrimSpace(string(body)))
		return
	}

	h.auditLog(r, "create", "Silence", "", req.Comment, "success")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write(body) // the client may have gone away; nothing useful to do
}

func (h *Handler) handleExpireSilence(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	// The ID is inserted into the upstream URL, so only allow UUID characters.
	if !silenceIDRegex.MatchString(id) {
		writeError(w, r, http.StatusBadRequest, ErrCodeBadRequest, "invalid silence ID")
		return
	}
	ep, ok := h.alertmanagerForWrite(w, r)
	if !ok {
		return
	}

	resp, err := alertmanagerDo(r.Context(), ep, http.MethodDelete, "/api/v2/silence/"+id, nil)
	if err != nil {
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeAPIUnreachable, "failed to expire silence", err.Error())
		return
	}
	defer drainClose(resp)

	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if refusedByProxy(w, r, ep, resp, body, "delete") {
			return
		}
		writeDetailedError(w, r, http.StatusBadGateway, ErrCodeBadRequest, "Alertmanager could not expire the silence", strings.TrimSpace(string(body)))
		return
	}

	h.auditLog(r, "delete", "Silence", "", id, "success")
	writeJSON(w, http.StatusOK, Response{Data: map[string]string{"status": "expired"}})
}

// AlertmanagerInfo is the response of GET /api/v1/alertmanager/status.
type AlertmanagerInfo struct {
	// Available is false when no Alertmanager is configured or installed.
	Available bool `json:"available"`
	// Source is "configured" or "discovered".
	Source string `json:"source,omitempty"`
	// Service is the discovered service, e.g. "monitoring/alertmanager-operated:http-web".
	Service       string `json:"service,omitempty"`
	Version       string `json:"version,omitempty"`
	Uptime        string `json:"uptime,omitempty"`
	ClusterStatus string `json:"clusterStatus,omitempty"`
	Peers         int    `json:"peers"`
	// Error explains why a found Alertmanager could not be reached.
	Error string `json:"error,omitempty"`
	// OtherCluster, when Available is false, names the cluster whose
	// Alertmanager KubeGlass uses: the request is about another one.
	OtherCluster string `json:"otherCluster,omitempty"`
}

// GET /api/v1/alertmanager/status
//
// Always returns 200 so the UI can show setup guidance instead of an error.
func (h *Handler) handleAlertManagerStatus(w http.ResponseWriter, r *http.Request) {
	ep, err := h.alertmanagerEndpoint(r.Context())
	if err != nil {
		writeJSON(w, http.StatusOK, Response{Data: AlertmanagerInfo{Error: err.Error()}})
		return
	}
	if ep == nil {
		writeJSON(w, http.StatusOK, Response{Data: AlertmanagerInfo{OtherCluster: h.alertmanagerElsewhere(r.Context())}})
		return
	}

	info := AlertmanagerInfo{Available: true, Source: "configured"}
	if ep.Service != nil {
		info.Source, info.Service = "discovered", ep.Service.String()
	}

	resp, err := alertmanagerDo(r.Context(), ep, http.MethodGet, "/api/v2/status", nil)
	if err != nil {
		info.Error = err.Error()
		writeJSON(w, http.StatusOK, Response{Data: info})
		return
	}
	defer drainClose(resp)
	if resp.StatusCode != http.StatusOK {
		info.Error = fmt.Sprintf("Alertmanager returned HTTP %d", resp.StatusCode)
		writeJSON(w, http.StatusOK, Response{Data: info})
		return
	}

	var status AlertManagerStatus
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&status); err != nil {
		info.Error = "could not parse Alertmanager status: " + err.Error()
	}
	info.Version = status.VersionInfo.Version
	info.Uptime = status.Uptime
	info.ClusterStatus = status.ClusterInfo.Status
	info.Peers = len(status.ClusterInfo.Peers)
	writeJSON(w, http.StatusOK, Response{Data: info})
}

// alertmanagerDo sends a request to the Alertmanager API.
func alertmanagerDo(ctx context.Context, ep *k8s.Endpoint, method, path string, body []byte) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, ep.BaseURL+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return ep.Client.Do(req)
}

// drainClose reads the rest of the body so the connection can be reused.
func drainClose(resp *http.Response) {
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
}
