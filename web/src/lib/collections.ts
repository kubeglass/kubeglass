// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

export function asArray<T>(value: readonly T[] | T[] | null | undefined): T[] {
  return Array.isArray(value) ? [...value] : [];
}
