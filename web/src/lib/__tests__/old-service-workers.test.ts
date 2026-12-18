// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it, vi } from "vitest";

import { removeOldServiceWorkers, scopeIsUnder } from "../old-service-workers";

function workers(...scopes: string[]) {
  const regs = scopes.map((scope) => ({ scope, unregister: vi.fn(() => Promise.resolve(true)) }));
  return { regs, container: { getRegistrations: () => Promise.resolve(regs as unknown as ServiceWorkerRegistration[]) } };
}

describe("removeOldServiceWorkers", () => {
  it("removes only KubeGlass's workers under a base path, not the other sites' on the host", async () => {
    const { regs, container } = workers("https://tools.example.com/kubeglass/", "https://tools.example.com/grafana/", "https://tools.example.com/", "https://tools.example.com/kubeglassy/");
    await removeOldServiceWorkers(container, "/kubeglass");
    expect(regs.map((r) => r.unregister.mock.calls.length)).toEqual([1, 0, 0, 0]);
  });

  it("removes every worker at the root, as before", async () => {
    const { regs, container } = workers("https://kubeglass.example.com/", "https://kubeglass.example.com/assets/");
    await removeOldServiceWorkers(container, "");
    expect(regs.every((r) => r.unregister.mock.calls.length === 1)).toBe(true);
  });

  it("does nothing without service workers", async () => {
    await expect(removeOldServiceWorkers(undefined, "/kubeglass")).resolves.toBeUndefined();
  });
});

describe("scopeIsUnder", () => {
  it.each([
    ["https://h/kubeglass/", "/kubeglass", true],
    ["https://h/kubeglass/assets/", "/kubeglass", true],
    ["https://h/kubeglass", "/kubeglass", true],
    ["https://h/kubeglassy/", "/kubeglass", false],
    ["https://h/", "/kubeglass", false],
    ["not a url", "/kubeglass", false],
    ["https://h/anything/", "", true],
  ])("%s under %j is %s", (scope, base, want) => {
    expect(scopeIsUnder(scope, base)).toBe(want);
  });
});
