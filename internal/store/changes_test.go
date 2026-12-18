// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"bytes"
	"fmt"
	"testing"
	"time"

	bolt "go.etcd.io/bbolt"
)

func TestChangeLogKeepsClustersApartAndReturnsTheLatest(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)
	base := time.Date(2026, 10, 3, 12, 0, 0, 0, time.UTC)
	// Whole seconds and fractions in the same second must still sort by time.
	times := []time.Time{base, base.Add(500 * time.Millisecond), base.Add(time.Second), base.Add(2 * time.Second)}
	for i, at := range times {
		if err := s.SaveChange("prod", ChangeRecord{At: at, ID: fmt.Sprint(i), Data: []byte(fmt.Sprintf(`{"n":%d}`, i))}); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.SaveChange("prod-eu", ChangeRecord{At: base, ID: "x", Data: []byte(`{"n":"eu"}`)}); err != nil {
		t.Fatal(err)
	}

	got, left, err := s.RecentChanges("prod", false, 3)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{`{"n":1}`, `{"n":2}`, `{"n":3}`}
	if len(got) != 3 || string(got[0]) != want[0] || string(got[2]) != want[2] {
		t.Fatalf("got %q, want %q", got, want)
	}
	// The one it left out happened at base.
	if !left.Equal(base) {
		t.Fatalf("left out the change at %v, says %v", base, left)
	}
	if got, left, _ := s.RecentChanges("prod-eu", false, 10); len(got) != 1 || !left.IsZero() {
		t.Fatalf("prod-eu: %q, left %v", got, left)
	}
	if got, _, _ := s.RecentChanges("staging", false, 10); len(got) != 0 {
		t.Fatalf("staging: %q", got)
	}

	pruned, err := s.pruneChangeLog(base.Add(time.Second))
	if err != nil || pruned != 3 {
		t.Fatalf("pruned %d, %v", pruned, err)
	}
	if got, _, _ := s.RecentChanges("prod", false, 10); len(got) != 2 {
		t.Fatalf("after pruning: %q", got)
	}
}

func TestChangeLogStartedIsTheFirstTime(t *testing.T) {
	t.Parallel()
	s := openTestStore(t)
	first := time.Date(2026, 10, 1, 9, 0, 0, 0, time.UTC)
	if got, _ := s.ChangeLogStarted("prod", first); !got.Equal(first) {
		t.Fatalf("got %v", got)
	}
	if got, _ := s.ChangeLogStarted("prod", first.Add(48*time.Hour)); !got.Equal(first) {
		t.Fatalf("a later start moved it: %v", got)
	}
}

// TestHelpers_IncrementLastByte tests the key prefix helper.
func TestHelpers_IncrementLastByte(t *testing.T) {
	t.Parallel()

	tests := []struct {
		input []byte
		want  []byte
	}{
		{[]byte("abc"), []byte("abd")},
		{[]byte("ab\xff"), []byte("ac\x00")},
		{[]byte("\xff\xff"), nil}, // overflow
		{nil, nil},
	}

	for _, tc := range tests {
		got := incrementLastByte(tc.input)
		if tc.want == nil && got != nil {
			t.Errorf("incrementLastByte(%v) = %v, want nil", tc.input, got)
		}
		if tc.want != nil && !bytes.Equal(got, tc.want) {
			t.Errorf("incrementLastByte(%v) = %v, want %v", tc.input, got, tc.want)
		}
	}
}

