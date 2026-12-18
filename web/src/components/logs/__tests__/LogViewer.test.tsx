// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SourceStatus, StreamLogEntry } from "@/hooks/observability/useLogStream";

const stream = vi.hoisted(() => ({
  logs: [] as StreamLogEntry[],
  /** Lines that came, those the buffer no longer holds too; the lines held when unset. */
  received: undefined as number | undefined,
  statuses: [] as SourceStatus[],
  reconnect: () => {},
  calls: [] as Array<{ sources: unknown; previous?: boolean; sinceTime?: string; tailLines?: number }>,
}));
vi.mock("@/hooks/observability/useLogStream", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLogStream: (opts: { sources: unknown; previous?: boolean; sinceTime?: string; tailLines?: number }) => {
    stream.calls.push(opts);
    return { logs: stream.logs, received: stream.received ?? stream.logs.length, statuses: stream.statuses, reconnect: stream.reconnect };
  },
}));

import { apiClient } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";

import { LogViewer } from "../LogViewer";
import { parseLogText } from "../useLogFallback";

// Each test renders the whole viewer; give a busy machine time.
vi.setConfig({ testTimeout: 20_000 });

const pod = (containers: string[]) => ({
  metadata: { name: "web-1" },
  spec: { containers: containers.map((name) => ({ name })) },
  status: { containerStatuses: containers.map((name) => ({ name, state: { running: {} } })) },
});

let nextId = 0;
const entry = (message: string, container = "app", at = Date.parse("2026-10-05T22:00:00Z") + nextId * 200): StreamLogEntry => ({
  id: nextId++,
  at,
  level: /ERROR/.test(message) ? "ERROR" : "INFO",
  levelKnown: true,
  message,
  isJson: false,
  podName: "web-1",
  containerName: container,
});
const open = (container = "app"): SourceStatus => ({ source: { pods: "web-1", container, follow: true }, phase: "open", lost: false, problems: [], answered: true });

function wrap(children: ReactNode) {
  return <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;
}

/** The log area, with a size jsdom doesn't lay out. */
function sized(height: { scroll: number; client: number }) {
  const log = screen.getByRole("log");
  Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => height.scroll });
  Object.defineProperty(log, "clientHeight", { configurable: true, get: () => height.client });
  return log;
}
const followButton = () => screen.getAllByRole("button", { name: /^Follow/ })[0]!;

// jsdom lays nothing out: the log area is 600 px tall and each row 20 px,
// so the virtualizer has rows to draw.
const rect = (height: number) => ({ x: 0, y: 0, top: 0, left: 0, width: 800, height, right: 800, bottom: height, toJSON: () => ({}) });
vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
  return rect(this.getAttribute("role") === "log" ? 600 : 20);
});
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get(this: HTMLElement) { return this.getAttribute("role") === "log" ? 600 : 20; } });
// The virtualizer reads the log area's client height.
Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get(this: HTMLElement) { return this.getAttribute("role") === "log" ? 600 : 20; } });
Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 800 });

beforeEach(() => {
  nextId = 0;
  stream.logs = Array.from({ length: 30 }, (_, i) => entry(`INFO line ${i}`));
  stream.received = undefined;
  stream.statuses = [open()];
  stream.calls = [];
  useAppStore.setState({ currentContext: "", logWrap: true, logTimes: true, logJson: false });
});

