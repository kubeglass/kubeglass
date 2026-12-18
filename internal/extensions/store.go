// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// Store serves one extensions file, reading it again when it changes, and
// writes it for Settings › Extensions.
type Store struct {
	path string

	mu      sync.Mutex
	modTime time.Time
	size    int64
	loaded  Loaded
	checked time.Time

	// saving keeps two saves from interleaving.
	saving sync.Mutex
}

// recheckAfter bounds how often the file is looked at.
var recheckAfter = 2 * time.Second

// keepBackups is how many copies of earlier versions Save keeps.
const keepBackups = 5

// NewStore returns a store for the file at path.
func NewStore(path string) *Store {
	return &Store{path: path, loaded: Loaded{Path: path}}
}

// Path is where the file is read from.
func (s *Store) Path() string { return s.path }

// Get returns the file as it is now.
func (s *Store) Get() Loaded {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Since(s.checked) < recheckAfter {
		return s.loaded
	}
	s.checked = time.Now()
	info, err := os.Stat(s.path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		s.loaded = Loaded{Path: s.path}
		s.modTime, s.size = time.Time{}, 0
		return s.loaded
	case err != nil:
		s.loaded = Loaded{Path: s.path, Found: true, Problems: []Problem{{Text: err.Error()}}}
		return s.loaded
	case info.ModTime().Equal(s.modTime) && info.Size() == s.size:
		return s.loaded
	case info.Size() > MaxSize:
		s.loaded = Loaded{Path: s.path, Found: true, Problems: []Problem{{Text: fmt.Sprintf("the file is larger than %d bytes", MaxSize)}}}
		return s.loaded
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		s.loaded = Loaded{Path: s.path, Found: true, Problems: []Problem{{Text: err.Error()}}}
		return s.loaded
	}
	f, problems := Parse(data)
	s.loaded = Loaded{Path: s.path, Found: true, Problems: problems, File: f}
	s.modTime, s.size = info.ModTime(), info.Size()
	return s.loaded
}

// reload makes the next Get read the file, whatever its time and size.
func (s *Store) reload() {
	s.mu.Lock()
	s.checked, s.modTime, s.size = time.Time{}, time.Time{}, 0
	s.mu.Unlock()
}

// Text is the file as it is on disk, for the editor.
type Text struct {
	Path    string `json:"path"`
	Found   bool   `json:"found"`
	Content string `json:"content"`
	// Hash names this version, so a save can tell when the file changed
	// under it; "" when there is no file.
	Hash string `json:"hash"`
	// NotWritable says why the file can't be written here, "" when it can.
	NotWritable string `json:"notWritable,omitempty"`
}

// Hash names a version of the file's content.
func Hash(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// Text reads the file as it is now.
func (s *Store) Text() (Text, error) {
	out := Text{Path: s.path}
	if err := writable(s.path); err != nil {
		out.NotWritable = err.Error()
	}
	info, err := os.Stat(s.path)
	if errors.Is(err, fs.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return out, fmt.Errorf("reading the extensions file: %w", err)
	}
	if info.Size() > MaxSize {
		return out, fmt.Errorf("the extensions file is larger than %d bytes", MaxSize)
	}
	data, err := os.ReadFile(s.path)
	if err != nil {
		return out, fmt.Errorf("reading the extensions file: %w", err)
	}
	out.Found, out.Content, out.Hash = true, string(data), Hash(data)
	return out, nil
}

// Why Save refuses.
var (
	// ErrChanged is a save of an edit made to a version the file no longer has.
	ErrChanged = errors.New("the extensions file changed since it was opened")
	// ErrNotWritable is a file KubeGlass can't write, as a ConfigMap mount.
	ErrNotWritable = errors.New("the extensions file can't be written here")
	// ErrTooLarge is content over MaxSize.
	ErrTooLarge = fmt.Errorf("the extensions file can't be larger than %d bytes", MaxSize)
)

// InvalidError is content with mistakes, which Save doesn't write.
type InvalidError struct {
	Problems []Problem
}

func (e *InvalidError) Error() string {
	return fmt.Sprintf("the extensions file has %d mistakes", len(e.Problems))
}

// Saved is what Save did.
type Saved struct {
	Loaded Loaded `json:"loaded"`
	// Hash names the version saved, for the next save.
	Hash string `json:"hash"`
	// Backup is the copy of the version it replaced, "" when there was none.
	Backup string `json:"backup,omitempty"`
}

// Save writes content as the file when it has no mistakes and the file is
// still the version baseHash names ("" for no file; any version when
// force). The version it replaces is kept beside it as
// <name>.<time>.bak, the last keepBackups of them. A symbolic link is
// followed, so the file it points to changes.
func (s *Store) Save(content []byte, baseHash string, force bool) (Saved, error) {
	if len(content) > MaxSize {
		return Saved{}, ErrTooLarge
	}
	if _, problems := Parse(content); len(problems) > 0 {
		return Saved{}, &InvalidError{Problems: problems}
	}
	s.saving.Lock()
	defer s.saving.Unlock()

	target := resolve(s.path)
	old, err := os.ReadFile(target) //nolint:gosec // G304: the configured extensions file
	switch {
	case errors.Is(err, fs.ErrNotExist):
		old = nil
		if !force && baseHash != "" {
			return Saved{}, ErrChanged
		}
	case err != nil:
		return Saved{}, fmt.Errorf("reading the extensions file: %w", err)
	case !force && Hash(old) != baseHash:
		return Saved{}, ErrChanged
	}

	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return Saved{}, notWritable(err)
	}
	var out Saved
	if old != nil {
		backup, err := backUp(target, old)
		if err != nil {
			return Saved{}, notWritable(err)
		}
		out.Backup = backup
	}
	if err := writeFile(target, content); err != nil {
		return Saved{}, notWritable(err)
	}
	s.reload()
	out.Loaded, out.Hash = s.Get(), Hash(content)
	return out, nil
}

