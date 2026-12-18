// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { QueryPreset } from "@/hooks/observability/usePromQuery";
import { hasMessage, t } from "@/i18n";

import { routes } from "../metrics-explorer";

const presets = () => routes.find(([path]) => path === "/api/v1/metrics/query/presets")![1]() as QueryPreset[];

describe("demo query presets", () => {
  it("are server presets the UI has words for, with the server's English", () => {
    const list = presets();
    expect(list.length).toBeGreaterThan(0);
    for (const p of list) {
      const key = `metricsExplorer.preset.${p.id}`;
      expect(hasMessage(`${key}.name`), `${key}.name`).toBe(true);
      expect(p.name).toBe(t(`${key}.name`));
      expect(p.description).toBe(t(`${key}.description`));
    }
  });
});
