// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Metrics query preset's name and description in the UI language. The
 * server sends a stable id and its English; the UI uses its own words
 * (metricsExplorer.preset.<id>) when it has the key, the server's otherwise.
 */
import type { QueryPreset } from "@/hooks/observability/usePromQuery";
import { hasMessage, t } from "@/i18n";

type PresetText = Pick<QueryPreset, "id" | "name" | "description">;

function presetText(p: PresetText, field: "name" | "description"): string {
  if (!p.id) return p[field];
  const key = `metricsExplorer.preset.${p.id}.${field}`;
  return hasMessage(key) ? t(key) : p[field];
}

/** The preset's name as the UI shows it. */
export function presetName(p: PresetText): string {
  return presetText(p, "name");
}

/** The preset's description as the UI shows it. */
export function presetDescription(p: PresetText): string {
  return presetText(p, "description");
}

/** A key for the preset that stays the same across languages, for React keys and selection state. */
export function presetKey(p: Pick<QueryPreset, "id" | "name">): string {
  return p.id ?? p.name;
}
