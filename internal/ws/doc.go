// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Package ws implements WebSocket handlers for real-time resource
// watching, log streaming, and interactive terminal sessions. Uses a
// hub-and-spoke model where Hub manages connections and per-connection
// goroutines handle reads, writes, and keepalive.
package ws
