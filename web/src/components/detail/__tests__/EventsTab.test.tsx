// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const backOff = {
  type: "Warning", reason: "BackOff", message: "Back-off restarting failed container", namespace: "production", count: 14,
  lastSeen: new Date().toISOString(),
  involvedObject: { kind: "Pod", name: "notification-svc-8f7e6d5c4-kl012", namespace: "production" },
};
const shown = vi.hoisted(() => ({ events: [] as object[] }));
vi.mock("@/hooks/kube-query", () => ({
  useResourceEvents: () => ({ isLoading: false, data: shown.events }),
}));
const problems = vi.hoisted(() => ({ rows: [] as object[] }));
vi.mock("@/hooks/cluster/useProblems", () => ({ useProblems: () => ({ data: { data: problems.rows } }) }));

import { useAppStore } from "@/stores/appStore";

import { eventMatches, EventsTab, hasProblemRow } from "../EventsTab";

describe("EventsTab", () => {
  beforeEach(() => { shown.events = [backOff]; problems.rows = []; });

  // In the dark theme ScalingReplicaSet was the links' blue (#60a5fa) beside the Object column's links, and isn't one.
  it("draws a progress reason in the text color, not a link's or the accent", () => {
    shown.events = [
      { ...backOff, type: "Normal", reason: "ScalingReplicaSet", message: "Scaled up replica set web-1 from 0 to 2", count: 1, involvedObject: { kind: "Deployment", name: "notification-svc", namespace: "production" } },
      { ...backOff, type: "Normal", reason: "Pulling", message: "Pulling image", count: 1 },
    ];
    render(<MemoryRouter><EventsTab namespace="production" kind="Deployment" name="notification-svc" /></MemoryRouter>);
    const table = screen.getByRole("table");
    for (const reason of ["ScalingReplicaSet", "Pulling"]) {
      const el = within(table).getByText(reason);
      expect(el.closest("a")).toBeNull();
      expect(el).toHaveClass("text-content-secondary");
      for (const linkLike of ["text-status-info", "text-accent", "text-content-link"]) expect(el).not.toHaveClass(linkLike);
    }
  });

  // A workload's events named their pods cut at the end: "notification-svc-8f7e6d5c…".
  it("cuts a pod's name in the middle, keeping its suffix, and gives the whole name as the title", () => {
    render(<MemoryRouter><EventsTab namespace="production" kind="Deployment" name="notification-svc" /></MemoryRouter>);
    const link = within(screen.getByRole("table")).getByRole("link", { name: /notification-svc-8f7e6d5c4-kl012/ });
    expect(link).toHaveAttribute("title", "Pod/notification-svc-8f7e6d5c4-kl012");
    const shown = [...link.querySelectorAll("[aria-hidden]")].map((e) => e.textContent);
    expect(shown).toEqual(["notification-svc-8f7e6d5c4", "-kl012"]);
  });

  // On a phone the table's Reason and Message columns were cut off past the card's edge.
  it("lists each event as a stacked row below the medium width, and keeps the table above it", () => {
    render(<MemoryRouter><EventsTab namespace="production" kind="Deployment" name="notification-svc" /></MemoryRouter>);
    const list = screen.getByRole("list", { name: "Resource events" });
    expect(list).toHaveClass("@md:hidden");
    const [item] = within(list).getAllByRole("listitem");
    expect(item).toHaveTextContent("BackOff");
    expect(item).toHaveTextContent("Back-off restarting failed container");
    expect(within(item!).getByRole("link", { name: /notification-svc-8f7e6d5c4-kl012/ })).toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveClass("hidden", "@md:table");
  });

  // On a touch screen the object's name looked like the text around it: it showed it was a link only on hover.
  it("draws an event's object as a link, 24 px tall for a finger, in the stacked rows and the table", () => {
    render(<MemoryRouter><EventsTab namespace="production" kind="Deployment" name="notification-svc" /></MemoryRouter>);
    const links = screen.getAllByRole("link", { name: /notification-svc-8f7e6d5c4-kl012/ });
    expect(links).toHaveLength(2);
    for (const link of links) expect(link).toHaveClass("text-content-link", "leading-5", "py-0.5", "-my-0.5");
  });

  // With Settings › Event colors off, how many times an event happened went with the colors.
  it("keeps an event's count with event colors off", () => {
    useAppStore.setState({ eventEnhancedColors: false });
    render(<MemoryRouter><EventsTab namespace="production" kind="Deployment" name="notification-svc" /></MemoryRouter>);
    expect(within(screen.getByRole("table")).getByText("×14")).toBeInTheDocument();
    useAppStore.setState({ eventEnhancedColors: true });
  });
});

