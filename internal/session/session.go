// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package session

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rs/zerolog"
	"github.com/rs/zerolog/log"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Default configuration constants.

const (
	// defaultMaxSessions is the upper bound on concurrent sessions to prevent
	// unbounded memory growth from leaked or abandoned sessions. 1000 is
	// generous for a Kubernetes dashboard, where even large organizations
	// rarely have more than a few hundred simultaneous operators.
	defaultMaxSessions = 1000

	// defaultMaxSessionsPerUser bounds one user's sessions, so that
	// someone opening many (an API client that sends no session ID gets a
	// new one per request) makes room among their own instead of evicting
	// other people's. Without sign-in (local-user) there is one person,
	// so only maxSessions applies.
	defaultMaxSessionsPerUser = 100

	// defaultSessionTTL is the time-to-live for idle sessions. Sessions that
	// have not been accessed within this duration are eligible for eviction
	// by the cleanup loop. 24 hours accommodates users who leave their
	// dashboard open overnight.
	defaultSessionTTL = 24 * time.Hour
)

// Session - per-session cluster binding.

// Session represents a single user's active cluster context within
// KubeGlass. Each browser tab / API consumer maintains its own Session
// so that context switches are scoped to the individual session.
type Session struct {
	// mu protects mutable fields (ActiveContext, ClusterClient) from
	// concurrent access when multiple goroutines operate on the same session
	// (e.g., simultaneous context-switch requests from different browser tabs
	// sharing a session ID).
	mu sync.RWMutex

	// SessionID is the unique identifier for this session (UUID v4).
	SessionID string

	// UserID is the authenticated user's identity (from the auth middleware).
	// May be "local-user" when authentication is disabled.
	UserID string

	// Groups are the authenticated user's groups when the session was
	// created, sorted.
	Groups []string

	// ActiveContext is the kubeconfig context name this session is currently
	// using (e.g., "production", "staging", "dev-cluster").
	ActiveContext string

	// ClusterClient holds the Kubernetes client set for ActiveContext. It is
	// obtained from the KubeManager's cluster registry and may be shared
	// across multiple sessions targeting the same context.
	ClusterClient *k8s.ClusterClient

	// CreatedAt records when the session was first established. Useful for
	// audit logging and session age metrics.
	CreatedAt time.Time

	// LastAccessedAt records the last time this session was used in a request,
	// stored as Unix nanoseconds. The cleanup loop evicts sessions whose
	// LastAccessedAt is older than the configured TTL.
	//
	// This field is an atomic.Int64 so that the hot path (GetSession) can
	// update it without acquiring a write lock.
	LastAccessedAt atomic.Int64
}

// Registry - the central session store.

// Registry maintains a thread-safe mapping from session IDs to
// their active cluster contexts. It is the backbone of per-user context
// isolation in multi-user KubeGlass deployments.
//
// Thread safety: All methods acquire the appropriate lock (RLock for reads,
// Lock for writes) before accessing the sessions map. The hot path
// ([GetSession]) is a single map lookup under RLock.
//
// Memory safety: The registry enforces a configurable maxSessions cap. When
// the cap is reached, the oldest idle session (by LastAccessedAt) is evicted
// to make room for the new one. A background cleanup loop periodically
// removes sessions that have been idle longer than sessionTTL.
type Registry struct {
	// mu protects the sessions map and all mutable state.
	mu sync.RWMutex

	// sessions maps session IDs to their Session.
	sessions map[string]*Session

	// defaultContext is the kubeconfig context name assigned to new sessions.
	// This is typically the server's initial current context at startup.
	defaultContext string

	// kubeManager gives access to the cluster registry for building or
	// retrieving Kubernetes clients when a session switches context.
	kubeManager *k8s.KubeManager

	// cookieSuffix ends the session cookie's name under a base path
	// (SetCookieSuffix).
	cookieSuffix string

	// logger is a child logger scoped to the session package.
	logger zerolog.Logger

	// maxSessions is the upper bound on concurrent tracked sessions.
	// When exceeded, the least-recently-accessed session is evicted.
	maxSessions int

	// maxPerUser is the upper bound on one user's sessions. When a user
	// would exceed it, their own least-recently-accessed one is evicted.
	maxPerUser int

	// sessionTTL is the maximum idle duration before a session becomes
	// eligible for automatic eviction by the cleanup loop.
	sessionTTL time.Duration

	// startCheck says whether a new session may start on the cluster its
	// tab names (SetStartCheck); without it every one starts on
	// defaultContext.
	startCheck atomic.Pointer[StartCheck]
}

