// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { KubeContext } from "@/types";

const contexts = vi.hoisted(() => ({ list: [] as KubeContext[] }));
vi.mock("@/hooks/kube-query", () => ({ useContexts: () => ({ data: contexts.list }) }));

import { KubeconfigCurrentBanner } from "../KubeconfigCurrentBanner";

const ctx = (name: string, extra: Partial<KubeContext> = {}): KubeContext => ({ name, cluster: name, isCurrent: false, ...extra });

describe("KubeconfigCurrentBanner", () => {
  afterEach(() => {
    sessionStorage.clear();
    contexts.list = [];
  });

  // A current context whose client certificate is gone: KubeGlass opened
  // colima instead, and said nothing about it in the app.
  it("says the kubeconfig's current context can't be used, and why", () => {
    contexts.list = [ctx("colima", { isCurrent: true }), ctx("work", { kubeconfigCurrent: true, problem: "the client certificate ~/.kube/work.crt doesn't exist" })];
    const { unmount } = render(<KubeconfigCurrentBanner />);
    expect(screen.getByRole("status")).toHaveTextContent("work, the kubeconfig's current context, can't be used: the client certificate ~/.kube/work.crt doesn't exist. KubeGlass opened another context instead; kubectl still uses work.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    unmount();
    // Dismissed for this tab: it stays away after a reload, for that reason.
    render(<KubeconfigCurrentBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows nothing when the current context works, or once it is fixed", () => {
    contexts.list = [ctx("colima", { isCurrent: true, kubeconfigCurrent: true })];
    render(<KubeconfigCurrentBanner />);
    expect(screen.queryByRole("status")).toBeNull();
  });
});
