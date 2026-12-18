// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"testing"
)

var kebabCase = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

func TestQueryPresets_IDsAreUniqueKebabCase(t *testing.T) {
	t.Parallel()
	seen := map[string]bool{}
	for _, p := range queryPresets() {
		if !kebabCase.MatchString(p.ID) {
			t.Errorf("preset %q: id %q is not kebab-case", p.Name, p.ID)
		}
		if seen[p.ID] {
			t.Errorf("preset id %q is used twice", p.ID)
		}
		seen[p.ID] = true
	}
}

// The web UI names presets from metricsExplorer.preset.<id> in its own
// messages and falls back to the server's English, so the two must agree.
func TestQueryPresets_MatchWebEnglishMessages(t *testing.T) {
	t.Parallel()
	raw, err := os.ReadFile(filepath.Join("..", "..", "web", "src", "i18n", "locales", "en.json"))
	if err != nil {
		t.Fatalf("read en.json: %v", err)
	}
	var messages struct {
		MetricsExplorer struct {
			Preset map[string]map[string]string `json:"preset"`
		} `json:"metricsExplorer"`
	}
	if err := json.Unmarshal(raw, &messages); err != nil {
		t.Fatalf("parse en.json: %v", err)
	}
	keys := messages.MetricsExplorer.Preset

	ids := map[string]bool{}
	for _, p := range queryPresets() {
		ids[p.ID] = true
		msg, ok := keys[p.ID]
		if !ok {
			t.Errorf("en.json has no metricsExplorer.preset.%s", p.ID)
			continue
		}
		if msg["name"] != p.Name {
			t.Errorf("metricsExplorer.preset.%s.name = %q, server says %q", p.ID, msg["name"], p.Name)
		}
		if msg["description"] != p.Description {
			t.Errorf("metricsExplorer.preset.%s.description = %q, server says %q", p.ID, msg["description"], p.Description)
		}
		for k := range msg {
			if k != "name" && k != "description" {
				t.Errorf("metricsExplorer.preset.%s.%s is not a preset field", p.ID, k)
			}
		}
	}

	var extra []string
	for id := range keys {
		if !ids[id] {
			extra = append(extra, id)
		}
	}
	sort.Strings(extra)
	for _, id := range extra {
		t.Errorf("en.json has metricsExplorer.preset.%s but the server has no such preset", id)
	}
}
