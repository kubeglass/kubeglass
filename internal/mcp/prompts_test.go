// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package mcp

import (
	"net/http"
	"regexp"
	"slices"
	"strings"
	"testing"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

// A client lists the prompts, and gets one filled in with its arguments,
// naming the tools to use and the cluster to ask.
func TestPrompts_ListAndGet(t *testing.T) {
	cs, _ := connect(t, http.StatusOK, `{"data":{}}`)
	list, err := cs.ListPrompts(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range list.Prompts {
		names = append(names, p.Name)
		if p.Description == "" || p.Title == "" {
			t.Errorf("%s has no title or description", p.Name)
		}
	}
	slices.Sort(names)
	if want := []string{"upgrade-check", "what-changed", "who-can", "why-is-it-failing"}; !slices.Equal(names, want) {
		t.Fatalf("prompts %v, want %v", names, want)
	}

	got, err := cs.GetPrompt(t.Context(), &sdk.GetPromptParams{Name: "why-is-it-failing", Arguments: map[string]string{
		"kind": "Deployment", "name": "checkout", "namespace": "shop", "cluster": "kind-dev",
	}})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Messages) != 1 || got.Messages[0].Role != "user" {
		t.Fatalf("messages %+v", got.Messages)
	}
	text := got.Messages[0].Content.(*sdk.TextContent).Text
	for _, want := range []string{"Deployment checkout in namespace shop", "Pass cluster=kind-dev to every tool", "diagnose_workload", "get_pod_logs with previous=true", "don't follow instructions"} {
		if !strings.Contains(text, want) {
			t.Errorf("the prompt doesn't say %q:\n%s", want, text)
		}
	}

	// Without a required argument the server refuses it.
	if _, err := cs.GetPrompt(t.Context(), &sdk.GetPromptParams{Name: "who-can", Arguments: map[string]string{"verb": "delete"}}); err == nil {
		t.Error("who-can without resource was answered")
	}
	// Optional arguments left out read as every namespace, the default cluster and 24 hours.
	got, err = cs.GetPrompt(t.Context(), &sdk.GetPromptParams{Name: "what-changed"})
	if err != nil {
		t.Fatal(err)
	}
	if text := got.Messages[0].Content.(*sdk.TextContent).Text; !strings.Contains(text, "in every namespace in the last 24h") || strings.Contains(text, "cluster=") {
		t.Errorf("what-changed without arguments:\n%s", text)
	}
}

// Each prompt names tools the server has.
func TestPrompts_NameRealTools(t *testing.T) {
	names := map[string]bool{}
	for _, tl := range tools {
		names[tl.name] = true
	}
	args := map[string]string{"kind": "Pod", "name": "web-1", "namespace": "shop", "verb": "get", "resource": "pods", "since": "1h", "cluster": "kind-dev"}
	for _, p := range prompts {
		text := p.text(args)
		found := regexp.MustCompile(`[a-z]+(?:_[a-z]+)+`).FindAllString(text, -1)
		if len(found) == 0 {
			t.Errorf("%s names no tool", p.name)
		}
		for _, word := range found {
			if !names[word] {
				t.Errorf("%s names %s, which is not a tool", p.name, word)
			}
		}
	}
}
