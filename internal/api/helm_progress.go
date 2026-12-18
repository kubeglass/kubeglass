// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

// What a running install, upgrade, rollback or uninstall is doing, read
// from Helm's log as it goes, and how it ended. These run in the
// background: the request answers 202 with the operation, and the UI
// follows it at GET /api/v1/helm/operations/{id} until it is done.

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/audit"
	"github.com/kubeglass/kubeglass/internal/middleware"
	"github.com/kubeglass/kubeglass/internal/util"
)

const (
	// maxHelmOperations is how many operations are remembered, running or
	// finished in the last helmOperationKeep.
	maxHelmOperations = 1024
	// maxUserHelmOperations is how many one user may run at once, so one
	// user can't take every slot.
	maxUserHelmOperations = 16
	// maxHelmOperationEvents is how many steps of one are kept, the latest.
	maxHelmOperationEvents = 200
	// helmOperationKeep is how long a finished operation can be asked about.
	helmOperationKeep = 10 * time.Minute
)

var helmOperationIDRegex = regexp.MustCompile(`^[A-Za-z0-9-]{8,64}$`)

// errTooManyHelmOperations refuses an operation while maxHelmOperations run.
var errTooManyHelmOperations = errors.New("too many Helm operations are running; try again when one has finished")

// errTooManyUserHelmOperations refuses a user's operation while
// maxUserHelmOperations of theirs run.
var errTooManyUserHelmOperations = fmt.Errorf("you have %d Helm operations running, the most one user may; try again when one has finished", maxUserHelmOperations)

// errHelmOperationExists refuses an ID already in use.
var errHelmOperationExists = errors.New("a Helm operation with this ID exists")

