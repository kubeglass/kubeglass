// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package extensions

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSaveWritesTheFileAndKeepsTheOldOne(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "conf", "extensions.yaml")
	s := NewStore(path)

	text, err := s.Text()
	if err != nil || text.Found || text.Hash != "" || text.NotWritable != "" {
		t.Fatalf("no file yet: %+v, %v", text, err)
	}
	first := []byte("aliases:\n  dp: deployments\n")
	saved, err := s.Save(first, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if saved.Backup != "" || saved.Loaded.Aliases["dp"] != "deployments" || saved.Hash != Hash(first) {
		t.Errorf("first save: %+v", saved)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("the new file should be the user's alone: %v, %v", info, err)
	}

	// The next save starts from the first one's hash and backs it up.
	second := []byte("aliases:\n  dp: deployments\n  cm: configmaps\n")
	saved, err = s.Save(second, Hash(first), false)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.Loaded.Aliases) != 2 {
		t.Errorf("Get after the save should see it at once: %+v", saved.Loaded)
	}
	if b, err := os.ReadFile(saved.Backup); err != nil || !bytes.Equal(b, first) {
		t.Errorf("backup %q holds %q, %v", saved.Backup, b, err)
	}

	// A save from an older version is refused, unless forced.
	if _, err := s.Save([]byte("aliases: {}\n"), Hash(first), false); !errors.Is(err, ErrChanged) {
		t.Errorf("a stale save: %v, want ErrChanged", err)
	}
	if _, err := s.Save([]byte("aliases:\n  po: pods\n"), Hash(first), true); err != nil {
		t.Errorf("a forced save: %v", err)
	}

	// Content with mistakes isn't written.
	text, _ = s.Text()
	_, err = s.Save([]byte("actoins: []\n"), text.Hash, false)
	if invalid, ok := errors.AsType[*InvalidError](err); !ok || len(invalid.Problems) != 1 {
		t.Errorf("a file with a mistake: %v", err)
	}
	if b, _ := os.ReadFile(path); !strings.Contains(string(b), "po: pods") {
		t.Errorf("the file changed after a refused save: %q", b)
	}
}

func TestSaveKeepsTheLastFiveBackups(t *testing.T) {
	path := filepath.Join(t.TempDir(), "extensions.yaml")
	s := NewStore(path)
	hash := ""
	for i := range 8 {
		content := []byte("aliases:\n  a" + string(rune('a'+i)) + ": pods\n")
		if _, err := s.Save(content, hash, false); err != nil {
			t.Fatal(err)
		}
		hash = Hash(content)
	}
	backups, _ := filepath.Glob(path + ".*.bak")
	if len(backups) != keepBackups {
		t.Errorf("%d backups, want %d: %v", len(backups), keepBackups, backups)
	}
}

func TestSaveFollowsASymbolicLink(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "dotfiles", "extensions.yaml")
	if err := os.MkdirAll(filepath.Dir(real), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(real, []byte("aliases:\n  dp: deployments\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "extensions.yaml")
	if err := os.Symlink(real, link); err != nil {
		t.Skip("no symbolic links here:", err)
	}
	s := NewStore(link)
	text, _ := s.Text()
	if _, err := s.Save([]byte("aliases:\n  po: pods\n"), text.Hash, false); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(link); err != nil || info.Mode()&os.ModeSymlink == 0 {
		t.Errorf("the link was replaced: %v, %v", info, err)
	}
	if b, _ := os.ReadFile(real); string(b) != "aliases:\n  po: pods\n" {
		t.Errorf("the linked file holds %q", b)
	}
	if info, _ := os.Stat(real); info.Mode().Perm() != 0o644 {
		t.Errorf("the file's mode changed to %v", info.Mode().Perm())
	}
}

func TestSaveSaysWhenTheFileCantBeWritten(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder this user can't write")
	}
	dir := t.TempDir()
	path := filepath.Join(dir, "extensions.yaml")
	if err := os.WriteFile(path, []byte("aliases: {}\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	s := NewStore(path)
	text, err := s.Text()
	if err != nil || text.NotWritable == "" {
		t.Errorf("a read-only file should say so: %+v, %v", text, err)
	}
	if _, err := s.Save([]byte("aliases:\n  po: pods\n"), text.Hash, false); !errors.Is(err, ErrNotWritable) {
		t.Errorf("saving a read-only file: %v, want ErrNotWritable", err)
	}
}
