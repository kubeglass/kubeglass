// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Esc ends the log viewer's full screen wherever the focus is. Safari and
 * Firefox on a Mac don't focus a button on a click, so after a click on
 * Full screen the focus was on the page around the viewer, the viewer's own
 * Esc didn't run, and the object page's Esc went up to the list instead.
 * jsdom doesn't focus a clicked button either.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { detailKeyOf } from "@/components/detail/detailKeys";
import type { SourceStatus, StreamLogEntry } from "@/hooks/observability/useLogStream";

const stream = vi.hoisted(() => ({ logs: [] as StreamLogEntry[], statuses: [] as SourceStatus[] }));
vi.mock("@/hooks/observability/useLogStream", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLogStream: () => ({ logs: stream.logs, statuses: stream.statuses, reconnect: () => {} }),
}));

import { LogViewer } from "../LogViewer";

vi.setConfig({ testTimeout: 20_000 });

const pod = { metadata: { name: "web-1" }, spec: { containers: [{ name: "app" }] }, status: { containerStatuses: [{ name: "app", state: { running: {} } }] } };
const entry = (id: number): StreamLogEntry => ({
  id, at: Date.parse("2026-10-23T10:00:00Z") + id, level: "INFO", levelKnown: true, message: `line ${id}`, isJson: false, podName: "web-1", containerName: "app",
});

// The viewer and the page around it are laid out; jsdom lays out nothing.
HTMLElement.prototype.getClientRects = () => [{}] as unknown as DOMRectList;

function Page({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <main tabIndex={-1} aria-label="Page content">{children}</main>
    </QueryClientProvider>
  );
}

const esc = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
const fullScreenButton = () => screen.getAllByRole("button", { name: /^Full screen/ })[0]!;
const viewer = () => document.querySelector<HTMLElement>("[data-log-viewer]")!;

beforeEach(() => {
  stream.logs = Array.from({ length: 5 }, (_, i) => entry(i));
  stream.statuses = [{ source: { pods: "web-1", container: "app", follow: true }, phase: "open", lost: false, problems: [], answered: true }];
});

describe("the log viewer's full screen", () => {
  it("takes the keyboard when a click turns it on, as the button keeps it in Chrome", () => {
    render(<Page><LogViewer namespace="shop" pods={[pod]} /></Page>);
    screen.getByRole("main").focus();
    fireEvent.click(fullScreenButton());
    expect(viewer().contains(document.activeElement)).toBe(true);
  });

  // Over the page, Tab went on to the page it covers.
  it("keeps Tab round its own controls, and brings it in from the page around it", () => {
    render(<Page><LogViewer namespace="shop" pods={[pod]} /></Page>);
    fireEvent.click(fullScreenButton());
    const root = viewer();
    const log = screen.getByRole("log");
    log.focus();
    // Round its controls and back to the log, never out of it.
    const seen = new Set<Element>();
    for (let i = 0; i < 60 && !(i > 0 && document.activeElement === log); i++) {
      fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(root.contains(document.activeElement)).toBe(true);
      seen.add(document.activeElement!);
    }
    expect(seen.size).toBeGreaterThan(3);
    expect(log).toHaveFocus();
    fireEvent.keyDown(log, { key: "Tab", shiftKey: true });
    expect(root.contains(document.activeElement)).toBe(true);
    expect(log).not.toHaveFocus();
    screen.getByRole("main").focus();
    fireEvent.keyDown(screen.getByRole("main"), { key: "Tab" });
    expect(root.contains(document.activeElement)).toBe(true);
  });

  it("ends on Esc with the focus on the page around it, and the object page doesn't go up", () => {
    render(<Page><LogViewer namespace="shop" pods={[pod]} /></Page>);
    fireEvent.click(fullScreenButton());
    const main = screen.getByRole("main");
    main.focus();
    const press = esc();
    expect(detailKeyOf(press)).toBeUndefined();
    act(() => { main.dispatchEvent(press); });
    expect(screen.queryAllByRole("button", { name: /^Exit full screen/ })).toHaveLength(0);
    expect(detailKeyOf(esc())).toBe("up");
  });
});
