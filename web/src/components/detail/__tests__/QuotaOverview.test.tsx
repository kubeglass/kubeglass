// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { KubeObject } from "@/kinds/types";

import { LimitRangeOverview } from "../LimitRangeOverview";
import { QuotaOverview } from "../QuotaOverview";

const limitRanges = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/hooks/kube-query", () => ({ useLimitRanges: () => ({ data: limitRanges.list }) }));

const wrap = (ui: React.ReactNode) => (
  <QueryClientProvider client={new QueryClient()}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);

const quota = (hard: Record<string, string>, used: Record<string, string>, spec: Record<string, unknown> = {}): KubeObject => ({
  metadata: { name: "q", namespace: "shop" },
  spec: { hard, ...spec },
  status: { hard, used },
});

describe("QuotaOverview", () => {
  it("draws used against hard per resource, grouped, in cores and bytes", () => {
    limitRanges.list = [];
    render(wrap(<QuotaOverview
      data={quota(
        { "requests.cpu": "16", "requests.memory": "32Gi", pods: "10", "requests.storage": "100Gi", "services.loadbalancers": "0" },
        { "requests.cpu": "1300m", "requests.memory": "1664Mi", pods: "10", "requests.storage": "95Gi", "services.loadbalancers": "0" },
      )}
      namespace="shop"
    />));
    expect(screen.getByText("1 resource at its limit")).toBeTruthy();
    const groups = ["Compute", "Storage", "Object counts"].map((g) => screen.getByText(g));
    expect(groups).toHaveLength(3);
    const cpu = screen.getByText("requests.cpu").closest("li")!;
    expect(cpu.textContent).toBe("requests.cpu1.3 cores / 16 cores8%");
    expect(screen.getByText("requests.memory").closest("li")!.textContent).toBe("requests.memory1664Mi / 32Gi5%");
    expect(screen.getByText("pods").closest("li")!.textContent).toBe("pods10 / 10100%");
    expect(screen.getByText("requests.storage").closest("li")!.textContent).toBe("requests.storage95Gi / 100Gi95%");
    expect(within(screen.getByText("services.loadbalancers").closest("li")!).getByText("None allowed")).toBeTruthy();
    // A quota on requests needs every pod to set them.
    expect(screen.getByText("Every new pod must set requests.cpu, requests.memory, or the API server rejects it.")).toBeTruthy();
    expect(screen.getByText("No LimitRange in this namespace gives containers defaults for requests.cpu, requests.memory.")).toBeTruthy();
  });

  it("names the LimitRange that fills the requests in, and the quota's scopes", () => {
    limitRanges.list = [{ metadata: { name: "defaults", namespace: "shop" }, spec: { limits: [{ type: "Container", defaultRequest: { cpu: "100m" } }] } }];
    render(wrap(<QuotaOverview data={quota({ "requests.cpu": "1" }, { "requests.cpu": "0" }, { scopes: ["NotBestEffort"] })} namespace="shop" />));
    expect(screen.getByText("Nothing used yet")).toBeTruthy();
    expect(screen.getByText("requests.cpu").closest("li")!.textContent).toBe("requests.cpu0m / 1 core0%");
    expect(screen.getByText("NotBestEffort")).toBeTruthy();
    expect(screen.getByText("Pods that set a request or limit")).toBeTruthy();
    expect(screen.getByRole("link", { name: "defaults" }).getAttribute("href")).toBe("/resources/limitranges/shop/defaults");
  });
});

describe("LimitRangeOverview", () => {
  it("makes a table per type, and a short list per resource for narrow cards", () => {
    render(<LimitRangeOverview data={{
      metadata: { name: "lr", namespace: "shop" },
      spec: { limits: [
        { type: "PersistentVolumeClaim", min: { storage: "1Gi" }, max: { storage: "100Gi" } },
        { type: "Container", default: { cpu: "500m" }, defaultRequest: { cpu: "100m" }, max: { cpu: "4" } },
      ] },
    }} />);
    const tables = screen.getAllByRole("table");
    expect(tables.map((tb) => tb.querySelector("caption")?.textContent)).toEqual(["Containers", "Volume claims"]);
    const header = within(tables[0]!).getAllByRole("columnheader").map((th) => th.textContent);
    expect(header).toEqual(["Resource", "Min", "Max", "Default request", "Default limit", "Max limit ÷ request"]);
    const cpu = within(tables[0]!).getByRole("rowheader", { name: "cpu" }).closest("tr")!;
    expect([...cpu.querySelectorAll("td")].map((td) => td.textContent)).toEqual(["–", "4", "100m", "500m", "–"]);
    expect(screen.getByText("Each claim's storage request must stay between min and max.")).toBeTruthy();
    // The narrow form lists only what is set.
    const narrow = screen.getAllByRole("list")[0]!;
    expect(within(narrow).getAllByRole("term").map((dt) => dt.textContent)).toEqual(["Max", "Default request", "Default limit"]);
  });
});