func TestSaveChangesKeepsThemAllInOneGo(t *testing.T) {
	s := openTestStore(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	if err := s.SaveChanges("prod", []ChangeRecord{
		{At: at.Add(time.Hour), ID: "2", Data: []byte(`"b"`)},
		{At: at, ID: "1", Data: []byte(`"a"`)},
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveChanges("prod", nil); err != nil {
		t.Fatal(err)
	}
	got, _, err := s.RecentChanges("prod", false, 10)
	if err != nil || len(got) != 2 || string(got[0]) != `"a"` || string(got[1]) != `"b"` {
		t.Fatalf("got %q, %v", got, err)
	}
}

// Automatic changes are kept apart, so however many there are, the latest
// changes people made are still there to load.
func TestAutomaticChangesAreKeptApart(t *testing.T) {
	s := openTestStore(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	records := []ChangeRecord{{At: at, ID: "1", Data: []byte(`"edit"`)}}
	for i := range 100 {
		records = append(records, ChangeRecord{At: at.Add(time.Duration(i+1) * time.Second), ID: fmt.Sprint(i + 2), Data: []byte(`"scaled"`), Automatic: true})
	}
	if err := s.SaveChanges("prod", records); err != nil {
		t.Fatal(err)
	}
	people, left, _ := s.RecentChanges("prod", false, 10)
	if len(people) != 1 || string(people[0]) != `"edit"` || !left.IsZero() {
		t.Fatalf("people's: %q, left out %v", people, left)
	}
	auto, left, _ := s.RecentChanges("prod", true, 10)
	if len(auto) != 10 || !left.Equal(at.Add(90*time.Second)) {
		t.Fatalf("automatic: %d, left out %v", len(auto), left)
	}
}

// An automatic change saved before automatic changes had a bucket of
// their own moves there when it is saved again, rather than being in both.
func TestAnOldAutomaticChangeMovesToItsBucket(t *testing.T) {
	s := openTestStore(t)
	at := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	if err := s.SaveChange("prod", ChangeRecord{At: at, ID: "7", Data: []byte(`"before"`)}); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveChange("prod", ChangeRecord{At: at, ID: "7", Data: []byte(`"after"`), Automatic: true}); err != nil {
		t.Fatal(err)
	}
	people, _, _ := s.RecentChanges("prod", false, 10)
	auto, _, _ := s.RecentChanges("prod", true, 10)
	if len(people) != 0 || len(auto) != 1 || string(auto[0]) != `"after"` {
		t.Fatalf("people's %q, automatic %q", people, auto)
	}
}

// Past its size, a cluster's log loses its oldest changes, and says from
// when it is complete; the other cluster's and the other kind's stay.
func TestChangeLogKeepsWithinItsSize(t *testing.T) {
	old := automaticChangeLogMaxBytes
	automaticChangeLogMaxBytes = 2000
	t.Cleanup(func() { automaticChangeLogMaxBytes = old })
	s := openTestStore(t)
	at := time.Now().Add(-time.Hour).UTC()
	value := bytes.Repeat([]byte("x"), 90)
	var records []ChangeRecord
	for i := range 50 {
		records = append(records, ChangeRecord{At: at.Add(time.Duration(i) * time.Second), ID: fmt.Sprint(i), Data: value, Automatic: true})
	}
	people := []ChangeRecord{{At: at, ID: "p", Data: value}}
	if err := s.SaveChanges("prod", append(records, people...)); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveChanges("dev", records[:5]); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pruneChangeLog(at.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	auto, left, _ := s.RecentChanges("prod", true, 100)
	// Each is 90 bytes with a 23-byte key: the newest 17 fit in 2,000.
	if len(auto) != 17 || !left.Equal(at.Add(32*time.Second)) {
		t.Fatalf("kept %d, complete after %v", len(auto), left)
	}
	if got, _, _ := s.RecentChanges("dev", true, 100); len(got) != 5 {
		t.Fatalf("dev: %d", len(got))
	}
	if got, left, _ := s.RecentChanges("prod", false, 100); len(got) != 1 || !left.IsZero() {
		t.Fatalf("people's: %d, left %v", len(got), left)
	}
	// The mark goes once the retention passes it.
	if _, err := s.pruneChangeLog(at.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if _, left, _ := s.RecentChanges("prod", true, 100); !left.IsZero() {
		t.Fatalf("an old mark stayed: %v", left)
	}
}

// lastTx is the ID of the store's last committed write transaction.
func lastTx(t *testing.T, s *Store) int {
	t.Helper()
	var id int
	if err := s.db.View(func(tx *bolt.Tx) error { id = tx.ID(); return nil }); err != nil {
		t.Fatal(err)
	}
	return id
}

// A prune deletes pruneBatch changes a transaction at most, and keeps to
// the size across them as it does in one.
func TestPruningGoesABatchAtATime(t *testing.T) {
	oldBatch, oldMax := pruneBatch, automaticChangeLogMaxBytes
	pruneBatch, automaticChangeLogMaxBytes = 4, 2000
	t.Cleanup(func() { pruneBatch, automaticChangeLogMaxBytes = oldBatch, oldMax })
	s := openTestStore(t)
	at := time.Now().Add(-time.Hour).UTC()
	value := bytes.Repeat([]byte("x"), 90)
	var records []ChangeRecord
	for i := range 50 {
		records = append(records, ChangeRecord{At: at.Add(time.Duration(i) * time.Second), ID: fmt.Sprint(i), Data: value, Automatic: true})
	}
	// Ten past the retention, and three of another cluster.
	for i := range 10 {
		records = append(records, ChangeRecord{At: at.Add(-48 * time.Hour).Add(time.Duration(i) * time.Second), ID: fmt.Sprint("old", i), Data: value})
	}
	if err := s.SaveChanges("prod", records); err != nil {
		t.Fatal(err)
	}
	if err := s.SaveChanges("dev", records[:3]); err != nil {
		t.Fatal(err)
	}
	before := lastTx(t, s)
	pruned, err := s.pruneChangeLog(at.Add(-24 * time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	// 33 automatic changes past the size and 10 past the retention, in
	// batches of 4: 3 for the people's, 9 for the automatic ones.
	if txs := lastTx(t, s) - before; pruned != 43 || txs < 12 {
		t.Fatalf("pruned %d in %d transactions", pruned, txs)
	}
	auto, left, _ := s.RecentChanges("prod", true, 100)
	if len(auto) != 17 || !left.Equal(at.Add(32*time.Second)) {
		t.Fatalf("kept %d, complete after %v", len(auto), left)
	}
	if got, _, _ := s.RecentChanges("prod", false, 100); len(got) != 0 {
		t.Fatalf("people's: %d", len(got))
	}
	if got, _, _ := s.RecentChanges("dev", true, 100); len(got) != 3 {
		t.Fatalf("dev: %d", len(got))
	}
}
