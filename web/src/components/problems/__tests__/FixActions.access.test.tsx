// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PermissionCheck } from "@/types";

const can: { allow: (c: PermissionCheck) => boolean; asked: PermissionCheck[] } = vi.hoisted(() => ({ allow: () => true, asked: [] }));
vi.mock("@/hooks/security/can-i", () => ({
  askCanI: (checks: PermissionCheck[]) => {
    can.asked.push(...checks);
    return Promise.resolve({ user: "me", results: checks.map((c) => ({ ...c, allowed: can.allow(c), requiredBinding: can.allow(c) ? undefined : `Ask for a RoleBinding that grants ${c.verb} on ${c.resource}.` })) });
  },
}));

import { FixActions, type FixSubject } from "@/components/problems/FixActions";

function subject(problem: string, extra: Partial<FixSubject> = {}): FixSubject {
  return { kind: "Deployment", group: "apps", namespace: "shop", name: "api", summary: { tone: "error", state: problem, problem, container: "app" }, ...extra };
}

function show(s: FixSubject) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><MemoryRouter><FixActions subject={s} /></MemoryRouter></QueryClientProvider>);
}

describe("FixActions' permissions", () => {
  afterEach(() => {
    can.allow = () => true;
    can.asked = [];
  });

  it("is the main button for a user who may patch the workload", async () => {
    show(subject("OOMKilled"));
    await waitFor(() => expect(can.asked).toContainEqual({ verb: "patch", resource: "deployments", group: "apps", namespace: "shop" }));
    expect(screen.getByRole("button", { name: "Raise memory" })).toHaveClass("kg-btn-primary");
    expect(screen.getByRole("button", { name: "Raise memory" })).toBeEnabled();
  });

  // A viewer was offered Raise memory, Roll back and Run now as the main button, and they failed after the dialog.
  it("says why a fix is refused, and isn't the main button then", async () => {
    can.allow = (c) => c.verb !== "patch";
    show(subject("OOMKilled"));
    expect(await screen.findByRole("button", { name: "Permission denied: change Deployment/api" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Raise memory" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Raise memory" })).not.toHaveClass("kg-btn-primary");
    // Refused across the namespace, it asks about the workload by name, as a Role can name it.
    expect(can.asked).toContainEqual({ verb: "patch", resource: "deployments", group: "apps", namespace: "shop", name: "api" });
  });

  it("gates Roll back on patching the Deployment and Run now on creating Jobs", async () => {
    can.allow = (c) => c.verb !== "patch" && !(c.verb === "create" && c.resource === "jobs");
    const { unmount } = show(subject("RolloutStuck"));
    expect(await screen.findByRole("button", { name: "Permission denied: roll back deployments" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Roll back" })).toBeDisabled();
    unmount();
    show(subject("CronJobFailing", { kind: "CronJob", group: "batch", name: "backup" }));
    expect(await screen.findByRole("button", { name: "Permission denied: run CronJobs now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run now" })).not.toHaveClass("kg-btn-primary");
    expect(can.asked).toContainEqual({ verb: "create", resource: "jobs", group: "batch", namespace: "shop" });
  });

  // Sync was offered to a viewer as the main button and failed after its dialog.
  it("gates an Argo CD Sync on patching the Application, asked by name", async () => {
    can.allow = (c) => !(c.verb === "patch" && c.resource === "applications");
    show(subject("ArgoOutOfSync", { kind: "Application", group: "argoproj.io", name: "shop" }));
    expect(await screen.findByRole("button", { name: "Permission denied: change Application/shop" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Sync" })).not.toHaveClass("kg-btn-primary");
    expect(can.asked).toContainEqual({ verb: "patch", resource: "applications", group: "argoproj.io", namespace: "shop", name: "shop" });
  });
});
