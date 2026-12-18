// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

//

import (
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/audit"
)

// AuditHandler exposes the in-memory audit event ring via REST.
type AuditHandler struct {
	ring   *audit.Ring
	logger zerolog.Logger
}

// NewAuditHandler wires up audit endpoints reading from the given ring buffer.
func NewAuditHandler(ring *audit.Ring) *AuditHandler {
	return &AuditHandler{
		ring:   ring,
		logger: log.With().Str("component", "api-audit").Logger(),
	}
}

// RegisterRoutes mounts audit routes on the API router.
func (h *AuditHandler) RegisterRoutes(r *http.ServeMux) {
	r.HandleFunc("GET /api/v1/audit/events", h.handleListAuditEvents)
}

// auditEventsResponse is the JSON envelope returned by GET /audit/events.
type auditEventsResponse struct {
	// Events are the newest of those that match, at most limit, oldest first.
	Events []audit.StoredEvent `json:"events"`
	// Total counts the events that match, in the whole log the ring keeps
	// (after or before a cursor, with one), before the cut to limit.
	Total int `json:"total"`
	// LogStart is when the log started, with KubeGlass: a log that started
	// again numbers its events from 1 again, so seq alone doesn't tell
	// its events from the old log's.
	LogStart time.Time `json:"logStart"`
}

// handleListAuditEvents returns recent audit events with optional filtering.
//
// GET /api/v1/audit/events?q=&user=&resource=&action=&result=&context=&limit=&after=&before=
//
// Every filter given must match, and they look through every event the ring
// keeps; the answer holds the newest limit of those that match. action and
// result take comma-separated values; user and resource match part of that
// field; q matches its words against any of the event's fields. context
// keeps the changes on those clusters (comma-separated) and the changes to
// KubeGlass itself, such as its settings, which are on none whichever
// cluster the session was on (audit.Middleware). after keeps the events
// after that seq, for polling, and before those before it, for the page
// before.
func (h *AuditHandler) handleListAuditEvents(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()

	// Parse limit.
	limit := 100
	if v := q.Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > 500 {
		limit = 500
	}

	// Every event the ring keeps, or those after (polling) or before (an
	// older page) a seq. The filters look through all of them, and the
	// limit keeps the newest of those that match.
	var events []audit.StoredEvent
	if v := q.Get("after"); v != "" {
		afterSeq, err := strconv.ParseUint(v, 10, 64)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, "bad_request", "invalid 'after' parameter")
			return
		}
		events = h.ring.Since(afterSeq)
	} else {
		events = h.ring.Recent(0)
	}
	if v := q.Get("before"); v != "" {
		beforeSeq, err := strconv.ParseUint(v, 10, 64)
		if err != nil {
			writeError(w, r, http.StatusBadRequest, "bad_request", "invalid 'before' parameter")
			return
		}
		events = filterEvents(events, func(e audit.StoredEvent) bool { return e.Seq < beforeSeq })
	}

	// Apply filters.
	if actions := q.Get("action"); actions != "" {
		allowed := auditToSet(strings.Split(actions, ","))
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			return allowed[string(e.Action)]
		})
	}
	if result := q.Get("result"); result != "" {
		allowed := auditToSet(strings.Split(result, ","))
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			return allowed[string(e.Result)]
		})
	}
	if contexts := q.Get("context"); contexts != "" {
		allowed := auditToSet(strings.Split(contexts, ","))
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			return e.Context == "" || allowed[e.Context]
		})
	}
	// q is the search box: each word must appear in the event's user (or
	// the one it acted as), action, resource, name, namespace or cluster.
	if text := q.Get("q"); text != "" {
		words := strings.Fields(strings.ToLower(text))
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			fields := strings.ToLower(strings.Join([]string{e.UserID, e.ActAsUser, string(e.Action), e.Resource, e.Name, e.Namespace, e.Context}, " "))
			for _, w := range words {
				if !strings.Contains(fields, w) {
					return false
				}
			}
			return true
		})
	}
	if user := q.Get("user"); user != "" {
		u := strings.ToLower(user)
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			return strings.Contains(strings.ToLower(e.UserID), u)
		})
	}
	if resource := q.Get("resource"); resource != "" {
		res := strings.ToLower(resource)
		events = filterEvents(events, func(e audit.StoredEvent) bool {
			return strings.Contains(strings.ToLower(e.Resource), res)
		})
	}

	total := len(events)
	if len(events) > limit {
		events = events[len(events)-limit:]
	}

	writeJSON(w, http.StatusOK, auditEventsResponse{
		Events:   ensureSlice(events),
		Total:    total,
		LogStart: h.ring.Started(),
	})
}

// filterEvents returns events for which the predicate returns true.
func filterEvents(events []audit.StoredEvent, pred func(audit.StoredEvent) bool) []audit.StoredEvent {
	out := make([]audit.StoredEvent, 0, len(events))
	for _, e := range events {
		if pred(e) {
			out = append(out, e)
		}
	}
	return out
}

// auditToSet converts a string slice to a set (map) for O(1) lookups.
func auditToSet(items []string) map[string]bool {
	m := make(map[string]bool, len(items))
	for _, s := range items {
		s = strings.TrimSpace(s)
		if s != "" {
			m[s] = true
		}
	}
	return m
}
