// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kubeglass/kubeglass/internal/middleware"
)

// session is one person's sign-in. It is sealed before it is stored, so the
// tokens in it never reach the disk in the clear.
type session struct {
	Mode     string    `json:"mode"`
	User     string    `json:"user"`
	Groups   []string  `json:"groups,omitempty"`
	CSRF     string    `json:"csrf"`
	Created  time.Time `json:"created"`
	LastSeen time.Time `json:"lastSeen"`
	// Expires is when the session ends however active it is.
	Expires time.Time `json:"expires"`

	// oidc: the ID token's sub and the sign-in's nonce, to check ID tokens
	// from refreshes against, the latest ID token (the hint for
	// RP-initiated logout) and the refresh token. The access token isn't
	// kept: KubeGlass doesn't call anything with it.
	Subject      string    `json:"sub,omitempty"`
	Nonce        string    `json:"nonce,omitempty"`
	IDToken      string    `json:"idToken,omitempty"`
	RefreshToken string    `json:"refreshToken,omitempty"`
	TokenIssued  time.Time `json:"tokenIssued,omitzero"`
	TokenExpiry  time.Time `json:"tokenExpiry,omitzero"`

	// token: the pasted token and the cluster it was checked against.
	Token   string `json:"token,omitempty"`
	Cluster string `json:"cluster,omitempty"`
}

// entry is a session in memory. mu serializes requests of one session, so
// only one of them refreshes its tokens.
type entry struct {
	mu  sync.Mutex
	key [32]byte
	s   session
	// saved is when the session was last written to the store.
	saved time.Time
	// retryRefresh is when to try again after a refresh failed for a
	// reason that may pass (the provider didn't answer).
	retryRefresh time.Time
	// gone is set when the session ends (sessionStore.delete, sweep): a
	// request or a Touch that held the entry meanwhile neither uses nor
	// saves it, so a signed-out session isn't written back to the store.
	gone bool
	// freshening is set while shell input refreshes the tokens (Touch).
	freshening atomic.Bool
}

func (e *entry) identity() middleware.SessionIdentity {
	return middleware.SessionIdentity{
		User:    e.s.User,
		Groups:  slices.Clone(e.s.Groups),
		Token:   e.s.Token,
		Cluster: e.s.Cluster,
		Session: sessionName(e.key),
	}
}

// sessionName names a session by its key, the SHA-256 of its ID, for
// SessionIdentity.Session: it can't be turned back into the ID.
func sessionName(key [32]byte) string { return hex.EncodeToString(key[:]) }

// maxSessions bounds the sessions kept in memory; the least recently used
// one makes room for a new one (it stays in the store).
const maxSessions = 10_000

// sessionStore keeps sessions in memory in front of the Persister. Sessions
// are found by the SHA-256 of their ID, so neither memory dumps of the map
// keys nor the database hold an ID that would work as a cookie.
type sessionStore struct {
	mu      sync.Mutex
	entries map[[32]byte]*entry
	persist Persister
	aead    cipher.AEAD
	// ended is told of every session that ends, by its name
	// (sessionName), and whether the person signed out.
	ended atomic.Pointer[func(name string, signedOut bool)]
}

func newSessionStore(p Persister, key []byte) (*sessionStore, error) {
	ss := &sessionStore{entries: map[[32]byte]*entry{}, persist: p}
	if p == nil {
		return ss, nil
	}
	if len(key) != 32 {
		return nil, fmt.Errorf("login: the session key must be 32 bytes, got %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("login: session key: %w", err)
	}
	ss.aead, err = cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("login: session key: %w", err)
	}
	return ss, nil
}

// create stores s and returns the new session's ID for the cookie.
func (ss *sessionStore) create(s session) (string, error) {
	id := randomString(32)
	e := &entry{key: sessionKey(id), s: s}
	if err := ss.save(e); err != nil {
		return "", err
	}
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if len(ss.entries) >= maxSessions {
		ss.evictLocked()
	}
	ss.entries[e.key] = e
	return id, nil
}

// get returns the session with ID id, loading it from the store when it
// isn't in memory, or nil when there is none.
func (ss *sessionStore) get(id string) (*entry, error) {
	key := sessionKey(id)
	ss.mu.Lock()
	e := ss.entries[key]
	ss.mu.Unlock()
	if e != nil || ss.persist == nil {
		return e, nil
	}

	sealed, err := ss.persist.LoginSession(key[:])
	if err != nil || sealed == nil {
		return nil, err
	}
	s, err := ss.open(key, sealed)
	if err != nil {
		// A session sealed with another key (it was rotated) or damaged.
		_ = ss.persist.DeleteLoginSession(key[:])
		return nil, err
	}
	loaded := &entry{key: key, s: s, saved: s.LastSeen}
	ss.mu.Lock()
	defer ss.mu.Unlock()
	if e := ss.entries[key]; e != nil {
		return e, nil // another request loaded it meanwhile
	}
	if len(ss.entries) >= maxSessions {
		ss.evictLocked()
	}
	ss.entries[key] = loaded
	return loaded, nil
}

// inMemory returns the session with key when it is in memory, else nil.
func (ss *sessionStore) inMemory(key [32]byte) *entry {
	ss.mu.Lock()
	defer ss.mu.Unlock()
	return ss.entries[key]
}

// save writes e to the store, unless it has ended. The caller holds e.mu
// or owns e.
func (ss *sessionStore) save(e *entry) error {
	if ss.persist == nil || e.gone {
		return nil
	}
	sealed, err := ss.seal(e.key, e.s)
	if err != nil {
		return err
	}
	if err := ss.persist.PutLoginSession(e.key[:], sealed, e.s.Expires); err != nil {
		return err
	}
	e.saved = e.s.LastSeen
	return nil
}

