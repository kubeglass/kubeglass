// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/store"
	"github.com/kubeglass/kubeglass/internal/util"
)

// Default scheduler constants.
const (
	// schedulerTickInterval is the resolution of the cron evaluator.
	schedulerTickInterval = 1 * time.Minute

	// defaultWorkerCount is the number of concurrent scan workers.
	defaultWorkerCount = 3
)

// Scheduler evaluates drift policy cron schedules and dispatches scan jobs
// to a bounded worker pool.
type Scheduler struct {
	store  *store.Store
	engine *Engine
	logger zerolog.Logger

	cancel    context.CancelFunc
	wg        sync.WaitGroup
	jobCh     chan ScanJob
	lastFired map[string]time.Time // policy ID -> last fire time (minute granularity)
	// neverRuns is the schedule of each policy logged as one it can't run.
	neverRuns map[string]string
	mu        sync.Mutex
}

// NewScheduler initializes a cron-like scheduler.
func NewScheduler(st *store.Store, engine *Engine, logger zerolog.Logger) *Scheduler {
	return &Scheduler{
		store:     st,
		engine:    engine,
		logger:    logger.With().Str("sub", "scheduler").Logger(),
		jobCh:     make(chan ScanJob, 32),
		lastFired: make(map[string]time.Time),
		neverRuns: make(map[string]string),
	}
}

// Start begins the ticker and worker pool. Must be called at most once.
func (s *Scheduler) Start(ctx context.Context) {
	ctx, s.cancel = context.WithCancel(ctx)

	// Start workers.
	for i := 0; i < defaultWorkerCount; i++ {
		s.wg.Add(1)
		util.SafeGoNamed("drift-worker-"+strconv.Itoa(i), func() {
			s.worker(ctx, i)
		})
	}

	// Start the ticker.
	s.wg.Add(1)
	util.SafeGoNamed("drift-ticker", func() {
		s.tick(ctx)
	})

	s.logger.Info().Int("workers", defaultWorkerCount).Msg("Scheduler started")
}

// Stop cancels the ticker and waits for all workers to drain.
func (s *Scheduler) Stop() {
	if s.cancel != nil {
		s.cancel()
	}
	close(s.jobCh)
	s.wg.Wait()
	s.logger.Info().Msg("Scheduler stopped")
}

// tick runs every schedulerTickInterval and evaluates policy schedules.
func (s *Scheduler) tick(ctx context.Context) {
	defer s.wg.Done()

	ticker := time.NewTicker(schedulerTickInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			s.evaluate(ctx, now)
		}
	}
}

// evaluate checks all enabled policies and enqueues jobs whose cron schedules match.
func (s *Scheduler) evaluate(ctx context.Context, now time.Time) {
	policies, err := s.store.ListEnabledPolicies()
	if err != nil {
		s.logger.Error().Err(err).Msg("Failed to list enabled policies")
		return
	}

	// Truncate to the current minute for cron matching.
	nowMinute := now.Truncate(time.Minute)

	for _, policy := range policies {
		if policy.Schedule == "" {
			continue // manual-only policy
		}
		schedule, err := parseCron(policy.Schedule)
		if err != nil {
			s.warnNeverRuns(policy, err)
			continue
		}

		// Deduplicate: don't fire the same policy twice in the same minute.
		// Hold lock through the check -> cron evaluation -> set sequence to
		// prevent a TOCTOU race where another tick fires the same policy.
		s.mu.Lock()
		if last, ok := s.lastFired[policy.ID]; ok && last.Equal(nowMinute) {
			s.mu.Unlock()
			continue
		}

		if !schedule.matches(nowMinute) {
			s.mu.Unlock()
			continue
		}

		s.lastFired[policy.ID] = nowMinute
		s.mu.Unlock()

		// Non-blocking send - if the job channel is full, skip this tick
		// and revert lastFired so the job can be retried next minute.
		select {
		case s.jobCh <- ScanJob{Policy: *policy}:
			s.logger.Debug().
				Str("policy", policy.Name).
				Str("schedule", policy.Schedule).
				Msg("Enqueued scan job")
		default:
			// Revert lastFired so the policy will be retried on the next
			// tick rather than being silently skipped for this minute.
			s.mu.Lock()
			delete(s.lastFired, policy.ID)
			s.mu.Unlock()
			s.logger.Warn().
				Str("policy", policy.Name).
				Msg("Job queue full, will retry next tick")
		}
	}
}