describe("following the newest line", () => {
  it("keeps following when its own scrolling lands short of the bottom, and scrolls down again", () => {
    const { rerender } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const height = { scroll: 2000, client: 400 };
    const log = sized(height);
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(log.scrollTop).toBe(2000);

    // Rows measured taller than estimated: the scroll the viewer made ends up
    // 600 px short. That is not the reader scrolling up.
    height.scroll = 2600;
    fireEvent.scroll(log);
    expect(followButton()).toHaveAttribute("aria-pressed", "true");

    stream.logs = [...stream.logs, entry("INFO newest")];
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(log.scrollTop).toBe(2600);
  });

  it("stops when the reader scrolls up and follows again back at the bottom", () => {
    const { rerender } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const height = { scroll: 2000, client: 400 };
    const log = sized(height);
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));

    fireEvent.wheel(log, { deltaY: -120 });
    expect(followButton()).toHaveAttribute("aria-pressed", "false");
    log.scrollTop = 900;
    fireEvent.scroll(log);
    stream.logs = [...stream.logs, entry("INFO newer")];
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(log.scrollTop).toBe(900);
    expect(screen.getByRole("button", { name: /new line|Newest line/ })).toBeInTheDocument();

    fireEvent.wheel(log, { deltaY: 120 });
    log.scrollTop = 1600;
    fireEvent.scroll(log);
    expect(followButton()).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the lines it shows while stopped when a full buffer drops the oldest, and counts the new ones", () => {
    const { rerender } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "s" });
    const shown = () => [...log.querySelectorAll("[data-index]")].map((el) => el.textContent ?? "");
    expect(shown()[0]).toMatch(/line 0$/);
    // Five new lines; the buffer keeps 30, so the five oldest go.
    stream.logs = [...stream.logs, ...Array.from({ length: 5 }, (_, i) => entry(`INFO later ${i}`))].slice(5);
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(shown()[0]).toMatch(/line 0$/);
    expect(screen.getByRole("button", { name: /5 new lines/ })).toBeInTheDocument();
    // Back to following, the view has the buffer's lines.
    fireEvent.keyDown(log, { key: "s" });
    expect(shown()[0]).toMatch(/line 5$/);
  });

  it("s stops and starts following", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "s" });
    expect(followButton()).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(log, { key: "s" });
    expect(followButton()).toHaveAttribute("aria-pressed", "true");
  });
});

describe("keys", () => {
  it("/ opens the filter, which keeps the matching lines and marks the match", async () => {
    stream.logs = [entry("INFO starting"), entry("ERROR payment failed"), entry("INFO done")];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    fireEvent.keyDown(screen.getByRole("log"), { key: "/" });
    const input = await screen.findByRole("textbox", { name: "Filter logs…" });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "payment|done" } });
    expect(screen.getByText("2 of 3 lines")).toBeInTheDocument();
    expect(screen.getByText("payment").tagName).toBe("MARK");

    // A query that isn't a regular expression matches as text.
    fireEvent.change(input, { target: { value: "payment (" } });
    expect(screen.getByText("0 of 3 lines")).toBeInTheDocument();
    expect(screen.getByText("Not a valid regex, so it matches as text")).toBeInTheDocument();
  });

  // chalk, zap and logrus color their words with SGR codes when they think a terminal reads them.
  it("shows a colored line in its colors, without the codes, and the filter finds its words", () => {
    stream.logs = parseLogText("2026-10-05T22:00:00Z \x1b[32mINFO\x1b[39m \x1b[1mserver\x1b[22m started on :8080\n", "web-1", "app");
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    expect(log.textContent).not.toContain("\x1b");
    expect(log.textContent).toContain("server started on :8080");
    expect(screen.getByText("server")).toHaveClass("font-semibold");
    fireEvent.keyDown(log, { key: "/" });
    fireEvent.change(screen.getByRole("textbox", { name: "Filter logs…" }), { target: { value: "server started" } });
    expect(screen.getByText("1 line")).toBeInTheDocument();
  });

  // A color can be too faint on the mark's tint over a row's (an error row's, the linked row's); the mark's own is not.
  it("draws a filter's match in the mark's color, and the rest of the colored text in its color", () => {
    stream.logs = parseLogText("2026-10-05T22:00:00Z ERROR \x1b[32mdeployed web\x1b[39m in \x1b[35m3s\x1b[39m\n", "web-1", "app");
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "/" });
    fireEvent.change(screen.getByRole("textbox", { name: "Filter logs…" }), { target: { value: "deployed web in 3" } });
    const marks = [...log.querySelectorAll("mark")];
    expect(marks.map((m) => m.textContent).join("")).toBe("deployed web in 3");
    for (const m of marks) {
      expect(m).toHaveClass("bg-accent-muted", "text-accent");
      expect([m, ...m.querySelectorAll("*")].some((el) => [...el.classList].some((c) => c.startsWith("text-ansi-")))).toBe(false);
    }
    expect(screen.getByText("s")).toHaveClass("text-ansi-magenta");
  });

  it("0 to 5 pick the time range, and the keys stay with the viewer", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    const bubbled = vi.fn();
    document.addEventListener("keydown", bubbled);
    fireEvent.keyDown(log, { key: "2" });
    document.removeEventListener("keydown", bubbled);
    expect(bubbled).not.toHaveBeenCalled();
    expect(stream.calls.at(-1)).toMatchObject({ tailLines: 0, sinceTime: expect.any(String) });
    expect(screen.getAllByRole("combobox", { name: "Time range" })[0]).toHaveValue("since:5m");
    fireEvent.keyDown(log, { key: "0" });
    expect(stream.calls.at(-1)).toMatchObject({ tailLines: 500, sinceTime: undefined });
  });

  it("w, t and f switch wrapping, times and full screen", () => {
    const { container } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    const pressed = (name: string) => screen.getAllByRole("button", { name })[0]!.getAttribute("aria-pressed");
    fireEvent.keyDown(log, { key: "w" });
    expect(pressed("Wrap")).toBe("false");
    fireEvent.keyDown(log, { key: "t" });
    expect(pressed("Time")).toBe("false");
    fireEvent.keyDown(log, { key: "f" });
    expect(container.querySelector("[data-log-viewer]")).toHaveClass("fixed");
    fireEvent.keyDown(log, { key: "Escape" });
    expect(container.querySelector("[data-log-viewer]")).not.toHaveClass("fixed");
  });

  // Wrap, Time and JSON went back to on, on and off each time logs opened.
  it("keeps Wrap, Time and JSON as the reader left them, for the next viewer too", () => {
    const { unmount } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "w" });
    fireEvent.keyDown(log, { key: "t" });
    fireEvent.keyDown(log, { key: "j" });
    unmount();
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const pressed = (name: string) => screen.getAllByRole("button", { name })[0]!.getAttribute("aria-pressed");
    expect(pressed("Wrap")).toBe("false");
    expect(pressed("Time")).toBe("false");
    expect(pressed("JSON")).toBe("true");
    expect(useAppStore.getState()).toMatchObject({ logWrap: false, logTimes: false, logJson: true });
  });
});

