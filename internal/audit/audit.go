// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package audit

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/k8s"
	"github.com/kubeglass/kubeglass/internal/middleware"
)

// maxBodyHashSize is the maximum number of bytes read from a request body
// when computing the SHA-256 hash for audit purposes. Bodies larger than
// this are truncated (only the first 1 MiB is hashed). This prevents
// excessive memory allocation on very large payloads (e.g., large YAML
// apply requests).
const maxBodyHashSize = 1 << 20 // 1 MiB

// Action - typed action verbs for all auditable K8s operations.

// Action is a typed string for mutating K8s operations.
// Typed constants give compile-time safety and grep-ability.
type Action string

// Actions recorded in the audit log.
const (
	ActionCreate           Action = "create"
	ActionUpdate           Action = "update"
	ActionDelete           Action = "delete"
	ActionPatch            Action = "patch"
	ActionScale            Action = "scale"    // replica count change
	ActionRestart          Action = "restart"  // rollout restart via annotation patch
	ActionRollback         Action = "rollback" // revert to previous revision
	ActionCordon           Action = "cordon"
	ActionUncordon         Action = "uncordon"
	ActionDrain            Action = "drain"
	ActionPortForward      Action = "port_forward"
	ActionExec             Action = "exec"
	ActionApplyYAML        Action = "apply_yaml"
	ActionCrossClusterDiff Action = "cross_cluster_diff" // read-only but audited (may reveal config drift)
	ActionUpload           Action = "upload"             // a file written into a container
)

// ActionResult - outcome classification for audit events.

// ActionResult is a typed string representing the outcome of an audited
// operation.
type ActionResult string

const (
	// ResultSuccess indicates the operation completed without error.
	ResultSuccess ActionResult = "success"

	// ResultFailure indicates the operation failed due to an error
	// (API error, timeout, etc.).
	ResultFailure ActionResult = "failure"

	// ResultDenied indicates the operation was rejected by RBAC or another
	// authorization mechanism before reaching the Kubernetes API.
	ResultDenied ActionResult = "denied"

	// ResultAccepted records the start of a change that goes on in the
	// background, such as a Helm install; another event says how it ended.
	ResultAccepted ActionResult = "accepted"

	// ResultUnknown records a background change whose end KubeGlass didn't
	// see, as when it shut down while the change ran.
	ResultUnknown ActionResult = "unknown"
)

// Event - the canonical audit event schema.

// Event captures a single auditable operation. The audit middleware fills
// one in for each change a request makes and logs it; [Auditor.Log] logs one
// directly. Zero-value fields are omitted from the JSON output to keep log
// lines concise.
type Event struct {
	// RequestID is the unique identifier for the originating HTTP request.
	// This allows correlation with the access log entry produced by the
	// RequestID middleware.
	RequestID string

	// UserID is the authenticated identity of the user who initiated the
	// operation (e.g., an email address or service-account name).
	UserID string

	// UserGroups are the OIDC / RBAC groups the authenticated user belongs to.
	UserGroups []string

	// ActAsUser and ActAsGroups are the identity the user acted as (Act As,
	// like kubectl --as), which the cluster authorized the change for; empty
	// when the change was the user's own. Events recorded before them have
	// neither.
	ActAsUser   string   `json:",omitempty"`
	ActAsGroups []string `json:",omitempty"`

	// Action is the mutating verb being performed (see Action constants).
	Action Action

	// Resource is the Kubernetes resource type in lowercase plural form
	// (e.g., "pods", "deployments", "configmaps").
	Resource string

	// APIGroup is the Kubernetes API group of the resource (e.g., "apps",
	// "" for core). Empty string means the core API group.
	APIGroup string

	// Name is the metadata.name of the target resource.
	Name string

	// Namespace is the metadata.namespace of the target resource. Empty for
	// cluster-scoped resources.
	Namespace string

	// Context is the kubeconfig context name (cluster) where the operation
	// is being executed; empty for a change to KubeGlass itself, such as
	// its settings (see ownRoutes).
	Context string

	// Result is the outcome classification (success, failure, denied).
	Result ActionResult

	// ErrorMessage contains the error string when Result is not success.
	// It is omitted from the log entry when empty.
	ErrorMessage string

	// Details holds arbitrary key-value pairs for operation-specific context
	// (e.g., {"replicas": "5"}, {"image": "nginx:1.25"}). Nil maps are
	// omitted from the log entry.
	Details map[string]string

	// Duration is the wall-clock time the operation took to complete.
	Duration time.Duration
}

