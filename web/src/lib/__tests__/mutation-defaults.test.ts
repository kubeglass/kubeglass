// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * main.tsx ties TanStack's onlineManager to the health check, so queries
 * wait while KubeGlass doesn't answer. Mutations took the same "online"
 * network mode by default: one started then (a revert, a rollout action)
 * waited, and was sent when KubeGlass answered again, maybe minutes later.
 */
import { MutationObserver, onlineManager, QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MUTATION_DEFAULTS } from "@/lib/constants";

const refused = () => new Error("KubeGlass doesn't answer");

describe("a change started while KubeGlass doesn't answer", () => {
  afterEach(() => onlineManager.setOnline(true));

  it("is held by TanStack's default and sent once it answers, which is what happened", async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient();
    client.mount();
    const send = vi.fn(async () => "sent");
    const done = new MutationObserver(client, { mutationFn: send }).mutate();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    onlineManager.setOnline(true);
    await expect(done).resolves.toBe("sent");
    expect(send).toHaveBeenCalledTimes(1);
    client.unmount();
  });

  it("fails at once with the app's defaults, and isn't sent later", async () => {
    onlineManager.setOnline(false);
    const client = new QueryClient({ defaultOptions: { mutations: MUTATION_DEFAULTS } });
    client.mount();
    const send = vi.fn(async () => { throw refused(); });
    await expect(new MutationObserver(client, { mutationFn: send }).mutate()).rejects.toThrow("KubeGlass doesn't answer");
    expect(send).toHaveBeenCalledTimes(1);
    onlineManager.setOnline(true);
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    client.unmount();
  });
});