func notWritable(err error) error {
	return fmt.Errorf("%w: %w", ErrNotWritable, err)
}

// resolve follows a symbolic link at path, so a dotfiles link stays a link.
func resolve(path string) string {
	if target, err := filepath.EvalSymlinks(path); err == nil {
		return target
	}
	return path
}

// backUp copies old beside target and drops the oldest copies.
func backUp(target string, old []byte) (string, error) {
	stamp := time.Now().UTC().Format("20060102T150405Z")
	backup := fmt.Sprintf("%s.%s.bak", target, stamp)
	for n := 2; ; n++ {
		if _, err := os.Lstat(backup); errors.Is(err, fs.ErrNotExist) {
			break
		}
		backup = fmt.Sprintf("%s.%s-%d.bak", target, stamp, n)
	}
	if err := os.WriteFile(backup, old, 0o600); err != nil { //nolint:gosec // G703: beside the configured extensions file
		return "", fmt.Errorf("backing up the extensions file: %w", err)
	}
	matches, err := filepath.Glob(globEscape(target) + ".*.bak")
	if err == nil && len(matches) > keepBackups {
		// The time in the name sorts as text.
		slices.Sort(matches)
		for _, m := range matches[:len(matches)-keepBackups] {
			_ = os.Remove(m)
		}
	}
	return backup, nil
}

// globEscape keeps a path's own *, ? and [ from being read as a pattern.
func globEscape(path string) string {
	r := strings.NewReplacer(`\`, `\\`, `*`, `\*`, `?`, `\?`, `[`, `\[`)
	return r.Replace(path)
}

// writeFile replaces target with content: a new file renamed into place,
// so a reader never sees half of it, or written in place where the name
// can't be replaced (a file mounted into a container).
func writeFile(target string, content []byte) error {
	mode := fs.FileMode(0o600)
	if info, err := os.Stat(target); err == nil {
		mode = info.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(target), "."+filepath.Base(target)+".tmp-*")
	if err == nil {
		name := tmp.Name()
		_, err = tmp.Write(content)
		if err == nil {
			err = tmp.Sync()
		}
		if cerr := tmp.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			err = os.Chmod(name, mode)
		}
		if err == nil {
			err = os.Rename(name, target)
		}
		if err == nil {
			return nil
		}
		_ = os.Remove(name)
	}
	if werr := os.WriteFile(target, content, mode); werr != nil {
		return fmt.Errorf("writing the extensions file: %w", werr)
	}
	return nil
}

// writable says why the file at path can't be written, or nil when it can.
func writable(path string) error {
	target := resolve(path)
	f, err := os.OpenFile(target, os.O_WRONLY, 0) //nolint:gosec // G304: the configured extensions file, opened and closed to test it
	if err == nil {
		return f.Close()
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	// No file yet: the nearest folder that exists must take a new one.
	for dir := filepath.Dir(target); ; dir = filepath.Dir(dir) {
		info, err := os.Stat(dir)
		if err == nil {
			if !info.IsDir() {
				return fmt.Errorf("%s isn't a folder", dir)
			}
			probe, err := os.CreateTemp(dir, ".kubeglass-check-*")
			if err != nil {
				return err
			}
			name := probe.Name()
			_ = probe.Close()
			return os.Remove(name)
		}
		if parent := filepath.Dir(dir); parent == dir {
			return err
		}
	}
}
