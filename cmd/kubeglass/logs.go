// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package main

import (
	"bytes"
	"io"
	"time"

	"github.com/rs/zerolog"
)

// defaultMaxLogSize is the size at which kubeglass.log is rotated while
// KubeGlass runs, keeping the previous part as kubeglass.log.1.
const defaultMaxLogSize = 10 << 20

// terminalField marks a log line meant for the person at the terminal
// (toTerminal). In quiet mode only those reach it.
const terminalField = "terminal"

// terminalMark is how a marked line's JSON has it.
var terminalMark = []byte(`"` + terminalField + `":true`)

// quietLogger is the logger for quiet mode: everything goes to logs, and
// to console only what toTerminal marks, such as a cluster that stops or
// starts answering. Failed requests stay in the file: the person at the
// terminal can't act on each one, and the page says what failed.
func quietLogger(console io.Writer, logs *fileLog) zerolog.Logger {
	out := zerolog.ConsoleWriter{
		Out:           console,
		TimeFormat:    time.TimeOnly,
		PartsExclude:  []string{zerolog.CallerFieldName},
		FieldsExclude: []string{terminalField},
	}
	return zerolog.New(zerolog.MultiLevelWriter(logs, markedOnly{out})).With().Timestamp().Logger()
}

// toTerminal marks e as meant for the person at the terminal.
func toTerminal(e *zerolog.Event) *zerolog.Event { return e.Bool(terminalField, true) }

// markedOnly passes on the lines toTerminal marked. A string value can't
// hold the mark: JSON escapes its quotes.
type markedOnly struct{ w io.Writer }

func (m markedOnly) Write(p []byte) (int, error) {
	if !bytes.Contains(p, terminalMark) {
		return len(p), nil
	}
	return m.w.Write(p)
}

func (m markedOnly) WriteLevel(_ zerolog.Level, p []byte) (int, error) { return m.Write(p) }

// answerWatch follows the health check's answers for the person at the
// terminal: one line when a cluster it asks stops answering, one when that
// cluster answers again, also after the user looked at another one in
// between. failures counts the current cluster's failures in a row, for
// the log.
type answerWatch struct {
	context  string
	failures int
	// down holds the clusters said to have stopped answering, until they
	// answer again.
	down map[string]bool
}

// observe takes one check, of the cluster context, and returns the line
// to say, or "".
func (w *answerWatch) observe(context string, err error) string {
	if context != w.context {
		w.context, w.failures = context, 0
	}
	if err != nil {
		w.failures++
		if w.down[context] {
			return ""
		}
		if w.down == nil {
			w.down = map[string]bool{}
		}
		w.down[context] = true
		return "Cluster " + context + " stopped answering"
	}
	w.failures = 0
	if !w.down[context] {
		return ""
	}
	delete(w.down, context)
	return "Cluster " + context + " answers again"
}
