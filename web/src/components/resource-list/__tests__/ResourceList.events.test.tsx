// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Events list on a phone (390 px) showed only each event's object and
 * age: its type, reason and message weren't there to read. And a click or
 * a tap on a row opened the object the event is about, not the event; on
 * a wide screen with the side pane, a click on that object's name opened
 * the event beside the list instead of the object.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { BUILTIN_EXTRAS } from "@/kinds/columns";
import { buildRegistry } from "@/kinds/registry";
import type { Row } from "@/kinds/types";

import { ResourceList } from "../ResourceList";

// The kind as the app has it: with its hand-written columns.
const kind = buildRegistry(undefined, BUILTIN_EXTRAS).resolve("events")!;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const MIN = 60_000;

const event = (name: string, fields: Record<string, unknown>): Row => ({
  obj: {
    apiVersion: "v1",
    kind: "Event",
    metadata: { name, namespace: "production", uid: name, creationTimestamp: ago(120 * MIN) },
    ...fields,
  },
});

const backOff = event("notification-svc-8f7e6d5c4-kl012.17f3a", {
  type: "Warning",
  reason: "BackOff",
  message: "Back-off restarting failed container notification-svc in pod notification-svc-8f7e6d5c4-kl012",
  involvedObject: { kind: "Pod", apiVersion: "v1", namespace: "production", name: "notification-svc-8f7e6d5c4-kl012" },
  count: 14,
  lastTimestamp: ago(20 * MIN),
});
const pulled = event("api-gateway-7b9f4c6d8-xq2lm.17f3b", {
  type: "Normal",
  reason: "Pulled",
  message: "Successfully pulled image \"company/api-gateway:2.4.1\"",
  involvedObject: { kind: "Pod", apiVersion: "v1", namespace: "production", name: "api-gateway-7b9f4c6d8-xq2lm" },
  lastTimestamp: ago(40 * MIN),
});

const BACKOFF_PAGE = "/resources/events/production/notification-svc-8f7e6d5c4-kl012.17f3a";
const BACKOFF_POD = "/resources/pods/production/notification-svc-8f7e6d5c4-kl012";

/** Where the app is: the page a click went to. */
function At() {
  const { pathname, search } = useLocation();
  return <output data-testid="at">{pathname + search}</output>;
}

function renderList(props: { compact: boolean; showNamespace?: boolean; onOpenRow?: (row: Row) => void; rowHref?: (row: Row) => string | undefined; rowCluster?: (row: Row) => string | undefined }) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={["/resources/events"]}>
        <At />
        <ResourceList
          kind={kind}
          rows={[backOff, pulled]}
          columns={kind.columns ?? []}
          showNamespace={props.showNamespace ?? false}
          showStatus={false}
          sort={{ column: "lastSeen", dir: "asc" }}
          onSort={() => {}}
          selected={new Set()}
          onToggle={() => {}}
          onToggleAll={() => {}}
          focusedKey={undefined}
          onFocus={() => {}}
          actions={{ can: { logs: false, shell: false, restart: false, delete: false }, kindActions: [], canShell: () => false, may: () => false } as never}
          compact={props.compact}
          onOpenRow={props.onOpenRow}
          rowHref={props.rowHref}
          rowCluster={props.rowCluster}
          rowMenu={() => []}
          onContextMenu={() => {}}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return screen.getAllByRole("row").filter((r) => r.hasAttribute("data-index"));
}

// jsdom lays nothing out: the list is as wide as a phone's.
const sizes = ["offsetHeight", "offsetWidth", "clientWidth"].map((p) => [p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p)] as const);
let width = 358;
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => width });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as never);
});
afterAll(() => {
  for (const [p, d] of sizes) if (d) Object.defineProperty(HTMLElement.prototype, p, d);
  vi.restoreAllMocks();
});

describe("the Events list on a phone (390 px)", () => {
  it("shows each event's reason and message under its object", () => {
    width = 358;
    const [warning, normal] = renderList({ compact: true });
    expect(warning).toHaveTextContent("Pod/notification-svc-8f7e6d5c4-kl012");
    expect(warning).toHaveTextContent(/Warning · BackOff · Back-off restarting failed container notification-svc/);
    // A normal event doesn't spend the room on saying so.
    expect(normal).toHaveTextContent(/Pulled · Successfully pulled image "company\/api-gateway:2\.4\.1"/);
    expect(normal).not.toHaveTextContent("Normal");
  });

  it("gives a warning the warning tone, as the wide table's Type column does", () => {
    width = 358;
    const [warning] = renderList({ compact: true });
    expect(within(warning!).getByText("Warning")).toHaveClass("text-status-warning");
  });

  it("starts the line with the namespace across namespaces", () => {
    width = 358;
    const [warning] = renderList({ compact: true, showNamespace: true });
    expect(warning).toHaveTextContent(/production · Warning · BackOff/);
  });

  it("says when each event was last seen, which the list is sorted by, not when it was first written", () => {
    width = 358;
    const [warning, normal] = renderList({ compact: true });
    expect(screen.getByRole("columnheader", { name: /Last seen/ })).toHaveAttribute("aria-sort", "ascending");
    expect(screen.queryByRole("columnheader", { name: /^Age/ })).toBeNull();
    expect(warning).toHaveTextContent(/20m$/);
    expect(normal).toHaveTextContent(/40m$/);
  });
});