describe("the focus on opening", () => {
  it("takes the keys at once on a page, and leaves them to the list in the pane beside it, so j and k go on to the next object", () => {
    const { unmount } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByRole("log")).toHaveFocus();
    unmount();
    (document.activeElement as HTMLElement | null)?.blur();
    render(wrap(<div data-detail-pane=""><LogViewer namespace="shop" pods={[pod(["app"])]} /></div>));
    expect(screen.getByRole("log")).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });

  // An application's page put the focus on its logs, half below the fold:
  // the first Tab and screen readers started mid-page.
  it("leaves the focus alone where the logs are one part of a page", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} takeFocus={false} />));
    expect(screen.getByRole("log")).not.toHaveFocus();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("keys with the focus outside the viewer", () => {
  // The object page's Logs tab: a click on the tab leaves the focus on it, and the page's s is its shell or Scale.
  // The page's tab bar labels the panel the viewer is in; the dock has a tab bar of its own.
  function onLogsTab() {
    const pageKeys = vi.fn();
    window.addEventListener("keydown", pageKeys);
    render(wrap(
      <>
        <div role="tablist" aria-label="Views"><button type="button" role="tab" id="tab-logs" aria-selected="true">Logs</button></div>
        <div role="tabpanel" aria-labelledby="tab-logs"><LogViewer namespace="shop" pods={[pod(["app"])]} /></div>
        <div role="tablist" aria-label="Terminal sessions"><button type="button" role="tab" aria-selected="true">sh web-1</button></div>
      </>,
    ));
    return { tab: screen.getByRole("tab", { name: "Logs" }), dockTab: screen.getByRole("tab", { name: "sh web-1" }), pageKeys, done: () => window.removeEventListener("keydown", pageKeys) };
  }

  it("gives the viewer its keys while the focus is on the tab bar or the page, and the page doesn't get them", () => {
    const { tab, pageKeys, done } = onLogsTab();
    tab.focus();
    fireEvent.keyDown(tab, { key: "s" });
    expect(followButton()).toHaveAttribute("aria-pressed", "false");
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: "s" });
    expect(followButton()).toHaveAttribute("aria-pressed", "true");
    expect(pageKeys).not.toHaveBeenCalled();
    done();
  });

  it("leaves n to the page (its namespace picker) while there is no filter, and takes it once there is", () => {
    stream.logs = [entry("INFO a"), entry("ERROR one"), entry("INFO b"), entry("ERROR two")];
    const { tab, pageKeys, done } = onLogsTab();
    tab.focus();
    fireEvent.keyDown(tab, { key: "n" });
    expect(pageKeys).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("log"), { key: "/" });
    fireEvent.change(screen.getByRole("textbox", { name: "Filter logs…" }), { target: { value: "error" } });
    tab.focus();
    fireEvent.keyDown(tab, { key: "n" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    expect(pageKeys).toHaveBeenCalledTimes(1);
    done();
  });

  it("gives the viewer no keys while the focus is on the dock's tab bar", () => {
    const { dockTab, pageKeys, done } = onLogsTab();
    dockTab.focus();
    fireEvent.keyDown(dockTab, { key: "s" });
    expect(followButton()).toHaveAttribute("aria-pressed", "true");
    expect(pageKeys).toHaveBeenCalledTimes(1);
    done();
  });

  it("leaves the tabs their arrow and number keys", () => {
    const { tab, pageKeys, done } = onLogsTab();
    tab.focus();
    fireEvent.keyDown(tab, { key: "ArrowRight" });
    fireEvent.keyDown(tab, { key: "2" });
    expect(pageKeys).toHaveBeenCalledTimes(2);
    done();
  });

  it("keeps the focus in the viewer after the jump to the newest line", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    fireEvent.keyDown(screen.getByRole("log"), { key: "s" });
    // A click focuses the button, which goes once the viewer follows again.
    const jump = screen.getByRole("button", { name: /Newest line/ });
    jump.focus();
    fireEvent.click(jump);
    expect(document.activeElement).toBe(screen.getByRole("log"));
    expect(followButton()).toHaveAttribute("aria-pressed", "true");
  });
});

