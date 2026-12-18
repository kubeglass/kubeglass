// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { kubeToast } from "@/components/notifications/Toast";
import type * as Forwards from "@/hooks/operations/usePortForwards";
import { ApiError } from "@/lib/api";

const state = vi.hoisted(() => ({ forwards: [] as Forwards.PortForward[], start: vi.fn(), pagePort: undefined as number | undefined }));
vi.mock("@/hooks/operations/usePortForwards", async (orig) => ({
  ...(await orig<typeof Forwards>()),
  usePortForwards: () => state.forwards,
  pagePort: () => state.pagePort,
  startPortForward: (...args: unknown[]) => (state.start(...args) as Promise<unknown> | undefined) ?? Promise.resolve({ localPort: 8080 }),
}));

import { PortForwardDialog } from "../PortForwardDialog";

function renderDialog(target: Partial<Forwards.ForwardTarget> = {}) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PortForwardDialog open onClose={() => {}} target={{ kind: "service", name: "web", namespace: "shop", ports: [{ port: 80, name: "http" }], ...target }} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const localPort = () => screen.getByRole("spinbutton", { name: /Local port/ });

beforeEach(() => {
  state.forwards = [];
  state.pagePort = undefined;
  state.start.mockReset();
});

describe("PortForwardDialog", () => {
  // It opened on Close, so ⇧F then Enter closed it instead of forwarding.
  it("opens on the local port, where Enter starts the forward", async () => {
    renderDialog();
    expect(localPort()).toHaveFocus();
    fireEvent.keyDown(localPort(), { key: "Enter" });
    await waitFor(() => expect(state.start).toHaveBeenCalled());
  });

  it("suggests a local port above 1023 for a low remote port, and says why", () => {
    renderDialog();
    expect(localPort()).toHaveValue(8080);
    expect(screen.getByText(/Ports below 1024 need admin rights/)).toBeInTheDocument();
  });

  it("keeps the remote port when it is 1024 or above", () => {
    renderDialog({ ports: [{ port: 5432 }] });
    expect(localPort()).toHaveValue(5432);
    expect(screen.queryByText(/Ports below 1024/)).toBeNull();
  });

  it("skips local ports other forwards use", () => {
    state.forwards = [{ id: "a", namespace: "shop", pod: "x", localPort: 8080, remotePort: 80, createdAt: "", expiresAt: "" }];
    renderDialog();
    expect(localPort()).toHaveValue(8081);
  });

  it("forwards a workload through one of its ready pods", async () => {
    const selector = { matchLabels: { app: "web" } };
    renderDialog({ kind: "workload", kindName: "Deployment", ports: [{ port: 3000 }], selector });
    expect(screen.getByText("Deployment")).toBeInTheDocument();
    expect(screen.getByText(/one of its ready pods/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    await waitFor(() => expect(state.start).toHaveBeenCalled());
    expect(state.start.mock.calls[0]![1]).toEqual({ kind: "workload", namespace: "shop", name: "web", remotePort: 3000, localPort: 3000, selector });
  });

  it("suggests the next port once a forward started", async () => {
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    await waitFor(() => expect(localPort()).toHaveValue(8081));
  });

  it("says at the field why this computer won't open the local port", async () => {
    state.start.mockImplementationOnce(() => Promise.reject(new ApiError(422, "Unprocessable Entity", { error: "local_port_not_allowed", message: "Local port 80 needs admin rights" })));
    renderDialog();
    fireEvent.change(localPort(), { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Port 80 needs admin rights on this computer. Use 8080 or another port from 1024 up.");
    expect(localPort()).toHaveAttribute("aria-invalid", "true");
    expect(localPort()).toHaveFocus();

    state.start.mockImplementationOnce(() => Promise.reject(new ApiError(409, "Conflict", { error: "local_port_in_use", message: "Local port 8080 is already in use" })));
    fireEvent.change(localPort(), { target: { value: "8080" } });
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Port 8080 is already in use on this computer.");
  });

  it("names the address another program holds the local port on", async () => {
    state.start.mockImplementationOnce(() => Promise.reject(new ApiError(409, "Conflict", { error: "local_port_in_use", message: "Local port 8080 is already in use", address: "127.0.0.1" })));
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Port 8080 is already in use on this computer, on 127.0.0.1. Pick another local port.");
  });

  it("says when the local port is KubeGlass's own", async () => {
    state.start.mockImplementationOnce(() => Promise.reject(new ApiError(409, "Conflict", { error: "local_port_is_kubeglass", message: "Local port 8080 is the port KubeGlass runs on." })));
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Port 8080 is the port KubeGlass runs on. Pick another local port.");
  });

  it("doesn't suggest the port this page comes from", () => {
    state.pagePort = 8080;
    renderDialog();
    expect(localPort()).toHaveValue(8081);
  });

  // In place, the main area's stacking context kept it under the dock, and its backdrop left the sidebar and top bar live.
  it("renders over the whole page, as other dialogs do", () => {
    const { container } = renderDialog();
    const dialog = screen.getByRole("dialog", { name: "Port forward" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(container.contains(dialog)).toBe(false);
    expect(document.body.contains(dialog)).toBe(true);
  });

  it("closes on Esc", async () => {
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <PortForwardDialog open onClose={onClose} target={{ kind: "pod", name: "web", namespace: "shop", ports: [{ port: 80 }] }} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.keyDown(localPort(), { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("links to every forward", () => {
    renderDialog();
    expect(screen.getByRole("link", { name: "All port forwards" })).toHaveAttribute("href", "/clusters?tab=forwards");
  });
});

describe("PortForwardDialog while a forward starts", () => {
  /** A start that waits for its answer, and fails as a browser does when it is aborted. */
  function pendingStart() {
    const answer: { resolve?: (v: unknown) => void } = {};
    state.start.mockImplementation((_qc: unknown, _target: unknown, signal: AbortSignal) => new Promise((resolve, reject) => {
      answer.resolve = resolve;
      signal.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    }));
    return answer;
  }
  const dialog = (open: boolean) => (
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PortForwardDialog open={open} onClose={() => {}} target={{ kind: "service", name: "web", namespace: "shop", ports: [{ port: 80, name: "http" }] }} />
      </MemoryRouter>
    </QueryClientProvider>
  );

  // A second Enter in the field started a second forward and reported the first, cut off, as a failure.
  it("starts one forward for two Enters, and reports no failure", async () => {
    const failed = vi.spyOn(kubeToast, "apiError");
    const answer = pendingStart();
    render(dialog(true));
    fireEvent.keyDown(localPort(), { key: "Enter" });
    fireEvent.keyDown(localPort(), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding|Starting/ }));
    expect(state.start).toHaveBeenCalledTimes(1);
    answer.resolve?.({ localPort: 8080 });
    await waitFor(() => expect(screen.getByRole("button", { name: /Start forwarding/ })).toBeEnabled());
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
  });

  it("says nothing failed when the dialog closes while a forward starts", async () => {
    const failed = vi.spyOn(kubeToast, "apiError");
    pendingStart();
    const view = render(dialog(true));
    fireEvent.keyDown(localPort(), { key: "Enter" });
    view.rerender(dialog(false));
    await new Promise((r) => setTimeout(r, 0));
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
  });
});
