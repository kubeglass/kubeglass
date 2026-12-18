// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/useExtensions", async (orig) => ({ ...(await orig<object>()), useExtensions: () => ({ data: undefined }) }));

import { ExtensionsPreview } from "@/components/extensions/ExtensionsPreview";
import { currentRegistry } from "@/kinds/registry";

describe("ExtensionsPreview", () => {
  it("says a hotkey's :ns NAME switches namespace, and :ns alone opens the Namespaces list", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ExtensionsPreview file={{ hotkeys: { "Shift-1": { command: ":ns shop" }, "Shift-2": { command: ":ns" } } }} conflicts={[]} registry={currentRegistry()} localShell={false} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText(":ns shop switches to the namespace shop")).toBeInTheDocument();
    expect(screen.getByText(/^:ns opens /)).toBeInTheDocument();
  });
});
