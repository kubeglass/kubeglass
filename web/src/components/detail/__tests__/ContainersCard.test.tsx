// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { ContainersCard } from "@/components/detail/ContainersCard";

const usage = vi.hoisted(() => ({ memoryBytes: 32 * 2 ** 20 }));
vi.mock("@/hooks/observability/useMetrics", () => ({
  usePodMetrics: (ns: string) => ({
    data: ns ? { containers: [{ name: "app", cpuCores: 0.012, memoryBytes: usage.memoryBytes }] } : undefined,
  }),
}));

const access = vi.hoisted(() => ({ logs: true, exec: true }));
vi.mock("@/hooks/security/useObjectAccess", () => ({ useObjectAccess: () => ({ ...access, edit: true, delete: true, known: true }) }));

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

function renderCard(pod: Parameters<typeof ContainersCard>[0]["data"]) {
  return render(<MemoryRouter><ContainersCard data={pod} /></MemoryRouter>);
}

describe("ContainersCard", () => {
  // metrics-server has no sample for a container that isn't running: the card said "usage not measured".
  it("says a container that isn't running isn't running now, instead of usage not measured", () => {
    renderCard({
      metadata: { name: "notification-svc-1", namespace: "shop" },
      spec: { containers: [{ name: "app", image: "svc:2", resources: { requests: { cpu: "100m", memory: "128Mi" } } }] },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "app", ready: false, restartCount: 14, state: { waiting: { reason: "CrashLoopBackOff" } } }],
      },
    });
    expect(screen.getByText("not running now · 100m requested · no limit")).toBeTruthy();
    expect(screen.getByText("not running now · 128Mi requested · no limit")).toBeTruthy();
    expect(screen.queryByText(/usage not measured/)).toBeNull();
  });

  it("says so for a waiting container beside one that runs, and shows the running one's usage", () => {
    renderCard({
      metadata: { name: "web-1", namespace: "shop" },
      spec: { containers: [{ name: "app", image: "nginx:1.27", resources: { requests: { cpu: "50m" } } }, { name: "sidecar", image: "proxy:1", resources: { requests: { cpu: "10m" } } }] },
      status: {
        phase: "Running",
        containerStatuses: [
          { name: "app", ready: true, restartCount: 0, state: { running: { startedAt: ago(30) } } },
          { name: "sidecar", ready: false, restartCount: 3, state: { waiting: { reason: "CrashLoopBackOff" } } },
        ],
      },
    });
    expect(screen.getByText(/^12m used · 50m requested/)).toBeTruthy();
    expect(screen.getByText(/^not running now · 10m requested/)).toBeTruthy();
  });

  it("shows a running container's last exit and its usage against requests and limits", () => {
    renderCard({
      metadata: { name: "web-1", namespace: "shop" },
      spec: { containers: [{ name: "app", image: "nginx:1.27", ports: [{ containerPort: 80 }], resources: { requests: { cpu: "50m", memory: "64Mi" }, limits: { cpu: "200m", memory: "128Mi" } }, readinessProbe: { httpGet: { path: "/healthz", port: 8080 }, periodSeconds: 5 } }] },
      status: {
        phase: "Running",
        containerStatuses: [{
          name: "app", ready: true, restartCount: 1,
          state: { running: { startedAt: ago(30) } },
          lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: ago(31) } },
        }],
      },
    });
    expect(screen.getByText(/Running for/)).toBeTruthy();
    expect(screen.getByText("OOMKilled, exit code 137")).toBeTruthy();
    expect(screen.getByText("12m used · 50m requested · 200m limit")).toBeTruthy();
    expect(screen.getByText("32Mi used · 64Mi requested · 128Mi limit")).toBeTruthy();
    expect(screen.getByText("80/TCP")).toBeTruthy();
    expect(screen.getByText("HTTP GET :8080/healthz, every 5s")).toBeTruthy();
  });

  // The Pods list read 1065Mi and this card 1Gi; a 2000Mi request read 2Gi, another amount.
  it("reads usage in whole Mi and a request or limit as the spec writes it, as the lists do", () => {
    usage.memoryBytes = 1065 * 2 ** 20;
    renderCard({
      metadata: { name: "web-1", namespace: "shop" },
      spec: { containers: [{ name: "app", image: "nginx:1.27", resources: { requests: { memory: "2000Mi" }, limits: { memory: "4000Mi" } } }] },
      status: { phase: "Running", containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: { startedAt: ago(30) } } }] },
    });
    usage.memoryBytes = 32 * 2 ** 20;
    expect(screen.getByText("1065Mi used · 2000Mi requested · 4000Mi limit")).toBeTruthy();
  });

  it("explains a crash loop and warns about missing requests and limits", () => {
    renderCard({
      metadata: { name: "crashy", namespace: "shop" },
      spec: { containers: [{ name: "main", image: "busybox" }] },
      status: {
        phase: "Running",
        containerStatuses: [{
          name: "main", ready: false, restartCount: 12,
          state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } },
          lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: ago(2) } },
        }],
      },
    });
    expect(screen.getByText("CrashLoopBackOff")).toBeTruthy();
    // The kubelet's back-off message says only what the badge does.
    expect(screen.queryByText(/back-off 5m0s/)).toBeNull();
    expect(screen.getByText("Error, exit code 1")).toBeTruthy();
    expect(screen.getByText(/No CPU or memory requests or limits/)).toBeTruthy();
  });

  it("marks init and sidecar containers", () => {
    renderCard({
      metadata: { name: "p", namespace: "shop" },
      spec: {
        initContainers: [{ name: "migrate" }, { name: "proxy", restartPolicy: "Always" }],
        containers: [{ name: "app" }],
      },
      status: { phase: "Pending" },
    });
    expect(screen.getByText("init")).toBeTruthy();
    expect(screen.getByText("sidecar")).toBeTruthy();
    expect(screen.getByText("Containers (3)")).toBeTruthy();
  });

  // A debugger said "Not ready" in warning color, and that it had no requests.
  it("doesn't call a debug container not ready, or warn that it sets no resources", () => {
    renderCard({
      metadata: { name: "web-1", namespace: "shop" },
      spec: {
        containers: [{ name: "app", image: "gcr.io/distroless/static", resources: { requests: { cpu: "50m" } } }],
        ephemeralContainers: [{ name: "debugger-x1", image: "busybox:1.36" }],
      },
      status: {
        phase: "Running",
        containerStatuses: [{ name: "app", ready: true, restartCount: 0, state: { running: { startedAt: ago(30) } } }],
        ephemeralContainerStatuses: [{ name: "debugger-x1", ready: false, restartCount: 0, state: { running: { startedAt: ago(1) } } }],
      },
    });
    expect(screen.getByText("debugger-x1")).toBeTruthy();
    expect(screen.queryByText("Not ready")).toBeNull();
    expect(screen.queryByText(/No CPU or memory requests or limits/)).toBeNull();
  });

  // The card said 6 restarts where the pod list said 3: it added the init container that had finished.
  it("counts restarts as the pod list does", () => {
    renderCard({
      metadata: { name: "web-1", namespace: "shop" },
      spec: {
        initContainers: [{ name: "migrate" }, { name: "proxy", restartPolicy: "Always" }],
        containers: [{ name: "app" }],
      },
      status: {
        phase: "Running",
        conditions: [{ type: "Initialized", status: "True" }],
        initContainerStatuses: [
          { name: "migrate", ready: false, restartCount: 3, state: { terminated: { reason: "Completed", exitCode: 0 } } },
          { name: "proxy", ready: true, started: true, restartCount: 2, state: { running: { startedAt: ago(30) } } },
        ],
        containerStatuses: [{ name: "app", ready: true, restartCount: 1, state: { running: { startedAt: ago(30) } } }],
      },
    });
    expect(screen.getByText("3 restarts in total")).toBeTruthy();
  });
});

