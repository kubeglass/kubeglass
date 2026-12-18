// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";

import { ContainerSquares } from "@/components/shared/ContainerSquares";
import type { PodWithDebug } from "@/lib/pod-containers";
import { type PodLike, podSummary } from "@/lib/pod-status";

const ready = (name: string) => ({ name, ready: true, restartCount: 0, state: { running: {} } });

function pod(statuses: NonNullable<NonNullable<PodLike["status"]>["containerStatuses"]>, init: { name: string; restartPolicy?: string }[] = [], initStatuses: typeof statuses = []): PodLike {
  return {
    spec: { containers: statuses.map((s) => ({ name: s.name })), initContainers: init },
    status: { phase: "Running", containerStatuses: statuses, initContainerStatuses: initStatuses },
  };
}

const crashing = pod([
  ready("web"),
  ready("api"),
  { name: "sidecar", ready: false, restartCount: 14, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1, reason: "Error" } } },
]);

describe("ContainerSquares", () => {
  it("shows the count and a square per container, the one in trouble with its own shape", () => {
    const { container } = render(<ContainerSquares pod={crashing} text="2/3" />);
    expect(screen.getByText("2/3")).toBeTruthy();
    const squares = [...container.querySelectorAll("svg[data-state]")];
    expect(squares.map((s) => s.getAttribute("data-state"))).toEqual(["ready", "ready", "error"]);
    // Not color alone: the error square has a cross the others don't.
    expect(squares[2]!.querySelector("path")).toBeTruthy();
    expect(squares[0]!.querySelector("path")).toBeNull();
  });

  it("says it in words for a screen reader, and lists every container when focused", async () => {
    render(<ContainerSquares pod={crashing} text="2/3" />);
    const cell = screen.getByRole("img", { name: "2 of 3 ready; sidecar: CrashLoopBackOff, 14 restarts" });
    const tip = screen.getByRole("tooltip", { hidden: true });
    expect(cell).toHaveAttribute("aria-describedby", tip.id);
    expect(tip).toHaveTextContent("sidecar · Waiting: CrashLoopBackOff · 14 restarts · Last exit: Error, exit code 1");
    expect(tip).toHaveTextContent("web · Running, ready");
    expect(tip).toHaveAttribute("data-state", "closed");
    await userEvent.tab();
    expect(cell).toHaveFocus();
    expect(tip).toHaveAttribute("data-state", "open");
  });

  it("caps a pod with many containers, keeping the one in trouble", () => {
    const many = pod([...["app", "a", "b", "c", "d", "e", "f"].map(ready), { name: "proxy", ready: false, restartCount: 2, state: { waiting: { reason: "CrashLoopBackOff" } } }]);
    const { container } = render(<ContainerSquares pod={many} text="7/8" />);
    expect([...container.querySelectorAll("svg[data-state]")].map((s) => s.getAttribute("data-state"))).toEqual(["ready", "ready", "error"]);
    expect(screen.getByText("+5")).toBeTruthy();
    expect(screen.getByRole("img", { name: "7 of 8 ready; proxy: CrashLoopBackOff, 2 restarts" })).toBeTruthy();
  });

  it("shows fewer squares beside a longer count, and beside init containers, so they fit the column", () => {
    const twelve = pod(["app", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"].map(ready));
    const { container, unmount } = render(<ContainerSquares pod={twelve} text="12/12" />);
    expect(container.querySelectorAll("svg[data-state]")).toHaveLength(1);
    expect(screen.getByText("+11")).toBeTruthy();
    unmount();

    const withInit = pod(
      [{ name: "app", ready: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } } }, { name: "b" }, { name: "c" }],
      [{ name: "migrate" }],
      [{ name: "migrate", ready: false, restartCount: 0, state: { running: {} } }],
    );
    const { container: c2 } = render(<ContainerSquares pod={withInit} text="0/3" />);
    expect(c2.querySelectorAll("svg[data-state]")).toHaveLength(2);
    expect(screen.getByText("+2")).toBeTruthy();
  });

  // A crash-looping native sidecar read "1/1" in plain text, as if the pod were ready.
  it("counts a native sidecar, so one that isn't ready makes the count amber", () => {
    const withSidecar = pod([ready("app")], [{ name: "proxy", restartPolicy: "Always" }], [
      { name: "proxy", ready: false, started: false, restartCount: 4, state: { waiting: { reason: "CrashLoopBackOff" } } },
    ]);
    const summary = podSummary(withSidecar);
    expect(summary.ready).toBe("1/2");
    render(<ContainerSquares pod={withSidecar} text={summary.ready!} />);
    expect(screen.getByText("1/2")).toHaveClass("text-status-warning");
    expect(screen.getByRole("img")).toHaveAccessibleName("1 of 2 ready; proxy (sidecar): CrashLoopBackOff, 4 restarts");
  });

  it("sets the init containers apart while the pod starts", () => {
    const starting = pod(
      [{ name: "app", ready: false, restartCount: 0, state: { waiting: { reason: "PodInitializing" } } }],
      [{ name: "migrate" }],
      [{ name: "migrate", ready: false, restartCount: 0, state: { running: {} } }],
    );
    const { container } = render(<ContainerSquares pod={starting} text="0/1" />);
    expect([...container.querySelectorAll("svg[data-state]")].map((s) => s.getAttribute("data-state"))).toEqual(["running", "waiting"]);
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(/Init containers.*migrate.*Containers.*app/);
  });

  it("hands a click to its row's link, with the keys held and the middle button, and not to the row as well", () => {
    const opened: { meta: boolean; button: number }[] = [];
    const rowClicks = vi.fn();
    render(
      // A list's row: its name's link lies over the row and opens it.
      // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the list's row, as DataList draws it
      <div role="row" tabIndex={-1} onClick={rowClicks}>
        <a href="/resources/pods/shop/web" data-row-link="" onClick={(e) => { e.preventDefault(); opened.push({ meta: e.metaKey, button: e.button }); }}>web</a>
        <ContainerSquares pod={crashing} text="2/3" />
      </div>,
    );
    const cell = screen.getByRole("img");
    fireEvent.click(cell);
    fireEvent.click(cell, { metaKey: true });
    fireEvent(cell, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(opened).toEqual([{ meta: false, button: 0 }, { meta: true, button: 0 }, { meta: false, button: 1 }]);
    // The row hears each click once, from its link.
    expect(rowClicks).toHaveBeenCalledTimes(3);
  });

  it("shows debug containers as a group of their own, out of the count", () => {
    const debugged: PodWithDebug = {
      ...pod([ready("app")]),
      spec: { containers: [{ name: "app" }], ephemeralContainers: [{ name: "debugger-x7" }] },
      status: { phase: "Running", containerStatuses: [ready("app")], ephemeralContainerStatuses: [{ name: "debugger-x7", ready: false, restartCount: 0, state: { running: {} } }] },
    };
    const { container } = render(<ContainerSquares pod={debugged} text="1/1" />);
    expect([...container.querySelectorAll("svg[data-state]")].map((s) => s.getAttribute("data-state"))).toEqual(["ready", "running"]);
    expect(screen.getByRole("img", { name: "1 of 1 ready; debugger-x7 (debug): Running" })).toHaveTextContent("1/1");
    expect(screen.getByRole("tooltip", { hidden: true })).toHaveTextContent(/Containers.*app.*Debug containers.*debugger-x7/);
  });

  it("has no axe violations", async () => {
    const { container } = render(<ContainerSquares pod={crashing} text="2/3" />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