describe("several containers", () => {
  it("opens a workload on its default container, and can show all of them", () => {
    const workloadPod = (name: string) => ({
      metadata: { name, annotations: { "kubectl.kubernetes.io/default-container": "app" } },
      spec: { containers: [{ name: "proxy" }, { name: "app" }] },
      status: { containerStatuses: [{ name: "proxy", state: { running: {} } }, { name: "app", state: { running: {} } }] },
    });
    render(wrap(<LogViewer namespace="shop" pods={[workloadPod("web-7d9f-abcde"), workloadPod("web-7d9f-fghij")]} label="Deployment web" />));
    expect(stream.calls.at(-1)!.sources).toEqual([{ pods: "web-7d9f-abcde,web-7d9f-fghij", container: "app", follow: true }]);
    fireEvent.change(screen.getAllByRole("combobox", { name: "Select container" })[0]!, { target: { value: "*" } });
    expect(stream.calls.at(-1)!.sources).toEqual([
      { pods: "web-7d9f-abcde,web-7d9f-fghij", container: "proxy", follow: true },
      { pods: "web-7d9f-abcde,web-7d9f-fghij", container: "app", follow: true },
    ]);
  });

  it("merges every container of a pod by default and tags each line", () => {
    stream.logs = [entry("INFO from app", "app"), entry("INFO from proxy", "proxy")];
    stream.statuses = [open("app"), open("proxy")];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app", "proxy"])]} />));
    expect(stream.calls.at(-1)!.sources).toEqual([
      { pods: "web-1", container: "app", follow: true },
      { pods: "web-1", container: "proxy", follow: true },
    ]);
    expect(screen.getAllByRole("combobox", { name: "Select container" })[0]).toHaveValue("*");
    expect(screen.getByTitle("proxy")).toHaveTextContent("proxy");
  });
});

