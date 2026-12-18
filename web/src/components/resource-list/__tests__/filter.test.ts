// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { Row } from "@/kinds/types";

import { fuzzyMatch, matchesFilter, parseFilter } from "../filter";
import { rowText } from "../listState";

const row = (name: string, extra: Partial<Row> & { ns?: string; labels?: Record<string, string> } = {}): Row => ({
  obj: { metadata: { name, namespace: extra.ns ?? "default", uid: `uid-${name}`, labels: extra.labels } },
  summary: extra.summary,
});

const web = row("web-1", { labels: { app: "web", tier: "front" }, summary: { tone: "error", state: "CrashLoopBackOff", problem: "CrashLoop" } });
const api = row("api-gateway-7d9", { ns: "shop", labels: { app: "api" }, summary: { tone: "ok", state: "Running" } });
const keep = (q: string) => [web, api].filter((r) => matchesFilter(r, parseFilter(q).terms, rowText(r, []))).map((r) => r.obj.metadata.name);

describe("parseFilter", () => {
  it("matches text against name, namespace and status", () => {
    expect(keep("web")).toEqual(["web-1"]);
    expect(keep("shop")).toEqual(["api-gateway-7d9"]);
    expect(keep("crashloop")).toEqual(["web-1"]);
    expect(keep("")).toEqual(["web-1", "api-gateway-7d9"]);
  });

  // The palette found "InitFailing", the problem's code, and the list filter didn't:
  // the filter knew only the words the row shows ("Init container failing").
  it("matches a row's problem and state by the words it shows and by their codes", () => {
    const init = row("setup-1", { summary: { tone: "error", state: "Init:Error", problem: "InitFailing" } });
    const short = row("api", { summary: { tone: "warn", state: "ShortOfReplicas" } });
    const found = (q: string) => [web, init, short].filter((r) => matchesFilter(r, parseFilter(q).terms, rowText(r, []))).map((r) => r.obj.metadata.name);
    expect(found("InitFailing")).toEqual(["setup-1"]);
    expect(found("init container failing")).toEqual(["setup-1"]);
    expect(found("crash-looping")).toEqual(["web-1"]);
    expect(found("shortofreplicas")).toEqual(["api"]);
    expect(found("short of replicas")).toEqual(["api"]);
  });

  it("reads key=value and key!=value as labels, all of which must hold", () => {
    expect(keep("app=web")).toEqual(["web-1"]);
    expect(keep("app==web")).toEqual(["web-1"]);
    expect(keep("app!=web")).toEqual(["api-gateway-7d9"]);
    expect(keep("app=web tier=back")).toEqual([]);
    expect(keep("app=api,shop")).toEqual(["api-gateway-7d9"]);
    expect(parseFilter("app=web").modes).toEqual(["labels"]);
  });

  it("inverts a term that starts with !", () => {
    expect(keep("!Running")).toEqual(["web-1"]);
    expect(keep("!shop")).toEqual(["web-1"]);
    expect(keep("!app=web")).toEqual(["api-gateway-7d9"]);
    expect(parseFilter("!Running").modes).toEqual(["not"]);
  });

  it("reads /…/ and terms with regex characters as case-insensitive expressions", () => {
    expect(keep("/^API-/")).toEqual(["api-gateway-7d9"]);
    expect(keep("^web-\\d$")).toEqual(["web-1"]);
    expect(keep("api.*7d9")).toEqual(["api-gateway-7d9"]);
    expect(keep("!/^web/")).toEqual(["api-gateway-7d9"]);
    expect(parseFilter("/a{1,2}/").terms).toHaveLength(1);
    expect(parseFilter("/^web/").modes).toEqual(["regex"]);
  });

  it("matches an invalid expression as text", () => {
    const parsed = parseFilter("web-(");
    expect(parsed.terms).toEqual([{ type: "text", value: "web-(", not: false }]);
    expect(parsed.modes).toEqual([]);
    expect(keep("/[/")).toEqual([]);
  });

  it("keeps a dot as text: names have dots", () => {
    expect(parseFilter("api.v1").terms).toEqual([{ type: "text", value: "api.v1", not: false }]);
  });

  it("matches -f fuzzily on the name", () => {
    expect(keep("-f agw")).toEqual(["api-gateway-7d9"]);
    expect(keep("-f w1")).toEqual(["web-1"]);
    expect(keep("-f zz")).toEqual([]);
    expect(parseFilter("-f agw").modes).toEqual(["fuzzy"]);
  });

  it("sends -l to the server as a selector and keeps the text before it", () => {
    const parsed = parseFilter("web -l app in (web, api),!canary");
    expect(parsed.selector).toBe("app in (web,api),!canary");
    expect(parsed.terms).toEqual([{ type: "text", value: "web", not: false }]);
    expect(parsed.modes).toEqual(["selector"]);
    expect(parseFilter("-l tier != db").selector).toBe("tier!=db");
    expect(parseFilter("-l").selector).toBeUndefined();
  });

  it("says which part of a -l selector isn't valid, and sends nothing", () => {
    const parsed = parseFilter("-l app=web,tier in (a b),x");
    expect(parsed.selector).toBeUndefined();
    expect(parsed.selectorError).toBe("tier in (a b)");
  });
});

describe("fuzzyMatch", () => {
  it("finds the letters in order, in any case", () => {
    expect(fuzzyMatch("agw", "api-gateway")).toBe(true);
    expect(fuzzyMatch("wga", "api-gateway")).toBe(false);
    expect(fuzzyMatch("", "x")).toBe(true);
  });
});

describe("addresses", () => {
  const pod = (name: string, ip: string): Row => ({
    obj: { kind: "Pod", metadata: { name, namespace: "shop", uid: `uid-${name}` }, status: { podIP: ip, hostIP: "192.168.5.1" } },
  });
  const pods = [pod("twobox", "10.42.0.206"), pod("db", "10.42.0.20"), pod("cache", "10.42.0.2")];
  const found = (q: string) => pods.filter((r) => matchesFilter(r, parseFilter(q).terms, rowText(r, [], {}, undefined, "Pod"))).map((r) => r.obj.metadata.name);

  it("finds a pod by its address with a port, or in a URL", () => {
    expect(found("10.42.0.206:8080")).toEqual(["twobox"]);
    expect(found("http://10.42.0.206:8080/healthz")).toEqual(["twobox"]);
  });

  it("finds a pod by an address inside a pasted log line", () => {
    expect(found("dial tcp 10.42.0.206:8080: connection refused")).toEqual(["twobox"]);
    expect(found(`upstream connect error 10.42.0.20:5432 (from 10.42.0.2:41312)`)).toEqual(["db", "cache"]);
  });

  it("matches an address as a whole, not as the start of a longer one", () => {
    expect(found("10.42.0.2")).toEqual(["cache"]);
    expect(found("10.42.0.20")).toEqual(["db"]);
    // Typed partway, it is text as before.
    expect(found("10.42.0")).toEqual(["twobox", "db", "cache"]);
  });

  it("keeps labels beside an address", () => {
    const labeled: Row = { obj: { kind: "Pod", metadata: { name: "web", namespace: "shop", uid: "w", labels: { app: "web" } }, status: { podIP: "10.42.0.9" } } };
    const terms = parseFilter("app=web 10.42.0.9:80").terms;
    expect(terms).toEqual([{ type: "label", key: "app", op: "=", value: "web" }, { type: "address", values: ["10.42.0.9"] }]);
    expect(matchesFilter(labeled, terms, rowText(labeled, [], {}, undefined, "Pod"))).toBe(true);
  });
});
