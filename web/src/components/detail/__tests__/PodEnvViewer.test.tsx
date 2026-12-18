// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ResolvedEnvVar } from "@/hooks/resources/usePodEnv";
import { lowContrastBadges } from "@/lib/__tests__/theme-contrast";

const { env, asked } = vi.hoisted(() => ({ env: { list: [] as ResolvedEnvVar[] }, asked: [] as (string | undefined)[] }));
vi.mock("@/hooks/resources/usePodEnv", () => ({
  usePodEnv: (_ns: string, _pod: string, container?: string) => {
    asked.push(container);
    return { data: { podName: "web-1", containerName: container ?? "app", env: env.list }, isLoading: false, error: null };
  },
}));

import { type PodEnvContainer, podEnvContainers, PodEnvViewer } from "../PodEnvViewer";

const row = (name: string, value: string, source: ResolvedEnvVar["source"], sourceDetail: string, more: Partial<ResolvedEnvVar> = {}): ResolvedEnvVar =>
  ({ name, value, source, sourceDetail, masked: false, ...more });

function renderViewer(containers: PodEnvContainer[] = [{ name: "app" }]) {
  return render(<MemoryRouter><PodEnvViewer namespace="shop" podName="web-1" containers={containers} /></MemoryRouter>);
}

afterEach(() => {
  env.list = [];
  asked.length = 0;
  vi.restoreAllMocks();
});

describe("PodEnvViewer", () => {
  // The server never sends a Secret's values, so the eye switched between the same dots.
  it("links a Secret's variable to the Secret's page with its values shown", () => {
    env.list = [row("TOKEN", "••••••••", "secret", "secret/db:token", { masked: true })];
    renderViewer();
    const link = screen.getByRole("link", { name: "Show the values of Secret db" });
    expect(link.getAttribute("href")).toMatch(/\/secrets\/shop\/db\?.*reveal=1/);
    expect(screen.queryByTitle("Reveal value")).toBeNull();
  });

  it("marks the values the container doesn't get, and counts each name once", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    env.list = [
      row("(error)", "failed to resolve configmap: gone-1", "envFrom", "configmap/gone-1"),
      row("(error)", "failed to resolve configmap: gone-2", "envFrom", "configmap/gone-2"),
      row("DUP", "inline", "inline", "inline"),
      row("DUP", "from-a", "configmap", "configmap/cm-a:DUP", { overridden: true, overriddenBy: "inline" }),
      row("DUP", "first", "inline", "inline", { overridden: true, overriddenBy: "inline" }),
      row("ONLY", "from-b", "configmap", "configmap/cm-b:ONLY"),
      row("ONLY", "from-a", "configmap", "configmap/cm-a:ONLY", { overridden: true, overriddenBy: "configmap/cm-b:ONLY" }),
    ];
    renderViewer();
    const rowOf = (name: string, value: string) =>
      screen.getAllByRole("row").find((tr) => within(tr).queryByText(name) && within(tr).queryByText(value))!;
    expect(within(rowOf("DUP", "from-a")).getByText("Overridden by env")).toBeInTheDocument();
    expect(within(rowOf("ONLY", "from-a")).getByText("Overridden by configmap/cm-b:ONLY")).toBeInTheDocument();
    expect(within(rowOf("DUP", "inline")).queryByText(/Overridden/)).toBeNull();
    expect(screen.getByText(/^2 variables/)).toBeInTheDocument();
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key/);
  });

  // The kubelet skips an optional reference that finds nothing.
  it("says an optional reference that finds nothing sets nothing, and doesn't count it", () => {
    env.list = [
      row("DUP", "from-a", "configmap", "configmap/cm-a:DUP"),
      row("DUP", "", "configmap", "configmap/cm-gone:DUP", { unset: true }),
    ];
    renderViewer();
    const rows = screen.getAllByRole("row");
    const unset = rows.find((tr) => within(tr).queryByText("Not set: the reference is optional and finds nothing"));
    expect(unset).toBeDefined();
    expect(within(unset!).queryByText(/Overridden/)).toBeNull();
    expect(screen.getByText(/^1 variable /)).toBeInTheDocument();
  });

  // The source badges' text was the chart color on its own tint: 2.8:1 for Secret and 4.4:1 for ConfigMap in light.
  it("draws every source's badge at 4.5:1 or more, in every theme", () => {
    env.list = [
      row("A", "1", "inline", "inline"),
      row("B", "2", "configmap", "configmap/cm:B"),
      row("C", "••••", "secret", "secret/db:C", { masked: true }),
      row("D", "web-1", "fieldRef", "metadata.name"),
      row("E", "500m", "resourceFieldRef", "limits.cpu"),
    ];
    const { container } = renderViewer();
    for (const detail of ["inline", "configmap/cm:B", "secret/db:C", "metadata.name", "limits.cpu"]) expect(screen.getByTitle(detail)).toBeInTheDocument();
    expect(lowContrastBadges(container)).toEqual([]);
  });

  it("lets you pick native sidecars and init containers", () => {
    env.list = [row("A", "1", "inline", "inline")];
    renderViewer([{ name: "app" }, { name: "proxy", role: "sidecar" }, { name: "setup", role: "init" }]);
    const select = screen.getByRole("combobox", { name: "Select container" });
    expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual(["app", "proxy (sidecar)", "setup (init)"]);
    fireEvent.change(select, { target: { value: "setup" } });
    expect(asked.at(-1)).toBe("setup");
  });
});

describe("podEnvContainers", () => {
  it("lists the containers, then native sidecars, then the other init containers", () => {
    expect(podEnvContainers({
      containers: [{ name: "app" }],
      initContainers: [{ name: "setup" }, { name: "proxy", restartPolicy: "Always" }],
    })).toEqual([{ name: "app" }, { name: "proxy", role: "sidecar" }, { name: "setup", role: "init" }]);
  });
});
