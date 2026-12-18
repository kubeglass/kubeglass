// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

const LOG = "2026-10-04T10:00:00Z INFO starting\n2026-10-04T10:00:01Z FATAL lookup smtp.mail.svc: no such host\n";
const get = vi.fn((path: string, _opts?: { cluster?: string }) => Promise.resolve(path.includes("/log") ? LOG : undefined));
// Logs come as text (getText); other reads as JSON.
vi.mock("@/lib/api", async (orig) => ({ ...(await orig<object>()), apiClient: { get: (path: string, opts?: { cluster?: string }) => get(path, opts), getText: (path: string, opts?: { cluster?: string }) => get(path, opts) }, isDemoMode: () => false }));
const fetchedLogs = () => get.mock.calls.some(([path]) => path.includes("/log"));

const profile = vi.hoisted(() => ({ canExecPods: false }));
vi.mock("@/contexts/CapabilityProfileContext", () => ({ useProfile: () => profile }));

import { lastRunTarget, ProblemItem, problemsToExplain } from "@/components/problems/ProblemItem";
import type { ProblemRow } from "@/hooks/cluster/useProblems";
import { useAppStore } from "@/stores/appStore";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const row: ProblemRow = {
  group: "apps", version: "v1", resource: "deployments", kind: "Deployment", namespace: "shop", name: "mailer", uid: "uid-mailer",
  summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop", container: "mailer", since: ago(50), message: "back-off 5m0s restarting failed container=mailer pod=mailer-abc_shop" },
  owner: { group: "apps", kind: "Deployment", name: "mailer" },
  count: 1,
  from: { kind: "Pod", name: "mailer-abc" },
  also: [
    { summary: { tone: "error", state: "NoReadyEndpoints", problem: "NoReadyEndpoints" }, count: 1, object: { kind: "Service", name: "mailer" } },
    { summary: { tone: "warn", state: "Running", problem: "NotReady" }, count: 2 },
  ],
  alerts: [{ name: "KubePodCrashLooping", tone: "error", severity: "critical", since: ago(45), summary: "Pod is restarting." }],
  change: {
    id: 7, time: ago(52), action: "updated", group: "apps", resource: "deployments", kind: "Deployment", namespace: "shop", name: "mailer", manager: "argocd-controller",
    fields: [{ path: "spec.template.spec.containers[mailer].env[SMTP_HOST].value", old: "smtp.internal", new: "smtp.mail.svc" }],
  },
};

const wrap = (ui: ReactNode) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
);
const href = (p: ProblemRow, tab?: string) => `/resources/${p.resource}/${p.namespace}/${p.name}${tab ? `?tab=${tab}` : ""}`;

// 600 bare pods that can't be scheduled for one reason, as one row (internal/problems Alike).
const alike: ProblemRow = {
  group: "", version: "v1", resource: "pods", kind: "Pod", namespace: "batch", name: "job-29", uid: "uid-job-29", count: 600,
  summary: { tone: "error", state: "Pending", problem: "Unschedulable", since: ago(30), message: "0/1 nodes are available: 1 node(s) didn't match Pod's node affinity/selector." },
  alike: { key: "Unschedulable/1f2e", names: Array.from({ length: 100 }, (_, i) => `job-${String(i).padStart(2, "0")}`) },
};