// warnNeverRuns logs, once for each policy and schedule, that the policy's
// schedule, saved by a KubeGlass that took it, never runs, and why.
func (s *Scheduler) warnNeverRuns(policy *store.DriftPolicy, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.neverRuns[policy.ID] == policy.Schedule {
		return
	}
	s.neverRuns[policy.ID] = policy.Schedule
	s.logger.Warn().Err(err).
		Str("policy", policy.Name).
		Str("schedule", policy.Schedule).
		Msg("Drift policy's schedule never runs; run it by hand or create it again with a schedule that parses")
}

// worker processes scan jobs from the job channel.
func (s *Scheduler) worker(ctx context.Context, id int) {
	defer s.wg.Done()

	for job := range s.jobCh {
		if ctx.Err() != nil {
			return
		}

		s.logger.Info().
			Int("worker", id).
			Str("policy", job.Policy.Name).
			Msg("Executing scheduled drift scan")

		_, err := s.engine.RunScan(ctx, &job.Policy)
		if err != nil {
			s.logger.Error().
				Err(err).
				Int("worker", id).
				Str("policy", job.Policy.Name).
				Msg("Scheduled drift scan failed")
		}
	}
}

// A schedule is a five-field cron expression (minute, hour, day of month,
// month, day of week), read as cron reads it (crontab(5), and robfig/cron,
// which reads Kubernetes CronJobs' schedules): each field a comma list of
// *, ?, a value, a range a-b, any of them with /step (a/step runs from a
// to the end of the field), months JAN-DEC and days SUN-SAT in any case.
// The day of week takes 7 for Sunday too, as cron does; robfig/cron
// refuses it. When both day fields are restricted, either may match; as in
// robfig/cron, a field with a * or ? term whose step is 1 (*, */1, *,1)
// isn't restricted. It may be one of robfig/cron's descriptors instead:
// @yearly (or @annually), @monthly, @weekly, @daily (or @midnight) and
// @hourly. It runs in the server's time zone.

// cronField is one field: the values * covers, the highest it takes (the
// day of week takes 7, Sunday again), and the names it takes.
type cronField struct {
	name     string
	min, max int
	top      int
	names    map[string]int
}

var cronFields = [5]cronField{
	{name: "minute", min: 0, max: 59, top: 59},
	{name: "hour", min: 0, max: 23, top: 23},
	{name: "day of month", min: 1, max: 31, top: 31},
	{name: "month", min: 1, max: 12, top: 12, names: map[string]int{
		"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
		"jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
	}},
	{name: "day of week", min: 0, max: 6, top: 7, names: map[string]int{
		"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6,
	}},
}

// cronSchedule is a parsed schedule: the values each field matches, as
// bits, and whether each day field is * (unrestricted).
type cronSchedule struct {
	fields             [5]uint64
	anyDay, anyWeekday bool
}

// ValidateSchedule says why expr is no schedule the scheduler can run, or
// nil when it is one.
func ValidateSchedule(expr string) error {
	_, err := parseCron(expr)
	return err
}

func (s cronSchedule) matches(t time.Time) bool {
	has := func(i, v int) bool { return s.fields[i]&(1<<uint(v)) != 0 }
	if !has(0, t.Minute()) || !has(1, t.Hour()) || !has(3, int(t.Month())) {
		return false
	}
	dom, dow := has(2, t.Day()), has(4, int(t.Weekday()))
	if s.anyDay || s.anyWeekday {
		return dom && dow
	}
	return dom || dow
}

