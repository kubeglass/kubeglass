// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package ws

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

func TestLogLineReader(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("x", 400*1024)
	// 3-byte characters: the limit falls inside one.
	wide := strings.Repeat("日本語", 40_000)
	input := "short\n" + long + "\nafter\r\n\n" + wide + "\nlast"
	lr := newLogLineReader(strings.NewReader(input), 256*1024)

	type got struct {
		line string
		full int
		err  error
	}
	var lines []got
	for {
		line, full, err := lr.next()
		if err != nil && full == 0 {
			if !errors.Is(err, io.EOF) {
				t.Fatalf("unexpected error %v", err)
			}
			break
		}
		lines = append(lines, got{string(line), full, err})
		if err != nil {
			break
		}
	}
	if len(lines) != 6 {
		t.Fatalf("%d lines, want 6", len(lines))
	}
	if lines[0].line != "short" || lines[0].full != 5 {
		t.Errorf("first = %q (%d)", lines[0].line, lines[0].full)
	}
	if len(lines[1].line) != 256*1024 || lines[1].full != len(long) {
		t.Errorf("long line kept %d of %d bytes, want 262144 of %d", len(lines[1].line), lines[1].full, len(long))
	}
	if lines[2].line != "after" || lines[2].full != 5 {
		t.Errorf("CRLF line = %q (%d), want after", lines[2].line, lines[2].full)
	}
	if lines[3].line != "" || lines[3].full != 0 {
		t.Errorf("empty line = %q (%d)", lines[3].line, lines[3].full)
	}
	if !utf8.ValidString(lines[4].line) || len(lines[4].line) > 256*1024 || len(lines[4].line) < 256*1024-3 || lines[4].full != len(wide) {
		t.Errorf("wide line: valid=%v kept %d of %d", utf8.ValidString(lines[4].line), len(lines[4].line), lines[4].full)
	}
	if lines[5].line != "last" || !errors.Is(lines[5].err, io.EOF) {
		t.Errorf("last = %q, %v; want the line without a newline, with EOF", lines[5].line, lines[5].err)
	}
}

// fakeLogs is an API server whose pod log endpoint writes history, then
// (for a follow request) live lines after a moment, and stays open until
// the test ends.
func fakeLogs(t *testing.T, history, live []string) kubernetes.Interface {
	t.Helper()
	done := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/log") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusOK)
		bw := bufio.NewWriter(w)
		earlier := time.Now().Add(-time.Hour)
		for i, l := range history {
			fmt.Fprintf(bw, "%s %s\n", earlier.Add(time.Duration(i)*time.Millisecond).UTC().Format(time.RFC3339Nano), l)
		}
		_ = bw.Flush()
		w.(http.Flusher).Flush()
		if r.URL.Query().Get("follow") != "true" {
			return
		}
		time.Sleep(100 * time.Millisecond)
		for _, l := range live {
			fmt.Fprintf(bw, "%s %s\n", time.Now().UTC().Format(time.RFC3339Nano), l)
		}
		_ = bw.Flush()
		w.(http.Flusher).Flush()
		select {
		case <-done:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(done); srv.Close() })
	cs, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatal(err)
	}
	return cs
}

// streamLogs streams shop/web's log through a LogStreamer and returns a
// reader of its messages.
func streamLogs(t *testing.T, cs kubernetes.Interface, follow bool, historyLimit int64) func() (Message, bool) {
	t.Helper()
	hub := NewHub(context.Background())
	t.Cleanup(hub.CloseAll)
	server, client := wsPair(t)
	tail := int64(100)
	ls := NewLogStreamer("logs-test", server, hub, cs, []LogStreamConfig{{Namespace: "shop", PodName: "web", Follow: follow, TailLines: &tail}}, nil)
	if historyLimit > 0 {
		ls.historyLimit = historyLimit
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { cancel(); ls.Stop() })
	ls.Start(ctx)
	return func() (Message, bool) {
		t.Helper()
		_ = client.SetReadDeadline(time.Now().Add(3 * time.Second))
		var m Message
		if err := client.ReadJSON(&m); err != nil {
			return Message{}, false // closed, or nothing came
		}
		return m, true
	}
}