// StartCheck reports whether a new session for r may start on context,
// the cluster r's tab names, instead of the default one: whether that
// cluster exists for this server and r's identity may use it, as a switch
// to it would be checked.
type StartCheck func(r *http.Request, context string) bool

// SetStartCheck sets how the middleware decides whether a new session
// starts on the cluster its tab names: when KubeGlass restarted, or the
// session was dropped (CleanupStaleSessions, a cap), a tab that names its
// cluster comes back on it instead of the default one.
func (r *Registry) SetStartCheck(check StartCheck) {
	r.startCheck.Store(&check)
}

// startOn is the cluster a new session for req starts on: want, the
// cluster its tab names, when the start check allows it, else "" (the
// default context).
func (r *Registry) startOn(req *http.Request, want string) string {
	check := r.startCheck.Load()
	if want == "" || check == nil || *check == nil || want == r.DefaultContext() || !(*check)(req, want) {
		return ""
	}
	return want
}

// SetCookieSuffix ends the session cookie's name with suffix,
// config.CookieSuffix of the base path KubeGlass is served under: the
// cookie is for the whole host, and each base path needs a name of its own.
// Call it before the middleware serves requests.
func (r *Registry) SetCookieSuffix(suffix string) {
	r.mu.Lock()
	r.cookieSuffix = suffix
	r.mu.Unlock()
}

// CookieName is the name of the session cookie on req. At the root it is
// kubeglass-session-id, as it always was. Under a base path it ends with
// the base path's suffix and, on HTTPS, starts with __Host-, as the
// sign-in cookie does (internal/login cookieName): it is for the whole
// host, and that prefix keeps other hosts from setting it.
func (r *Registry) CookieName(req *http.Request) string {
	r.mu.RLock()
	suffix := r.cookieSuffix
	r.mu.RUnlock()
	if suffix == "" {
		return cookieSessionID
	}
	if secureRequest(req) {
		return "__Host-" + cookieSessionID + suffix
	}
	return cookieSessionID + suffix
}

// NewRegistry constructs a new Registry.
//
//	ClusterClient instances when sessions switch context.
//	sessions. Typically KubeManager.CurrentContext() at startup.
//
// These can be adjusted via [Registry.SetMaxSessions] and
// [Registry.SetSessionTTL] before starting the cleanup loop.
func NewRegistry(km *k8s.KubeManager, defaultCtx string) *Registry {
	logger := log.With().Str("component", "session").Logger()

	r := &Registry{
		sessions:       make(map[string]*Session),
		defaultContext: defaultCtx,
		kubeManager:    km,
		logger:         logger,
		maxSessions:    defaultMaxSessions,
		maxPerUser:     defaultMaxSessionsPerUser,
		sessionTTL:     defaultSessionTTL,
	}

	logger.Info().
		Str("default_context", defaultCtx).
		Int("max_sessions", r.maxSessions).
		Dur("session_ttl", r.sessionTTL).
		Msg("Registry initialized")

	return r
}

// maxAllowedSessions is the documented upper bound for [SetMaxSessions].
// Values above this are clamped to prevent unreasonable memory allocation.
// 100 000 sessions × ~1 KiB per Session ≈ 100 MiB, which is a
// reasonable ceiling even for the largest multi-user deployments.
const maxAllowedSessions = 100_000

