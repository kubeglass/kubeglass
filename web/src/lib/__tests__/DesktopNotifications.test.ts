// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it, vi } from "vitest";

import { notifyCommandComplete } from "../DesktopNotifications";

describe("notifyCommandComplete", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A two-hour build read "after 7,200 s".
  it("says how long the command ran as a duration", () => {
    const shown: { title: string; body?: string }[] = [];
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string }) { shown.push({ title, body: options?.body }); }
      close() {}
    }
    vi.stubGlobal("Notification", FakeNotification);
    notifyCommandComplete("make build", 0, 7200);
    expect(shown).toHaveLength(1);
    expect(shown[0]!.body).toBe("make build\nExited with code 0 after 2h");
  });
});