// Auditor - zerolog-based audit event writer.

// Auditor writes structured audit events to the application's log output.
// It uses a child zerolog logger tagged with component=audit and audit=true
// so that downstream log pipelines can easily filter audit entries.
//
// When a Ring buffer is attached (via [WithRing]), events are also retained
// in memory for display in the KubeGlass dashboard.
//
// Thread safety: Auditor is safe for concurrent use. The underlying zerolog
// logger handles its own synchronization, and Ring uses its own RWMutex.
type Auditor struct {
	// logger is the zerolog child logger dedicated to audit output.
	logger zerolog.Logger

	// ring is an optional in-memory ring buffer for recent event retention.
	// When nil, events are only written to the log.
	ring *Ring

	// listeners are told of each event as it is logged (OnLog).
	mu        sync.RWMutex
	listeners []func(StoredEvent)
}

// NewAuditor initializes an Auditor backed by the given zerolog logger.
// The returned logger is tagged with {"component": "audit", "audit": "true"}
// so that log processing pipelines can isolate audit events with a simple
// field filter.
func NewAuditor(logger zerolog.Logger) *Auditor {
	return &Auditor{
		logger: logger.With().
			Str("component", "audit").
			Str("audit", "true").
			Logger(),
	}
}

// WithRing attaches an in-memory ring buffer to the auditor so that recent
// events can be queried via the dashboard API. Returns the receiver for
// chaining.
func (a *Auditor) WithRing(r *Ring) *Auditor {
	a.ring = r
	return a
}

// Events returns the attached ring buffer (may be nil).
func (a *Auditor) Events() *Ring {
	return a.ring
}

// OnLog has fn called with each event logged from now on, as the ring
// keeps it, in the goroutine that logs it: KubeGlass's own changes come to
// the change log this way. fn must not block.
func (a *Auditor) OnLog(fn func(StoredEvent)) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.listeners = append(a.listeners, fn)
}

// Log writes a structured audit event at Info level. Each field of the event
// is emitted as a top-level JSON key for easy indexing by log aggregators.
func (a *Auditor) Log(e Event) {
	// Retain in the in-memory ring buffer (if attached).
	stored := StoredEvent{Timestamp: time.Now(), Event: e}
	if a.ring != nil {
		stored = a.ring.Push(e)
	}
	a.mu.RLock()
	listeners := a.listeners
	a.mu.RUnlock()
	for _, fn := range listeners {
		fn(stored)
	}

	evt := a.logger.Info().
		Str("action", string(e.Action)).
		Str("result", string(e.Result))

	// Conditional fields - only emitted when non-zero.
	if e.RequestID != "" {
		evt = evt.Str("request_id", e.RequestID)
	}
	if e.UserID != "" {
		evt = evt.Str("user_id", e.UserID)
	}
	if len(e.UserGroups) > 0 {
		evt = evt.Strs("user_groups", e.UserGroups)
	}
	if e.ActAsUser != "" {
		evt = evt.Str("act_as_user", e.ActAsUser)
	}
	if len(e.ActAsGroups) > 0 {
		evt = evt.Strs("act_as_groups", e.ActAsGroups)
	}
	if e.Resource != "" {
		evt = evt.Str("resource", e.Resource)
	}
	if e.APIGroup != "" {
		evt = evt.Str("api_group", e.APIGroup)
	}
	if e.Name != "" {
		evt = evt.Str("name", e.Name)
	}
	if e.Namespace != "" {
		evt = evt.Str("namespace", e.Namespace)
	}
	if e.Context != "" {
		evt = evt.Str("context", e.Context)
	}
	if e.ErrorMessage != "" {
		evt = evt.Str("error_message", e.ErrorMessage)
	}
	if len(e.Details) > 0 {
		evt = evt.Interface("details", e.Details)
	}
	if e.Duration > 0 {
		evt = evt.Dur("duration", e.Duration)
	}

	evt.Msg("audit")
}

