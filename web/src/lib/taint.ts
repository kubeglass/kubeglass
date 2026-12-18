// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** A node's taint as kubectl writes it: key=value:Effect, or key:Effect with no value. */
export function taintText(taint: { key?: string; value?: string; effect?: string }): string {
  return `${taint.key ?? ""}${taint.value ? `=${taint.value}` : ""}:${taint.effect ?? ""}`;
}