// SetMaxSessions overrides the default maximum number of concurrent sessions.
// Must be called before [StartCleanupLoop]. A value ≤ 0 is ignored. Values
// exceeding [maxAllowedSessions] (100,000) are clamped to that upper bound
// to prevent unreasonable memory growth.
func (r *Registry) SetMaxSessions(n int) {
	if n <= 0 {
		return
	}
	if n > maxAllowedSessions {
		r.logger.Warn().
			Int("requested", n).
			Int("clamped_to", maxAllowedSessions).
			Msg("SetMaxSessions: requested value exceeds upper bound; clamping")
		n = maxAllowedSessions
	}
	r.mu.Lock()
	r.maxSessions = n
	r.mu.Unlock()
}

// SetSessionTTL overrides the default session idle TTL. Must be called before
// [StartCleanupLoop]. A value ≤ 0 is ignored.
func (r *Registry) SetSessionTTL(d time.Duration) {
	if d > 0 {
		r.mu.Lock()
		r.sessionTTL = d
		r.mu.Unlock()
	}
}

// Core operations.

// ErrNotOwner is returned by GetOrCreateSession when the session ID
// belongs to a different signed-in identity.
var ErrNotOwner = errors.New("the session belongs to someone else")

// ownedBy reports whether the session belongs to userID. Groups don't
// count: they change when someone signs in again, and a session grants
// nothing, it only says which cluster a tab is on.
func (s *Session) ownedBy(userID string) bool {
	return s.UserID == userID
}

// GetOrCreateSession looks up the existing Session for the given session
// ID, or creates one for userID and groups initialized with the server's
// default context.
//
// A session belongs to the user who created it. When the ID names a
// session of another user, it returns ErrNotOwner and the caller starts a
// new session under a new ID: a session ID that leaks (from a URL, say)
// gives nobody else that session.
//
// If a new session is created and the user already has the most sessions
// one user may, their least-recently-accessed one is evicted first; else,
// when the registry is at capacity, the least-recently-accessed session. The new session's ClusterClient
// is obtained from the KubeManager's cluster registry (which caches clients
// across sessions targeting the same context).
//
// Returns the Session and any error encountered while building the
// initial Kubernetes client for the default context.
func (r *Registry) GetOrCreateSession(sessionID, userID string, groups []string) (*Session, error) {
	return r.GetOrCreateSessionOn(sessionID, userID, groups, nil)
}

// GetOrCreateSessionOn is GetOrCreateSession for a session that, when it
// is new, starts on the context start returns instead of the default one
// ("" for the default). start is called only when the session is created,
// and when that context's clients can't be built it starts on the default.
func (r *Registry) GetOrCreateSessionOn(sessionID, userID string, groups []string, start func() string) (*Session, error) {
	// Validate session ID format at registry level as a defense-in-depth
	// measure. The middleware also validates, but direct callers may bypass it.
	if !isValidSessionID(sessionID) {
		return nil, fmt.Errorf("invalid session ID: must be 1-%d characters, alphanumeric/dash/underscore only", maxSessionIDLength)
	}
	groups = slices.Sorted(slices.Values(groups))

	// existing returns sc touched, or ErrNotOwner.
	existing := func(sc *Session) (*Session, error) {
		if !sc.ownedBy(userID) {
			return nil, ErrNotOwner
		}
		// Touch the session to keep it alive (atomic - no write lock needed).
		sc.LastAccessedAt.Store(time.Now().UnixNano())
		return sc, nil
	}

	// Fast path: check under read lock.
	r.mu.RLock()
	sc, ok := r.sessions[sessionID]
	r.mu.RUnlock()

	if ok {
		return existing(sc)
	}

	// Slow path: create a new session under write lock.
	r.mu.Lock()

	// Double-check after acquiring exclusive lock (another goroutine may have
	// created this session between our RUnlock and Lock).
	if sc, ok := r.sessions[sessionID]; ok {
		r.mu.Unlock()
		return existing(sc)
	}

	// Enforce the caps by evicting the oldest idle session: the user's own
	// when they are at theirs.
	if !k8s.IsLocalUser(userID) && r.countLocked(userID) >= r.maxPerUser {
		r.evictOldestOfLocked(userID)
	} else if len(r.sessions) >= r.maxSessions {
		r.evictOldestLocked()
	}

	// Release the lock before the potentially slow client build, then
	// re-acquire to store the result. This mirrors KubeManager's
	// GetClusterClient pattern.
	defaultCtx := r.defaultContext
	r.mu.Unlock()

	// The cluster the tab names, when it may start there.
	if start != nil {
		if want := start(); want != "" {
			if cc, err := r.kubeManager.GetClusterClient(want); err == nil {
				return r.storeNew(sessionID, userID, groups, want, cc, existing)
			}
		}
	}

	// Obtain a ClusterClient for the default context. GetClusterClient
	// handles caching internally, so multiple sessions on the same context
	// share a single client set.
	cc, err := r.kubeManager.GetClusterClient(defaultCtx)
	if err != nil {
		r.logger.Error().
			Err(err).
			Str("session_id", sessionID).
			Str("default_context", defaultCtx).
			Msg("Failed to obtain cluster client for new session")
		return nil, fmt.Errorf("creating session %s: obtaining cluster client for context %q: %w", sessionID, defaultCtx, err)
	}
	return r.storeNew(sessionID, userID, groups, defaultCtx, cc, existing)
}

