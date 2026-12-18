// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * On a phone a claim's 40-character volume name ran out of its card and
 * the page scrolled sideways: the row's flex item is the hover card's
 * wrapper around the link, which kept the whole name's width, and the
 * link's own truncate never took effect. jsdom lays nothing out, so this
 * checks the classes that let the name give way.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { RelatedEntitiesCard } from "../RelatedEntitiesCard";

describe("a related object's row", () => {
  it("lets a long name shrink to an ellipsis, before its kind and relation", () => {
    const pvc = { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: "data-db-0", namespace: "shop" }, spec: { volumeName: "pvc-eed7aace-d725-4cc2-be03-47eb3d983b39" } };
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><RelatedEntitiesCard kind="persistentvolumeclaim" namespace="shop" resourceData={pvc as never} /></MemoryRouter></QueryClientProvider>);
    const link = screen.getByRole("link", { name: /pvc-eed7aace/ });
    const row = link.closest("div")!;
    // Each of the link's boxes up to the row may shrink below the name's width.
    for (let el: HTMLElement | null = link; el && el !== row; el = el.parentElement) expect(el).toHaveClass("min-w-0");
    const item = [...row.children].find((c) => c.contains(link))!;
    expect(item).toHaveClass("flex-1");
    expect(link.querySelector(".truncate")).toHaveTextContent("pvc-eed7aace-d725-4cc2-be03-47eb3d983b39");
    for (const other of [...row.children].filter((c) => c !== item)) expect(other).toHaveClass("shrink-0");
  });
});
