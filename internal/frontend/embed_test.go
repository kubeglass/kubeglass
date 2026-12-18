// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package frontend

import (
	"strings"
	"testing"
	"testing/fstest"
)

// TestValidate_WithRealEmbeddedFS verifies that the real embedded DistFS
// contains the required dist/index.html entry point. This test will only pass
// when the frontend has been built (i.e. the dist/ directory contains files).
func TestValidate_WithRealEmbeddedFS(t *testing.T) {
	t.Parallel()
	err := Validate(nil)
	if err != nil {
		t.Fatalf("Validate(nil) with real embedded FS returned error: %v - ensure the frontend is built", err)
	}
}

// TestValidate_MissingIndexHTML verifies that Validate() returns an error when
// the filesystem does not contain dist/index.html. This simulates the scenario
// where go build is run without first running the frontend build.
func TestValidate_MissingIndexHTML(t *testing.T) {
	t.Parallel()

	// Use an empty MapFS - no package state mutation needed.
	emptyFS := fstest.MapFS{}

	err := Validate(emptyFS)
	if err == nil {
		t.Fatal("Validate() with empty FS returned nil, want error about missing dist/index.html")
	}

	// Verify the error message is descriptive.
	if got := err.Error(); !strings.Contains(got, "dist/index.html") {
		t.Errorf("error message %q does not mention dist/index.html", got)
	}
}

// TestValidate_WithMapFS uses testing/fstest.MapFS to simulate various embedded
// filesystem scenarios.
func TestValidate_WithMapFS(t *testing.T) {
	t.Parallel()

	t.Run("valid FS with index.html", func(t *testing.T) {
		t.Parallel()
		mapFS := fstest.MapFS{
			"dist/index.html": &fstest.MapFile{
				Data: []byte("<!DOCTYPE html><html></html>"),
			},
		}

		if err := Validate(mapFS); err != nil {
			t.Fatalf("Validate() with valid MapFS returned error: %v", err)
		}
	})

	t.Run("empty FS missing index.html", func(t *testing.T) {
		t.Parallel()
		mapFS := fstest.MapFS{}

		if err := Validate(mapFS); err == nil {
			t.Fatal("expected error from Validate() with empty FS, got nil")
		}
	})

	t.Run("FS with other files but no index.html", func(t *testing.T) {
		t.Parallel()
		mapFS := fstest.MapFS{
			"dist/assets/main.js": &fstest.MapFile{
				Data: []byte("console.log('hello')"),
			},
		}

		if err := Validate(mapFS); err == nil {
			t.Fatal("expected error from Validate() with FS missing index.html")
		}
	})

	t.Run("FS with empty index.html", func(t *testing.T) {
		t.Parallel()
		mapFS := fstest.MapFS{
			"dist/index.html": &fstest.MapFile{
				Data: []byte(""),
			},
		}

		if err := Validate(mapFS); err == nil {
			t.Fatal("expected error from Validate() with empty index.html")
		}
	})
}
