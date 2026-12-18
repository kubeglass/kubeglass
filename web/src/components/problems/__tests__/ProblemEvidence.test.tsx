// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatLogTime } from "@/components/logs/log-time";
import { LogTail, ProblemEvidence } from "@/components/problems/ProblemEvidence";
import { useAppStore } from "@/stores/appStore";

describe("LogTail", () => {
  beforeEach(() => useAppStore.setState({ timeFormat: "24h" }));

  it("shows a line's time as the Logs tab does, not as the program wrote it", () => {
    const at = "2026-10-05T22:11:50.214Z";
    const { container } = render(<LogTail lines={[`${at} INFO starting`, `${at} FATAL smtp: no such host`, "goroutine 1 [running]:"]} />);
    const times = container.querySelectorAll("time");
    expect(times).toHaveLength(2);
    expect(times[0]).toHaveTextContent(formatLogTime(at, { hour12: false }));
    expect(times[0]).toHaveAttribute("dateTime", at);
    expect(container).not.toHaveTextContent("2026-10-05T22:11:50");
    // The line that says why is marked, its time with it.
    expect(screen.getByText("FATAL smtp: no such host", { exact: false }).closest("[data-reason]")).toHaveClass("text-status-error");
    expect(screen.getByText("goroutine 1 [running]:")).toBeInTheDocument();
  });

  it("follows the 12-hour clock setting", () => {
    useAppStore.setState({ timeFormat: "12h" });
    const at = new Date(2026, 9, 5, 22, 11, 50, 214);
    const { container } = render(<LogTail lines={[`${at.toISOString()} ERROR boom`]} />);
    expect(container.querySelector("time")).toHaveTextContent(/10:11:50\.214 PM$/);
  });

  it("closed, shows the line that says why, the two before it and the last, with no box to scroll", () => {
    const lines = ["one", "two", "three", "four", "FATAL boom", "after"];
    const onToggle = vi.fn();
    const { container } = render(<LogTail lines={lines} few={3} open={false} onToggle={onToggle} />);
    const pre = container.querySelector("pre")!;
    expect([...pre.children].map((l) => l.textContent)).toEqual(["three", "four", "FATAL boom", "after"]);
    expect(pre).not.toHaveAttribute("tabindex");
    expect(pre).not.toHaveClass("h-40");
    const more = screen.getByRole("button", { name: "Show more lines" });
    expect(more).toHaveAttribute("aria-controls", pre.id);
    fireEvent.click(more);
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it("open, shows every line in a box the keyboard can scroll", () => {
    const { container } = render(<LogTail lines={["one", "two", "three", "four", "FATAL boom", "after"]} few={3} open onToggle={() => {}} />);
    const pre = container.querySelector("pre")!;
    expect(pre.children).toHaveLength(6);
    expect(pre).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("button", { name: "Show fewer lines" })).toHaveAttribute("aria-expanded", "true");
  });

  it("keeps the FATAL line when the program logged on after it, marking the lines between it and the last", () => {
    const lines = [
      "listening on :8080",
      "FATAL could not load config: SMTP_HOST is not set",
      "closing database pool",
      "flushing 12 pending metrics",
      "shutdown complete, exit code 1",
    ];
    const { container } = render(<LogTail lines={lines} few={3} open={false} onToggle={() => {}} />);
    expect([...container.querySelector("pre")!.children].map((l) => l.textContent)).toEqual([
      "listening on :8080",
      "FATAL could not load config: SMTP_HOST is not set",
      "⋯ 2 lines skipped",
      "shutdown complete, exit code 1",
    ]);
    expect(container.querySelector("[data-reason]")).toHaveTextContent("FATAL could not load config");
    expect(screen.getByRole("button", { name: "Show more lines" })).toBeTruthy();
  });

  it("keeps the line that says why when it comes first, and has no button when the lines fit", () => {
    const { container, rerender } = render(<LogTail lines={["FATAL boom", "at main.go:12", "at main.go:30", "exit"]} few={3} open={false} onToggle={() => {}} />);
    expect([...container.querySelector("pre")!.children].map((l) => l.textContent)).toEqual(["FATAL boom", "⋯ 2 lines skipped", "exit"]);
    rerender(<LogTail lines={["starting", "FATAL boom"]} few={3} open={false} onToggle={() => {}} />);
    expect(container.querySelector("pre")!.children).toHaveLength(2);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("ProblemEvidence on one line", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens a change cut short in place, for the keyboard and for touch, though it has no link", () => {
    // The line doesn't fit.
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    const change = {
      id: 4, time: new Date(Date.now() - 20 * 60_000).toISOString(), action: "deleted" as const, resource: "configmaps", kind: "ConfigMap", namespace: "shop", name: "mailer-config", manager: "kubectl-client-side-apply",
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><ProblemEvidence row={{ namespace: "shop", change }} oneLine /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("link")).toBeNull();
    const all = screen.getByRole("button", { name: "Show all" });
    expect(all).toHaveAttribute("aria-expanded", "false");
    const line = document.getElementById(all.getAttribute("aria-controls")!)!;
    expect(line).toHaveTextContent("Changed before this began: ConfigMap/mailer-config");
    expect(line).toHaveClass("@3xl:truncate");
    fireEvent.click(all);
    expect(all).toHaveAttribute("aria-expanded", "true");
    expect(all).toHaveTextContent("Show less");
    expect(line).not.toHaveClass("@3xl:truncate");
  });
});