describe("when the stream fails", () => {
  it("says why instead of showing no lines", () => {
    stream.logs = [];
    stream.statuses = [{ ...open(), phase: "ended", problems: [{ pod: "web-1", container: "app", message: 'Log stream stopped (non-retriable): failed to open log stream for pod shop/web-1: pods "web-1" not found' }] }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("Pod web-1 no longer exists.")).toBeInTheDocument();
    expect(screen.queryByText("No log output")).not.toBeInTheDocument();
  });

  it("offers to reconnect after the connection drops", () => {
    const reconnect = vi.fn();
    stream.reconnect = reconnect;
    stream.statuses = [{ ...open(), phase: "ended", lost: true }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("Disconnected from the log stream.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(reconnect).toHaveBeenCalled();
  });

  it("waits for the first lines rather than saying there are none", () => {
    stream.logs = [];
    stream.statuses = [{ ...open(), answered: false }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("Waiting for log lines…")).toBeInTheDocument();
    expect(screen.queryByText("No log output")).not.toBeInTheDocument();
  });

  it("says it is connecting before the stream opens", () => {
    stream.logs = [];
    stream.statuses = [{ ...open(), phase: "connecting", answered: false }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("Connecting…")).toBeInTheDocument();
    expect(screen.getByRole("log")).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("No log output")).not.toBeInTheDocument();
  });

  it("says no log output once a stream that read everything ends with nothing", () => {
    stream.logs = [];
    stream.statuses = [{ source: { pods: "web-1", container: "app", follow: false }, phase: "ended", lost: false, problems: [], answered: true }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("No log output")).toBeInTheDocument();
  });
});

describe("long lines and long logs", () => {
  it("marks a line the server cut, and says when earlier lines were left out", () => {
    stream.logs = [entry("INFO before"), { ...entry("INFO {\"payload\":"), cut: { kept: 262_144, full: 400_000 } }, entry("INFO after")];
    stream.statuses = [{ ...open(), problems: [{ pod: "web-1", container: "app", code: "history_cut", message: "Earlier lines past 50 MiB left out; following new lines" }] }];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("… (line cut at 256 KiB of 390.6 KiB)")).toBeInTheDocument();
    expect(screen.getByText("Showing the first 50 MiB of web-1's earlier lines, then its new ones. Pick fewer lines to see the lines in between.")).toBeInTheDocument();
  });
});

describe("lines the viewer no longer holds", () => {
  const shownRows = () => [...screen.getByRole("log").querySelectorAll("[data-index]")].map((el) => el.textContent ?? "");

  // 2,000 lines a second: "3,000 new lines" after 10 s in which 20,000 came, and the rest skipped without a word.
  it("counts every line that came while paused, and says how many went before they were shown", () => {
    const { rerender } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "s" });
    // 100 lines came; the buffer of 30 holds the newest of them.
    stream.logs = Array.from({ length: 30 }, (_, i) => entry(`INFO later ${70 + i}`));
    stream.received = 130;
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(shownRows()[0]).toMatch(/line 0$/);
    expect(screen.getByRole("button", { name: /^100 new lines/ })).toBeInTheDocument();
    fireEvent.keyDown(log, { key: "s" });
    expect(screen.getByText(/^70 lines came while paused and went before they were shown: the viewer keeps the newest 30\./)).toBeInTheDocument();
    // A line's number counts those before it that went.
    expect(shownRows()[0]).toMatch(/^101.*later 70$/);
    // Paused again, the note goes: it was about the last pause.
    fireEvent.keyDown(log, { key: "s" });
    expect(screen.queryByText(/came while paused/)).toBeNull();
  });

  it("says a filtered count is at least that many when lines went unseen", async () => {
    const { rerender } = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "/" });
    fireEvent.change(await screen.findByRole("textbox", { name: "Filter logs…" }), { target: { value: "l" } });
    fireEvent.keyDown(log, { key: "s" });
    stream.logs = Array.from({ length: 30 }, (_, i) => entry(`INFO ${i % 2 ? "later" : "other"} ${i}`));
    stream.received = 130;
    rerender(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByRole("button", { name: /^15\+ new lines/ })).toBeInTheDocument();
  });

  it("says it holds only the newest lines, and Download gets the whole log from the server", async () => {
    stream.received = 130;
    const getText = vi.spyOn(apiClient, "getText").mockResolvedValue("2026-10-05T21:00:00Z INFO the first line\n2026-10-05T22:00:00Z INFO line 99\n");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logs");
    try {
      render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
      expect(screen.getByText("Only the newest 30 lines are kept here; the log has more.")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: /^Download the whole log/ }).length).toBeGreaterThan(0);
      await act(async () => { fireEvent.keyDown(screen.getByRole("log"), { key: "s", ctrlKey: true }); });
      expect(getText).toHaveBeenCalledWith("/api/v1/namespaces/shop/pods/web-1/log?container=app&timestamps=true&tailLines=0", expect.objectContaining({ timeoutMs: expect.any(Number) }));
      const blob = created.mock.calls[0]![0] as Blob;
      expect(await blob.text()).toBe("2026-10-05T21:00:00Z INFO the first line\n2026-10-05T22:00:00Z INFO line 99");
      expect(await screen.findByText("Saved the whole log")).toBeInTheDocument();
    } finally {
      getText.mockRestore();
      click.mockRestore();
      created.mockRestore();
    }
  });

  // The command it named had no namespace, so it read another namespace's pod or none;
  // and no cluster, so it read kubectl's current context, which needn't be the one shown.
  it("names the kubectl command that gets all of a log longer than the server sends, with its cluster and namespace", async () => {
    useAppStore.setState({ currentContext: "prod eu" });
    stream.received = 130;
    const big = `2026-10-05T21:00:00Z ${"x".repeat(1000)}\n`.repeat(10_500);
    const getText = vi.spyOn(apiClient, "getText").mockImplementation(async (path) => (path.includes("tailLines=0") ? big : "2026-10-05T22:00:00Z INFO line 99\n"));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logs");
    try {
      render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
      await act(async () => { fireEvent.keyDown(screen.getByRole("log"), { key: "s", ctrlKey: true }); });
      expect(await screen.findByText(/kubectl --context 'prod eu' logs web-1 -n shop -c app gets all of it\.$/)).toBeInTheDocument();
    } finally {
      getText.mockRestore();
      click.mockRestore();
      created.mockRestore();
    }
  });

  // For a time range, the command it named read the whole log.
  it("names the kubectl command for the time range of a range's download that the server capped", async () => {
    stream.received = 130;
    const big = `2026-10-05T21:00:00Z ${"x".repeat(1000)}\n`.repeat(10_500);
    const getText = vi.spyOn(apiClient, "getText").mockImplementation(async (path) => (path.includes("tailLines=0") ? big : "2026-10-05T22:00:00Z INFO line 99\n"));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logs");
    const lastHour = { read: () => ({ range: { kind: "since" as const, preset: "1h", from: new Date(Date.now() - 3_600_000).toISOString() } }), save: () => {}, lineHref: () => "" };
    try {
      render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} address={lastHour} />));
      await act(async () => { fireEvent.keyDown(screen.getByRole("log"), { key: "s", ctrlKey: true }); });
      expect(getText.mock.calls[0]![0]).toContain("sinceSeconds=");
      expect(await screen.findByText(/kubectl logs web-1 -n shop -c app --since=360\ds gets all of it\.$/)).toBeInTheDocument();
    } finally {
      getText.mockRestore();
      click.mockRestore();
      created.mockRestore();
    }
  });

  // "All lines" said "50,000 lines" of a log of 440,011.
  it("says a whole log may have more than the 50,000 lines the server sends", () => {
    const allLines = { read: () => ({ range: { kind: "tail" as const, lines: 0 } }), save: () => {}, lineHref: () => "" };
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} address={allLines} />));
    expect(screen.queryByText(/the log may have more/)).toBeNull();
    cleanup();
    stream.logs = Array.from({ length: 50_000 }, (_, i) => entry("INFO busy", "app", Date.parse("2026-10-05T23:00:00Z") + i));
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} address={allLines} />));
    expect(screen.getByText("Only the last 50,000 lines are read; the log may have more.")).toBeInTheDocument();
  });
});

