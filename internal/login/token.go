// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"mime"
	"net/http"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

// handleToken signs in with a pasted Kubernetes bearer token (token mode).
// KubeGlass asks the API server who the token belongs to, with the token
// itself, and keeps it in the session; requests then send it to that
// cluster's API server, so the person's own RBAC applies without
// impersonation.
func (m *Manager) handleToken(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	// No session yet, so no CSRF token: the request must be same-origin
	// and JSON, which a form on another site can't send.
	if err := m.cop.Check(r); err != nil {
		m.logger.Warn().Err(err).Msg("Refused a token sign-in from another site")
		writeError(w, http.StatusForbidden, "csrf_failed", "Sign in from KubeGlass's own sign-in page.")
		return
	}
	if mt, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type")); mt != "application/json" {
		writeError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Send the token as JSON.")
		return
	}
	var body struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "Send the token as JSON.")
		return
	}
	token := strings.TrimSpace(body.Token)
	if scheme, rest, ok := strings.Cut(token, " "); ok && strings.EqualFold(scheme, "bearer") {
		token = strings.TrimSpace(rest)
	}
	if middleware.CheckBearerToken(token) != nil {
		writeError(w, http.StatusBadRequest, "invalid_token", "That doesn't look like a token: paste it without spaces or line breaks.")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	id, err := m.cfg.Kube.ReviewToken(ctx, token)
	if err != nil {
		if apierrors.IsUnauthorized(err) {
			m.logger.Info().Msg("Token sign-in refused: the API server doesn't accept the token")
			writeError(w, http.StatusUnauthorized, "token_rejected", "The cluster doesn't accept this token. It may have expired.")
			return
		}
		m.logger.Warn().Err(err).Msg("Token sign-in failed: could not check the token")
		writeError(w, http.StatusBadGateway, "cluster_unreachable", "KubeGlass couldn't ask the cluster about this token. Try again.")
		return
	}
	if k8s.IsLocalUser(id.User) {
		writeError(w, http.StatusForbidden, "token_rejected", "This token's user name is reserved by KubeGlass.")
		return
	}

	now := m.cfg.Now()
	expires := now.Add(m.cfg.Lifetime)
	if exp, ok := jwtExpiry(token); ok && exp.Before(expires) {
		// The API server stops accepting the token then; end the session
		// with it so the person is asked for a new one.
		expires = exp
	}
	s := session{
		Mode: ModeToken, User: id.User, Groups: id.Groups,
		CSRF: randomString(32), Created: now, LastSeen: now, Expires: expires,
		Token: token, Cluster: id.Cluster,
	}
	if old, err := m.sessionID(r); err == nil {
		m.sessions.delete(old, false)
	}
	sid, err := m.sessions.create(s)
	if err != nil {
		m.logger.Error().Err(err).Msg("Failed to save a sign-in session")
		writeError(w, http.StatusInternalServerError, "internal", "KubeGlass couldn't save the sign-in.")
		return
	}
	m.setCookie(w, r, sessionCookie, sid, expires.Sub(now))
	m.logger.Info().Str("user", id.User).Strs("groups", id.Groups).Str("cluster", id.Cluster).Msg("Signed in with a token")
	writeJSON(w, http.StatusOK, map[string]string{"user": id.User})
}

// jwtExpiry reads the exp claim of a token that is a JWT, without
// checking its signature: it only decides when the session ends early.
// The API server decides whether the token is good.
func jwtExpiry(token string) (time.Time, bool) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return time.Time{}, false
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return time.Time{}, false
	}
	var claims struct {
		Exp json.Number `json:"exp"`
	}
	if json.Unmarshal(payload, &claims) != nil {
		return time.Time{}, false
	}
	exp, err := claims.Exp.Int64()
	if err != nil || exp <= 0 {
		return time.Time{}, false
	}
	return time.Unix(exp, 0), true
}

// bearerCache remembers for a minute who a bearer token in an
// Authorization header belongs to (token mode), by the token's hash.
type bearerCache struct {
	cache *util.TTLCache[k8s.TokenIdentity]
}

func newBearerCache() *bearerCache {
	return &bearerCache{cache: util.NewTTLCache[k8s.TokenIdentity](time.Minute, 10_000)}
}

// authenticateBearer signs in a request that carries a token in its
// Authorization header, as the MCP server and scripts do in token mode.
func (m *Manager) authenticateBearer(ctx context.Context, token string) (middleware.SessionIdentity, error) {
	if middleware.CheckBearerToken(token) != nil {
		return middleware.SessionIdentity{}, fmt.Errorf("%w: malformed bearer token", middleware.ErrSignInRequired)
	}
	key := string(sessionKeyBytes(token))
	id, ok := m.bearer.cache.Get(key)
	if !ok {
		var err error
		rctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		id, err = m.cfg.Kube.ReviewToken(rctx, token)
		if err != nil {
			if !apierrors.IsUnauthorized(err) {
				m.logger.Warn().Err(err).Msg("Could not check a bearer token")
			}
			return middleware.SessionIdentity{}, fmt.Errorf("%w: %w", middleware.ErrSignInRequired, err)
		}
		if k8s.IsLocalUser(id.User) {
			return middleware.SessionIdentity{}, fmt.Errorf("%w: reserved user name", middleware.ErrSignInRequired)
		}
		m.bearer.cache.Set(key, id)
	}
	return middleware.SessionIdentity{User: id.User, Groups: id.Groups, Token: token, Cluster: id.Cluster}, nil
}

func sessionKeyBytes(s string) []byte {
	k := sessionKey(s)
	return k[:]
}
