// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import {
  compileFilter,
  defaultContainer,
  kubectlLogsCommand,
  linesAsText,
  lineSearch,
  linkedRange,
  logsHref,
  logSources,
  logViewFrom,
  podContainerRuns,
  podContainers,
  problemText,
  rangeQuery,
  sinceRange,
  writeLogView,
} from "../log-model";

const now = Date.parse("2026-10-05T22:00:00Z");
const running = (name: string, lastStopMinutesAgo?: number) => ({
  name,
  state: { running: {} },
  ...(lastStopMinutesAgo != null ? { lastState: { terminated: { exitCode: 1, finishedAt: new Date(now - lastStopMinutesAgo * 60_000).toISOString() } } } : {}),
});
const waiting = (name: string) => ({ name, state: { waiting: { reason: "CrashLoopBackOff" } }, lastState: { terminated: { exitCode: 1, finishedAt: new Date(now - 60_000).toISOString() } } });
const pod = (name: string, containers: string[], statuses: object[], extra: { init?: string[]; annotations?: Record<string, string> } = {}) => ({
  metadata: { name, annotations: extra.annotations },
  spec: { containers: containers.map((c) => ({ name: c })), initContainers: (extra.init ?? []).map((c) => ({ name: c })) },
  status: { containerStatuses: statuses as never },
});

describe("containers", () => {
  it("lists the pods' containers, then init containers", () => {
    const { names, init } = podContainers([pod("a", ["app", "proxy"], [], { init: ["migrate"] }), pod("b", ["app", "extra"], [])]);
    expect(names).toEqual(["app", "proxy", "extra", "migrate"]);
    expect([...init]).toEqual(["migrate"]);
  });

  it("picks kubectl's default container", () => {
    expect(defaultContainer(pod("a", ["istio-proxy", "app"], [], { annotations: { "kubectl.kubernetes.io/default-container": "app" } }))).toBe("app");
    expect(defaultContainer(pod("a", ["web", "sidecar"], []))).toBe("web");
  });
});

describe("logSources", () => {
  it("follows running containers and reads stopped ones once, per container", () => {
    const pods = [pod("web-1", ["app", "proxy"], [running("app"), waiting("proxy")]), pod("web-2", ["app", "proxy"], [running("app"), running("proxy")])];
    const runs = podContainerRuns(pods, ["app", "proxy"], now);
    expect(logSources(runs, false)).toEqual([
      { pods: "web-1,web-2", container: "app", follow: true },
      { pods: "web-2", container: "proxy", follow: true },
      { pods: "web-1", container: "proxy", follow: false },
    ]);
  });

  it("reads the run before for the pods whose container restarted", () => {
    const pods = [pod("web-1", ["app"], [running("app", 3)]), pod("web-2", ["app"], [running("app")])];
    expect(logSources(podContainerRuns(pods, ["app"], now), true)).toEqual([{ pods: "web-1", container: "app", follow: false }]);
  });

  it("skips a container a pod doesn't have", () => {
    const runs = podContainerRuns([pod("a", ["app"], [running("app")]), pod("b", ["app", "debug"], [running("app")])], ["debug"], now);
    expect(runs.map((r) => r.pod)).toEqual(["b"]);
  });
});

describe("ranges", () => {
  it("asks for the tail, a time range, or the minutes around a time", () => {
    expect(rangeQuery({ kind: "tail", lines: 500 })).toEqual({ tailLines: 500, maxLines: 3_000 });
    expect(rangeQuery({ kind: "tail", lines: 0 })).toEqual({ tailLines: 0, maxLines: 50_000 });
    expect(rangeQuery(sinceRange("15m", now))).toEqual({ tailLines: 0, sinceTime: "2026-10-05T21:45:00.000Z", maxLines: 50_000 });
    expect(rangeQuery({ kind: "at", time: "2026-10-05T22:11:50.000Z" }).sinceTime).toBe("2026-10-05T22:06:50.000Z");
  });

  it("reads ?at= and ?since= and ignores times that aren't", () => {
    expect(linkedRange("2026-10-05T22:11:50Z", null)).toEqual({ kind: "at", time: "2026-10-05T22:11:50.000Z" });
    expect(linkedRange(null, "2026-10-05T22:00:00Z")).toEqual({ kind: "from", time: "2026-10-05T22:00:00.000Z" });
    expect(linkedRange("yesterday", null)).toBeUndefined();
  });
});

