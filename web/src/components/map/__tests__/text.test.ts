// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { node, problem } from "@/lib/map/__tests__/fixture";

import { describeNode, factText, reasonText } from "../nodeText";
import { fitText, textWidth } from "../text";

describe("fitText", () => {
  it("keeps text that fits and shortens what doesn't, at the end or in the middle", () => {
    expect(fitText("web", 200, "mono")).toBe("web");
    const end = fitText("a very long reason for a label", 100, "sans");
    expect(end.endsWith("…")).toBe(true);
    expect(textWidth(end, "sans")).toBeLessThanOrEqual(100);
    const mid = fitText("notification-svc-8f7e6d5c4-kl012", 150, "mono", "middle");
    expect(mid).toMatch(/^notifica.*….*kl012$/);
    expect(textWidth(mid, "mono")).toBeLessThanOrEqual(150);
  });
});

describe("node text", () => {
  it("says what is wrong in a few words", () => {
    expect(reasonText(node("Service/shop/a", problem("NoReadyEndpoints")))).toBe("No ready endpoints");
    expect(reasonText(node("Service/shop/a", problem("NoMatchingPods", "warn")))).toBe("Selects no pods");
    expect(reasonText(node("Service/shop/a", problem("NotFound")))).toBe("Not found");
    expect(reasonText(node("Deployment/shop/a", problem("CrashLoop")))).toBe("Crash-looping");
    // A workload's problem that stands for several pods; labels leave the count out.
    const many = node("Deployment/shop/a", problem("CrashLoop", "error", 3));
    expect(reasonText(many)).toMatch(/3/);
    expect(reasonText(many, true)).toBe("Crash-looping");
  });

  it("gives a healthy object's kind and main fact", () => {
    expect(factText(node("Deployment/shop/web", { summary: { tone: "ok", state: "Available", ready: "2/2" } }))).toBe("Deployment · 2/2");
    expect(factText(node("Service/shop/web", { detail: "ClusterIP · 80" }))).toBe("Service · ClusterIP · 80");
    expect(factText(node("PersistentVolumeClaim/shop/d", { summary: { tone: "ok", state: "Bound" }, detail: "10Gi" }), false)).toBe("10Gi");
    expect(describeNode(node("Service/shop/a", problem("NoReadyEndpoints")))).toBe("a, Service, No ready endpoints");
  });
});