// cronDescriptors are robfig/cron's descriptors, as the fields they stand
// for, in the order its documentation lists them.
var cronDescriptors = []struct{ name, fields string }{
	{"@yearly", "0 0 1 1 *"},
	{"@annually", "0 0 1 1 *"},
	{"@monthly", "0 0 1 * *"},
	{"@weekly", "0 0 * * 0"},
	{"@daily", "0 0 * * *"},
	{"@midnight", "0 0 * * *"},
	{"@hourly", "0 * * * *"},
}

func parseCron(expr string) (cronSchedule, error) {
	var s cronSchedule
	if name := strings.TrimSpace(expr); strings.HasPrefix(name, "@") {
		if strings.Fields(name)[0] == "@every" {
			return s, fmt.Errorf("@every isn't taken; a schedule is five fields, such as */30 * * * *")
		}
		names := make([]string, 0, len(cronDescriptors))
		for _, d := range cronDescriptors {
			if d.name == name {
				return parseCron(d.fields)
			}
			names = append(names, d.name)
		}
		return s, fmt.Errorf("%q is none of %s and %s", name, strings.Join(names[:len(names)-1], ", "), names[len(names)-1])
	}
	fields := strings.Fields(expr)
	if len(fields) != len(cronFields) {
		return s, fmt.Errorf("a schedule has five fields (minute, hour, day of month, month, day of week); %q has %d", expr, len(fields))
	}
	for i, f := range cronFields {
		bits, err := f.parse(fields[i])
		if err != nil {
			return s, err
		}
		s.fields[i] = bits
	}
	s.anyDay, s.anyWeekday = unrestricted(fields[2]), unrestricted(fields[4])
	return s, nil
}

// unrestricted reports whether a field that parsed is *, as robfig/cron
// marks one with its star bit: one of its terms is * or ? with no step
// above 1.
func unrestricted(field string) bool {
	for _, term := range strings.Split(field, ",") {
		span, step, stepped := strings.Cut(term, "/")
		if n, _ := strconv.Atoi(step); (span == "*" || span == "?") && (!stepped || n == 1) {
			return true
		}
	}
	return false
}

// parse reads one field: the values it matches, as bits.
func (f cronField) parse(field string) (uint64, error) {
	var bits uint64
	for _, term := range strings.Split(field, ",") {
		span, stepText, stepped := strings.Cut(term, "/")
		lo, hi := f.min, f.max
		switch first, last, isRange := strings.Cut(span, "-"); {
		case span == "*" || span == "?":
		case isRange:
			var err error
			if lo, err = f.value(first, term); err != nil {
				return 0, err
			}
			if hi, err = f.value(last, term); err != nil {
				return 0, err
			}
			if lo > hi {
				return 0, fmt.Errorf("the %s range %q starts after it ends", f.name, term)
			}
		default:
			v, err := f.value(span, term)
			if err != nil {
				return 0, err
			}
			lo, hi = v, v
			if stepped {
				hi = f.max
			}
		}
		step := 1
		if stepped {
			n, err := strconv.Atoi(stepText)
			if err != nil || n <= 0 {
				return 0, fmt.Errorf("the step in the %s %q is no number above 0", f.name, term)
			}
			step = n
		}
		for v := lo; v <= hi; v += step {
			bits |= 1 << uint(v)
		}
	}
	// The day of week's 7 is its 0, Sunday.
	if f.top > f.max && bits&(1<<uint(f.top)) != 0 {
		bits = bits&^(1<<uint(f.top)) | 1<<uint(f.min)
	}
	return bits, nil
}

// value reads a value of the field, a number or a name, from term.
func (f cronField) value(text, term string) (int, error) {
	if v, ok := f.names[strings.ToLower(text)]; ok {
		return v, nil
	}
	v, err := strconv.Atoi(text)
	if err != nil || v < f.min || v > f.top {
		what := fmt.Sprintf("%d-%d", f.min, f.top)
		switch f.name {
		case "month":
			what += " or JAN-DEC"
		case "day of week":
			what += " or SUN-SAT"
		}
		if text == term {
			return 0, fmt.Errorf("the %s %q isn't %s", f.name, term, what)
		}
		return 0, fmt.Errorf("%q in the %s %q isn't %s", text, f.name, term, what)
	}
	return v, nil
}
