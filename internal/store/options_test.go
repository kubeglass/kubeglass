// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package store

import (
	"testing"

	"github.com/rs/zerolog"
)

// WithLogger option

func TestWithLogger(t *testing.T) {
	t.Parallel()

	logger := zerolog.Nop()
	s, err := Open(t.TempDir(), WithLogger(logger))
	if err != nil {
		t.Fatalf("Open() error = %v", err)
	}
	defer s.Close()

	// Verify the logger was applied (zerolog.Nop level is Disabled).
	if s.logger.GetLevel() != zerolog.Disabled {
		t.Errorf("logger level = %v, want Disabled (Nop)", s.logger.GetLevel())
	}
}