describe("a row for several alike objects", () => {
  it("counts them, names the first few with links, and opens the rest in their list", () => {
    useAppStore.setState({ currentContext: "prod" });
    render(wrap(<ul><ProblemItem p={alike} href={href} /></ul>));
    const item = screen.getByRole("listitem");
    expect(within(item).getByText("600 pods can't be scheduled")).toBeTruthy();
    expect(within(item).getByRole("link", { name: "job-00" })).toHaveAttribute("href", "/resources/pods/batch/job-00");
    expect(within(item).getByRole("link", { name: "job-02" })).toBeTruthy();
    expect(within(item).queryByRole("link", { name: "job-03" })).toBeNull();
    expect(item).toHaveTextContent("job-00, job-01, job-02 and 597 more");
    // The list of exactly these pods, by the fold's key: their 1,000 names were an 8 to 46 KB address, which a proxy refuses on reload.
    const open = new URL(within(item).getByRole("link", { name: "Open the list" }).getAttribute("href")!, "http://x");
    expect(open.pathname).toBe("/resources/pods");
    expect(open.searchParams.get("ns")).toBe("batch");
    expect(open.searchParams.get("fold")).toBe("Unschedulable/1f2e");
    expect(open.searchParams.get("q")).toBeNull();
    // What one pod's page offers isn't the group's.
    expect(within(item).queryByRole("link", { name: "Events" })).toBeNull();
    expect(within(item).queryByText("· 600 affected")).toBeNull();
  });

  // A change that broke 600 bare pods could be reverted from none of them.
  it("offers Revert change for the change before their problem", () => {
    useAppStore.setState({ currentContext: "prod" });
    const change = { ...row.change!, revertible: true, resource: "configmaps", kind: "ConfigMap", group: "", namespace: "batch", name: "job-config" };
    render(wrap(<ul><ProblemItem p={{ ...alike, change }} href={href} /></ul>));
    expect(screen.getByRole("button", { name: /Revert change/ })).toBeTruthy();
  });
});