describe("a link to a time", () => {
  const at = "2026-10-05T22:00:02Z";

  it("reads from a few minutes before, doesn't follow, and marks the first line at that time", () => {
    // Lines 200 ms apart from 22:00:00: line 10 is the first at 22:00:02.
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} at={at} />));
    expect(stream.calls.at(-1)).toMatchObject({ tailLines: 0, sinceTime: "2026-10-05T21:55:02.000Z" });
    expect(followButton()).toHaveAttribute("aria-pressed", "false");
    expect(screen.getAllByRole("combobox", { name: "Time range" })[0]).toHaveValue("at");
    expect(screen.getByText("line 10").closest(".group")).toHaveClass("bg-accent-muted");
  });

  it("waits for the line at the time while the history arrives, then says if none came", async () => {
    // Every line so far is before the time: more may be on the way.
    stream.logs = Array.from({ length: 3 }, (_, i) => entry(`INFO early ${i}`, "app", Date.parse("2026-10-05T21:58:00Z") + i));
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} at={at} />));
    expect(screen.queryByText(/^No line after/)).not.toBeInTheDocument();
    expect(await screen.findByText(/^No line after/, {}, { timeout: 4_000 })).toBeInTheDocument();
  });

  it("says so when the lines it read all come after the time", () => {
    stream.logs = Array.from({ length: 3 }, (_, i) => entry(`INFO late ${i}`, "app", Date.parse("2026-10-05T23:00:00Z") + i));
    const first = render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} at={at} />));
    expect(screen.queryByText(/Only the last/)).not.toBeInTheDocument();
    first.unmount();
    // As many lines as the viewer keeps: the log was cut before the time.
    stream.logs = Array.from({ length: 50_000 }, (_, i) => entry("INFO busy", "app", Date.parse("2026-10-05T23:00:00Z") + i));
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} at={at} />));
    expect(screen.getByText(/^Only the last 50,000 lines are read/)).toBeInTheDocument();
    // The first line read isn't the one the link asked for, so it isn't marked as such.
    expect(document.querySelector(".bg-accent-muted.group")).toBeNull();
  });
});

