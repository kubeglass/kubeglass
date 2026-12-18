// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"bytes"

	yamlv3 "go.yaml.in/yaml/v3"
)

// lineIndex finds where things are in the file, so a problem can point at
// its line in the editor.
type lineIndex struct {
	root *yamlv3.Node
}

// newLineIndex parses data as YAML nodes; the error is a syntax error.
func newLineIndex(data []byte) (lineIndex, error) {
	var doc yamlv3.Node
	if err := yamlv3.Unmarshal(data, &doc); err != nil {
		return lineIndex{}, err
	}
	if doc.Kind == yamlv3.DocumentNode && len(doc.Content) > 0 {
		return lineIndex{root: doc.Content[0]}, nil
	}
	return lineIndex{}, nil
}

// at is the line of the node at path (mapping keys as strings, list
// positions as ints), or of the deepest part of it that exists; 0 when
// not even the first does.
func (ix lineIndex) at(path ...any) int {
	n, line := ix.root, 0
	for _, step := range path {
		if n == nil {
			break
		}
		next, at := child(n, step)
		if next == nil {
			break
		}
		n, line = next, at
	}
	return line
}

// child is the node under n at step, and the line it starts on: a key's
// line for a mapping entry, the item's for a list.
func child(n *yamlv3.Node, step any) (*yamlv3.Node, int) {
	switch s := step.(type) {
	case string:
		if n.Kind != yamlv3.MappingNode {
			return nil, 0
		}
		for i := 0; i+1 < len(n.Content); i += 2 {
			if n.Content[i].Value == s {
				return n.Content[i+1], n.Content[i].Line
			}
		}
	case int:
		if n.Kind == yamlv3.SequenceNode && s >= 0 && s < len(n.Content) {
			return n.Content[s], n.Content[s].Line
		}
	}
	return nil, 0
}

// key is the line of the first mapping key named name, anywhere.
func (ix lineIndex) key(name string) int {
	var find func(n *yamlv3.Node) int
	find = func(n *yamlv3.Node) int {
		if n == nil {
			return 0
		}
		if n.Kind == yamlv3.MappingNode {
			for i := 0; i+1 < len(n.Content); i += 2 {
				if n.Content[i].Value == name {
					return n.Content[i].Line
				}
			}
		}
		for _, c := range n.Content {
			if line := find(c); line > 0 {
				return line
			}
		}
		return 0
	}
	return find(ix.root)
}

// brokenLine is the line a YAML syntax mistake is on, or 0. yaml.v3 names
// the line where the block around the mistake starts (the "links:" above
// a bad entry), so this looks for the fewest leading lines that don't
// parse. A list or quoted text cut off halfway doesn't parse either, so
// the answer can be early inside one; callers keep yaml.v3's line when
// it is later.
func brokenLine(data []byte) int {
	lines := bytes.SplitAfter(data, []byte("\n"))
	fails := func(n int) bool {
		var doc yamlv3.Node
		return yamlv3.Unmarshal(bytes.Join(lines[:n], nil), &doc) != nil
	}
	if !fails(len(lines)) {
		return 0
	}
	lo, hi := 1, len(lines)
	for lo < hi {
		mid := (lo + hi) / 2
		if fails(mid) {
			hi = mid
		} else {
			lo = mid + 1
		}
	}
	return lo
}