// logFromRequest is [Auditor.Log] with the request ID, user ID and user
// groups taken from the [http.Request] context (as the middleware stack
// fills it in), and, when actAs is set, the Act As identity (ActingAs).
// Values already set on the event take precedence over the context's.
func (a *Auditor) logFromRequest(r *http.Request, e Event, actAs bool) {
	ctx := r.Context()

	// Warn if the critical Action field is empty - this usually indicates
	// a programming error at the call site.
	if e.Action == "" {
		a.logger.Warn().
			Str("request_uri", middleware.RedactURI(r.RequestURI)).
			Str("content_type", r.Header.Get("Content-Type")).
			Msg("audit: an event with no Action")
	}

	// Fill from context only when the caller has not provided explicit values.
	if e.RequestID == "" {
		e.RequestID = middleware.GetRequestID(ctx)
	}
	if e.UserID == "" {
		e.UserID = middleware.GetUserID(ctx)
	}
	if len(e.UserGroups) == 0 {
		e.UserGroups = middleware.GetUserGroups(ctx)
	}
	if e.ActAsUser == "" && actAs {
		e.ActAsUser, e.ActAsGroups = ActingAs(ctx)
	}

	a.Log(e)
}

// ActingAs is the identity the user chose with Act As when the request's
// clients act as it (k8s.Clients.ActAs), which they do on the session's
// cluster only; on another cluster the request names they act as the
// user, also when Act As names the user with other groups, and it is ""
// and nil. Without clients nobody is acted as.
func ActingAs(ctx context.Context) (string, []string) {
	asUser, asGroups := middleware.ActAs(ctx)
	if c := k8s.ClientsFrom(ctx); asUser == "" || c == nil || !c.ActAs {
		return "", nil
	}
	return asUser, asGroups
}

// Middleware - optional automatic auditing for mutating HTTP methods.

// mutatingMethods is the set of HTTP methods that represent mutating
// operations and should be automatically audited by Middleware.
var mutatingMethods = map[string]bool{
	http.MethodPost:   true,
	http.MethodPut:    true,
	http.MethodPatch:  true,
	http.MethodDelete: true,
}

// httpMethodToAction maps HTTP methods to semantic Action constants.
// It acts as a Kubernetes-aware translation layer so that audit events
// reflect the intent of the operation (create, read, update, delete) rather
// than the raw HTTP verb.
var httpMethodToAction = map[string]Action{
	http.MethodPost:   ActionCreate,
	http.MethodPut:    ActionUpdate,
	http.MethodPatch:  ActionPatch,
	http.MethodDelete: ActionDelete,
	http.MethodGet:    Action("read"),
}

// mapHTTPMethodToAction returns the semantic Action for the given HTTP method.
// If the method is not in the mapping, it returns the lowercased method as an
// Action (e.g. "head", "options").
func mapHTTPMethodToAction(method string) Action {
	if a, ok := httpMethodToAction[method]; ok {
		return a
	}
	return Action(strings.ToLower(method))
}

