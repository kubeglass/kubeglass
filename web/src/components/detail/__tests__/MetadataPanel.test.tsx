// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { MetadataPanel } from "../MetadataPanel";

const labels = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`l${i}`, `v${i}`]));
const metadata = {
  uid: "0000-uid",
  creationTimestamp: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  labels,
  annotations: { "deployment.kubernetes.io/revision": "3", note: "hello" },
  ownerReferences: [{ kind: "ReplicaSet", name: "web-7d9" }],
};

describe("MetadataPanel", () => {
  it("shows the UID, creation, owner, six labels and the annotations folded", () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><MetadataPanel metadata={metadata} namespace="shop" name="web" resource="pods" listId="pods" canPatch={false} /></MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText("0000-uid")).toBeTruthy();
    expect(screen.getByText(/3d ago/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "ReplicaSet/web-7d9" })).toHaveAttribute("href", expect.stringContaining("/web-7d9"));
    // One chip per pair, each a link to the list filtered by it.
    const chips = screen.getAllByRole("link").filter((l) => l.getAttribute("href")?.includes("?q="));
    expect(chips).toHaveLength(6);
    expect(chips[0]).toHaveAttribute("href", "/resources/pods?q=l0%3Dv0");
    fireEvent.click(screen.getByRole("button", { name: "+3 more" }));
    expect(screen.getAllByRole("link").filter((l) => l.getAttribute("href")?.includes("?q="))).toHaveLength(9);

    const toggle = screen.getByRole("button", { name: "Annotations (2)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("hello")).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByText("hello")).toBeTruthy();
  });

  // Esc on the open labels editor went to the page, which went back to the
  // list, and the focus ended up on the page.
  it("closes the labels editor on Esc and gives the focus back to its Edit button, before the page's Esc", () => {
    const seen: boolean[] = [];
    const pageEsc = (e: KeyboardEvent) => { seen.push(e.defaultPrevented); };
    window.addEventListener("keydown", pageEsc);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter><MetadataPanel metadata={metadata} namespace="shop" name="web" resource="pods" listId="pods" canPatch /></MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit labels" }));
    const done = screen.getByRole("button", { name: "Done editing labels" });
    done.focus();
    fireEvent.keyDown(done, { key: "Escape" });
    const edit = screen.getByRole("button", { name: "Edit labels" });
    expect(edit).toHaveFocus();
    // The page saw the key already handled.
    expect(seen).toEqual([true]);
    window.removeEventListener("keydown", pageEsc);
  });
});
