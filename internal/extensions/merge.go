// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"bytes"
	"fmt"
	"maps"
	"slices"

	yamlv3 "go.yaml.in/yaml/v3"
)

// Merge adds add's actions, hotkeys and aliases to the extensions file
// content, keeping its comments and the order of what is there, and
// returns the new text.
func Merge(content []byte, add File) ([]byte, error) {
	var doc yamlv3.Node
	if err := yamlv3.Unmarshal(content, &doc); err != nil {
		return nil, fmt.Errorf("reading the extensions file: %w", err)
	}
	if doc.Kind != yamlv3.DocumentNode || len(doc.Content) == 0 {
		doc = yamlv3.Node{Kind: yamlv3.DocumentNode, Content: []*yamlv3.Node{{Kind: yamlv3.MappingNode}}}
	}
	root := doc.Content[0]
	if root.Kind != yamlv3.MappingNode {
		return nil, fmt.Errorf("the extensions file isn't a mapping of sections")
	}
	if len(add.Actions) > 0 {
		list := section(root, "actions", yamlv3.SequenceNode)
		for _, a := range add.Actions {
			list.Content = append(list.Content, actionNode(a))
		}
	}
	if len(add.Hotkeys) > 0 {
		m := section(root, "hotkeys", yamlv3.MappingNode)
		for _, key := range slices.Sorted(maps.Keys(add.Hotkeys)) {
			m.Content = append(m.Content, scalar(key), hotkeyNode(add.Hotkeys[key]))
		}
	}
	if len(add.Aliases) > 0 {
		m := section(root, "aliases", yamlv3.MappingNode)
		for _, name := range slices.Sorted(maps.Keys(add.Aliases)) {
			m.Content = append(m.Content, scalar(name), scalar(add.Aliases[name]))
		}
	}
	return encode(&doc)
}

// section is root's value for key, added at the end when it isn't there.
func section(root *yamlv3.Node, key string, kind yamlv3.Kind) *yamlv3.Node {
	for i := 0; i+1 < len(root.Content); i += 2 {
		if root.Content[i].Value == key {
			v := root.Content[i+1]
			// "actions:" with nothing after it is null; make it the list.
			if v.Kind == yamlv3.ScalarNode && (v.Tag == "!!null" || v.Value == "") {
				*v = yamlv3.Node{Kind: kind}
			}
			return v
		}
	}
	v := &yamlv3.Node{Kind: kind}
	root.Content = append(root.Content, scalar(key), v)
	return v
}

func scalar(s string) *yamlv3.Node {
	n := &yamlv3.Node{Kind: yamlv3.ScalarNode, Tag: "!!str", Value: s}
	// A command starting with ":" reads as YAML otherwise.
	if len(s) > 0 && (s[0] == ':' || s[0] == '*' || s[0] == '{') {
		n.Style = yamlv3.DoubleQuotedStyle
	}
	return n
}

func mapping(pairs ...*yamlv3.Node) *yamlv3.Node {
	return &yamlv3.Node{Kind: yamlv3.MappingNode, Content: pairs}
}

func flowList(items []string) *yamlv3.Node {
	n := &yamlv3.Node{Kind: yamlv3.SequenceNode, Style: yamlv3.FlowStyle}
	for _, s := range items {
		n.Content = append(n.Content, scalar(s))
	}
	return n
}

func actionNode(a Action) *yamlv3.Node {
	n := mapping(scalar("name"), scalar(a.Name), scalar("kinds"), flowList(a.Kinds))
	if a.URL != "" {
		n.Content = append(n.Content, scalar("url"), scalar(a.URL))
	}
	if a.Command != "" {
		n.Content = append(n.Content, scalar("command"), scalar(a.Command))
	}
	if a.Key != "" {
		n.Content = append(n.Content, scalar("key"), scalar(a.Key))
	}
	return n
}

func hotkeyNode(h Hotkey) *yamlv3.Node {
	if h.Description == "" {
		return scalar(h.Command)
	}
	return mapping(scalar("command"), scalar(h.Command), scalar("description"), scalar(h.Description))
}

func encode(n *yamlv3.Node) ([]byte, error) {
	var b bytes.Buffer
	enc := yamlv3.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(n); err != nil {
		return nil, fmt.Errorf("writing the extensions file: %w", err)
	}
	if err := enc.Close(); err != nil {
		return nil, fmt.Errorf("writing the extensions file: %w", err)
	}
	return b.Bytes(), nil
}

// resultYAML writes one entry as the extensions file would have it, for
// the import's preview.
func resultYAML(sectionName string, entry *yamlv3.Node, key string) string {
	var value *yamlv3.Node
	if key == "" {
		value = &yamlv3.Node{Kind: yamlv3.SequenceNode, Content: []*yamlv3.Node{entry}}
	} else {
		value = mapping(scalar(key), entry)
	}
	b, err := encode(mapping(scalar(sectionName), value))
	if err != nil {
		return ""
	}
	return string(b)
}