// storeNew stores a new session on contextName, unless one with its ID
// was stored meanwhile, which existing then returns.
func (r *Registry) storeNew(sessionID, userID string, groups []string, contextName string, cc *k8s.ClusterClient, existing func(*Session) (*Session, error)) (*Session, error) {
	now := time.Now()
	sc := &Session{
		SessionID:     sessionID,
		UserID:        userID,
		Groups:        groups,
		ActiveContext: contextName,
		ClusterClient: cc,
		CreatedAt:     now,
	}
	sc.LastAccessedAt.Store(now.UnixNano())

	// Store under exclusive lock, re-checking for a race-created entry.
	r.mu.Lock()
	if other, ok := r.sessions[sessionID]; ok {
		r.mu.Unlock()
		return existing(other)
	}
	r.sessions[sessionID] = sc
	r.mu.Unlock()

	r.logger.Info().
		Str("session_id", sessionID).
		Str("user_id", userID).
		Str("context", contextName).
		Msg("New session created")

	return sc, nil
}

// SwitchContext changes the active cluster context for a single session.
//
// Only the identified session is affected - all other sessions retain their
// current context. The method obtains (or builds) a ClusterClient for the
// target context via KubeManager.GetClusterClient.
//
// Returns the updated Session and any error (e.g., invalid context name,
// client build failure). Returns a non-nil error if the session does not exist.
func (r *Registry) SwitchContext(sessionID, targetContext string) (*Session, error) {
	// Verify the session exists.
	r.mu.RLock()
	sc, ok := r.sessions[sessionID]
	r.mu.RUnlock()

	if !ok {
		return nil, &NotFoundError{SessionID: sessionID}
	}

	// Check if already on the target context (no-op optimization).
	// Use the per-session lock to safely read ActiveContext, which may be
	// concurrently modified by another SwitchContext call on this session.
	sc.mu.RLock()
	currentCtx := sc.ActiveContext
	sc.mu.RUnlock()

	if currentCtx == targetContext {
		r.logger.Debug().
			Str("session_id", sessionID).
			Str("context", targetContext).
			Msg("Session already on target context - no-op")
		// Touch the session.
		sc.LastAccessedAt.Store(time.Now().UnixNano())
		return sc, nil
	}

	// Obtain the ClusterClient for the target context. This may involve
	// building new clients if the context is not already cached.
	cc, err := r.kubeManager.GetClusterClient(targetContext)
	if err != nil {
		r.logger.Error().
			Err(err).
			Str("session_id", sessionID).
			Str("target_context", targetContext).
			Msg("Failed to obtain cluster client for context switch")
		return nil, fmt.Errorf("switching session %s to context %q: %w", sessionID, targetContext, err)
	}

	// Atomically update the session's active context and client under the
	// per-session lock. The registry lock is NOT needed here because we are
	// mutating fields within an existing session, not the session map itself.
	sc.mu.Lock()
	sc.ActiveContext = targetContext
	sc.ClusterClient = cc
	sc.mu.Unlock()
	sc.LastAccessedAt.Store(time.Now().UnixNano())

	r.logger.Info().
		Str("session_id", sessionID).
		Str("from_context", currentCtx).
		Str("to_context", targetContext).
		Msg("Session context switched")

	return sc, nil
}

