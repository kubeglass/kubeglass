// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package alert

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// LogChannel

func TestLogChannel_Name(t *testing.T) {
	t.Parallel()
	c := &LogChannel{}
	if c.Name() != "log" {
		t.Errorf("LogChannel.Name() = %q, want %q", c.Name(), "log")
	}
}

func TestLogChannel_Send_InfoSeverity(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	c := &LogChannel{Logger: zerolog.New(&buf)}

	err := c.Send(context.Background(), Payload{
		ID:       "a-1",
		Severity: "info",
		Type:     "drift",
		Title:    "Test Alert",
		Message:  "some info",
	})
	if err != nil {
		t.Fatalf("Send returned error: %v", err)
	}

	out := buf.String()
	if out == "" {
		t.Fatal("expected log output, got empty")
	}
	if !bytes.Contains(buf.Bytes(), []byte(`"level":"info"`)) {
		t.Error("info severity should log at info level")
	}
}

func TestLogChannel_Send_CriticalSeverity(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	c := &LogChannel{Logger: zerolog.New(&buf)}

	_ = c.Send(context.Background(), Payload{Severity: "critical"})

	if !bytes.Contains(buf.Bytes(), []byte(`"level":"error"`)) {
		t.Error("critical severity should log at error level")
	}
}

func TestLogChannel_Send_WarningSeverity(t *testing.T) {
	t.Parallel()
	var buf bytes.Buffer
	c := &LogChannel{Logger: zerolog.New(&buf)}

	_ = c.Send(context.Background(), Payload{Severity: "warning"})

	if !bytes.Contains(buf.Bytes(), []byte(`"level":"warn"`)) {
		t.Error("warning severity should log at warn level")
	}
}

// WebhookChannel

func TestWebhookChannel_Name(t *testing.T) {
	t.Parallel()
	c := &WebhookChannel{}
	if c.Name() != "webhook" {
		t.Errorf("WebhookChannel.Name() = %q, want %q", c.Name(), "webhook")
	}
}

func TestWebhookChannel_Send_Success(t *testing.T) {
	t.Parallel()

	var receivedBody []byte
	var receivedHeaders http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedHeaders = r.Header
		receivedBody, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := &WebhookChannel{
		URL:           srv.URL,
		Headers:       map[string]string{"X-Custom": "test-value"},
		Client:        srv.Client(),
		Logger:        zerolog.Nop(),
		SkipSSRFCheck: true,
	}

	payload := Payload{
		ID:       "wh-1",
		Severity: "warning",
		Title:    "Webhook Test",
		Message:  "test message",
	}

	err := c.Send(context.Background(), payload)
	if err != nil {
		t.Fatalf("Send returned error: %v", err)
	}

	var received Payload
	if err := json.Unmarshal(receivedBody, &received); err != nil {
		t.Fatalf("failed to unmarshal received body: %v", err)
	}
	if received.ID != "wh-1" {
		t.Errorf("received payload ID = %q, want %q", received.ID, "wh-1")
	}
	if receivedHeaders.Get("X-Custom") != "test-value" {
		t.Errorf("custom header = %q, want %q", receivedHeaders.Get("X-Custom"), "test-value")
	}
	if receivedHeaders.Get("Content-Type") != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", receivedHeaders.Get("Content-Type"))
	}
}

func TestWebhookChannel_Send_ServerError(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		fmt.Fprintln(w, "upstream error")
	}))
	defer srv.Close()

	c := &WebhookChannel{
		URL:           srv.URL,
		Client:        srv.Client(),
		Logger:        zerolog.Nop(),
		SkipSSRFCheck: true,
	}

	err := c.Send(context.Background(), Payload{ID: "wh-err"})
	if err == nil {
		t.Fatal("expected error for 502 response")
	}
	if !bytes.Contains([]byte(err.Error()), []byte("502")) {
		t.Errorf("error should mention status code 502: %v", err)
	}
}

func TestWebhookChannel_Send_ConnectionRefused(t *testing.T) {
	t.Parallel()
	c := &WebhookChannel{
		URL:           "http://127.0.0.1:1",
		Client:        &http.Client{Timeout: 1 * time.Second},
		Logger:        zerolog.Nop(),
		SkipSSRFCheck: true,
	}

	err := c.Send(context.Background(), Payload{})
	if err == nil {
		t.Fatal("expected network error")
	}
}

func TestWebhookChannel_DefaultClientRefusesLoopback(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	c := &WebhookChannel{
		URL:           srv.URL,
		Client:        nil,
		Logger:        zerolog.Nop(),
		SkipSSRFCheck: true,
	}

	// Even with the URL check skipped, the default client refuses to
	// connect to a loopback address.
	err := c.Send(context.Background(), Payload{})
	if err == nil || !strings.Contains(err.Error(), "not allowed") {
		t.Fatalf("Send to loopback with default client: err = %v, want connection refused by guard", err)
	}
}

// SlackChannel

func TestSlackChannel_Name(t *testing.T) {
	t.Parallel()
	c := &SlackChannel{}
	if c.Name() != "slack" {
		t.Errorf("SlackChannel.Name() = %q, want %q", c.Name(), "slack")
	}
}

