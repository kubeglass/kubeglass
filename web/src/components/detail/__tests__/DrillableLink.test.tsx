// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import { DrillableImage, DrillableNamespace, DrillableNode, DrillableOwner } from "@/components/detail/DrillableLink";
import { useAppStore } from "@/stores/appStore";

function Where() {
  const l = useLocation();
  return <output data-testid="where">{l.pathname + l.search}</output>;
}

const show = (ui: React.ReactNode, at = "/resources/pods/shop/web-1?ctx=prod") => render(
  <QueryClientProvider client={new QueryClient()}>
    <MemoryRouter initialEntries={[at]}>{ui}<Where /></MemoryRouter>
  </QueryClientProvider>,
);

afterEach(() => useAppStore.setState({ currentContext: "", currentNamespace: "all" }));

describe("Drillable links", () => {
  it("are links with the object's address, the cluster and the namespace in view", () => {
    useAppStore.setState({ currentContext: "prod", currentNamespace: "shop" });
    show(<><DrillableOwner kind="ReplicaSet" name="web-6f8c" namespace="shop" /><DrillableNode name="colima" /><DrillableNamespace namespace="shop" /><DrillableImage image="nginx:1.27" /></>);
    expect(screen.getByRole("link", { name: "ReplicaSet/web-6f8c" })).toHaveAttribute("href", "/resources/replicasets/shop/web-6f8c?ctx=prod");
    expect(screen.getByRole("link", { name: "colima" })).toHaveAttribute("href", "/resources/nodes/colima?ctx=prod&ns=shop");
    expect(screen.getByRole("link", { name: "shop" })).toHaveAttribute("href", "/resources/namespaces/shop?ctx=prod&ns=shop");
    expect(screen.getByRole("link", { name: /nginx/ })).toHaveAttribute("href", "/security?tab=images&q=nginx%3A1.27&ctx=prod&ns=shop");
  });

  it("open in the app on a click, and leave ⌘-click to the browser's new tab", () => {
    useAppStore.setState({ currentContext: "colima", currentNamespace: "all" });
    show(<DrillableOwner kind="ReplicaSet" name="web-6f8c" namespace="shop" />, "/resources/pods/shop/web-1");
    const link = screen.getByRole("link", { name: "ReplicaSet/web-6f8c" });
    expect(link).toHaveAttribute("href", "/resources/replicasets/shop/web-6f8c");
    fireEvent.click(link, { metaKey: true });
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/pods/shop/web-1");
    fireEvent.click(link);
    expect(screen.getByTestId("where")).toHaveTextContent("/resources/replicasets/shop/web-6f8c");
  });

  // 24 px for a finger (WCAG 2.5.8) came from leading-5, which cn dropped for
  // the text-xs a page passes in, so a pod's Node and Namespace links were 20 px.
  it("are 24 px tall from padding, which a text size passed in leaves alone", () => {
    show(<><DrillableNode name="colima" className="font-mono text-xs" /><DrillableNamespace namespace="shop" className="text-xs" /></>);
    for (const name of ["colima", "shop"]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveClass("py-1", "-my-1", "text-xs");
    }
    expect(screen.getByRole("button", { name: /shop/ })).toHaveClass("p-1.5", "-my-1");
  });
});