// HelmProgressEvent is one step of an operation.
type HelmProgressEvent struct {
	Time time.Time `json:"time"`
	// Step is one of: chart (getting the chart), create (creating Count
	// objects), update (checking Count objects for changes), delete (deleting
	// an object), wait (waiting for Count objects to be ready), waiting (an
	// object isn't ready yet), ready (all are), waitDelete (waiting for Count
	// objects to go).
	Step      string `json:"step"`
	Count     int    `json:"count,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Name      string `json:"name,omitempty"`
	Namespace string `json:"namespace,omitempty"`
	// Status is the object's kstatus, such as InProgress, while waiting.
	Status string `json:"status,omitempty"`
}

// HelmOperation is a Helm action, its steps so far, and once Done, how it
// ended: Result, or Error with the code and status its request would have
// answered.
type HelmOperation struct {
	ID        string    `json:"id"`
	Action    string    `json:"action"`
	Namespace string    `json:"namespace"`
	Name      string    `json:"name"`
	Started   time.Time `json:"started"`
	Done      bool      `json:"done"`
	// Result is what the operation answers: an install's or upgrade's
	// release (helmRunResult), a rollback's or uninstall's summary.
	Result any `json:"result,omitempty"`
	// Error is why it failed, in Helm's words; Code and Status are the
	// API's error code and HTTP status for it.
	Error  string              `json:"error,omitempty"`
	Code   string              `json:"code,omitempty"`
	Status int                 `json:"status,omitempty"`
	Events []HelmProgressEvent `json:"events"`

	user     string
	finished time.Time
	// err is the error Error is from, for the answer a request that
	// didn't ask for async gets.
	err error
	// ended is closed when the operation is done; stop cancels its context.
	ended chan struct{}
	stop  context.CancelFunc
	// audited records its start and its end in the audit log.
	audited *audit.Background
}

// helmOperationKey is an operation's place in the store: each user's IDs
// are their own, so one user's can't collide with or reveal another's.
type helmOperationKey struct{ user, id string }

// helmOperations is the operations running and those of the last few minutes.
type helmOperations struct {
	mu  sync.Mutex
	ops map[helmOperationKey]*HelmOperation
}

func newHelmOperations() *helmOperations {
	return &helmOperations{ops: map[helmOperationKey]*HelmOperation{}}
}

// helmOp is a handle on one operation; its methods do nothing on nil.
type helmOp struct {
	all *helmOperations
	op  *HelmOperation
}

// start records an operation for the request's user, named id, or with a
// new ID when id isn't a valid one. It refuses an ID the user has in use,
// a user's operation while maxUserHelmOperations of theirs run, and any
// while maxHelmOperations do.
func (o *helmOperations) start(r *http.Request, id, action, namespace, name string) (*helmOp, error) {
	if !helmOperationIDRegex.MatchString(id) {
		id = uuid.NewString()
	}
	user := middleware.GetUserID(r.Context())
	o.mu.Lock()
	defer o.mu.Unlock()
	key := helmOperationKey{user, id}
	if _, taken := o.ops[key]; taken {
		return nil, errHelmOperationExists
	}
	running := 0
	for k, op := range o.ops {
		if k.user == user && !op.Done {
			running++
		}
	}
	if running >= maxUserHelmOperations {
		return nil, errTooManyUserHelmOperations
	}
	if !o.prune(time.Now()) {
		return nil, errTooManyHelmOperations
	}
	op := &HelmOperation{
		ID: id, Action: action, Namespace: namespace, Name: name,
		Started: time.Now(), Events: []HelmProgressEvent{}, user: user,
		ended: make(chan struct{}),
	}
	o.ops[key] = op
	return &helmOp{all: o, op: op}, nil
}

// prune drops finished operations older than helmOperationKeep and, at
// maxHelmOperations, the oldest finished one. It reports whether there is
// room for another. Call with mu held.
func (o *helmOperations) prune(now time.Time) bool {
	for key, op := range o.ops {
		if op.Done && now.Sub(op.finished) > helmOperationKeep {
			delete(o.ops, key)
		}
	}
	for len(o.ops) >= maxHelmOperations {
		var oldest *HelmOperation
		for _, op := range o.ops {
			if op.Done && (oldest == nil || op.finished.Before(oldest.finished)) {
				oldest = op
			}
		}
		if oldest == nil {
			return false
		}
		delete(o.ops, helmOperationKey{oldest.user, oldest.ID})
	}
	return true
}

// get is a copy of operation id, if the request's user started it.
func (o *helmOperations) get(r *http.Request, id string) (HelmOperation, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op, ok := o.ops[helmOperationKey{middleware.GetUserID(r.Context()), id}]
	if !ok {
		return HelmOperation{}, false
	}
	return op.copy(), true
}

// copy is the operation as it is sent. Call with mu held.
func (op *HelmOperation) copy() HelmOperation {
	cp := *op
	cp.Events = slices.Clone(op.Events)
	return cp
}

// running is the operations not done yet.
func (o *helmOperations) running() []*HelmOperation {
	o.mu.Lock()
	defer o.mu.Unlock()
	var out []*HelmOperation
	for _, op := range o.ops {
		if !op.Done {
			out = append(out, op)
		}
	}
	return out
}

// wait waits until the operations running now have ended or until
// stopAt, then cancels those still running, so Helm marks their releases
// failed rather than leaving them pending, and gives them until ctx ends
// to say so. It returns the operations that hadn't ended by then.
// Rollbacks and uninstalls take no context and run on to their own
// timeout.
func (o *helmOperations) wait(ctx context.Context, stopAt time.Time) []HelmOperation {
	pending := o.running()
	stopCtx, cancel := context.WithDeadline(ctx, stopAt)
	defer cancel()
	for _, op := range pending {
		select {
		case <-op.ended:
		case <-stopCtx.Done():
		}
	}
	o.mu.Lock()
	for _, op := range pending {
		if op.stop != nil {
			op.stop()
		}
	}
	o.mu.Unlock()
	var left []HelmOperation
	for _, op := range pending {
		select {
		case <-op.ended:
		case <-ctx.Done():
		}
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, op := range pending {
		if !op.Done {
			left = append(left, op.copy())
		}
	}
	return left
}

// Wait is for shutdown: it waits for the Helm operations running now until
// stopAt, stops those still running then, and waits until ctx ends for
// Helm to say so. Each that hadn't ended is logged, with its release, for
// someone to check, and recorded in the audit log as an outcome nobody
// saw; it returns how many there were.
func (h *HelmHandler) Wait(ctx context.Context, stopAt time.Time) int {
	running := h.ops.running()
	if len(running) == 0 {
		return 0
	}
	h.logger.Info().Int("operations", len(running)).Time("stopAt", stopAt).Msg("Waiting for Helm operations to end")
	left := h.ops.wait(ctx, stopAt)
	for _, op := range left {
		h.logger.Warn().Str("operation", op.ID).Str("action", op.Action).Str("namespace", op.Namespace).Str("release", op.Name).
			Msg("A Helm operation was still running at shutdown; check the release's status, and roll it back if it is pending")
		op.audited.Unknown("KubeGlass stopped while the operation ran; check the release's status")
	}
	return len(left)
}

// add appends a step, unless it repeats the last one.
func (h *helmOp) add(ev HelmProgressEvent) {
	if h == nil {
		return
	}
	h.all.mu.Lock()
	defer h.all.mu.Unlock()
	events := h.op.Events
	if n := len(events); n > 0 {
		last := events[n-1]
		last.Time = ev.Time
		if last == ev {
			return
		}
	}
	events = append(events, ev)
	if len(events) > maxHelmOperationEvents {
		events = events[len(events)-maxHelmOperationEvents:]
	}
	h.op.Events = events
}

// step appends a step of the handler's own.
func (h *helmOp) step(step string) {
	h.add(HelmProgressEvent{Time: time.Now(), Step: step})
}

// end marks the operation done, with its result, or failed with err,
// classified as its request would have answered. It records how it ended
// in the audit log first, so the record is written once the operation is
// done (and shutdown, which waits for that, can exit).
func (h *helmOp) end(result any, err error, classify func(error) (code string, status int, msg string)) {
	if h == nil {
		return
	}
	var code, msg string
	status := http.StatusOK
	if err != nil {
		code, status, msg = classify(err)
		// The answer, the log and the audit record don't get a
		// repository's credentials from a URL Helm's error names.
		msg = withoutCredentials(msg)
	}
	h.all.mu.Lock()
	done, audited := h.op.Done, h.op.audited
	h.all.mu.Unlock()
	if done {
		return
	}
	audited.Ended(status, msg)
	h.all.mu.Lock()
	defer h.all.mu.Unlock()
	if h.op.Done {
		return
	}
	h.op.Done, h.op.finished = true, time.Now()
	if err != nil {
		h.op.Code, h.op.Status, h.op.Error, h.op.err = code, status, msg, err
	} else {
		h.op.Result = result
	}
	close(h.op.ended)
}

// finish marks the operation done, failed when err isn't nil.
func (h *helmOp) finish(err error) {
	h.end(nil, err, func(err error) (string, int, string) {
		return ErrCodeHelmError, http.StatusInternalServerError, err.Error()
	})
}

// state is the operation as it is now.
func (h *helmOp) state() HelmOperation {
	h.all.mu.Lock()
	defer h.all.mu.Unlock()
	return h.op.copy()
}

// helmRun is the work of an operation: it returns what the operation
// answers when it succeeds.
type helmRun func(ctx context.Context) (any, error)

// startInBackground starts run as operation op, on a context detached from
// the request, so a closed tab or a proxy that stops waiting doesn't stop
// Helm halfway and leave the release pending, which ends after d. The
// audit log records that it started, under the request's user, and how it
// ended; how it ended also goes into op, classified with classify.
func (h *HelmHandler) startInBackground(r *http.Request, op *helmOp, d time.Duration, run helmRun, classify func(error) (string, int, string)) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), d)
	audited := audit.Later(r.Context())
	h.ops.mu.Lock()
	op.op.stop, op.op.audited = cancel, audited
	h.ops.mu.Unlock()
	audited.Accepted()
	logger := h.logger.With().Str("operation", op.op.ID).Str("action", op.op.Action).
		Str("namespace", op.op.Namespace).Str("release", op.op.Name).Logger()
	util.SafeGoNamed("helm-"+op.op.Action, func() {
		defer cancel()
		ended := false
		defer func() {
			if !ended {
				// A panic: say so rather than leave the operation running forever.
				op.end(nil, errors.New("the operation stopped unexpectedly; check the release's status"), classify)
			}
		}()
		result, err := run(ctx)
		op.end(result, err, classify)
		ended = true
		if state := op.state(); err != nil {
			logOperationEnd(logger.Warn().Err(noCredentials(err)), state)
		} else {
			logOperationEnd(logger.Info(), state)
		}
	})
}

// prefersAsync reports whether the request asks for the answer at once
// (Prefer: respond-async, RFC 7240), as the web app does.
func prefersAsync(r *http.Request) bool {
	for _, v := range r.Header.Values("Prefer") {
		for pref := range strings.SplitSeq(v, ",") {
			name, _, _ := strings.Cut(pref, ";")
			if strings.EqualFold(strings.TrimSpace(name), "respond-async") {
				return true
			}
		}
	}
	return false
}

// answerOperation answers the request that started op. Asked to respond
// async, it answers 202 with the operation at once. Otherwise it waits for
// the operation until just before the route's deadline and answers with
// its outcome: done with status and the result, or the error with its
// status and code. An operation still running then answers 202, as one
// asked for async does, instead of being cut off with a 503 at the
// deadline. A 202 says where to follow the operation (Location).
func (h *HelmHandler) answerOperation(w http.ResponseWriter, r *http.Request, op *helmOp, status int) {
	if !prefersAsync(r) {
		ctx, cancel := answerBy(r)
		select {
		case <-op.op.ended:
		case <-ctx.Done():
		}
		cancel()
	}
	state := op.state()
	var ce *chartError
	switch {
	case !state.Done || prefersAsync(r):
		w.Header().Set("Location", "/api/v1/helm/operations/"+state.ID)
		writeJSON(w, http.StatusAccepted, Response{Data: state})
	case errors.As(state.err, &ce) && ce.loaded:
		// Helm's words were the detail, which production mode withholds.
		writeDetailedError(w, r, state.Status, state.Code, "failed to load chart", ce.err.Error())
	case state.Error != "":
		writeError(w, r, state.Status, state.Code, state.Error)
	default:
		writeJSON(w, status, Response{Data: state.Result})
	}
}

func logOperationEnd(ev *zerolog.Event, op HelmOperation) {
	ev.Dur("took", op.finished.Sub(op.Started)).Msg("Helm operation ended")
}

// handler is a log handler that turns Helm's log into steps and passes
// records on to next.
func (h *helmOp) handler(next slog.Handler) slog.Handler {
	if h == nil {
		return next
	}
	return &progressHandler{op: h, next: next}
}

type progressHandler struct {
	op    *helmOp
	next  slog.Handler
	attrs []slog.Attr
}

// Helm logs its steps at debug level, below what the server's log keeps.
func (p *progressHandler) Enabled(context.Context, slog.Level) bool { return true }

func (p *progressHandler) Handle(ctx context.Context, rec slog.Record) error {
	attrs := map[string]slog.Value{}
	for _, a := range p.attrs {
		attrs[a.Key] = a.Value
	}
	rec.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value
		return true
	})
	if ev, ok := progressEvent(rec.Message, attrs); ok {
		ev.Time = rec.Time
		p.op.add(ev)
	}
	if p.next.Enabled(ctx, rec.Level) {
		return p.next.Handle(ctx, rec)
	}
	return nil
}

func (p *progressHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &progressHandler{op: p.op, next: p.next.WithAttrs(attrs), attrs: append(slices.Clone(p.attrs), attrs...)}
}

func (p *progressHandler) WithGroup(name string) slog.Handler {
	return &progressHandler{op: p.op, next: p.next.WithGroup(name), attrs: p.attrs}
}

// progressEvent maps a message of Helm's (pkg/kube and pkg/kube/statuswait)
// to a step.
func progressEvent(msg string, attrs map[string]slog.Value) (HelmProgressEvent, bool) {
	str := func(k string) string {
		if v, ok := attrs[k]; ok {
			return v.Resolve().String()
		}
		return ""
	}
	num := func(k string) int {
		if v, ok := attrs[k]; ok && v.Kind() == slog.KindInt64 {
			return int(v.Int64())
		}
		return 0
	}
	object := func(step string) HelmProgressEvent {
		return HelmProgressEvent{Step: step, Kind: str("kind"), Name: str("name"), Namespace: str("namespace")}
	}
	switch msg {
	case "creating resource(s)":
		return HelmProgressEvent{Step: "create", Count: num("resources")}, true
	case "checking resources for changes":
		return HelmProgressEvent{Step: "update", Count: num("resources")}, true
	case "deleting resource":
		return object("delete"), true
	case "waiting for resources":
		return HelmProgressEvent{Step: "wait", Count: num("count")}, true
	case "waiting for resource":
		ev := object("waiting")
		ev.Status = str("actualStatus")
		return ev, true
	case "all resources achieved desired status":
		return HelmProgressEvent{Step: "ready"}, true
	case "waiting for resources to be deleted":
		return HelmProgressEvent{Step: "waitDelete", Count: num("count")}, true
	}
	return HelmProgressEvent{}, false
}

// handleGetOperation returns an operation's steps so far.
//
// GET /api/v1/helm/operations/{id}
func (h *HelmHandler) handleGetOperation(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	op, ok := h.ops.get(r, id)
	if !helmOperationIDRegex.MatchString(id) || !ok {
		writeError(w, r, http.StatusNotFound, ErrCodeNotFound, "no such Helm operation")
		return
	}
	writeJSON(w, http.StatusOK, Response{Data: op})
}