// computeBodyHash reads the request body (up to maxBodyHashSize bytes),
// computes a SHA-256 hash, and restores the body so downstream handlers can
// still read it. The request body is NOT logged - only its hash - for tamper
// detection in compliance scenarios. If the body cannot be read (e.g. nil or
// empty), an empty string is returned.
func computeBodyHash(r *http.Request) string {
	if r.Body == nil {
		return ""
	}
	// Read up to maxBodyHashSize bytes, then restore the body.
	limited := io.LimitReader(r.Body, maxBodyHashSize)
	data, err := io.ReadAll(limited)
	if err != nil {
		// The handler reads what arrived and then the same error, such as
		// the body limit's, rather than a body that seems to end there.
		r.Body = restoredBody{io.MultiReader(bytes.NewReader(data), failingReader{err}), r.Body}
		return ""
	}
	// Restore the body: concatenate the read bytes with any remaining
	// unread portion (for bodies larger than maxBodyHashSize).
	r.Body = restoredBody{io.MultiReader(bytes.NewReader(data), r.Body), r.Body}
	if len(data) == 0 {
		return ""
	}
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

// restoredBody is a request body put back after computeBodyHash read its
// start; closing it closes the original.
type restoredBody struct {
	io.Reader
	io.Closer
}

// failingReader returns err once what came before it has been read.
type failingReader struct{ err error }

func (f failingReader) Read([]byte) (int, error) { return 0, f.err }

// readOnlyPosts are POST endpoints that only read or compute; they use POST
// because their input does not fit in a URL. Logging them as changes would
// bury the real changes in the audit log.
var readOnlyPosts = map[string]bool{
	"/api/v1/authz/can-i":             true,
	"/api/v1/search":                  true,
	"/api/v1/metrics/query":           true,
	"/api/v1/diagnose":                true,
	"/api/v1/health-scan":             true,
	"/api/v1/cross-cluster/search":    true,
	"/api/v1/cross-cluster/compare":   true,
	"/api/v1/cross-cluster/diff":      true,
	"/api/v1/cross-cluster/drift":     true,
	"/api/v1/cross-cluster/rbac-diff": true,
	"/api/v1/manifests/fetch":         true,
	"/api/v1/extensions/validate":     true,
}

// isReadOnlyRequest reports whether a request with a mutating method cannot
// change anything: a read-only POST endpoint, or a Kubernetes dry run.
func isReadOnlyRequest(r *http.Request) bool {
	if r.Method == http.MethodPost && readOnlyPosts[r.URL.Path] {
		return true
	}
	dryRun := r.URL.Query().Get("dryRun")
	return dryRun == "All" || dryRun == "true"
}

// notesKey holds a request's *notes in its context, for Note.
type notesKey struct{}

// notes are the details a handler adds to its request's audit event, and
// what it says about the request that its route doesn't (DryRun, Target).
type notes struct {
	mu sync.Mutex
	m  map[string]string
	// dryRun is set by a handler whose request only checked a change.
	dryRun bool
	// namespace and name are the object a request whose path doesn't name
	// it is about, when target is set.
	target          bool
	namespace, name string
	// start is when Middleware received the request.
	start time.Time
	// event builds the request's event as it stands, and record logs one;
	// both are set by Middleware.
	event  func() Event
	record func(Event)
	// background is set by a handler whose change goes on after its answer.
	background *Background
}

// Background is the audit record of a change that goes on after its
// request's answer, such as a Helm install: an "accepted" event when it
// starts, so the change has a record under the user's name even if
// KubeGlass stops before it ends, and one more for how it ended. Its
// methods do nothing on nil.
type Background struct {
	n               *notes
	mu              sync.Mutex
	accepted, ended bool
}

// Accepted records that the change started.
func (b *Background) Accepted() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.accepted = true
	b.mu.Unlock()
	e := b.n.event()
	e.Result, e.Duration = ResultAccepted, 0
	e.Details["http_status"] = http.StatusText(http.StatusAccepted)
	e.Details["http_status_code"] = strconv.Itoa(http.StatusAccepted)
	b.n.record(e)
}

func (b *Background) started() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.accepted
}

// Ended records how the change ended, once: the status its request would
// have answered (200, or its error's) and the error's message. It returns
// when the event is written.
func (b *Background) Ended(status int, errMsg string) {
	b.end(resultOf(status), status, errMsg)
}

// Unknown records, once, that the change's end wasn't seen, and why.
func (b *Background) Unknown(why string) {
	b.end(ResultUnknown, 0, why)
}

func (b *Background) end(result ActionResult, status int, errMsg string) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ended {
		return
	}
	b.ended = true
	e := b.n.event()
	e.Result, e.ErrorMessage, e.Duration = result, errMsg, time.Since(b.n.start)
	if result != ResultSuccess && result != ResultUnknown && errMsg == "" {
		e.ErrorMessage = http.StatusText(status)
	}
	if status != 0 {
		e.Details["http_status"] = http.StatusText(status)
		e.Details["http_status_code"] = strconv.Itoa(status)
	} else {
		delete(e.Details, "http_status")
		delete(e.Details, "http_status_code")
	}
	b.n.record(e)
}

func notesOf(ctx context.Context) *notes {
	n, _ := ctx.Value(notesKey{}).(*notes)
	return n
}

// DryRun marks the request whose context ctx is as one that changed
// nothing, a dry run its body asked for (Helm's), so Middleware doesn't
// log it, as it doesn't log a dry run the query asks for. Outside
// Middleware it does nothing.
func DryRun(ctx context.Context) {
	if n := notesOf(ctx); n != nil {
		n.mu.Lock()
		n.dryRun = true
		n.mu.Unlock()
	}
}

// Target names the object the request whose context ctx is changes, for a
// route whose path doesn't (a Helm install names the release in its body).
// Outside Middleware it does nothing.
func Target(ctx context.Context, namespace, name string) {
	if n := notesOf(ctx); n != nil {
		n.mu.Lock()
		n.target, n.namespace, n.name = true, namespace, name
		n.mu.Unlock()
	}
}

