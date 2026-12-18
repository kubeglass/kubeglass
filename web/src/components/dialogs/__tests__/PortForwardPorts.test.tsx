// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The port forward dialog starts only on ports that are whole numbers from
 * 1 to 65535. A number field reads "8e3" and "80.5" as numbers, which the
 * dialog cut to 8 and 80; Firefox keeps a letter in it and reads it empty.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type * as Forwards from "@/hooks/operations/usePortForwards";

const state = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("@/hooks/operations/usePortForwards", async (orig) => ({
  ...(await orig<typeof Forwards>()),
  usePortForwards: () => [],
  startPortForward: (...args: unknown[]) => (state.start(...args) as Promise<unknown> | undefined) ?? Promise.resolve({ localPort: 8080 }),
}));

import { PortForwardDialog } from "../PortForwardDialog";

function renderDialog(ports: Forwards.ForwardTarget["ports"]) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <PortForwardDialog open onClose={() => {}} target={{ kind: "pod", name: "web-1", namespace: "shop", ports }} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => state.start.mockReset());

describe("PortForwardDialog's ports", () => {
  it("starts on no local port that isn't a whole number, where it cut 8e3 to 8", () => {
    renderDialog([{ port: 80 }]);
    const local = screen.getByRole("spinbutton", { name: /Local port/ });
    for (const typed of ["8e3", "80.5"]) {
      fireEvent.change(local, { target: { value: typed } });
      fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
      expect(state.start).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent("Port must be between 1 and 65535");
    }
  });

  it("starts on no remote port typed that isn't one, where it sent port 0", () => {
    renderDialog([]);
    const [remote] = screen.getAllByRole("spinbutton");
    fireEvent.change(remote!, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Start forwarding/ }));
    expect(state.start).not.toHaveBeenCalled();
  });
});
