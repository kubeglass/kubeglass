// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package login

import (
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/kubeglass/kubeglass/internal/config"
)

// keyFileName is the file in the data directory that holds a generated
// session key.
const keyFileName = "session.key"

// LoadKey returns the key that seals sessions: configured (session_key,
// base64) when set, otherwise the one in dataDir/session.key, which is
// created with 0600 permissions the first time.
func LoadKey(configured, dataDir string) ([]byte, error) {
	if configured != "" {
		return config.DecodeSessionKey(configured)
	}
	if dataDir == "" {
		return nil, errors.New("login: no session key and no data directory to keep one in")
	}
	path := filepath.Join(dataDir, keyFileName)
	data, err := os.ReadFile(path) //nolint:gosec // G304: the data directory from KubeGlass's configuration
	if err == nil {
		key, err := config.DecodeSessionKey(strings.TrimSpace(string(data)))
		if err != nil {
			return nil, fmt.Errorf("login: %s: %w", path, err)
		}
		return key, nil
	}
	if !errors.Is(err, fs.ErrNotExist) {
		return nil, fmt.Errorf("login: read %s: %w", path, err)
	}

	key := make([]byte, 32)
	_, _ = rand.Read(key)
	if err := os.MkdirAll(dataDir, 0o750); err != nil {
		return nil, fmt.Errorf("login: create %s: %w", dataDir, err)
	}
	// O_EXCL: if another process wrote a key meanwhile, use that one.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // G304: the data directory from KubeGlass's configuration
	if errors.Is(err, fs.ErrExist) {
		return LoadKey("", dataDir)
	}
	if err != nil {
		return nil, fmt.Errorf("login: create %s: %w", path, err)
	}
	_, werr := f.WriteString(base64.StdEncoding.EncodeToString(key) + "\n")
	cerr := f.Close()
	if err := errors.Join(werr, cerr); err != nil {
		_ = os.Remove(path)
		return nil, fmt.Errorf("login: write %s: %w", path, err)
	}
	return key, nil
}