/** The link under a row's cells, which a click anywhere but on the row's own links and buttons lands on. */
const rowLink = (row: HTMLElement) => row.querySelector<HTMLAnchorElement>("a[data-row-link-under]");
const objectLink = (row: HTMLElement) => within(row).getByRole("link", { name: "Pod/notification-svc-8f7e6d5c4-kl012" });
const at = () => screen.getByTestId("at").textContent;

describe.each([
  ["on a phone (390 px)", 358, true],
  ["at 1440 px", 1100, false],
])("opening an event %s", (_, w, compact) => {
  it("opens the event on a click or tap on its row, as Enter does", () => {
    width = w;
    const [row] = renderList({ compact });
    expect(rowLink(row!)).toHaveAttribute("href", BACKOFF_PAGE);
    fireEvent.click(rowLink(row!)!);
    expect(at()).toBe(BACKOFF_PAGE);
  });

  it("opens the object the event is about from its Object link", () => {
    width = w;
    const [row] = renderList({ compact });
    expect(objectLink(row!)).toHaveAttribute("href", BACKOFF_POD);
    // The name's link no longer covers the row, so the rest of the row opens the event.
    expect(objectLink(row!)).not.toHaveClass("kg-list-link");
    fireEvent.click(objectLink(row!));
    expect(at()).toBe(BACKOFF_POD);
  });

  // The link under the cells is hidden from them (DataList's rowHref), so browse mode found only the objects' links.
  it("links the event from its reason, for the keyboard and screen readers", () => {
    width = w;
    const [row] = renderList({ compact });
    const reason = within(row!).getByRole("link", { name: "BackOff" });
    expect(reason).toHaveAttribute("href", BACKOFF_PAGE);
    // The row's own link: a click on it goes through to the row's (data-list.css), so it opens the event as the row does.
    expect(reason).toHaveAttribute("data-row-link");
  });
});

describe("an event's Object link at 1440 px", () => {
  it("shows a name cut in the middle whole on hover, as the row's own name does", () => {
    width = 1100;
    const [row] = renderList({ compact: false });
    const link = objectLink(row!);
    const head = link.querySelector<HTMLElement>("[data-mt-head]")!;
    Object.defineProperty(head, "scrollWidth", { configurable: true, value: 300 });
    Object.defineProperty(head, "clientWidth", { configurable: true, value: 120 });
    fireEvent.mouseMove(head);
    expect(link).toHaveAttribute("title", "Pod/notification-svc-8f7e6d5c4-kl012");
  });
});

describe("opening an event beside the list (the side pane, from 1280 px)", () => {
  it("opens the event in the pane on a plain click on its row", () => {
    width = 1100;
    const onOpenRow = vi.fn();
    const [row] = renderList({ compact: false, onOpenRow });
    fireEvent.click(rowLink(row!)!);
    expect(onOpenRow).toHaveBeenCalledWith(backOff);
    expect(at()).toBe("/resources/events");
  });

  it("leaves a click with a modifier to the browser, which opens the event's page in a new tab", () => {
    width = 1100;
    const onOpenRow = vi.fn();
    const [row] = renderList({ compact: false, onOpenRow });
    fireEvent.click(rowLink(row!)!, { metaKey: true });
    expect(onOpenRow).not.toHaveBeenCalled();
  });

  it("opens the object, not the event, from the Object link", () => {
    width = 1100;
    const onOpenRow = vi.fn();
    const [row] = renderList({ compact: false, onOpenRow });
    fireEvent.click(objectLink(row!));
    expect(onOpenRow).not.toHaveBeenCalled();
    expect(at()).toBe(BACKOFF_POD);
  });
});

describe("another cluster's event, in a list of several clusters", () => {
  it("opens the event and its object on that cluster", () => {
    width = 1100;
    const [row] = renderList({ compact: false, rowHref: () => `${BACKOFF_PAGE}?ctx=staging`, rowCluster: () => "staging" });
    expect(rowLink(row!)).toHaveAttribute("href", `${BACKOFF_PAGE}?ctx=staging`);
    expect(objectLink(row!)).toHaveAttribute("href", `${BACKOFF_POD}?ctx=staging`);
    expect(within(row!).getByRole("link", { name: "BackOff" })).toHaveAttribute("href", `${BACKOFF_PAGE}?ctx=staging`);
  });

  it("links the event from its reason on that cluster on a phone too", () => {
    width = 358;
    const [row] = renderList({ compact: true, rowHref: () => `${BACKOFF_PAGE}?ctx=staging`, rowCluster: () => "staging" });
    expect(within(row!).getByRole("link", { name: "BackOff" })).toHaveAttribute("href", `${BACKOFF_PAGE}?ctx=staging`);
  });
});