// Later tells Middleware that the change of the request whose context ctx
// is goes on after its answer, as a Helm install does: Middleware records
// no event for the request itself once the change was Accepted, and the
// returned Background records its start and its end. Outside Middleware
// it returns nil, whose methods do nothing.
func Later(ctx context.Context) *Background {
	n := notesOf(ctx)
	if n == nil {
		return nil
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.background == nil {
		n.background = &Background{n: n}
	}
	return n.background
}

// resultOf classifies an HTTP status as an outcome.
func resultOf(code int) ActionResult {
	switch {
	case code == http.StatusForbidden:
		return ResultDenied
	case code >= 400:
		return ResultFailure
	}
	return ResultSuccess
}

// Note adds key and value to the Details of the audit event Middleware
// records for the request whose context ctx is, for what its path doesn't
// say, such as the file an upload wrote and its size. Outside Middleware it
// does nothing.
func Note(ctx context.Context, key, value string) {
	n := notesOf(ctx)
	if n == nil {
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.m == nil {
		n.m = map[string]string{}
	}
	n.m[key] = value
}

// Middleware records every mutating API request (POST, PUT, PATCH,
// DELETE) and its outcome with auditor: who, what changed (see describe),
// on which cluster (none for KubeGlass's own, ownRoutes), and the HTTP
// status. The path and a hash of the body
// are kept in Details, with what the handler added with Note; the body
// itself is not.
func Middleware(auditor *Auditor) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Skip requests that cannot change anything.
			if !mutatingMethods[r.Method] || isReadOnlyRequest(r) {
				next.ServeHTTP(w, r)
				return
			}

			start := time.Now()

			e := describe(r.Method, r.URL.Path, r.URL.Query())
			// For mutating operations, compute a SHA-256 hash of the request
			// body for compliance/tamper detection. The body content itself
			// is NOT logged - only its cryptographic hash. An upload's body is
			// the file, which its handler streams into the container and
			// hashes on the way (Note "sha256"); reading its first MiB here
			// would hold it in memory before anything checked the request.
			var bodyHash string
			if r.Method != http.MethodGet && e.Action != ActionUpload {
				bodyHash = computeBodyHash(r)
			}

			// The session's cluster, for a change to one; a change to
			// KubeGlass itself is on none, whichever the session is on, or
			// on the cluster whose settings it changes. Act As is how the
			// session's cluster authorizes a change to its objects, so
			// KubeGlass's own changes, a cluster's settings among them,
			// record none.
			cluster, own := clusterOfRoute(r.Method, r.URL.EscapedPath())
			if own {
				e.Context = cluster
			} else if c := k8s.ClientsFrom(r.Context()); c != nil {
				e.Context = c.Context
			}
			e.Details = map[string]string{}

			// Wrap the ResponseWriter so we can capture the status code.
			sw := &middleware.StatusWriter{ResponseWriter: w, Code: http.StatusOK}
			added := &notes{start: start}
			// The event as the handler's notes make it, for the request or
			// for a change that goes on in the background (Later).
			added.event = func() Event {
				ev := e
				ev.Details = map[string]string{}
				added.mu.Lock()
				if added.target {
					ev.Namespace, ev.Name = added.namespace, added.name
				}
				for k, v := range added.m {
					ev.Details[k] = v
				}
				added.mu.Unlock()
				// The middleware's own keys win over a handler's notes.
				ev.Details["path"], ev.Details["http_method"] = r.URL.Path, r.Method
				if bodyHash != "" {
					ev.Details["request_body_sha256"] = bodyHash
				}
				return ev
			}
			added.record = func(ev Event) { auditor.logFromRequest(r, ev, !own) }
			next.ServeHTTP(sw, r.WithContext(context.WithValue(r.Context(), notesKey{}, added)))

			added.mu.Lock()
			dryRun, background := added.dryRun, added.background
			added.mu.Unlock()
			// A dry run changed nothing; a change in the background has its
			// own events, from its start (see Background).
			if dryRun || background.started() {
				return
			}
			e = added.event()
			e.Result, e.Duration = resultOf(sw.Code), time.Since(start)
			if e.Result != ResultSuccess {
				e.ErrorMessage = http.StatusText(sw.Code)
			}
			e.Details["http_status"] = http.StatusText(sw.Code)
			e.Details["http_status_code"] = strconv.Itoa(sw.Code)
			auditor.logFromRequest(r, e, !own)
		})
	}
}
