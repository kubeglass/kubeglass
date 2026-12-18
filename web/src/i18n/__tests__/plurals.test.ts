// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Counts whose words agree with the number in other languages have plural forms, which t() picks by count. */
import { describe, expect, it } from "vitest";

import { t } from "@/i18n";
import en from "@/i18n/locales/en.json";

const COUNTED = [
  "overview.stats.podsRunning", "overview.stats.podsPending", "overview.stats.podsCompleted", "overview.stats.podsFailed",
  "map.moreReady",
  ...["created", "createdIn", "updated", "updatedIn", "deleted", "deletedIn", "objects", "objectsIn", "showAll", "andMore"].map((k) => `timeline.group.${k}`),
  ...["created", "configured", "unchanged", "applied", "skipped", "error"].flatMap((a) => [`createResource.count.${a}`, `createResource.dryRunCount.${a}`]),
];

function lookup(key: string): unknown {
  return key.split(".").reduce<unknown>((o, part) => (o as Record<string, unknown> | undefined)?.[part], en);
}

describe("counted strings", () => {
  it.each(COUNTED)("%s has one and other forms, and no form without them", (key) => {
    expect(typeof lookup(`${key}_one`)).toBe("string");
    expect(typeof lookup(`${key}_other`)).toBe("string");
    expect(lookup(key)).toBeUndefined();
  });

  it("are read with the count", () => {
    expect(t("overview.stats.podsFailed", { count: 1 })).toBe("1 failed");
    expect(t("createResource.dryRunCount.configured", { count: 3 })).toBe("3 would change");
    expect(t("timeline.group.deletedIn", { count: 2, kinds: "ConfigMaps", namespace: "shop" })).toBe("2 ConfigMaps deleted in shop");
  });
});