describe("compileFilter", () => {
  it("matches a regular expression, case-insensitively", () => {
    const f = compileFilter("err(or)?|timeout")!;
    expect(f.regex).toBe(true);
    expect(f.test("ERROR boom")).toBe(true);
    expect(f.test("db Timeout")).toBe(true);
    expect(f.test("all good")).toBe(false);
    expect(f.ranges("ERROR then timeout")).toEqual([[0, 5], [11, 18]]);
  });

  it("matches text that isn't a valid regular expression as text", () => {
    const f = compileFilter("payment (failed")!;
    expect(f.regex).toBe(false);
    expect(f.test("Payment (failed for order 7")).toBe(true);
    expect(f.ranges("x payment (failed")).toEqual([[2, 17]]);
  });

  it("doesn't loop on a pattern that matches nothing", () => {
    expect(compileFilter("a*")!.ranges("bab")).toEqual([[1, 2]]);
  });

  it("is nothing for an empty query", () => {
    expect(compileFilter("")).toBeUndefined();
  });

  // Hiding the /healthz lines took a negative lookahead.
  it("hides the lines a leading !term matches, and finds the rest, spaces and all", () => {
    const f = compileFilter("!healthz !/metrics$ payment failed")!;
    expect(f).toMatchObject({ finds: true, hiding: true, regex: true });
    expect(f.hides("GET /healthz 200")).toBe(true);
    expect(f.hides("GET /metrics")).toBe(true);
    expect(f.hides("payment failed")).toBe(false);
    expect(f.test("Payment failed for order 7")).toBe(true);
    expect(f.test("payment accepted")).toBe(false);
    expect(f.ranges("x payment failed")).toEqual([[2, 16]]);
  });

  it("only hides when nothing follows its !terms", () => {
    const f = compileFilter("!healthz ")!;
    expect(f).toMatchObject({ finds: false, hiding: true });
    expect(f.test("anything")).toBe(true);
    expect(f.ranges("healthz")).toEqual([]);
  });

  it("takes a !term that isn't a valid regular expression as text, and a ! later, alone or escaped as text to find", () => {
    const f = compileFilter("!( err")!;
    expect(f.regex).toBe(false);
    expect(f.hides("a ( b")).toBe(true);
    expect(f.test("an error")).toBe(true);
    expect(compileFilter("a !b")!.hiding).toBe(false);
    expect(compileFilter("!")!).toMatchObject({ hiding: false, finds: true });
    expect(compileFilter("!")!.test("wow!")).toBe(true);
    expect(compileFilter("\\!important")!.hiding).toBe(false);
    expect(compileFilter("\\!important")!.test("!important x")).toBe(true);
  });
});

describe("kubectlLogsCommand", () => {
  // The command named no cluster, so it ran on kubectl's current context, which needn't be the one shown.
  it("names the cluster right after kubectl and quotes what a shell would split", () => {
    expect(kubectlLogsCommand({ context: "prod", namespace: "shop", pod: "web-1", container: "app" })).toBe("kubectl --context prod logs web-1 -n shop -c app");
    expect(kubectlLogsCommand({ context: "arn:aws:eks:us-east-1:1:cluster/it's mine", namespace: "shop", pod: "web-1", container: "app", previous: true, sinceSeconds: 60 }))
      .toBe("kubectl --context 'arn:aws:eks:us-east-1:1:cluster/it'\\''s mine' logs web-1 -n shop -c app --previous --since=60s");
    expect(kubectlLogsCommand({ namespace: "shop", pod: "web-1", container: "app" })).toBe("kubectl logs web-1 -n shop -c app");
  });
});

describe("problemText", () => {
  it("says what happened in words, and whether it can come right", () => {
    expect(problemText({ pod: "web-1", message: 'pods "web-1" not found' })).toMatchObject({ text: "Pod web-1 no longer exists.", final: true });
    expect(problemText({ pod: "web-1", message: 'pods "web-1" is forbidden: User "dev" cannot get resource "pods/log"' }).text).toBe("You aren't allowed to read the logs of web-1.");
    expect(problemText({ pod: "web-1", container: "app", message: 'container "app" in pod "web-1" is waiting to start: ContainerCreating' }))
      .toMatchObject({ text: "app in web-1 hasn't started yet (ContainerCreating). Its lines appear when it starts.", final: false });
  });

  it("words the server's notes about earlier lines from their codes", () => {
    expect(problemText({ pod: "web-1", code: "history_cut", message: "Earlier lines past 50 MiB left out; following new lines" }).text)
      .toBe("Showing the first 50 MiB of web-1's earlier lines, then its new ones. Pick fewer lines to see the lines in between.");
    expect(problemText({ pod: "web-1", code: "history_capped", message: "Log stream closed: data volume limit reached (50 MiB)" }).text)
      .toBe("Stopped reading web-1 after 50 MiB. Pick fewer lines or a later start time to see the rest.");
  });

  it("says a broken stream waits for its cluster, which can come right", () => {
    expect(problemText({ pod: "web-1", code: "cluster_unreachable", message: "Waiting for the cluster to answer before reconnecting" }))
      .toMatchObject({ text: "The cluster isn't answering. The logs of web-1 go on when it does.", final: false });
  });
});

