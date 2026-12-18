// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Command precompress gzips the built UI in place before the Go build
// embeds it (see frontend.Precompress).
//
//	go run ./internal/frontend/precompress internal/frontend/dist
package main

import (
	"fmt"
	"os"

	"github.com/kubeglass/kubeglass/internal/frontend"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: precompress DIR")
		os.Exit(2)
	}
	before, after, err := frontend.Precompress(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, "precompress:", err)
		os.Exit(1)
	}
	fmt.Printf("precompress: %s, %.1f MB -> %.1f MB\n", os.Args[1], float64(before)/(1<<20), float64(after)/(1<<20))
}