// A 400 KB line comes cut at 256 KiB with a note of its length, and the
// lines after it keep coming: it no longer ends the stream.
func TestLogStream_LongLineIsCutAndTheStreamGoesOn(t *testing.T) {
	t.Parallel()
	long := strings.Repeat("y", 400*1000)
	cs := fakeLogs(t, []string{"before", long}, []string{"after-1", "after-2"})
	read := streamLogs(t, cs, true, 0)

	var lines []LogEntry
	for len(lines) < 4 {
		m, ok := read()
		if !ok {
			t.Fatalf("the stream ended after %d lines", len(lines))
		}
		if m.Type == MessageTypeError {
			t.Fatalf("stream error: %s", m.Payload)
		}
		if m.Type != MessageTypeLogStream {
			continue
		}
		var e LogEntry
		if err := json.Unmarshal(m.Payload, &e); err != nil {
			t.Fatal(err)
		}
		lines = append(lines, e)
	}
	if lines[0].Line != "before" || lines[0].Cut != nil {
		t.Errorf("first = %q cut=%v", lines[0].Line, lines[0].Cut)
	}
	cut := lines[1]
	if cut.Cut == nil || cut.Cut.Full != len(long) || cut.Cut.Kept != len(cut.Line) || len(cut.Line) > maxLineSize || !strings.HasPrefix(long, cut.Line) {
		t.Errorf("long line: kept %d bytes, cut=%+v; want its start and full=%d", len(cut.Line), cut.Cut, len(long))
	}
	if lines[2].Line != "after-1" || lines[3].Line != "after-2" {
		t.Errorf("after the long line: %q, %q", lines[2].Line, lines[3].Line)
	}
}

// Past the history limit a follow stream leaves out the rest of the earlier
// lines, says so once, and goes on with every new line, however many bytes
// they add up to.
func TestLogStream_FollowRunsPastTheHistoryLimit(t *testing.T) {
	t.Parallel()
	line := strings.Repeat("h", 500)
	var history, live []string
	for i := range 10 {
		history = append(history, fmt.Sprintf("old-%d %s", i, line))
		live = append(live, fmt.Sprintf("new-%d %s", i, line))
	}
	cs := fakeLogs(t, history, live)
	read := streamLogs(t, cs, true, 2000)

	var got []string
	notes := 0
	for len(got) < 13 {
		m, ok := read()
		if !ok {
			t.Fatalf("the stream ended after %v", got)
		}
		switch m.Type {
		case MessageTypeError:
			var p map[string]string
			_ = json.Unmarshal(m.Payload, &p)
			if p["code"] != logNoteHistoryCut {
				t.Fatalf("note = %v, want %s", p, logNoteHistoryCut)
			}
			notes++
		case MessageTypeLogStream:
			var e LogEntry
			_ = json.Unmarshal(m.Payload, &e)
			got = append(got, strings.Fields(e.Line)[0])
		}
	}
	// Each line is about 540 bytes with its timestamp: three fit in 2000.
	want := "old-0 old-1 old-2 new-0 new-1 new-2 new-3 new-4 new-5 new-6 new-7 new-8 new-9"
	if strings.Join(got, " ") != want || notes != 1 {
		t.Errorf("lines = %v with %d notes; want %s and one note", got, notes, want)
	}
}

// A stream that doesn't follow stops at the history limit and says why.
func TestLogStream_ReadStopsAtTheHistoryLimit(t *testing.T) {
	t.Parallel()
	line := strings.Repeat("h", 500)
	var history []string
	for i := range 10 {
		history = append(history, fmt.Sprintf("old-%d %s", i, line))
	}
	cs := fakeLogs(t, history, nil)
	read := streamLogs(t, cs, false, 2000)

	lines := 0
	for {
		m, ok := read()
		if !ok {
			t.Fatal("the stream ended without a note")
		}
		if m.Type == MessageTypeLogStream {
			lines++
			continue
		}
		var p map[string]string
		_ = json.Unmarshal(m.Payload, &p)
		if m.Type != MessageTypeError || p["code"] != logNoteHistoryCapped {
			t.Fatalf("message %s %v, want the %s note", m.Type, p, logNoteHistoryCapped)
		}
		break
	}
	if lines != 3 {
		t.Errorf("%d lines before the note, want 3 (the ones within 2000 bytes)", lines)
	}
}