describe("the run before a restart", () => {
  const restarted = {
    metadata: { name: "web-1" },
    spec: { containers: [{ name: "app" }] },
    status: { containerStatuses: [{ name: "app", restartCount: 1, state: { running: {} }, lastState: { terminated: { exitCode: 1, finishedAt: "2026-10-05T20:00:00Z" } } }] },
  };

  it("p switches to the run before and back", () => {
    render(wrap(<LogViewer namespace="shop" pods={[restarted]} />));
    const log = screen.getByRole("log");
    expect(stream.calls.at(-1)!.previous).toBe(false);
    fireEvent.keyDown(log, { key: "p" });
    expect(stream.calls.at(-1)).toMatchObject({ previous: true, sources: [{ pods: "web-1", container: "app", follow: false }] });
    expect(screen.getAllByRole("button", { name: /^Run before/ })[0]).toHaveAttribute("aria-pressed", "true");
    fireEvent.keyDown(log, { key: "p" });
    expect(stream.calls.at(-1)!.previous).toBe(false);
  });

  // p and a link to the run before (?previous=1) showed the current run of a container that never restarted, without a word.
  it("p says a container that never restarted has no run before, and shows its current run", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const noEarlier = "No earlier run: the container hasn't restarted. Showing its current run.";
    expect(screen.queryByText(noEarlier)).toBeNull();
    fireEvent.keyDown(screen.getByRole("log"), { key: "p" });
    expect(screen.getByText(noEarlier)).toBeInTheDocument();
    expect(stream.calls.every((c) => !c.previous)).toBe(true);
    fireEvent.keyDown(screen.getByRole("log"), { key: "p" });
    expect(screen.queryByText(noEarlier)).toBeNull();
  });

  it("says so when a link asks for the run before of a container that never restarted", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} previous />));
    expect(screen.getByText("No earlier run: the container hasn't restarted. Showing its current run.")).toBeInTheDocument();
    expect(stream.calls.every((c) => !c.previous)).toBe(true);
  });

  it("says nothing of the kind when the run before is there", () => {
    render(wrap(<LogViewer namespace="shop" pods={[restarted]} previous />));
    expect(stream.calls.at(-1)!.previous).toBe(true);
    expect(screen.queryByText(/No earlier run/)).toBeNull();
  });
});

describe("copy and download", () => {
  it("c copies the lines shown, with their times", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    nextId = 0;
    stream.logs = [entry("INFO starting"), entry("ERROR payment failed")];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    await act(async () => { fireEvent.keyDown(screen.getByRole("log"), { key: "c" }); });
    expect(writeText).toHaveBeenCalledWith("2026-10-05T22:00:00.000Z INFO starting\n2026-10-05T22:00:00.200Z ERROR payment failed");
    expect(await screen.findByText("Copied 2 lines")).toBeInTheDocument();
  });

  it("Ctrl+S or ⌘S downloads them as a file named for the pod", () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const created = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:logs");
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const event = fireEvent.keyDown(screen.getByRole("log"), { key: "s", ctrlKey: true });
    expect(event).toBe(false);
    expect(created).toHaveBeenCalledWith(expect.any(Blob));
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe("web-1-app-logs.txt");
    click.mockRestore();
    created.mockRestore();
  });
});

