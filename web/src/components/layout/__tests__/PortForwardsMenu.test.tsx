// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The top bar's port forwards menu was a menu in name only: the focus
 * stayed on its button, the arrows did nothing, every row's buttons read
 * the same, and Esc left the focus on nothing.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { PortForward } from "@/hooks/operations/usePortForwards";

const forwards: PortForward[] = [
  { id: "a", namespace: "shop", pod: "web-1", service: "web", servicePort: 80, localPort: 8080, remotePort: 8080, createdAt: "", expiresAt: "" },
  { id: "b", namespace: "shop", pod: "api-1", localPort: 9000, remotePort: 9000, createdAt: "", expiresAt: "" },
];
vi.mock("@/hooks/operations/usePortForwards", async (orig) => ({ ...(await orig<object>()), usePortForwards: () => forwards }));

import { PortForwardsMenu } from "../PortForwardsMenu";

describe("PortForwardsMenu", () => {
  it("is a menu the keyboard goes into and out of, naming each forward", async () => {
    const user = userEvent.setup();
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><PortForwardsMenu /></MemoryRouter></QueryClientProvider>);
    const trigger = screen.getByRole("button", { name: /port forwards/i });
    trigger.focus();
    await user.keyboard("{Enter}");
    const items = screen.getAllByRole("menuitem");
    expect(document.activeElement).toBe(items[0]);
    expect(items.map((i) => i.textContent)).toEqual([
      "Open localhost:8080 → shop/web:80 in the browser",
      "Stop localhost:8080 → shop/web:80",
      "Open localhost:9000 → shop/api-1:9000 in the browser",
      "Stop localhost:9000 → shop/api-1:9000",
      "All port forwards",
    ]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[1]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
