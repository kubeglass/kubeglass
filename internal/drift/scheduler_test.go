// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package drift

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/store"
)

// cronMatches

// cronMatches reports whether t's minute is one of expr's, as the scheduler
// runs it: a schedule that doesn't parse never runs.
func cronMatches(expr string, t time.Time) bool {
	s, err := parseCron(expr)
	return err == nil && s.matches(t)
}

func TestCronMatches(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		expr string
		time time.Time
		want bool
	}{
		{
			name: "every minute",
			expr: "* * * * *",
			time: time.Date(2026, 6, 15, 14, 30, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "exact minute and hour",
			expr: "30 14 * * *",
			time: time.Date(2026, 6, 15, 14, 30, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "wrong minute",
			expr: "0 14 * * *",
			time: time.Date(2026, 6, 15, 14, 30, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "every 5 minutes",
			expr: "*/5 * * * *",
			time: time.Date(2026, 6, 15, 14, 15, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "every 5 minutes non-match",
			expr: "*/5 * * * *",
			time: time.Date(2026, 6, 15, 14, 13, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "specific day of week (Monday=1)",
			expr: "0 9 * * 1",
			time: time.Date(2026, 6, 15, 9, 0, 0, 0, time.UTC), // Monday
			want: true,
		},
		{
			name: "wrong day of week",
			expr: "0 9 * * 1",
			time: time.Date(2026, 6, 16, 9, 0, 0, 0, time.UTC), // Tuesday
			want: false,
		},
		{
			name: "specific month",
			expr: "0 0 1 1 *",
			time: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "wrong month",
			expr: "0 0 1 1 *",
			time: time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "step hour every 6",
			expr: "0 */6 * * *",
			time: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "midnight daily",
			expr: "0 0 * * *",
			time: time.Date(2026, 6, 15, 0, 0, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "not midnight",
			expr: "0 0 * * *",
			time: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "invalid expression (wrong field count)",
			expr: "* * *",
			time: time.Date(2026, 6, 15, 0, 0, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "comma-separated minutes",
			expr: "0,15,30,45 * * * *",
			time: time.Date(2026, 6, 15, 14, 15, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "comma-separated non-match",
			expr: "0,15,30,45 * * * *",
			time: time.Date(2026, 6, 15, 14, 22, 0, 0, time.UTC),
			want: false,
		},
		{
			name: "range match",
			expr: "0 9-17 * * *",
			time: time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC),
			want: true,
		},
		{
			name: "range non-match",
			expr: "0 9-17 * * *",
			time: time.Date(2026, 6, 15, 20, 0, 0, 0, time.UTC),
			want: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := cronMatches(tt.expr, tt.time)
			if got != tt.want {
				t.Errorf("cronMatches(%q, %v) = %v, want %v",
					tt.expr, tt.time.Format(time.RFC3339), got, tt.want)
			}
		})
	}
}

// Cron's own semantics (crontab(5), and robfig/cron as Kubernetes CronJobs
// read schedules): names for days and months in any case, 7 for Sunday,
// steps counted from the start of the field or range, N/S as N to the
// end, and a day of month or a day of week when both are restricted.
func TestCronMatches_CronSemantics(t *testing.T) {
	t.Parallel()
	day := func(month time.Month, d, hour, minute int) time.Time {
		return time.Date(2026, month, d, hour, minute, 0, 0, time.UTC)
	}
	// October 2026: Thursday the 1st, Saturday the 3rd, Sunday the 4th,
	// Monday the 5th, Tuesday the 6th, Wednesday the 7th.
	tests := []struct {
		expr string
		at   time.Time
		want bool
	}{
		{"0 9 * * MON-FRI", day(10, 5, 9, 0), true},
		{"0 9 * * MON-FRI", day(10, 3, 9, 0), false},
		{"0 9 * * mon", day(10, 5, 9, 0), true},
		{"0 9 * * Mon,Wed", day(10, 7, 9, 0), true},
		{"0 0 * * 7", day(10, 4, 0, 0), true},
		{"0 0 * * SUN", day(10, 4, 0, 0), true},
		{"0 0 * * 0", day(10, 4, 0, 0), true},
		{"0 0 * * 5-7", day(10, 4, 0, 0), true},
		{"0 0 * * 5-7", day(10, 3, 0, 0), true},
		{"0 0 * * 5-7", day(10, 1, 0, 0), false},
		{"0 9 * * 1/2", day(10, 7, 9, 0), true},
		{"0 9 * * 1/2", day(10, 6, 9, 0), false},
		// Both day fields restricted: either.
		{"0 9 1 * 1", day(10, 1, 9, 0), true},
		{"0 9 1 * 1", day(10, 5, 9, 0), true},
		{"0 9 1 * 1", day(10, 6, 9, 0), false},
		{"0 9 1-7 * MON", day(10, 12, 9, 0), true},
		// One of them *: both.
		{"0 9 1 * *", day(10, 5, 9, 0), false},
		{"0 9 * * 1", day(10, 1, 9, 0), false},
		{"0 0 ? * MON", day(10, 5, 0, 0), true},
		// A * or ? without a step above 1, alone or in a list, is *, as
		// robfig/cron reads it: Mondays only, or the 1st only.
		{"0 9 */1 * 1", day(10, 5, 9, 0), true},
		{"0 9 */1 * 1", day(10, 6, 9, 0), false},
		{"0 9 *,1 * 1", day(10, 6, 9, 0), false},
		{"0 9 ?/1 * 1", day(10, 6, 9, 0), false},
		{"0 9 1 * *,1", day(10, 1, 9, 0), true},
		{"0 9 1 * *,1", day(10, 5, 9, 0), false},
		{"0 9 1 * */1", day(10, 5, 9, 0), false},
		// Every value without a *, or * with a step, is restricted: either.
		{"0 9 1-31 * 1", day(10, 6, 9, 0), true},
		{"0 9 */2 * 1", day(10, 7, 9, 0), true},
		{"0 9 */2 * 1", day(10, 6, 9, 0), false},
		// Steps count from the field's first value: days 1, 3, 5 and
		// months 1, 4, 7, 10.
		{"0 0 */2 * *", day(10, 1, 0, 0), true},
		{"0 0 */2 * *", day(10, 2, 0, 0), false},
		{"0 0 */2 * *", day(10, 31, 0, 0), true},
		{"0 0 1 */3 *", day(1, 1, 0, 0), true},
		{"0 0 1 */3 *", day(4, 1, 0, 0), true},
		{"0 0 1 */3 *", day(3, 1, 0, 0), false},
		{"0 0 1 JAN *", day(1, 1, 0, 0), true},
		{"0 0 1 jan-mar *", day(2, 1, 0, 0), true},
		{"0 0 1 jan-mar *", day(4, 1, 0, 0), false},
		// N/S is N to the end of the field in steps of S.
		{"5/15 * * * *", day(10, 1, 0, 5), true},
		{"5/15 * * * *", day(10, 1, 0, 50), true},
		{"5/15 * * * *", day(10, 1, 0, 0), false},
		{"5/15 * * * *", day(10, 1, 0, 10), false},
		{"10-50/20 * * * *", day(10, 1, 0, 30), true},
		{"10-50/20 * * * *", day(10, 1, 0, 20), false},
		// Descriptors, as robfig/cron takes them.
		{"@hourly", day(10, 5, 10, 0), true},
		{"@hourly", day(10, 5, 10, 5), false},
		{"@daily", day(10, 5, 0, 0), true},
		{"@daily", day(10, 5, 1, 0), false},
		{"@midnight", day(10, 5, 0, 0), true},
		{"@weekly", day(10, 4, 0, 0), true},
		{"@weekly", day(10, 5, 0, 0), false},
		{"@monthly", day(10, 1, 0, 0), true},
		{"@monthly", day(10, 2, 0, 0), false},
		{"@yearly", day(1, 1, 0, 0), true},
		{"@yearly", day(2, 1, 0, 0), false},
		{"@annually", day(1, 1, 0, 0), true},
		// Schedules cron can't read never run.
		{"0 0 * * FOO", day(10, 4, 0, 0), false},
		{"*/0 * * * *", day(10, 4, 0, 0), false},
		{"0 0 * * 8", day(10, 4, 0, 0), false},
	}
	for _, tc := range tests {
		if got := cronMatches(tc.expr, tc.at); got != tc.want {
			t.Errorf("cronMatches(%q, %s) = %v, want %v", tc.expr, tc.at.Format("Mon 2006-01-02 15:04"), got, tc.want)
		}
	}
}

// cronField.parse

// fieldHas reports whether the minute field field matches value.
func fieldHas(t *testing.T, field string, value int) bool {
	t.Helper()
	bits, err := cronFields[0].parse(field)
	if err != nil {
		t.Fatalf("parse %q: %v", field, err)
	}
	return bits&(1<<uint(value)) != 0
}

func TestCronFieldParse(t *testing.T) {
	t.Parallel()
	tests := []struct {
		field string
		value int
		want  bool
	}{
		{"*", 42, true},
		{"42", 42, true},
		{"42", 10, false},
		{"*/10", 30, true},
		{"*/10", 25, false},
		{"5,10,15", 10, true},
		{"5,10,15", 20, false},
		{"1-5", 3, true},
		{"1-5", 6, false},
	}
	for _, tt := range tests {
		if got := fieldHas(t, tt.field, tt.value); got != tt.want {
			t.Errorf("minute %q has %d = %v, want %v", tt.field, tt.value, got, tt.want)
		}
	}
}

// ValidateSchedule says what is wrong, so a policy that can't run isn't saved.
func TestValidateSchedule(t *testing.T) {
	t.Parallel()
	for _, ok := range []string{
		"*/30 * * * *", "0 9 * * MON-FRI", "0 0 * * 7", "0 9 1 * 1", "5/15 * * * *", "0 0 ? * SUN", "0 0 1 jan,jul *",
		"@yearly", "@annually", "@monthly", "@weekly", "@daily", "@midnight", "@hourly",
	} {
		if err := ValidateSchedule(ok); err != nil {
			t.Errorf("ValidateSchedule(%q) = %v, want nil", ok, err)
		}
	}
	for expr, want := range map[string]string{
		"* * *":             `has 3`,
		"0 9 * * MON-FRI 1": `has 6`,
		"60 * * * *":        `the minute "60" isn't 0-59`,
		"0 24 * * *":        `the hour "24" isn't 0-23`,
		"0 0 0 * *":         `the day of month "0" isn't 1-31`,
		"0 0 * 13 *":        `the month "13" isn't 1-12 or JAN-DEC`,
		"0 0 * * 8":         `the day of week "8" isn't 0-7 or SUN-SAT`,
		"0 0 * * MON-FOO":   `"FOO" in the day of week "MON-FOO" isn't 0-7 or SUN-SAT`,
		"*/0 * * * *":       `the step in the minute "*/0" is no number above 0`,
		"*/abc * * * *":     `the step in the minute "*/abc" is no number above 0`,
		"5-1 * * * *":       `the minute range "5-1" starts after it ends`,
		"xyz * * * *":       `the minute "xyz" isn't 0-59`,
		"@every 1h":         `@every isn't taken; a schedule is five fields, such as */30 * * * *`,
		"@every":            `@every isn't taken`,
		"@fortnightly":      `"@fortnightly" is none of @yearly, @annually, @monthly, @weekly, @daily, @midnight and @hourly`,
		"@everyday":         `"@everyday" is none of @yearly, @annually, @monthly, @weekly, @daily, @midnight and @hourly`,
	} {
		if err := ValidateSchedule(expr); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("ValidateSchedule(%q) = %v, want %s", expr, err, want)
		}
	}
}

// A policy saved with a schedule the scheduler can't run, as an older
// KubeGlass took, is logged once, with why, rather than never running
// without a word.
func TestScheduler_Evaluate_WarnsOnceOfAScheduleThatNeverRuns(t *testing.T) {
	t.Parallel()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	for _, p := range []*store.DriftPolicy{
		{ID: "p-bad", Name: "prod-vs-staging", ReferenceCluster: "prod", TargetClusters: []string{"staging"}, Enabled: true, Schedule: "0-60/5 * * * *"},
		{ID: "p-good", Name: "prod-vs-dev", ReferenceCluster: "prod", TargetClusters: []string{"dev"}, Enabled: true, Schedule: "0 9 * * MON"},
	} {
		if err := st.SaveDriftPolicy(p); err != nil {
			t.Fatal(err)
		}
	}
	var logs bytes.Buffer
	s := NewScheduler(st, NewEngine(nil, st, nil, nil, DefaultDetectorConfig()), zerolog.New(&logs))
	s.evaluate(context.Background(), time.Date(2026, 10, 6, 9, 0, 0, 0, time.UTC))
	s.evaluate(context.Background(), time.Date(2026, 10, 6, 9, 1, 0, 0, time.UTC))

	got := logs.String()
	if n := strings.Count(got, "never runs"); n != 1 {
		t.Fatalf("logged %d warnings, want one:\n%s", n, got)
	}
	for _, want := range []string{`"level":"warn"`, `"policy":"prod-vs-staging"`, `"schedule":"0-60/5 * * * *"`, `\"60\" in the minute \"0-60/5\" isn't 0-59`} {
		if !strings.Contains(got, want) {
			t.Errorf("log %s, want %s in it", got, want)
		}
	}
	if strings.Contains(got, "prod-vs-dev") {
		t.Errorf("log %s names the policy whose schedule runs", got)
	}
}

// DetectorConfig defaults

func TestDefaultDetectorConfig(t *testing.T) {
	t.Parallel()
	cfg := DefaultDetectorConfig()
	if cfg.MaxK8sVersionSkew != 1 {
		t.Errorf("MaxK8sVersionSkew = %d, want 1", cfg.MaxK8sVersionSkew)
	}
}