describe("the view in the address", () => {
  it("opens as the address says, writes what the reader picks, and links each line", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    nextId = 0;
    stream.logs = [entry("INFO starting"), entry("ERROR payment failed")];
    const save = vi.fn();
    const address = { read: () => ({ filter: "payment", level: "ERROR" as const }), save, lineHref: (at: number) => `/resources/pods/shop/web-1?tab=logs&at=${new Date(at).toISOString()}` };
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} address={address} />));
    expect(screen.getByRole("textbox", { name: "Filter logs…" })).toHaveValue("payment");
    expect(screen.queryByText("starting")).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ filter: "payment", level: "ERROR", range: { kind: "tail", lines: 500 } }));

    const link = screen.getByRole("link", { name: "Link to line 2" });
    expect(link).toHaveAttribute("href", "/resources/pods/shop/web-1?tab=logs&at=2026-10-05T22:00:00.200Z");
    await act(async () => { fireEvent.click(link); });
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/resources/pods/shop/web-1?tab=logs&at=2026-10-05T22:00:00.200Z`);
    expect(await screen.findByText("Copied a link to line 2")).toBeInTheDocument();
  });

  it("gives lines no links in the dock, which has no address of its own", () => {
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} docked />));
    expect(screen.queryByRole("link", { name: /Link to line/ })).toBeNull();
  });
});

describe("the counts in the header", () => {
  // "151 lines · 750 errors · 751 warnings": the lines the filter let through, the errors of every line.
  it("count the lines a text filter lets through, and say of how many", async () => {
    stream.logs = [
      ...Array.from({ length: 10 }, (_, i) => entry(`ERROR timeout ${i}`)),
      entry("INFO payment accepted"),
      entry("ERROR payment declined"),
      entry("INFO done"),
    ];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    expect(screen.getByText("13 lines")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "11 errors" })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("log"), { key: "/" });
    const input = await screen.findByRole("textbox", { name: "Filter logs…" });
    fireEvent.change(input, { target: { value: "payment" } });
    expect(screen.getByText("2 of 13 lines")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1 error" })).toBeInTheDocument();
    // The error badge picks the errors among them; the counts stay those of the filter's lines.
    fireEvent.click(screen.getByRole("button", { name: "1 error" }));
    expect(screen.getByText("1 of 13 lines")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "1 error" })).toHaveAttribute("aria-pressed", "true");
  });
});

describe("matches", () => {
  it("n and N go from match to match with every line shown", async () => {
    stream.logs = [entry("INFO a"), entry("ERROR one"), entry("INFO b"), entry("ERROR two")];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "/" });
    const input = await screen.findByRole("textbox", { name: "Filter logs…" });
    fireEvent.change(input, { target: { value: "error" } });
    fireEvent.click(screen.getByRole("button", { name: "Only matching lines" }));
    expect(screen.getByText("4 lines")).toBeInTheDocument();
    fireEvent.keyDown(log, { key: "n" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    fireEvent.keyDown(log, { key: "n" });
    expect(screen.getByText("1/2")).toBeInTheDocument();
    fireEvent.keyDown(log, { key: "N" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    // Enter and Shift+Enter in the field do the same.
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(screen.getByText("1/2")).toBeInTheDocument();
  });

  // Hiding the /healthz lines took a negative lookahead.
  it("hides the lines a leading !term matches, with every line shown too, and says how many", async () => {
    stream.logs = [entry("INFO GET /healthz 200"), entry("ERROR payment failed"), entry("INFO GET /healthz 200"), entry("INFO payment accepted"), entry("INFO done")];
    render(wrap(<LogViewer namespace="shop" pods={[pod(["app"])]} />));
    const log = screen.getByRole("log");
    fireEvent.keyDown(log, { key: "/" });
    const input = await screen.findByRole("textbox", { name: "Filter logs…" });
    fireEvent.change(input, { target: { value: "!healthz payment" } });
    expect(screen.getByText("2 of 5 lines")).toBeInTheDocument();
    expect(screen.getByText("2 hidden")).toBeInTheDocument();
    expect(screen.getAllByText("payment").map((m) => m.tagName)).toEqual(["MARK", "MARK"]);
    // With every line shown, the hidden lines stay hidden, and n goes from match to match.
    fireEvent.click(screen.getByRole("button", { name: "Only matching lines" }));
    expect(screen.getByText("3 of 5 lines")).toBeInTheDocument();
    fireEvent.keyDown(log, { key: "n" });
    expect(screen.getByText("2/2")).toBeInTheDocument();
    // Only !terms: the other lines, and nothing to go to.
    fireEvent.change(input, { target: { value: "!healthz" } });
    expect(screen.getByText("3 of 5 lines")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Next match/ })).toBeDisabled();
  });
});
