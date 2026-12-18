// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { BUILTIN_KINDS } from "@/kinds/builtin";
import { buildRegistry } from "@/kinds/registry";
import { type NavContext, navRouteVisible } from "@/lib/navigation";
import type { CapabilityProfile } from "@/types/capability-profile";

import { aliasGroups, colonArgs, colonCommands, matchColon, parseColon } from "../colon";

const registry = buildRegistry(undefined);
const commands = (visible?: (route: string) => boolean, aliases?: Record<string, string>) =>
  colonCommands({ kinds: registry.kinds, resolve: (n) => registry.resolve(n), visible, aliases });
const top = (query: string, list = commands()) => matchColon(list, query).map((c) => c.cmd);

describe("matchColon", () => {
  it("says a known kind isn't there instead of opening another that has its letters", () => {
    // A cluster without the VPA CRD (discovery has answered): :vpa isn't ValidatingAdmissionPolicies.
    const vpa = BUILTIN_KINDS.find((k) => k.resource === "verticalpodautoscalers")!;
    const list = colonCommands({ kinds: registry.kinds, resolve: (n) => registry.resolve(n), missing: [vpa] });
    const [first, ...rest] = matchColon(list, "vpa");
    expect(first?.action).toEqual({ missing: true });
    expect(first?.desc).toBe("This cluster has no Vertical autoscalers: it doesn't serve autoscaling.k8s.io");
    expect(rest).toEqual([]);
    // Only the whole name: other queries don't list it.
    expect(matchColon(list, "vp").some((c) => "missing" in c.action)).toBe(false);
  });

  // A discovered kind of the core group read "Endpoints · ", its group being "".
  it("describes a discovered kind by its group, and one of the core group by its kind alone", () => {
    const base = registry.kinds.find((k) => k.resource === "pods")!;
    const endpoints = { ...base, id: "endpoints", resource: "endpoints", kind: "Endpoints", group: "", builtin: false, shortNames: [] };
    const addons = { ...base, id: "addons.k3s.cattle.io", resource: "addons", kind: "Addon", group: "k3s.cattle.io", builtin: false, shortNames: [] };
    const list = colonCommands({ kinds: [...registry.kinds, endpoints, addons], resolve: (n) => registry.resolve(n) });
    expect(list.find((c) => c.cmd === "endpoints")?.desc).toBe("Endpoints");
    expect(list.find((c) => c.cmd === "addons")?.desc).toBe("Addon · k3s.cattle.io");
  });

  it("lists the command typed in full first", () => {
    expect(top("po")[0]).toBe("po");
    expect(top("deploy")[0]).toBe("deploy");
    expect(top("helm")[0]).toBe("helm");
  });

  it("shows one row per place, with the shortest name that starts with what was typed", () => {
    const rows = top("dep");
    expect(rows[0]).toBe("deploy");
    expect(rows).not.toContain("deployments");
  });

  it("finds :aliases before kinds that only have the letters", () => {
    expect(top("alias")[0]).toBe("alias");
    expect(top("alia")[0]).toBe("alias");
  });

  it("makes :q close the palette; Resource quotas needs :quota", () => {
    const q = matchColon(commands(), "q")[0]!;
    expect(q.cmd).toBe("q");
    expect(q.action).toEqual({ close: true });
    const quota = matchColon(commands(), "quota")[0]!;
    expect(quota.action).toEqual({ route: "/resources/resourcequotas", scoped: true });
  });

  it("goes to pages for the k9s views", () => {
    const action = (cmd: string) => commands().find((c) => c.cmd === cmd)?.action;
    expect(action("ctx")).toEqual({ mode: "@" });
    expect(action("contexts")).toEqual({ mode: "@" });
    expect(action("pulses")).toEqual({ route: "/" });
    expect(action("popeye")).toEqual({ route: "/security?tab=checks" });
    expect(action("xray")).toEqual({ xray: true });
    expect(action("changes")).toEqual({ route: "/timeline?show=changes", scoped: true });
    expect(action("events")).toEqual({ route: "/timeline?show=events", scoped: true });
    expect(action("ev")).toEqual({ route: "/timeline?show=events", scoped: true });
    expect(action("pf")).toEqual({ route: "/clusters?tab=forwards" });
    expect(action("helm")).toEqual({ route: "/apps?tab=helm" });
    expect(action("ns")).toEqual({ route: "/resources/namespaces", scoped: false });
  });

  it("leaves out the pages the sidebar hides, as it leaves out :pf where ports can't be forwarded", () => {
    const profile = { isAdmin: false, portForward: false, loading: false, scope: "namespace" } as unknown as CapabilityProfile;
    const words = (ctx: NavContext) => new Set(commands(navRouteVisible(ctx)).map((c) => c.cmd));
    const limited = words({ profile, cluster: {}, metrics: {} });
    for (const cmd of ["pf", "audit", "policy", "rollouts", "explorer", "promql"]) expect(limited.has(cmd), cmd).toBe(false);
    // The pages everyone has, and the kinds, stay.
    for (const cmd of ["helm", "timeline", "po", "settings", "kinds"]) expect(limited.has(cmd), cmd).toBe(true);

    const all = words({
      profile: { ...profile, isAdmin: true, portForward: true },
      cluster: { hasArgoRollouts: true, hasKyverno: true },
      metrics: { prometheus: { location: "in-cluster", nodeMetrics: true, containerMetrics: true } },
    });
    for (const cmd of ["pf", "audit", "policy", "rollouts", "explorer"]) expect(all.has(cmd), cmd).toBe(true);
    expect(commands().some((c) => c.cmd === "pf")).toBe(true);
  });

  // k9s writes these aliases on its first run (internal/config/templates/aliases.yaml),
  // and ep is kubectl's name for Endpoints; :dp opened Endpoint slices and :crb CronJobs.
  it.each([
    ["dp", "/resources/deployments"], ["sec", "/resources/secrets"], ["jo", "/resources/jobs"],
    ["cr", "/resources/clusterroles"], ["crb", "/resources/clusterrolebindings"], ["ro", "/resources/roles"],
    ["rb", "/resources/rolebindings"], ["np", "/resources/networkpolicies"], ["ep", "/resources/endpointslices"],
  ])("knows k9s's stock alias :%s", (cmd, route) => {
    const [first] = matchColon(commands(), cmd);
    expect(first?.cmd).toBe(cmd);
    expect(first?.action).toMatchObject({ route });
  });

  // Enter runs the first row: scattered letters ran a page that had them somewhere (:bogus opened Mutating webhooks).
  it("leaves out names that only have the letters scattered, keeping those that start with them and have one gap", () => {
    expect(top("bogus")).toEqual([]);
    expect(top("dir")).toEqual([]);
    const [dpl] = matchColon(commands(), "dpl");
    expect(dpl?.action).toMatchObject({ route: "/resources/deployments" });
  });

  // k9s runs a command by its whole name and suggests the names that start with what was typed
  // (view/app.go suggestCommand); a name with the letters in its middle opened that page: :oy Deployments.
  it("leaves out names that only have what was typed after their start", () => {
    expect(top("oy")).toEqual([]);
    expect(top("ploy")).toEqual([]);
    expect(top("resources")).not.toContain("api-resources");
    expect(top("bindings")).toEqual([]);
    expect(top("map")).toEqual([]);
    expect(top("dep")[0]).toBe("deploy");
  });

  it("lets the extensions file's aliases win", () => {
    const list = commands(undefined, { q: "resourcequotas" });
    expect(matchColon(list, "q")[0]?.action).toEqual({ route: "/resources/resourcequotas", scoped: true });
  });
});