// GetSession looks up the Session for the given session ID if it exists.
//
// This is the zero-allocation hot path: a single map lookup under RLock.
// Returns (nil, false) if the session does not exist.
func (r *Registry) GetSession(sessionID string) (*Session, bool) {
	r.mu.RLock()
	sc, ok := r.sessions[sessionID]
	r.mu.RUnlock()

	if ok {
		// Touch the session to refresh its TTL. Using atomic store avoids
		// acquiring a write lock on every request.
		sc.LastAccessedAt.Store(time.Now().UnixNano())
	}

	return sc, ok
}

// RemoveSession explicitly removes a session from the registry. This is
// typically called on user logout to free resources immediately rather than
// waiting for TTL expiration.
func (r *Registry) RemoveSession(sessionID string) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if _, ok := r.sessions[sessionID]; ok {
		delete(r.sessions, sessionID)
		r.logger.Info().
			Str("session_id", sessionID).
			Msg("Session removed")
	}
}

// ActiveSessionCount returns the number of live sessions.
func (r *Registry) ActiveSessionCount() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.sessions)
}

// DefaultContext returns the context new sessions start in.
func (r *Registry) DefaultContext() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.defaultContext
}

// Cleanup - TTL-based eviction of idle sessions.

// CleanupStaleSessions evicts all sessions whose LastAccessedAt is older than
// maxAge. This is called periodically by [StartCleanupLoop] but may also be
// invoked manually (e.g., in tests).
//
// Logging is performed after the lock is released to avoid holding the write
// lock during potentially slow I/O operations (logging to files, network, etc.).
func (r *Registry) CleanupStaleSessions(maxAge time.Duration) {
	// Collect stale session IDs under lock, then log after releasing it.
	type staleEntry struct {
		id     string
		userID string
		idle   time.Duration
	}

	now := time.Now()
	var stale []staleEntry

	r.mu.Lock()
	for id, sc := range r.sessions {
		lastAccess := time.Unix(0, sc.LastAccessedAt.Load())
		if now.Sub(lastAccess) > maxAge {
			stale = append(stale, staleEntry{id: id, userID: sc.UserID, idle: now.Sub(lastAccess)})
			delete(r.sessions, id)
		}
	}
	remaining := len(r.sessions)
	r.mu.Unlock()

	// Log outside the lock.
	for _, s := range stale {
		r.logger.Debug().
			Str("session_id", s.id).
			Str("user_id", s.userID).
			Dur("idle", s.idle).
			Msg("Evicting stale session")
	}

	if len(stale) > 0 {
		r.logger.Info().
			Int("evicted", len(stale)).
			Int("remaining", remaining).
			Msg("Stale session cleanup completed")
	}
}

// StartCleanupLoop launches a background goroutine that periodically calls
// [CleanupStaleSessions]. The goroutine exits when the done channel is closed,
// making it safe to tie to the server's lifecycle (stopCh).
//
//	unless you have a specific reason to change it.
func (r *Registry) StartCleanupLoop(interval time.Duration, done <-chan struct{}) {
	util.SafeGoNamed("session-cleanup-loop", func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		r.logger.Info().
			Dur("interval", interval).
			Dur("ttl", r.sessionTTL).
			Msg("Session cleanup loop started")

		for {
			select {
			case <-done:
				r.logger.Info().Msg("Session cleanup loop stopped (server shutting down)")
				return
			case <-ticker.C:
				r.CleanupStaleSessions(r.sessionTTL)
			}
		}
	})
}

// Internal helpers.

// evictOldestLocked removes the session with the oldest LastAccessedAt.
// MUST be called with r.mu held in write mode.
func (r *Registry) evictOldestLocked() {
	r.evictOldestWhereLocked(func(*Session) bool { return true })
}

