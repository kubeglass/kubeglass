// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { Row } from "@/kinds/types";

const api = vi.hoisted(() => ({
  get: vi.fn(async () => ({ data: [
    { metadata: { name: "web-hpa", namespace: "shop" }, spec: { scaleTargetRef: { kind: "Deployment", name: "web" }, minReplicas: 2, maxReplicas: 8 } },
    { metadata: { name: "other", namespace: "shop" }, spec: { scaleTargetRef: { kind: "Deployment", name: "api" } } },
  ] })),
  put: vi.fn(async () => ({})),
}));
vi.mock("@/lib/api", () => ({ apiClient: api, P: encodeURIComponent }));
const guard = vi.hoisted((): { typeText?: string } => ({}));
vi.mock("@/components/dialogs/GuardNotices", () => ({ useGuard: () => ({ notices: [], typeText: guard.typeText }), GuardNotices: () => null }));
const toast = vi.hoisted(() => ({ success: vi.fn(), apiError: vi.fn() }));
vi.mock("@/components/notifications/Toast", () => ({ kubeToast: toast }));

import { ScaleDialog, scalingHpas } from "@/components/resource-list/ScaleDialog";
import { currentRegistry } from "@/kinds/registry";
import { usePendingRollout } from "@/lib/pending-rollouts";
import { useAppStore } from "@/stores/appStore";
import { useWorkspaceStore } from "@/stores/workspaceStore";

function Progress() {
  return <p data-testid="progress">{usePendingRollout("Deployment", "shop", "web", { metadata: { generation: 3 }, status: { replicas: 3, readyReplicas: 3 } })?.text}</p>;
}

const wrap = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);
const row = (name: string): Row => ({ obj: { metadata: { name, namespace: "shop", generation: 3 } as Row["obj"]["metadata"], spec: { replicas: 3 } } });

describe("scalingHpas", () => {
  it("finds the autoscalers that set a row's count", () => {
    const hpas = [
      { metadata: { name: "a", namespace: "shop" }, spec: { scaleTargetRef: { kind: "Deployment", name: "web" } } },
      { metadata: { name: "b", namespace: "other" }, spec: { scaleTargetRef: { kind: "Deployment", name: "web" } } },
      { metadata: { name: "c", namespace: "shop" }, spec: { scaleTargetRef: { kind: "StatefulSet", name: "web" } } },
    ];
    expect(scalingHpas(hpas, "Deployment", [row("web")]).map((h) => h.metadata.name)).toEqual(["a"]);
    // Another cluster's web has its own autoscalers.
    expect(scalingHpas(hpas, "Deployment", [{ ...row("web"), cluster: "lab-eu" }])).toEqual([]);
    expect(scalingHpas([{ ...hpas[0]!, cluster: "lab-eu" }], "Deployment", [{ ...row("web"), cluster: "lab-eu" }]).map((h) => h.metadata.name)).toEqual(["a"]);
  });
});

