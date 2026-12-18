// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A confirmation opened on one cluster outlived a switch made from the
 * palette, and its Delete then removed the object of that name in the
 * cluster switched to.
 */
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";

import { useAppStore } from "@/stores/appStore";

import { confirm, confirmDelete, ConfirmProvider } from "../ConfirmDialog";

describe("ConfirmProvider", () => {
  beforeEach(() => {
    useAppStore.setState({ currentContext: "prod", clusterMarks: {} } as never);
  });

  it("cancels a delete it asked about when the cluster changes while it is open", async () => {
    render(<ConfirmProvider />);
    let choice!: Promise<unknown>;
    act(() => { choice = confirmDelete({ title: "Delete web?", deleteOptions: {} }); });
    expect(await screen.findByRole("dialog", { name: "Delete web?" })).toBeTruthy();

    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    expect(screen.queryByRole("dialog")).toBeNull();
    await expect(choice).resolves.toBeNull();
  });

  it("cancels a plain confirmation the same way", async () => {
    render(<ConfirmProvider />);
    let ok!: Promise<boolean>;
    act(() => { ok = confirm({ title: "Restart web?" }); });
    await screen.findByRole("dialog", { name: "Restart web?" });

    act(() => { useAppStore.setState({ currentContext: "staging" }); });
    expect(screen.queryByRole("dialog")).toBeNull();
    await expect(ok).resolves.toBe(false);
  });

  it("stays open while the cluster stays the same", async () => {
    render(<ConfirmProvider />);
    act(() => { void confirm({ title: "Restart web?" }); });
    await screen.findByRole("dialog", { name: "Restart web?" });
    act(() => { useAppStore.setState({ currentNamespace: "shop" }); });
    expect(screen.getByRole("dialog", { name: "Restart web?" })).toBeTruthy();
  });
});
