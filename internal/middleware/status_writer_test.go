// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

// Construction

func TestNewStatusWriter_DefaultCode200(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	if sw.Code != http.StatusOK {
		t.Errorf("Code = %d, want 200", sw.Code)
	}
	if sw.BytesWritten != 0 {
		t.Errorf("BytesWritten = %d, want 0", sw.BytesWritten)
	}
	if sw.WroteHeader {
		t.Error("WroteHeader should be false initially")
	}
}

// WriteHeader

func TestStatusWriter_WriteHeader_CapturesCode(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)
	sw.WriteHeader(http.StatusNotFound)

	if sw.Code != http.StatusNotFound {
		t.Errorf("Code = %d, want 404", sw.Code)
	}
	if !sw.WroteHeader {
		t.Error("WroteHeader should be true")
	}
	if rec.Code != http.StatusNotFound {
		t.Errorf("underlying recorder Code = %d, want 404", rec.Code)
	}
}

func TestStatusWriter_WriteHeader_Idempotent(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	sw.WriteHeader(http.StatusCreated)
	sw.WriteHeader(http.StatusInternalServerError) // should be ignored

	if sw.Code != http.StatusCreated {
		t.Errorf("Code = %d, want 201 (second WriteHeader should be ignored)", sw.Code)
	}
}

// Write

func TestStatusWriter_Write_ImplicitStatus200(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	n, err := sw.Write([]byte("hello"))
	if err != nil {
		t.Fatalf("Write error: %v", err)
	}
	if n != 5 {
		t.Errorf("Write returned %d, want 5", n)
	}
	if sw.Code != http.StatusOK {
		t.Errorf("Code = %d, want 200 (implicit)", sw.Code)
	}
	if !sw.WroteHeader {
		t.Error("WroteHeader should be true after Write")
	}
}

func TestStatusWriter_Write_AccumulatesBytes(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	_, _ = sw.Write([]byte("aaa"))
	_, _ = sw.Write([]byte("bb"))
	_, _ = sw.Write([]byte("c"))

	if sw.BytesWritten != 6 {
		t.Errorf("BytesWritten = %d, want 6", sw.BytesWritten)
	}
}

func TestStatusWriter_Write_AfterWriteHeader(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	sw.WriteHeader(http.StatusAccepted)
	_, _ = sw.Write([]byte("body"))

	if sw.Code != http.StatusAccepted {
		t.Errorf("Code = %d, want 202", sw.Code)
	}
	if sw.BytesWritten != 4 {
		t.Errorf("BytesWritten = %d, want 4", sw.BytesWritten)
	}
}

// Flush delegation

func TestStatusWriter_Flush_DelegatesToFlusher(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	// httptest.ResponseRecorder implements http.Flusher.
	sw.Flush() // should not panic

	if !rec.Flushed {
		t.Error("Flush should delegate to underlying http.Flusher")
	}
}

type nonFlusherWriter struct {
	http.ResponseWriter
}

func TestStatusWriter_Flush_NoopIfNotFlusher(t *testing.T) {
	t.Parallel()

	sw := NewStatusWriter(&nonFlusherWriter{httptest.NewRecorder()})
	sw.Flush() // should not panic
}

// Hijack delegation

// fakeHijacker is a ResponseWriter that also supports Hijack.
type fakeHijacker struct {
	http.ResponseWriter
	hijacked bool
}

func (fh *fakeHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	fh.hijacked = true
	return nil, nil, nil
}

func TestStatusWriter_Hijack_DelegatesToHijacker(t *testing.T) {
	t.Parallel()

	fh := &fakeHijacker{ResponseWriter: httptest.NewRecorder()}
	sw := NewStatusWriter(fh)

	_, _, err := sw.Hijack()
	if err != nil {
		t.Fatalf("Hijack error: %v", err)
	}
	if !fh.hijacked {
		t.Error("Hijack should delegate to underlying http.Hijacker")
	}
}

func TestStatusWriter_Hijack_ErrorIfNotHijacker(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	_, _, err := sw.Hijack()
	if err == nil {
		t.Fatal("Hijack should return error when underlying writer is not http.Hijacker")
	}
	want := "hijack not supported"
	if got := fmt.Sprint(err); !contains(got, want) {
		t.Errorf("error = %q, should contain %q", got, want)
	}
}

// Unwrap

func TestStatusWriter_Unwrap_ReturnsInnerWriter(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	sw := NewStatusWriter(rec)

	inner := sw.Unwrap()
	if inner != rec {
		t.Error("Unwrap should return the underlying ResponseWriter")
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (s == sub || len(s) > 0 && containsStr(s, sub))
}

func containsStr(s, sub string) bool {
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
