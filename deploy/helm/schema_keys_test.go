// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package helm_test

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

// Every value the schema takes is used by a template that installs
// something (NOTES.txt doesn't count), so the chart takes no value that
// does nothing.
func TestChart_EveryValueTheSchemaTakesIsUsed(t *testing.T) {
	raw, err := os.ReadFile("kubeglass/values.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema schemaNode
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	ref := regexp.MustCompile(`\.Values\.([A-Za-z0-9_.]+)`)
	var used []string
	err = filepath.WalkDir("kubeglass/templates", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || d.Name() == "NOTES.txt" {
			return err
		}
		text, err := os.ReadFile(path)
		for _, m := range ref.FindAllStringSubmatch(string(text), -1) {
			used = append(used, m[1])
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	var unused []string
	for _, key := range schema.keys("") {
		if !slices.ContainsFunc(used, func(u string) bool {
			// A template that reads a key reads what is under it too
			// (toYaml), and one that reads under a key uses the key.
			return u == key || strings.HasPrefix(key, u+".") || strings.HasPrefix(u, key+".")
		}) {
			unused = append(unused, key)
		}
	}
	if len(unused) > 0 {
		t.Errorf("no template uses these values the schema takes: %s", strings.Join(unused, ", "))
	}
}

// schemaNode is the part of a JSON schema that names an object's keys.
type schemaNode struct {
	Properties map[string]schemaNode `json:"properties"`
}

// keys are the dotted paths of every key under n, sorted.
func (n schemaNode) keys(prefix string) []string {
	var out []string
	for name, child := range n.Properties {
		key := prefix + name
		out = append(out, key)
		out = append(out, child.keys(key+".")...)
	}
	slices.Sort(out)
	return out
}