func TestSlackChannel_Send_SeverityColors(t *testing.T) {
	t.Parallel()
	tests := []struct {
		severity string
		color    string
	}{
		{"critical", "#ff0000"},
		{"warning", "#ffa500"},
		{"info", "#36a64f"},
	}

	for _, tt := range tests {
		t.Run(tt.severity, func(t *testing.T) {
			t.Parallel()
			var receivedBody []byte
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				receivedBody, _ = io.ReadAll(r.Body)
				w.WriteHeader(http.StatusOK)
			}))
			defer srv.Close()

			c := &SlackChannel{
				WebhookURL:    srv.URL,
				Client:        srv.Client(),
				Logger:        zerolog.Nop(),
				SkipSSRFCheck: true,
			}

			err := c.Send(context.Background(), Payload{
				Severity:  tt.severity,
				Title:     "Test",
				Message:   "msg",
				Timestamp: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC),
			})
			if err != nil {
				t.Fatalf("Send returned error: %v", err)
			}

			if !bytes.Contains(receivedBody, []byte(tt.color)) {
				t.Errorf("expected color %q in Slack payload for severity %q", tt.color, tt.severity)
			}
		})
	}
}

// Mock helpers for Manager tests (shared across files).

type mockChannel struct {
	name     string
	sendFunc func(ctx context.Context, p Payload) error
	count    atomic.Int32
}

func (m *mockChannel) Name() string { return m.name }

func (m *mockChannel) Send(ctx context.Context, p Payload) error {
	m.count.Add(1)
	if m.sendFunc != nil {
		return m.sendFunc(ctx, p)
	}
	return nil
}

// validateWebhookURL - channels.go

func TestValidateWebhookURL(t *testing.T) {
	t.Parallel()

	t.Run("valid https URL", func(t *testing.T) {
		// Use a well-known public hostname that will resolve.
		err := validateWebhookURL("https://example.com/webhook")
		// May fail if DNS resolution fails in CI, so just check scheme is accepted.
		if err != nil && !strings.Contains(err.Error(), "resolve") {
			t.Errorf("unexpected error: %v", err)
		}
	})

	t.Run("invalid scheme ftp", func(t *testing.T) {
		err := validateWebhookURL("ftp://evil.example.com/data")
		if err == nil {
			t.Error("expected error for ftp scheme")
		}
	})

	t.Run("invalid scheme javascript", func(t *testing.T) {
		err := validateWebhookURL("javascript:alert(1)")
		if err == nil {
			t.Error("expected error for javascript scheme")
		}
	})

	t.Run("cloud metadata blocked", func(t *testing.T) {
		err := validateWebhookURL("http://169.254.169.254/latest/meta-data/")
		if err == nil {
			t.Error("expected error for cloud metadata endpoint")
		}
	})

	t.Run("google metadata blocked", func(t *testing.T) {
		err := validateWebhookURL("http://metadata.google.internal/computeMetadata/v1/")
		if err == nil || !strings.Contains(err.Error(), "metadata") {
			t.Errorf("expected metadata error, got: %v", err)
		}
	})

	t.Run("empty URL", func(t *testing.T) {
		err := validateWebhookURL("")
		if err == nil {
			t.Error("expected error for empty URL")
		}
	})
}

// failingTransport fails every request, as a timeout or a refused
// connection does.
type failingTransport struct{}

func (failingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, fmt.Errorf("dial tcp: connection refused")
}

// A webhook's path and query are its secret: a failed send names the site
// only, since the manager logs the error.
func TestChannels_FailedSendNamesTheSiteOnly(t *testing.T) {
	t.Parallel()
	client := &http.Client{Transport: failingTransport{}}
	for _, c := range []Channel{
		&SlackChannel{WebhookURL: "https://hooks.slack.com/services/T0000/B0000/XXXXSECRETXXXX", Client: client, Logger: zerolog.Nop(), SkipSSRFCheck: true},
		&WebhookChannel{URL: "https://alerts.example.com/hook/SECRETPATH?token=SECRETTOKEN", Client: client, Logger: zerolog.Nop(), SkipSSRFCheck: true},
	} {
		err := c.Send(context.Background(), Payload{ID: "a"})
		if err == nil {
			t.Fatalf("%s: no error", c.Name())
		}
		if msg := err.Error(); strings.Contains(msg, "SECRET") || strings.Contains(msg, "/services/") || !strings.Contains(msg, "https://") {
			t.Errorf("%s: error %q, want the site only", c.Name(), msg)
		}
	}
	// A URL that doesn't parse is quoted by url.Parse too.
	c := &WebhookChannel{URL: "https://alerts.example.com/hook?token=SECRET\x7f", Logger: zerolog.Nop()}
	if err := c.Send(context.Background(), Payload{}); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Errorf("unparsable URL: error %v, want no secret", err)
	}
}

// The delivery's debug line names the site, not the URL.
func TestWebhookChannel_LogsTheSite(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	defer srv.Close()
	var logs bytes.Buffer
	c := &WebhookChannel{URL: srv.URL + "/hook?token=SECRETTOKEN", Client: srv.Client(), Logger: zerolog.New(&logs).Level(zerolog.DebugLevel), SkipSSRFCheck: true}
	if err := c.Send(context.Background(), Payload{ID: "a"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(logs.String(), "SECRET") || !strings.Contains(logs.String(), "delivered") {
		t.Errorf("log = %s, want the delivery without the token", logs.String())
	}
}