// delete ends the session with ID id; signedOut says the person signed
// out, rather than the session running out or being replaced. The ended
// hook hears of a session that was there, once. The caller doesn't hold
// the session's lock.
func (ss *sessionStore) delete(id string, signedOut bool) {
	ss.deleteKey(sessionKey(id), signedOut)
}

// deleteKey is delete for the session with key.
func (ss *sessionStore) deleteKey(key [32]byte, signedOut bool) {
	ss.mu.Lock()
	e, had := ss.entries[key]
	delete(ss.entries, key)
	ss.mu.Unlock()
	if e != nil {
		// After a request or a Touch that holds it: neither saves it again.
		e.mu.Lock()
		e.gone = true
		e.mu.Unlock()
	}
	if ss.persist != nil {
		if !had {
			sealed, _ := ss.persist.LoginSession(key[:])
			had = sealed != nil
		}
		_ = ss.persist.DeleteLoginSession(key[:])
	}
	if had {
		ss.tellEnded(key, signedOut)
	}
}

// tellEnded tells the ended hook, when there is one, that the session
// with key ended.
func (ss *sessionStore) tellEnded(key [32]byte, signedOut bool) {
	if fn := ss.ended.Load(); fn != nil {
		(*fn)(sessionName(key), signedOut)
	}
}

// sweep deletes the sessions in memory for which over returns true, here
// and in the store, and returns how many it deleted. Sessions in use are
// skipped.
func (ss *sessionStore) sweep(over func(*entry) bool) int {
	ss.mu.Lock()
	var gone []*entry
	for key, e := range ss.entries {
		if !e.mu.TryLock() {
			continue
		}
		if over(e) {
			delete(ss.entries, key)
			e.gone = true
			gone = append(gone, e)
		}
		e.mu.Unlock()
	}
	ss.mu.Unlock()
	for _, e := range gone {
		if ss.persist != nil {
			_ = ss.persist.DeleteLoginSession(e.key[:])
		}
		ss.tellEnded(e.key, false)
	}
	return len(gone)
}

func (ss *sessionStore) evictLocked() {
	var oldest *entry
	for _, e := range ss.entries {
		// TryLock: an entry in use is not the least recently used one.
		if !e.mu.TryLock() {
			continue
		}
		if oldest == nil || e.s.LastSeen.Before(oldest.s.LastSeen) {
			oldest = e
		}
		e.mu.Unlock()
	}
	if oldest != nil {
		delete(ss.entries, oldest.key)
	}
}

// seal encrypts s with AES-256-GCM. The session's key is the additional
// data, so a sealed session copied under another key doesn't open.
func (ss *sessionStore) seal(key [32]byte, s session) ([]byte, error) {
	plain, err := json.Marshal(s) //nolint:gosec // G117: the tokens are encoded to be sealed just below
	if err != nil {
		return nil, fmt.Errorf("login: encode session: %w", err)
	}
	nonce := make([]byte, ss.aead.NonceSize())
	_, _ = rand.Read(nonce)
	return ss.aead.Seal(nonce, nonce, plain, key[:]), nil
}

func (ss *sessionStore) open(key [32]byte, sealed []byte) (session, error) {
	var s session
	n := ss.aead.NonceSize()
	if len(sealed) < n {
		return s, errors.New("login: sealed session is too short")
	}
	plain, err := ss.aead.Open(nil, sealed[:n], sealed[n:], key[:])
	if err != nil {
		return s, fmt.Errorf("login: open session: %w", err)
	}
	if err := json.Unmarshal(plain, &s); err != nil {
		return s, fmt.Errorf("login: decode session: %w", err)
	}
	return s, nil
}

func sessionKey(id string) [32]byte { return sha256.Sum256([]byte(id)) }

// randomString returns n random bytes, base64url-encoded.
func randomString(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b) // never fails (crypto/rand, Go 1.24+)
	return base64.RawURLEncoding.EncodeToString(b)
}

func equalSecret(got, want string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// pendingLogin is a sign-in between /auth/login and /auth/callback.
type pendingLogin struct {
	verifier string
	nonce    string
	next     string
	// browser is the SHA-256 of the login cookie set on the browser that
	// started the sign-in; the callback must come from that browser.
	browser [32]byte
	created time.Time
}

const (
	pendingLoginTTL = 10 * time.Minute
	maxPending      = 10_000
)

// pendingLogins are the sign-ins in progress, by state.
type pendingLogins struct {
	mu sync.Mutex
	m  map[string]*pendingLogin
}

func newPendingLogins() *pendingLogins { return &pendingLogins{m: map[string]*pendingLogin{}} }

// add remembers a sign-in. When maxPending are in progress the expired
// ones go, and then the oldest: sign-ins started and never finished (from
// many addresses; one address may start only a few a second) push out
// older ones rather than stop new ones.
func (p *pendingLogins) add(state string, pl *pendingLogin, now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.m) >= maxPending {
		for k, v := range p.m {
			if now.Sub(v.created) > pendingLoginTTL {
				delete(p.m, k)
			}
		}
	}
	if len(p.m) >= maxPending {
		oldest := ""
		for k, v := range p.m {
			if oldest == "" || v.created.Before(p.m[oldest].created) {
				oldest = k
			}
		}
		delete(p.m, oldest)
	}
	p.m[state] = pl
}

// take removes and returns the sign-in with this state: a state works once.
func (p *pendingLogins) take(state string) *pendingLogin {
	p.mu.Lock()
	defer p.mu.Unlock()
	pl := p.m[state]
	delete(p.m, state)
	return pl
}
