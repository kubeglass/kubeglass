// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/dependents", () => ({
  findDependents: async () => [{ kind: "ReplicaSet", names: ["web-1"] }, { kind: "Pod", names: ["web-1-a", "web-1-b", "web-1-c", "web-1-d", "web-1-e"] }],
}));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));

import { ConfirmDialog } from "../ConfirmDialog";

describe("the delete dialog", () => {
  it("lists what goes with the object, and says it stays when the cascade orphans it", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmDialog open onClose={() => {}} onConfirm={() => {}} variant="danger" deleteOptions={{ cascade: true, owner: { kind: "Deployment", group: "apps", namespace: "shop", name: "web", uid: "d1" } }} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Deleted with it")).toBeTruthy();
    expect(screen.getByText("1 ReplicaSet")).toBeTruthy();
    expect(screen.getByText("5 pods")).toBeTruthy();
    expect(screen.getByText(/web-1-d and 1 more/)).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "Orphan" } });
    expect(screen.getByText("Kept, without an owner")).toBeTruthy();
  });
});
