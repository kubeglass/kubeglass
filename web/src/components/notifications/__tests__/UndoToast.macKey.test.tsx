// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

vi.mock("@/lib/utils", async (orig) => ({ ...(await orig<object>()), isMac: true }));
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { post: vi.fn(), get: vi.fn(), put: vi.fn() } }));
vi.mock("@/components/dialogs/ConfirmDialog", () => ({ confirm: vi.fn() }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: { success: vi.fn(), apiError: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { UndoToast } from "../UndoToast";

// The undo key came from navigator.platform, which is deprecated and empty
// in some browsers, so a Mac could be shown Ctrl+Z. It follows isMac, as
// the other key hints do.
describe("UndoToast on a Mac", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({ undoEntries: [] });
    useAppStore.setState({ currentContext: "kind-lab", clusterMarks: {} });
  });

  it("shows ⌘Z as the undo key", () => {
    useWorkspaceStore.getState().pushUndo({
      action: "delete",
      resourceKind: "Pod",
      resourceName: "web-1",
      namespace: "default",
      cluster: "kind-lab",
      snapshot: "kind: Pod\nmetadata:\n  name: web-1\n",
      objectPath: "/api/v1/namespaces/default/pods/web-1",
    });
    const { container } = render(<UndoToast />);
    expect(container.querySelector("kbd")).toHaveTextContent("⌘Z");
  });
});