// A container card said "Last exit: Error (code 1)" with no way to that run's log but three steps through the Logs tab.
describe("ContainersCard's links", () => {
  const crashing = {
    metadata: { name: "web-1", namespace: "shop" },
    spec: { initContainers: [{ name: "migrate", image: "m:1" }], containers: [{ name: "app", image: "a:1" }, { name: "proxy", image: "p:1" }] },
    status: {
      phase: "Running",
      initContainerStatuses: [{ name: "migrate", restartCount: 0, state: { terminated: { reason: "Completed", exitCode: 0 } } }],
      containerStatuses: [
        { name: "app", ready: true, restartCount: 3, state: { running: { startedAt: ago(2) } }, lastState: { terminated: { reason: "Error", exitCode: 1, finishedAt: ago(3) } } },
        { name: "proxy", ready: false, restartCount: 0, state: { waiting: { reason: "ContainerCreating" } } },
      ],
    },
  };
  const card = (name: string) => screen.getByText(name, { selector: "span.font-mono" }).closest("div.rounded-lg") as HTMLElement;
  const hrefs = (name: string) => within(card(name)).queryAllByRole("link").filter((a) => a.getAttribute("href")?.startsWith("/resources/pods/")).map((a) => [a.getAttribute("aria-label"), a.getAttribute("href")]);

  it("opens a container's logs, the run before its restart and a shell in it, on the pod's page", () => {
    Object.assign(access, { logs: true, exec: true });
    renderCard(crashing);
    expect(hrefs("app")).toEqual([
      ["Logs of app", "/resources/pods/shop/web-1?tab=logs&container=app"],
      ["Logs from the last run of app", "/resources/pods/shop/web-1?tab=logs&container=app&previous=1"],
      ["Shell in app", "/resources/pods/shop/web-1?tab=shell&container=app"],
    ]);
    // One that hasn't started has no logs and no shell; an init container that ran has logs, never a shell.
    expect(hrefs("proxy")).toEqual([]);
    expect(hrefs("migrate")).toEqual([["Logs of migrate", "/resources/pods/shop/web-1?tab=logs&container=migrate"]]);
  });

  it("leaves out what the user may not do, as the page's tabs do", () => {
    Object.assign(access, { logs: false, exec: false });
    renderCard(crashing);
    expect(hrefs("app")).toEqual([]);
    Object.assign(access, { logs: true, exec: true });
  });
});