describe("ScaleDialog", () => {
  // On a production cluster scaling to 0 asks for the name; the field showed it as its placeholder.
  it("names the type-the-name field with its instruction, and leaves it empty", () => {
    guard.typeText = "web";
    try {
      render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
      const field = screen.getByRole("textbox", { name: "Type web to confirm:" });
      expect(field).not.toHaveAttribute("placeholder");
      expect(field).toHaveValue("");
    } finally {
      guard.typeText = undefined;
    }
  });

  it("starts in the replica field and warns that an autoscaler owns the count, with a link to it", async () => {
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
    expect(screen.getByRole("textbox", { name: "Replicas" })).toHaveFocus();
    expect(await screen.findByRole("link", { name: "web-hpa" })).toHaveAttribute("href", "/resources/horizontalpodautoscalers/shop/web-hpa");
    expect(screen.getByRole("note").textContent).toContain("between 2 and 8");
  });

  // Firefox keeps a letter typed in a number field and reads the field as
  // empty, so Scale went off with no word why; Safari and Chrome drop it.
  it("says a count that isn't a whole number isn't one, the same in every browser, and keeps Scale off", () => {
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
    const field = screen.getByRole("textbox", { name: "Replicas" });
    for (const typed of ["4x", "1.5", "-1", "2e3"]) {
      fireEvent.change(field, { target: { value: typed } });
      expect(field).toHaveValue(typed);
      expect(field).toHaveAccessibleDescription(`“${typed}” isn't a replica count: type a whole number, 0 or more.`);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("button", { name: "Scale" })).toBeDisabled();
    }
    fireEvent.change(field, { target: { value: " 4 " } });
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("button", { name: "Scale" })).toBeEnabled();
  });

  it("steps the count with the arrow keys, as a number field does", () => {
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
    const field = screen.getByRole("textbox", { name: "Replicas" });
    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(field).toHaveValue("4");
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field).toHaveValue("2");
    // Shift+Up selects, and an input method's composition keeps its arrows.
    fireEvent.keyDown(field, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(field, { key: "ArrowUp", isComposing: true });
    expect(field).toHaveValue("2");
  });

  // A Japanese input method types full-width digits.
  it("takes a count typed in full-width digits, and says out loud when a count isn't one", () => {
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
    const field = screen.getByRole("textbox", { name: "Replicas" });
    fireEvent.change(field, { target: { value: "５" } });
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(screen.getByRole("button", { name: "Scale" })).toBeEnabled();
    fireEvent.change(field, { target: { value: "4x" } });
    expect(screen.getByRole("status")).toHaveTextContent("“4x” isn't a replica count");
  });

  it("reads another cluster's row's autoscalers on that cluster, and links to it there", async () => {
    useAppStore.setState({ currentContext: "colima" });
    api.get.mockClear();
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[{ ...row("web"), cluster: "lab-eu" }]} onClose={() => {}} />));
    expect(await screen.findByRole("link", { name: "web-hpa" })).toHaveAttribute("href", "/resources/horizontalpodautoscalers/shop/web-hpa?ctx=lab-eu");
    expect(api.get).toHaveBeenCalledWith("/api/v1/objects/autoscaling/v2/horizontalpodautoscalers?namespace=shop", expect.objectContaining({ cluster: "lab-eu" }));
  });

  it("hands the new count to onDone instead of a toast, and marks the scale under way", async () => {
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={onClose} onDone={onDone} />));
    fireEvent.change(screen.getByRole("textbox", { name: "Replicas" }), { target: { value: "5" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Scale" })); });
    expect(api.put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/web/scale", { replicas: 5 }, { cluster: undefined });
    expect(onDone).toHaveBeenCalledWith(5);
    expect(toast.success).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    // The Rollout card has something to show until the status says 5 of 5.
    render(<Progress />);
    expect(screen.getByTestId("progress").textContent).toBe("Scaling to 5 · 3 of 5 ready");
  });

  // Scaled from a list, one object could be scaled back from its page only; ⌘Z did nothing.
  it("offers to undo a list's scale of one object of this cluster, as its page does", async () => {
    useAppStore.setState({ currentContext: "colima" });
    useWorkspaceStore.getState().clearUndoHistory();
    toast.success.mockClear();
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("web")]} onClose={() => {}} />));
    fireEvent.change(screen.getByRole("textbox", { name: "Replicas" }), { target: { value: "5" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Scale" })); });
    expect(useWorkspaceStore.getState().getLatestUndo()).toMatchObject({
      action: "scale", resourceName: "web", namespace: "shop", cluster: "colima", previousReplicas: 3, replicas: 5, scalePath: "/api/v1/namespaces/shop/deployments/web/scale",
    });
    // The undo's toast says it was scaled.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("scales another cluster's row there, and shows it under way on that cluster's page only", async () => {
    useAppStore.setState({ currentContext: "colima" });
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[{ ...row("api"), cluster: "lab-eu" }]} onClose={() => {}} onDone={() => {}} />));
    fireEvent.change(screen.getByRole("textbox", { name: "Replicas" }), { target: { value: "4" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Scale" })); });
    expect(api.put).toHaveBeenCalledWith("/api/v1/namespaces/shop/deployments/api/scale", { replicas: 4 }, { cluster: "lab-eu" });
    const ApiProgress = () => <p data-testid="api-progress">{usePendingRollout("Deployment", "shop", "api", { metadata: { generation: 3 }, status: { replicas: 3, readyReplicas: 3 } })?.text ?? "none"}</p>;
    render(<ApiProgress />);
    // colima's api is another Deployment.
    expect(screen.getByTestId("api-progress").textContent).toBe("none");
    act(() => { useAppStore.setState({ currentContext: "lab-eu" }); });
    expect(screen.getByTestId("api-progress").textContent).toBe("Scaling to 4 · 3 of 4 ready");
  });

  it("doesn't show a scale under way for a row that already had the count", async () => {
    useAppStore.setState({ currentContext: "colima" });
    const at5: Row = { obj: { metadata: { name: "orders", namespace: "shop", generation: 3 } as Row["obj"]["metadata"], spec: { replicas: 5 } } };
    render(wrap(<ScaleDialog kind={currentRegistry().resolve("deployments")!} rows={[row("cart"), at5]} onClose={() => {}} onDone={() => {}} />));
    fireEvent.change(screen.getByRole("textbox", { name: "Replicas" }), { target: { value: "5" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Scale" })); });
    const Of = ({ name, replicas }: { name: string; replicas: number }) => (
      <p data-testid={name}>{usePendingRollout("Deployment", "shop", name, { metadata: { generation: 3 }, spec: { replicas }, status: { replicas, readyReplicas: replicas } })?.text ?? "none"}</p>
    );
    render(<><Of name="cart" replicas={3} /><Of name="orders" replicas={5} /></>);
    expect(screen.getByTestId("cart").textContent).toBe("Scaling to 5 · 3 of 5 ready");
    // Nothing changes for orders, so no new generation would ever end it.
    expect(screen.getByTestId("orders").textContent).toBe("none");
  });
});
