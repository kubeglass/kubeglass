// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const can: { allow: (c: PermissionCheck) => boolean; asked: PermissionCheck[] } = vi.hoisted(() => ({ allow: () => true, asked: [] }));
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: PermissionCheck[]) => {
    can.asked.push(...checks);
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: can.allow(c), requiredBinding: can.allow(c) ? undefined : "Ask for a RoleBinding that grants patch on deployments.apps in shop." })) });
  },
}));
const preview: { error: unknown; pending: boolean } = vi.hoisted(() => ({ error: null, pending: false }));
vi.mock("@/hooks/operations/useRevertChange", async (orig) => ({
  ...(await orig<object>()),
  useRevertPreview: () => ({ data: undefined, error: preview.error, isLoading: false }),
  useRevertChange: () => ({ mutate: vi.fn(), isPending: preview.pending }),
}));

import { RevertChangeDialog } from "@/components/changes/RevertChangeDialog";
import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { ApiError } from "@/lib/api";
import { usePageCommands } from "@/lib/page-commands";

import { RevertChangeButton } from "../RevertChangeButton";

const change: ChangeEntry = { id: 7, time: new Date().toISOString(), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "crashy", revertible: true };

function wrap(children: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{children}</QueryClientProvider>);
}

describe("RevertChangeButton", () => {
  afterEach(() => {
    can.allow = () => true;
    can.asked = [];
    preview.error = null;
    preview.pending = false;
  });

  it("is the main button for a user who may patch the object", async () => {
    wrap(<RevertChangeButton change={change} primary />);
    await waitFor(() => expect(can.asked).toContainEqual({ verb: "patch", resource: "deployments", group: "apps", namespace: "shop" }));
    expect(screen.getByRole("button", { name: "Revert change" })).toHaveClass("kg-btn-primary");
    expect(screen.getByRole("button", { name: "Revert change" })).toBeEnabled();
  });

  // A viewer was offered Revert change as the main fix, next to a header whose Roll back said they may not.
  it("is refused, and not the main button, for a user who may not, asking about the object too", async () => {
    can.allow = (c) => c.verb !== "patch";
    wrap(<RevertChangeButton change={change} primary />);
    const refused = await screen.findByRole("button", { name: "Permission denied: change Deployment/crashy" });
    expect(can.asked).toContainEqual({ verb: "patch", resource: "deployments", group: "apps", namespace: "shop", name: "crashy" });
    const button = screen.getByRole("button", { name: "Revert change" });
    expect(button).toBeDisabled();
    expect(button).not.toHaveClass("kg-btn-primary");
    fireEvent.click(refused);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks to create the object for a deletion it would undo", async () => {
    can.allow = (c) => c.verb !== "create";
    wrap(<RevertChangeButton change={{ ...change, action: "deleted" }} />);
    expect(await screen.findByRole("button", { name: "Permission denied: restore Deployment/crashy" })).toBeInTheDocument();
    expect(can.asked).toContainEqual({ verb: "create", resource: "deployments", group: "apps", namespace: "shop" });
  });
});

/** The palette's view of the page's commands, as buttons. */
function Commands() {
  const commands = usePageCommands();
  return <ul aria-label="Page commands">{commands.map((c) => <li key={c.label}><button type="button" onClick={c.run}>{`${c.label} · ${c.description ?? ""}`}</button></li>)}</ul>;
}

// The problem banner's Revert change had no key and no palette command: 46 Tabs from the top of the page.
describe("RevertChangeButton as a command", () => {
  afterEach(() => {
    can.allow = () => true;
  });

  it("offers the palette its Revert change, which opens the revert", async () => {
    wrap(<><RevertChangeButton change={change} command /><Commands /></>);
    fireEvent.click(await screen.findByRole("button", { name: "Revert change · Deployment/crashy" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("offers nothing without being asked to, or once the change is reverted", () => {
    const { unmount } = wrap(<><RevertChangeButton change={change} /><Commands /></>);
    expect(screen.queryByRole("button", { name: /· Deployment\/crashy/ })).toBeNull();
    unmount();
    wrap(<><RevertChangeButton change={{ ...change, reverted: true }} command /><Commands /></>);
    expect(screen.queryByRole("button", { name: /· Deployment\/crashy/ })).toBeNull();
  });

  it("opens nothing for a user who may not revert it", async () => {
    can.allow = (c) => c.verb !== "patch";
    wrap(<><RevertChangeButton change={change} command /><Commands /></>);
    await screen.findByRole("button", { name: "Permission denied: change Deployment/crashy" });
    fireEvent.click(screen.getByRole("button", { name: "Revert change · Deployment/crashy" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("RevertChangeDialog", () => {
  it("words a dry run the API server refused as the app's other refusals, with its words under Details", () => {
    preview.error = new ApiError(403, "Forbidden", { error: "forbidden", message: "your Kubernetes permissions do not allow access to deployments \"crashy\"", detail: "deployments.apps \"crashy\" is forbidden: User \"viewer\" cannot patch resource \"deployments\"" });
    wrap(<RevertChangeDialog change={change} open onClose={() => {}} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("You may not change Deployment/crashy in shop.");
    expect(alert.querySelector("details")).toHaveTextContent(/cannot patch resource "deployments"/);
  });
});

// Esc closed it while the revert ran, and its toasts went with it.
describe("RevertChangeDialog while the revert runs", () => {
  it("stays open on Esc and the X", async () => {
    preview.pending = true;
    const onClose = vi.fn();
    wrap(<RevertChangeDialog change={change} open onClose={onClose} />);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
    await new Promise((r) => setTimeout(r, 200));
    expect(onClose).not.toHaveBeenCalled();
    preview.pending = false;
  });
});