// A workload's Events tab showed its warnings under every Pulled, Created and Started line, with no way to narrow it.
describe("EventsTab's Warnings only and filter", () => {
  const pulled = { ...backOff, type: "Normal", reason: "Pulled", message: "Successfully pulled image shop:1.0", count: 1 };
  const tab = (inPane = false) => {
    const view = <EventsTab namespace="production" kind="Deployment" name="notification-svc" />;
    return render(<MemoryRouter>{inPane ? <div data-detail-pane="">{view}</div> : view}</MemoryRouter>);
  };
  const reasons = () => within(screen.getByRole("table")).queryAllByText(/^(BackOff|Pulled)/).map((el) => el.textContent?.replace(/×\d+$/, ""));
  beforeEach(() => { shown.events = [backOff, pulled]; problems.rows = []; });

  it("opens on the Warning events of an object with a problem, and z shows every event again", () => {
    problems.rows = [{ kind: "Deployment", name: "notification-svc", namespace: "production", count: 1 }];
    tab();
    expect(reasons()).toEqual(["BackOff"]);
    expect(screen.getByRole("button", { name: /Warnings only \(1\)/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
    fireEvent.keyDown(document.body, { key: "z" });
    expect(reasons()).toEqual(["BackOff", "Pulled"]);
    fireEvent.keyDown(document.body, { key: "z" });
    expect(reasons()).toEqual(["BackOff"]);
  });

  it("shows every event of an object without a problem, and keeps those with the words typed, ! hiding", () => {
    tab();
    expect(reasons()).toEqual(["BackOff", "Pulled"]);
    const box = screen.getByRole("searchbox", { name: "Filter events" });
    fireEvent.change(box, { target: { value: "IMAGE shop" } });
    expect(reasons()).toEqual(["Pulled"]);
    fireEvent.change(box, { target: { value: "!pulled" } });
    expect(reasons()).toEqual(["BackOff"]);
    fireEvent.change(box, { target: { value: "nothing-like-it" } });
    expect(screen.getAllByText("Nothing matches “nothing-like-it”").length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByRole("button", { name: "Show all 2 events" })[0]!);
    expect(reasons()).toEqual(["BackOff", "Pulled"]);
  });

  it("leaves z to the list in the pane beside it", () => {
    problems.rows = [{ kind: "Deployment", name: "notification-svc", namespace: "production", count: 1 }];
    tab(true);
    fireEvent.keyDown(document.body, { key: "z" });
    expect(reasons()).toEqual(["BackOff"]);
  });

  it("finds an object's problem in its own row, an alike row naming it, or the pod a workload's row quotes", () => {
    const rows = [
      { kind: "Deployment", name: "web", namespace: "shop", from: { kind: "Pod", name: "web-1" } },
      { kind: "Pod", name: "batch-1", namespace: "shop", alike: { key: "k", names: ["batch-1", "batch-2"] } },
      { kind: "Job", name: "nightly", namespace: "shop", lastRun: { pod: "nightly-x", container: "main" } },
    ] as unknown as Parameters<typeof hasProblemRow>[0];
    expect(hasProblemRow(rows, "Deployment", "shop", "web")).toBe(true);
    expect(hasProblemRow(rows, "Pod", "shop", "web-1")).toBe(true);
    expect(hasProblemRow(rows, "Pod", "shop", "batch-2")).toBe(true);
    expect(hasProblemRow(rows, "Pod", "shop", "nightly-x")).toBe(true);
    expect(hasProblemRow(rows, "Pod", "other", "web-1")).toBe(false);
    expect(hasProblemRow(rows, "Pod", "shop", "web-2")).toBe(false);
  });

  it("matches an event's type in the UI's words too", () => {
    expect(eventMatches(backOff as never, ["warning"])).toBe(true);
    expect(eventMatches(backOff as never, ["pod/notification-svc-8f7e6d5c4-kl012"])).toBe(true);
    expect(eventMatches(backOff as never, ["!back-off"])).toBe(false);
  });
});
