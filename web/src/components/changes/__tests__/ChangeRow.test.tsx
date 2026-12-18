// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";

import { ChangeRow } from "../ChangeRow";

// Recent changes clamps the line to two, with no title: a long old value hid the new one.
describe("ChangeRow", () => {
  it("shows the start of the new value of a long field, and the whole change on hover", () => {
    const old = `echo starting; while true; do echo ok $(date); sleep 5; done${" #".repeat(30)}`;
    const now = "echo started; sleep 10";
    const c: ChangeEntry = { id: 1, time: "2026-10-03T12:00:00Z", action: "updated", resource: "deployments", kind: "Deployment", name: "api", namespace: "shop", fields: [{ path: "spec.template.spec.containers[app].command[2]", old, new: now }] };
    render(<MemoryRouter><ChangeRow change={c} /></MemoryRouter>);
    const line = screen.getByText((_, el) => el?.tagName === "P" && !!el.textContent?.includes(`→ ${now}`));
    expect(line.textContent.length).toBeLessThan(110);
    expect(line).toHaveAttribute("title", expect.stringContaining(`${old} → ${now}`));
  });

  // Recent changes kept the age of its first render: a change 13 minutes old still read 5m39s.
  it("keeps its age current", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date("2026-10-03T12:01:00Z"));
      const c: ChangeEntry = { id: 2, time: "2026-10-03T12:00:00Z", action: "updated", resource: "deployments", kind: "Deployment", name: "api", namespace: "shop", fields: [] };
      const { container } = render(<MemoryRouter><ChangeRow change={c} /></MemoryRouter>);
      const age = () => container.querySelector("time")!.textContent;
      expect(age()).toBe("1m");
      act(() => { vi.advanceTimersByTime(5_000); });
      expect(age()).toBe("1m5s");
      act(() => { vi.advanceTimersByTime(12 * 60_000); });
      expect(age()).toBe("13m");
    } finally {
      vi.useRealTimers();
    }
  });
});