describe("linesAsText", () => {
  it("writes the exact time and the tag before each line", () => {
    const lines = [{ id: 1, at: Date.parse("2026-10-05T22:11:50.214Z"), level: "INFO" as const, levelKnown: true, message: "INFO up", isJson: false, containerName: "app" }];
    expect(linesAsText(lines, { times: true, tag: (l) => l.containerName })).toBe("2026-10-05T22:11:50.214Z [app] INFO up");
    expect(linesAsText(lines, { times: false })).toBe("INFO up");
  });

  it("says a line was cut, and where", () => {
    const lines = [{ id: 1, at: 0, level: "INFO" as const, levelKnown: false, message: "{\"a\":", isJson: false, cut: { kept: 262_144, full: 400_000 } }];
    expect(linesAsText(lines, { times: false })).toBe("{\"a\": … (line cut at 256 KiB of 390.6 KiB)");
  });
});

describe("logsHref", () => {
  it("links to a pod's or a workload's logs at a time", () => {
    expect(logsHref({ kind: "Pod", namespace: "shop", name: "web-1" }, { at: "2026-10-05T22:11:50Z" }))
      .toBe("/resources/pods/shop/web-1?tab=logs&at=2026-10-05T22%3A11%3A50.000Z");
    expect(logsHref({ kind: "Deployment", namespace: "shop", name: "web" }, { since: Date.parse("2026-10-05T22:00:00Z"), container: "app" }))
      .toBe("/resources/deployments/shop/web?tab=logs&container=app&since=2026-10-05T22%3A00%3A00.000Z");
  });

  it("has no link for a kind without logs", () => {
    expect(logsHref({ kind: "ConfigMap", namespace: "shop", name: "cfg" }, { at: now })).toBeUndefined();
  });
});

describe("the log view in the address", () => {
  it("reads back what it wrote: container, run, range, filter and level", () => {
    const params = new URLSearchParams("tab=logs&ctx=prod");
    writeLogView(params, { container: "sidecar", run: "previous", range: { kind: "tail", lines: 1000 }, filter: "timeout|refused", onlyMatching: false, level: "ERROR" });
    expect(params.toString()).toBe("tab=logs&ctx=prod&container=sidecar&previous=1&lines=1000&filter=timeout%7Crefused&only=0&level=error");
    expect(logViewFrom(params, now)).toEqual({ container: "sidecar", run: "previous", range: { kind: "tail", lines: 1000 }, filter: "timeout|refused", onlyMatching: false, level: "ERROR" });
  });

  it("leaves out the defaults, and replaces what was there", () => {
    const params = new URLSearchParams("tab=logs&lines=100&filter=old&only=0");
    writeLogView(params, { range: { kind: "tail", lines: 500 }, onlyMatching: true });
    expect(params.toString()).toBe("tab=logs");
    expect(logViewFrom(params, now)).toEqual({});
  });

  it("keeps a Last … range relative, so a reload reads the last hour from then", () => {
    const params = new URLSearchParams();
    writeLogView(params, { range: sinceRange("1h", now - 3_600_000) });
    expect(params.get("last")).toBe("1h");
    expect(logViewFrom(params, now).range).toEqual(sinceRange("1h", now));
  });

  it("reads a link's time and a current run, and ignores what it doesn't know", () => {
    expect(logViewFrom(new URLSearchParams("at=2026-10-05T21:58:00Z&previous=0&lines=7&last=3d&level=loud"), now))
      .toEqual({ run: "current", range: { kind: "at", time: "2026-10-05T21:58:00.000Z" } });
  });

  it("links to a line: this view at the line's time, whatever range it shows", () => {
    expect(lineSearch("?tab=logs&ctx=prod&lines=1000&filter=err", Date.parse("2026-10-05T21:58:12.345Z")))
      .toBe("?tab=logs&ctx=prod&filter=err&at=2026-10-05T21%3A58%3A12.345Z");
  });
});