describe("parseColon", () => {
  it("splits the command from its argument", () => {
    expect(parseColon(":po kube-system")).toEqual({ word: "po", arg: "kube-system", hasArg: true });
    expect(parseColon(":ns ")).toEqual({ word: "ns", arg: "", hasArg: true });
    expect(parseColon(":Deploy")).toEqual({ word: "deploy", arg: "", hasArg: false });
  });
});

// The list's filter reads -f and -l to the end of what it is given (filter.ts), so they go last.
describe("colonArgs", () => {
  it.each([
    ["kube-system /web app=web", { namespace: "kube-system", filter: "web app=web" }],
    ["-f agw /web", { namespace: "", filter: "web -f agw" }],
    ["-f agw kube-system", { namespace: "kube-system", filter: "-f agw" }],
    ["-l app=web @prod", { namespace: "", filter: "-l app=web", context: "prod" }],
    ["-l env in (a, b) /web -f agw", { namespace: "", filter: "web -f agw -l env in (a, b)" }],
  ])("reads %s as k9s does", (arg, want) => {
    expect(colonArgs(arg)).toMatchObject(want);
  });
});

describe("aliasGroups", () => {
  it("lists every place once with all its names", () => {
    const groups = aliasGroups(commands());
    const pods = groups.find((g) => g.names.includes("po"))!;
    expect(pods.names).toEqual(expect.arrayContaining(["pods", "pod", "po"]));
    expect(groups.filter((g) => g.names.includes("po"))).toHaveLength(1);
    const names = groups.map((g) => g.names[0]!);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("filters by any name or the description", () => {
    expect(aliasGroups(commands(), "sts").map((g) => g.names[0])).toEqual(["statefulsets"]);
    expect(aliasGroups(commands(), "popeye").map((g) => g.names[0])).toEqual(["checks"]);
  });
});
