// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { formatElapsed, HelmProgress, progressLines } from "../HelmProgress";
import type { HelmOperation } from "../operations";

const at = "2026-10-06T08:00:00Z";

describe("progressLines", () => {
  it("keeps one line for the object Helm waits on, and drops it once all are ready", () => {
    const waiting = [
      { time: at, step: "chart" },
      { time: at, step: "update", count: 3 },
      { time: at, step: "wait", count: 3 },
      { time: at, step: "waiting", kind: "Deployment", name: "web", status: "InProgress" },
      { time: at, step: "waiting", kind: "StatefulSet", name: "db", status: "InProgress" },
    ];
    expect(progressLines(waiting)).toEqual([
      "Getting the chart",
      "Applying changes to 3 objects",
      "Waiting for 3 objects to be ready",
      "StatefulSet db is not ready yet (InProgress)",
    ]);
    expect(progressLines([...waiting, { time: at, step: "ready" }]).at(-1)).toBe("All objects are ready");
    expect(progressLines([...waiting, { time: at, step: "ready" }])).toHaveLength(4);
  });

  it("names a single object in the singular", () => {
    expect(progressLines([{ time: at, step: "create", count: 1 }])).toEqual(["Creating 1 object"]);
  });
});

describe("HelmProgress", () => {
  it("says what runs, for how long, and that the dialog can be closed", () => {
    const op: HelmOperation = {
      id: "op", action: "upgrade", namespace: "shop", name: "web", cluster: "", startedAt: Date.now() - 75_000,
      status: "running", events: [{ time: at, step: "wait", count: 2 }], wait: true, timeout: 300, detached: false,
    };
    render(<HelmProgress op={op} />);
    expect(screen.getByRole("status")).toHaveTextContent("Upgrading web in shop");
    expect(screen.getByLabelText(/Running for 1:1[5-6]/)).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Steps" })).toHaveTextContent("Waiting for 2 objects to be ready");
    expect(screen.getByText(/You can close this dialog/)).toBeInTheDocument();
  });

  it("formats the time it ran", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(605_000)).toBe("10:05");
  });
});
