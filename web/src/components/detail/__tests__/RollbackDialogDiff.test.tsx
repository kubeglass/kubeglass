// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const rs = (revision: string, image: string, mode: string) => ({
  metadata: { name: `web-${revision}`, annotations: { "deployment.kubernetes.io/revision": revision }, ownerReferences: [{ kind: "Deployment", name: "web" }] },
  spec: { template: { metadata: { labels: { app: "web", "pod-template-hash": revision } }, spec: { containers: [{ name: "app", image, env: [{ name: "MODE", value: mode }] }] } } },
});
vi.mock("@/hooks/kube-query", () => ({ useReplicaSets: () => ({ isLoading: false, data: [rs("6", "web:2", "fast"), rs("5", "web:2", "safe"), rs("4", "web:2", "slow")] }) }));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [] }), GuardNotices: () => null }));
vi.mock("@/lib/api", () => ({ apiClient: { post: vi.fn() }, P: encodeURIComponent }));

import { RollbackDialog } from "../RollbackDialog";

describe("RollbackDialog", () => {
  it("shows how the chosen revision differs from the current one, so revisions with the same image can be told apart", () => {
    render(<QueryClientProvider client={new QueryClient()}><RollbackDialog open onClose={() => {}} namespace="shop" name="web" currentRevision={6} onDone={() => {}} /></QueryClientProvider>);
    expect(screen.getByRole("region", { name: "What going back to revision 5 changes" }).textContent).toContain("MODE in app");
    expect(screen.getByText("safe")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: /Revision 4/ }));
    expect(screen.getByText("slow")).toBeTruthy();
  });
});
