// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { MissingResult } from "@/pages/CrossClusterPage";

const wrap = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const asked = { sourceContext: "staging", targetContext: "prod", namespace: "shop", name: "app-config", resource: "configmaps", group: "" };

describe("MissingResult", () => {
  it("says which cluster has the object and which hasn't", () => {
    render(wrap(<MissingResult code="not_found_in_target" asked={asked} />));
    expect(screen.getByText("ConfigMap shop/app-config is only in staging: prod has none of that name.")).toBeTruthy();
  });

  it("says only what is known when the other cluster couldn't be read", () => {
    const { unmount } = render(wrap(<MissingResult code="source_missing_target_unread" status={403} asked={asked} />));
    expect(screen.getByText("ConfigMap shop/app-config isn't in staging. prod doesn't let you read it, so whether prod has it is unknown.")).toBeTruthy();
    unmount();
    render(wrap(<MissingResult code="target_missing_source_unread" status={502} asked={asked} />));
    expect(screen.getByText("ConfigMap shop/app-config isn't in prod. staging couldn't be read, so whether staging has it is unknown.")).toBeTruthy();
  });

  it("says when neither has it", () => {
    render(wrap(<MissingResult code="not_found" asked={asked} />));
    expect(screen.getByText("ConfigMap shop/app-config is in neither staging nor prod.")).toBeTruthy();
  });
});