// evictOldestOfLocked evicts userID's least recently accessed session.
// r.mu must be held.
func (r *Registry) evictOldestOfLocked(userID string) {
	r.evictOldestWhereLocked(func(sc *Session) bool { return sc.UserID == userID })
}

// countLocked is how many sessions userID has. r.mu must be held.
func (r *Registry) countLocked(userID string) int {
	n := 0
	for _, sc := range r.sessions {
		if sc.UserID == userID {
			n++
		}
	}
	return n
}

// evictOldestWhereLocked evicts the least recently accessed session that
// match accepts, one that was used only once first: an API client that
// sends no session ID gets a new one per request, and those must not push
// out a tab's, whose page would move to the default cluster.
func (r *Registry) evictOldestWhereLocked(match func(*Session) bool) {
	if len(r.sessions) == 0 {
		return
	}

	// Find the session with the oldest LastAccessedAt. For typical sizes
	// (≤1000 sessions) a linear scan is faster than maintaining a heap.
	var oldestID string
	var oldestTime time.Time
	oldestOnce := false
	first := true

	for id, sc := range r.sessions {
		if !match(sc) {
			continue
		}
		at := sc.LastAccessedAt.Load()
		once := at == sc.CreatedAt.UnixNano()
		lastAccess := time.Unix(0, at)
		if first || (once && !oldestOnce) || (once == oldestOnce && lastAccess.Before(oldestTime)) {
			oldestID = id
			oldestTime = lastAccess
			oldestOnce = once
			first = false
		}
	}

	if oldestID != "" {
		r.logger.Warn().
			Str("session_id", oldestID).
			Time("last_accessed", oldestTime).
			Int("max_sessions", r.maxSessions).
			Msg("Evicting oldest session to enforce capacity limit")
		delete(r.sessions, oldestID)
	}
}

// Info holds a read-only snapshot of session state, returned by
// [SessionsByLastAccess]. Callers receive value copies rather than pointers
// to live sessions, preventing accidental mutation of session state outside
// the registry's locks.
type Info struct {
	SessionID      string
	UserID         string
	ActiveContext  string
	CreatedAt      time.Time
	LastAccessedAt time.Time
}

// SessionsByLastAccess returns snapshots of all sessions sorted by
// LastAccessedAt (oldest first). Useful for debugging and admin endpoints.
//
// The returned [Info] values are copies - mutating them has no effect
// on the live sessions in the registry.
func (r *Registry) SessionsByLastAccess() []Info {
	r.mu.RLock()
	defer r.mu.RUnlock()

	result := make([]Info, 0, len(r.sessions))
	for _, sc := range r.sessions {
		sc.mu.RLock()
		info := Info{
			SessionID:      sc.SessionID,
			UserID:         sc.UserID,
			ActiveContext:  sc.ActiveContext,
			CreatedAt:      sc.CreatedAt,
			LastAccessedAt: time.Unix(0, sc.LastAccessedAt.Load()),
		}
		sc.mu.RUnlock()
		result = append(result, info)
	}

	sort.Slice(result, func(i, j int) bool {
		return result[i].LastAccessedAt.Before(result[j].LastAccessedAt)
	})

	return result
}

// Error types.

// NotFoundError is returned when an operation references a session ID
// that does not exist in the registry. It supports the [errors.Is] protocol
// via the Is method, allowing callers to match any NotFoundError
// regardless of the specific session ID:
//
//	if errors.Is(err, &NotFoundError{}) { ... }
type NotFoundError struct {
	SessionID string
}

func (e *NotFoundError) Error() string {
	return "session not found: " + e.SessionID
}

// Is supports [errors.Is] matching. It returns true when target is a
// *NotFoundError, regardless of the SessionID value. This lets
// callers check for the error type without knowing the specific session:
//
//	errors.Is(err, &NotFoundError{}) // matches any session ID
func (e *NotFoundError) Is(target error) bool {
	_, ok := target.(*NotFoundError)
	return ok
}

// Context returns the session's selected cluster context.
func (s *Session) Context() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ActiveContext
}