describe("ProblemItem", () => {
  // "for 59s" read the same 90 s later, while the bell said 2m32s for the same pods.
  it("keeps how long the problem, its change and its alerts have lasted current", () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date("2026-10-04T12:00:00Z"));
      const at = (s: number) => new Date(Date.now() - s * 1000).toISOString();
      const p: ProblemRow = {
        ...row, summary: { ...row.summary, since: at(59) },
        alerts: [{ ...row.alerts![0]!, since: at(50) }],
        change: { ...row.change!, time: at(70) },
      };
      render(wrap(<ul><ProblemItem p={p} href={href} /></ul>));
      expect(screen.getByText(/· for 59s/)).toBeTruthy();
      expect(screen.getByText(/· for 50s/)).toBeTruthy();
      expect(screen.getByText(/by argocd-controller, 1m10s ago/)).toBeTruthy();
      act(() => { vi.advanceTimersByTime(93_000); });
      expect(screen.getByText(/· for 2m32s/)).toBeTruthy();
      expect(screen.getByText(/· for 2m23s/)).toBeTruthy();
      expect(screen.getByText(/by argocd-controller, 2m43s ago/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers a debug container in the pod a crash loop is from, where shells may open", () => {
    profile.canExecPods = true;
    try {
      render(wrap(<ul><ProblemItem p={row} href={href} /></ul>));
      fireEvent.click(screen.getByRole("button", { name: "Debug" }));
      expect(screen.getByRole("dialog", { name: "Debug mailer-abc" })).toBeTruthy();
    } finally {
      profile.canExecPods = false;
    }
  });

  it("shows the change before the problem, the Service it breaks, its other problems and its alerts", () => {
    render(wrap(<ul><ProblemItem p={row} href={href} /></ul>));
    expect(screen.getByText(/Changed before this began:/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Deployment/mailer" })).toHaveAttribute("href", "/resources/deployments/shop/mailer?tab=history");
    expect(screen.getByText(/SMTP_HOST in mailer: smtp\.internal → smtp\.mail\.svc/)).toBeTruthy();
    expect(screen.getByText(/by argocd-controller, 52m ago/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Service mailer" })).toHaveAttribute("href", "/resources/services/shop/mailer");
    expect(screen.getByText(/has no ready endpoints/)).toBeTruthy();
    expect(screen.getByText("Also: 2 pods not ready")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Alert KubePodCrashLooping firing" })).toHaveAttribute("href", "/monitoring?tab=alerts");
    // The kubelet's back-off message says nothing the label doesn't.
    expect(screen.queryByText(/back-off 5m0s/)).toBeNull();
    expect(fetchedLogs()).toBe(false);
  });

  it("names the node that isn't ready in place of what the problem means in general", () => {
    const stranded: ProblemRow = {
      group: "batch", version: "v1", resource: "cronjobs", kind: "CronJob", namespace: "shop", name: "tick", uid: "uid-tick",
      summary: { tone: "error", state: "Pending", problem: "Unschedulable", since: ago(2), message: "0/1 nodes are available: 1 node(s) had untolerated taint(s)." },
      count: 1, nodeNotReady: "colima",
    };
    render(wrap(<ul><ProblemItem p={stranded} href={href} explain={false} /></ul>));
    expect(screen.getByText("Node colima isn't ready, so nothing new can start on it, and the pods on it may stop.")).toBeTruthy();
    expect(screen.queryByText(/there isn't enough free CPU or memory/)).toBeNull();
  });

  it("shows the log line that says why, without the program's timestamp", async () => {
    render(wrap(<ul><ProblemItem p={row} href={href} showLog /></ul>));
    expect(await screen.findByText("FATAL lookup smtp.mail.svc: no such host")).toBeTruthy();
  });

  it("names another cluster's problem, links to it there, reads its log there, and leaves its fixes to that cluster", async () => {
    useAppStore.setState({ currentContext: "lab" });
    const oom: ProblemRow = { ...row, summary: { ...row.summary, problem: "OOMKilled", state: "OOMKilled" } };
    const { unmount } = render(wrap(<ul><ProblemItem p={{ ...oom, cluster: "lab" }} href={href} /></ul>));
    // The current cluster's row, in a list of several: its cluster is named, and its fix is offered.
    expect(screen.getByTitle("lab")).toBeTruthy();
    expect(screen.getByRole("button", { name: /memory/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: "mailer" })).toHaveAttribute("href", "/resources/deployments/shop/mailer");
    unmount();

    render(wrap(<ul><ProblemItem p={{ ...oom, cluster: "eu" }} href={href} showLog /></ul>));
    expect(screen.getByTitle("eu")).toBeTruthy();
    expect(screen.getByRole("link", { name: "mailer" })).toHaveAttribute("href", "/resources/deployments/shop/mailer?ctx=eu");
    expect(screen.getByRole("link", { name: /Events/ })).toHaveAttribute("href", "/resources/deployments/shop/mailer?tab=events&ctx=eu");
    expect(screen.getByRole("link", { name: "Deployment/mailer" })).toHaveAttribute("href", "/resources/deployments/shop/mailer?tab=history&ctx=eu");
    expect(screen.queryByRole("button", { name: /memory/i })).toBeNull();
    await waitFor(() => expect(get).toHaveBeenCalledWith(expect.stringContaining("/pods/mailer-abc/log"), expect.objectContaining({ cluster: "eu" })));
  });

  // The same paragraph on every crash loop buried what each one said.
  it("says what the object says first, and what the problem means once per list", async () => {
    const { container } = render(wrap(<ul><ProblemItem p={row} href={href} showLog /><ProblemItem p={{ ...row, name: "other", uid: "uid-other" }} href={href} explain={false} /></ul>));
    const [first, second] = [...container.querySelector("ul")!.children];
    const meaning = /keeps restarting it/;
    await waitFor(() => expect(first!.textContent).toMatch(/no such host/));
    const text = first!.textContent ?? "";
    expect(text.search(/no such host/)).toBeLessThan(text.search(meaning));
    expect(second!.textContent).not.toMatch(meaning);
    // The label opens it: described to a screen reader and on keyboard focus, and shown on a tap.
    const label = within(second as HTMLElement).getByRole("button", { name: "Crash-looping" });
    expect(label).toHaveAccessibleDescription(meaning);
    expect(label).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(label);
    expect(label).toHaveAttribute("aria-expanded", "true");
    expect(second!.textContent).toMatch(meaning);
    expect([...second!.querySelectorAll("[title]")].some((el) => meaning.test(el.getAttribute("title") ?? ""))).toBe(false);
  });
});

describe("problemsToExplain", () => {
  // break-all cut "metrics" into "me" and "trics" on the Overview.
  it("wraps the cluster's message between words, and inside a word only when one doesn't fit", () => {
    const hpa: ProblemRow = { ...row, change: undefined, also: [], alerts: [], summary: { tone: "warn", state: "FailedGetResourceMetric", problem: "FailedGetResourceMetric", message: "unable to get metrics for resource cpu: no metrics returned from resource metrics API" } };
    render(wrap(<ul><ProblemItem p={hpa} href={href} /></ul>));
    const message = screen.getByText(/unable to get metrics/);
    expect(message).toHaveClass("wrap-anywhere");
    expect(message).not.toHaveClass("break-all");
  });

  it("picks the first row of each kind of problem", () => {
    const rows = [row, { ...row, name: "b", uid: "b" }, { ...row, name: "c", uid: "c", summary: { ...row.summary, problem: "ImagePull" } }];
    expect([...problemsToExplain(rows, (p) => p.name)]).toEqual(["mailer", "c"]);
  });
});

// A failed Job's row said its last pod's logs usually say why, and showed none of them.
describe("lastRunTarget", () => {
  const job: ProblemRow = {
    group: "batch", version: "v1", resource: "jobs", kind: "Job", namespace: "shop", name: "nightly-1", uid: "uid-job", count: 1,
    summary: { tone: "error", state: "Failed", problem: "JobFailed", message: "Job has reached the specified backoff limit" },
  };

  it("reads a failed Job's newest failed pod, the one the server names, as it ended", () => {
    expect(lastRunTarget({ ...job, lastRun: { pod: "nightly-1-b", container: "work" } })).toEqual({ namespace: "shop", pod: "nightly-1-b", container: "work", previous: false, cluster: undefined });
    expect(lastRunTarget(job)).toBeUndefined();
  });

  // It asked for previous=true and got 400: the container stopped and wasn't restarted.
  it("reads a failed pod's own log, not the previous container's", () => {
    const failed: ProblemRow = { ...job, resource: "pods", kind: "Pod", name: "once", summary: { tone: "error", state: "Error", problem: "Failed", container: "work" } };
    expect(lastRunTarget(failed)?.previous).toBe(false);
    const looping: ProblemRow = { ...failed, summary: { tone: "error", state: "Running", problem: "CrashLoop", container: "work" } };
    expect(lastRunTarget(looping)?.previous).toBe(true);
  });
});

describe("the Logs button", () => {
  // On a Deployment with one crash-looping pod it opened up to 20 pods' current runs, merged.
  it("opens the last run of the pod a workload's problem is from, on its container", () => {
    useAppStore.setState({ currentContext: "prod" });
    render(wrap(<ul><ProblemItem p={row} href={href} /></ul>));
    expect(screen.getByRole("link", { name: "Logs from the last run" })).toHaveAttribute("href", "/resources/pods/shop/mailer-abc?tab=logs&container=mailer");
  });

  it("asks for the run before once the container runs again", () => {
    useAppStore.setState({ currentContext: "prod" });
    const running: ProblemRow = { ...row, summary: { ...row.summary, state: "Running" } };
    render(wrap(<ul><ProblemItem p={running} href={href} /></ul>));
    expect(screen.getByRole("link", { name: "Logs from the last run" })).toHaveAttribute("href", "/resources/pods/shop/mailer-abc?tab=logs&container=mailer&previous=1");
  });

  it("opens another cluster's pod there", () => {
    useAppStore.setState({ currentContext: "prod" });
    render(wrap(<ul><ProblemItem p={{ ...row, cluster: "eu" }} href={href} /></ul>));
    expect(screen.getByRole("link", { name: "Logs from the last run" })).toHaveAttribute("href", "/resources/pods/shop/mailer-abc?tab=logs&container=mailer&ctx=eu");
  });

  it("keeps the object's own Logs tab for a problem no run explains", () => {
    useAppStore.setState({ currentContext: "prod" });
    const notReady: ProblemRow = { ...row, summary: { tone: "warn", state: "Running", problem: "NotReady", container: "mailer" } };
    render(wrap(<ul><ProblemItem p={notReady} href={href} /></ul>));
    expect(screen.getByRole("link", { name: "Logs" })).toHaveAttribute("href", "/resources/deployments/shop/mailer?tab=logs");
  });
});
