// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

package middleware

import "testing"

func TestIsLoopbackHost(t *testing.T) {
	t.Parallel()
	for host, want := range map[string]bool{
		"localhost:8090": true, "LOCALHOST:8090": true, "localhost.:8090": true, "kg.localhost:8090": true,
		"127.0.0.1": true, "127.0.0.2:8090": true, "[::1]:8090": true, "[::1]": true, "[::ffff:127.0.0.1]:8090": true, "127.0.0.1.": true,
		"": false, "0.0.0.0:8090": false, "[::]:8090": false, "[::1%lo0]:8090": false, "localhost..": false,
		"localhost:8090:8090": false, "192.168.1.5:8090": false, "laptop.tailnet.ts.net": false, "localhost.example.com": false,
		// One pair of brackets, around an IPv6 address, and no others.
		"[[::1]]": false, "[[::1]]:8090": false, "localhost]": false, "]127.0.0.1": false, "[localhost]": false, "[127.0.0.1]": false, "[127.0.0.1]:8090": false,
	} {
		if got := IsLoopbackHost(host); got != want {
			t.Errorf("IsLoopbackHost(%q) = %v, want %v", host, got, want)
		}
	}
}

func TestIsLoopbackOrigin(t *testing.T) {
	t.Parallel()
	for origin, want := range map[string]bool{
		"http://localhost:5221": true, "https://127.0.0.1:8090": true, "http://[::1]:8090": true,
		"": false, "null": false, "https://proxy.example.com": false, "file://": false, "http://192.168.1.5:8090": false,
	} {
		if got := IsLoopbackOrigin(origin); got != want {
			t.Errorf("IsLoopbackOrigin(%q) = %v, want %v", origin, got, want)
		}
	}
}
