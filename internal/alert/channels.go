// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package alert

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/rs/zerolog"

	"github.com/kubeglass/kubeglass/internal/util"
)

// validateWebhookURL rejects URLs that are clearly not public webhooks, so a
// bad setting fails with a readable message. The HTTP client does the real
// enforcement when it connects (see util.PublicHTTPClient), which also covers
// hostnames that resolve to internal addresses.
func validateWebhookURL(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid webhook URL: %w", withSite(err))
	}

	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("webhook URL scheme %q is not allowed (only http/https)", scheme)
	}

	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("webhook URL has no host")
	}
	if host == "metadata.google.internal" {
		return fmt.Errorf("webhook URL %q targets a cloud metadata endpoint", host)
	}
	if addr, err := netip.ParseAddr(host); err == nil && !util.IsPublicAddr(addr) {
		return fmt.Errorf("webhook URL points at non-public address %s", host)
	}
	return nil
}

// withSite returns err with the URL a *url.Error quotes cut to its site
// (scheme://host/…): a webhook's path or query is its secret, and errors
// from net/http and net/url, which the manager logs, quote all of it.
func withSite(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		ue.URL = util.SiteOf(ue.URL)
	}
	return err
}

// defaultHTTPClient is shared by alert channels that have no Client set. It
// only connects to public addresses.
var defaultHTTPClient = util.PublicHTTPClient(10 * time.Second)

// Channel is the interface implemented by all notification channels.
type Channel interface {
	// Name returns the channel identifier (e.g. "log", "webhook", "slack").
	Name() string

	// Send delivers an alert payload to the channel.
	Send(ctx context.Context, payload Payload) error
}

// Payload is the channel-agnostic alert representation sent to channels.
type Payload struct {
	ID        string    `json:"id"`
	Timestamp time.Time `json:"timestamp"`
	Severity  string    `json:"severity"`
	Type      string    `json:"type"`
	Title     string    `json:"title"`
	Message   string    `json:"message"`
	Clusters  []string  `json:"clusters,omitempty"`
	Resource  string    `json:"resource,omitempty"`
	PolicyRef string    `json:"policyRef,omitempty"`
}

// LogChannel - writes alerts to the structured logger.

// LogChannel writes alerts as structured log entries. Always enabled as the
// baseline notification mechanism.
type LogChannel struct {
	Logger zerolog.Logger
}

// Name implements [Channel].
func (c *LogChannel) Name() string { return "log" }

// Send implements [Channel].
func (c *LogChannel) Send(_ context.Context, p Payload) error {
	event := c.Logger.Info()
	switch p.Severity {
	case "critical":
		event = c.Logger.Error()
	case "warning":
		event = c.Logger.Warn()
	}

	event.
		Str("alertID", p.ID).
		Str("severity", p.Severity).
		Str("type", p.Type).
		Str("title", p.Title).
		Strs("clusters", p.Clusters).
		Str("resource", p.Resource).
		Msg(p.Message)

	return nil
}

// WebhookChannel - posts alerts as JSON to a configurable URL.

// WebhookChannel dispatches alert payloads as HTTP POST requests to a
// configured URL. Supports optional custom headers (e.g. Authorization).
type WebhookChannel struct {
	URL           string
	Headers       map[string]string
	Client        *http.Client
	Logger        zerolog.Logger
	SkipSSRFCheck bool // testing only - bypasses URL validation
}

// Name implements [Channel].
func (c *WebhookChannel) Name() string { return "webhook" }

// Send implements [Channel].
func (c *WebhookChannel) Send(ctx context.Context, p Payload) error {
	if !c.SkipSSRFCheck {
		if err := validateWebhookURL(c.URL); err != nil {
			return fmt.Errorf("webhook SSRF check: %w", err)
		}
	}

	body, err := json.Marshal(p)
	if err != nil {
		return fmt.Errorf("marshal webhook payload: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("create webhook request: %w", withSite(err))
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range c.Headers {
		req.Header.Set(k, v)
	}

	client := c.Client
	if client == nil {
		client = defaultHTTPClient
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("send webhook: %w", withSite(err))
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body) // drain for connection reuse
		resp.Body.Close()
	}()

	if resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("webhook returned status %d: %s", resp.StatusCode, string(errBody))
	}

	c.Logger.Debug().
		Str("site", util.SiteOf(c.URL)).
		Int("status", resp.StatusCode).
		Str("alertID", p.ID).
		Msg("Webhook alert delivered")

	return nil
}

// SlackChannel - posts alerts to a Slack incoming webhook.

// SlackChannel sends alerts to Slack via an incoming webhook URL.
type SlackChannel struct {
	WebhookURL    string
	Client        *http.Client
	Logger        zerolog.Logger
	SkipSSRFCheck bool // testing only - bypasses URL validation
}

// Name implements [Channel].
func (c *SlackChannel) Name() string { return "slack" }

// Send implements [Channel].
func (c *SlackChannel) Send(ctx context.Context, p Payload) error {
	if !c.SkipSSRFCheck {
		if err := validateWebhookURL(c.WebhookURL); err != nil {
			return fmt.Errorf("slack webhook SSRF check: %w", err)
		}
	}

	// Build a simple Slack message with severity color.
	color := "#36a64f" // green (info)
	switch p.Severity {
	case "critical":
		color = "#ff0000"
	case "warning":
		color = "#ffa500"
	}

	slackPayload := map[string]any{
		"attachments": []map[string]any{
			{
				"color":  color,
				"title":  fmt.Sprintf("[%s] %s", p.Severity, p.Title),
				"text":   p.Message,
				"footer": fmt.Sprintf("KubeGlass | %s", p.Timestamp.Format(time.RFC3339)),
				"fields": []map[string]any{
					{"title": "Type", "value": p.Type, "short": true},
					{"title": "Resource", "value": p.Resource, "short": true},
				},
			},
		},
	}

	body, err := json.Marshal(slackPayload)
	if err != nil {
		return fmt.Errorf("marshal slack payload: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.WebhookURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("create slack request: %w", withSite(err))
	}
	req.Header.Set("Content-Type", "application/json")

	client := c.Client
	if client == nil {
		client = defaultHTTPClient
	}

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("send slack webhook: %w", withSite(err))
	}
	defer func() {
		_, _ = io.Copy(io.Discard, resp.Body) // drain for connection reuse
		resp.Body.Close()
	}()

	if resp.StatusCode >= 300 {
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("slack webhook returned status %d: %s", resp.StatusCode, string(errBody))
	}

	c.Logger.Debug().
		Str("alertID", p.ID).
		Msg("Slack alert delivered")

	return nil
}

// Static returns a channel source for NewManager that always yields channels.
func Static(channels ...Channel) func() []Channel {
	return func() []Channel { return channels }
}
