// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { ClusterProblems } from "@/hooks/cluster/useProblems";
import { formatDateTime } from "@/lib/date-format";
import type { ClusterHealthSummary } from "@/types/cluster";

import { buildRows, filterRows, type FleetRow, fuzzyMatch, isUnreachable, overviewHref, problemCounts, reasonText, shortReason, shortVersion, stateLabel, stateText, toggleKeyword } from "../fleetRows";

const health = (context: string, extra: Partial<ClusterHealthSummary>): ClusterHealthSummary => ({
  context, status: "healthy", provider: "", nodeCount: 0, podCount: 0, warningCount: 0, crashLoopCount: 0, lastChecked: "", ...extra,
});

const unreachable: FleetRow = {
  name: "far", current: false, pinned: false, state: "unreachable", nodesHidden: false, errors: 0, warnings: 0, partial: false, unavailable: [], unanswered: [], problems: [], alerts: [],
};

describe("buildRows", () => {
  it("takes reachability from the problems check and the rest from fleet health", () => {
    const [row] = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: true }],
      fleet: [health("a", { status: "unreachable" })],
      problems: [{ context: "a", reachable: true, counts: { error: 0, warn: 2 }, problems: [] }],
      current: "a",
      pinned: [],
    });
    expect(row).toMatchObject({ state: "warn", warnings: 2, current: true });
    // Fleet health said unreachable, so it has no nodes or version to show.
    expect(row?.nodes).toBeUndefined();
  });

  it("keeps the alerts that name no object", () => {
    const alert = { name: "KubeQuotaAlmostFull", tone: "warn" as const, severity: "warning", namespace: "shop", labels: {} };
    const [row] = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: true }],
      problems: [{ context: "a", reachable: true, counts: { error: 0, warn: 1 }, problems: [], alerts: [alert] }],
      current: "a",
      pinned: [],
    });
    expect(row).toMatchObject({ state: "warn", warnings: 1, alerts: [alert] });
  });

  it("is checking until the problems answer, and knows sign-in contexts from either source", () => {
    const rows = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: false }, { name: "b", cluster: "b", isCurrent: false }],
      fleet: [health("a", { status: "healthy", nodeCount: 2, readyNodeCount: 2, version: "v1.31.2" }), health("b", { status: "unknown", error: "not checked until opened: its credential plugin may start a login" })],
      current: "",
      pinned: [],
    });
    expect(rows.map((r) => r.state)).toEqual(["checking", "signIn"]);
    expect(rows[0]).toMatchObject({ nodes: { ready: 2, total: 2 }, version: "1.31.2" });
  });

  // Fleet health ran out of time for it: it is "Not fully checked", not
  // known not to answer.
  it("doesn't say a cluster fleet health didn't check in time doesn't answer", () => {
    for (const problemsError of [undefined, new Error("timeout")]) {
      const [row] = buildRows({
        contexts: [{ name: "a", cluster: "a", isCurrent: false }],
        fleet: [health("a", { status: "unknown", error: "not checked in time" })],
        problemsError,
        current: "",
        pinned: [],
      });
      expect(row?.state).toBe("unknown");
      expect(stateText(row!)).toBe("Couldn't finish checking");
    }
  });

  it("marks nodes hidden and lists partial results", () => {
    const [row] = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: false }],
      fleet: [health("a", { status: "warning", error: "cannot list nodes" })],
      problems: [{ context: "a", reachable: true, error: "the cluster was too slow to list everything", counts: { error: 1, warn: 0 }, problems: [] }],
      current: "",
      pinned: [],
    });
    expect(row).toMatchObject({ nodesHidden: true, partial: true, state: "error" });
  });

  it("isn't healthy when the check couldn't finish, or the user may not list some kinds", () => {
    const rows = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: false }, { name: "b", cluster: "b", isCurrent: false }, { name: "c", cluster: "c", isCurrent: false }],
      problems: [
        { context: "a", reachable: true, error: "the cluster was too slow to list everything", counts: { error: 0, warn: 0 }, problems: [] },
        { context: "b", reachable: true, counts: { error: 0, warn: 0 }, problems: [], unavailable: ["pods", "nodes"] },
        { context: "c", reachable: true, counts: { error: 0, warn: 0 }, problems: [] },
      ],
      current: "",
      pinned: [],
    });
    expect(rows.map((r) => r.state)).toEqual(["unknown", "unknown", "ok"]);
    expect(rows.map(stateText)).toEqual(["Couldn't finish checking", "Can't list pods and nodes cluster-wide", "Healthy"]);
  });

  // A list that broke off isn't a permission: it was worded "Can't list".
  it("says a list got no answer, apart from one the user may not read", () => {
    const rows = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: false }],
      problems: [{ context: "a", reachable: true, counts: { error: 0, warn: 0 }, problems: [], unanswered: ["pods"] }],
      current: "",
      pinned: [],
    });
    expect(rows[0]?.state).toBe("unknown");
    expect(stateText(rows[0]!)).toBe("No answer for pods");
  });

  it("stops checking when the problems request fails, and says it couldn't check", () => {
    const rows = buildRows({
      contexts: [{ name: "a", cluster: "a", isCurrent: false }],
      problemsError: new TypeError("Failed to fetch"),
      current: "",
      pinned: [],
    });
    expect(rows[0]?.state).toBe("unknown");
    expect(stateText(rows[0]!)).toBe("Couldn't check");
  });

  it("sorts pinned first, then by name with numbers in order", () => {
    const names = ["c10", "c2", "b"].map((name) => ({ name, cluster: name, isCurrent: false }));
    expect(buildRows({ contexts: names, current: "", pinned: ["c10"] }).map((r) => r.name)).toEqual(["c10", "b", "c2"]);
  });
});

describe("filters", () => {
  const rows = buildRows({
    contexts: ["prod", "dev"].map((name) => ({ name, cluster: name, isCurrent: false })),
    fleet: [health("prod", { provider: "eks", version: "v1.30.1" }), health("dev", { provider: "kind" })],
    problems: [
      { context: "prod", reachable: true, counts: { error: 1, warn: 0 }, problems: [] },
      { context: "dev", reachable: false, error: "the cluster didn't answer", counts: { error: 0, warn: 0 }, problems: [] },
    ],
    current: "",
    pinned: [],
  });

  it("matches name, provider, version and state words", () => {
    expect(filterRows(rows, "EKS").map((r) => r.name)).toEqual(["prod"]);
    expect(filterRows(rows, "1.30").map((r) => r.name)).toEqual(["prod"]);
    expect(filterRows(rows, "problems").map((r) => r.name)).toEqual(["prod"]);
    expect(filterRows(rows, "unreachable").map((r) => r.name)).toEqual(["dev"]);
    expect(filterRows(rows, "prod unreachable")).toEqual([]);
  });

  it("matches a name's letters in order only when asked", () => {
    expect(filterRows(rows, "pd")).toEqual([]);
    expect(filterRows(rows, "pd", { fuzzy: true }).map((r) => r.name)).toEqual(["prod"]);
    expect(filterRows(rows, "dp", { fuzzy: true })).toEqual([]);
    expect(fuzzyMatch("us-east-prod", "usep")).toBe(true);
    expect(fuzzyMatch("us-east-prod", "")).toBe(true);
    expect(fuzzyMatch("prod", "prodd")).toBe(false);
  });

  it("toggles a state word in the query", () => {
    expect(toggleKeyword("prod", "problems")).toBe("prod problems");
    expect(toggleKeyword("prod Problems", "problems")).toBe("prod");
  });
});

describe("problemCounts", () => {
  it("leaves out a count of 0 and colors each by its state", () => {
    expect(problemCounts({ ...unreachable, state: "error", errors: 3, warnings: 1 })).toEqual([
      { text: "3 errors", className: "text-status-error" },
      { text: "1 warning", className: "text-status-warning" },
    ]);
    expect(problemCounts({ ...unreachable, state: "warn", warnings: 2 })).toEqual([{ text: "2 warnings", className: "text-status-warning" }]);
    expect(problemCounts({ ...unreachable, state: "ok" })).toEqual([]);
  });
});

describe("reasonText", () => {
  it("tells sign-in contexts to switch, and broken entries to be fixed", () => {
    expect(reasonText({ ...unreachable, state: "signIn" }).next).toBe("Switch to it to sign in.");
    expect(reasonText({ ...unreachable, error: "no clients for this cluster" }).what).toBe("KubeGlass can't use its kubeconfig entry.");
    expect(reasonText({ ...unreachable, error: "failed to obtain client" }).what).toBe("KubeGlass can't use its kubeconfig entry.");
  });

  it("says a pasted token works on its own cluster only", () => {
    expect(reasonText({ ...unreachable, error: "the token you signed in with is for another cluster" })).toEqual({
      what: "You signed in with a token for another cluster, and it only works there.",
      next: "To see this cluster, use a KubeGlass that runs in it.",
    });
  });

  it("tells a cluster that refused from one that didn't answer", () => {
    expect(reasonText({ ...unreachable, error: "the cluster refused this user" })).toEqual({
      what: "The API server answered but refused your user.",
      next: "Ask the cluster's admins for access.",
    });
    expect(reasonText({ ...unreachable, error: "the cluster refused the credentials", authType: "token" })).toEqual({
      what: "The API server answered but refused the credentials KubeGlass has for it.",
      next: "Fix the entry in your kubeconfig, or remove the context.",
    });
    expect(reasonText({ ...unreachable, error: "the cluster refused the credentials", authType: "aws-exec" }).next).toMatch(/sign in again with the AWS CLI/);
  });

  it("doesn't blame your user when KubeGlass's credentials may not act for you", () => {
    const row = { ...unreachable, error: "KubeGlass's credentials for the cluster may not act for you" };
    expect(reasonText(row)).toEqual({
      what: "The API server answered, but the credentials KubeGlass has for it may not act for you. They need permission to impersonate users and groups.",
      next: "Ask the cluster's admins for access.",
    });
    expect(shortReason(row)).toBe("Can't act for you");
  });

  it("names the sign-in tool for exec-auth contexts, and the network otherwise", () => {
    expect(reasonText({ ...unreachable, authType: "aws-exec" }).next).toBe("If your sign-in expired, sign in again with the AWS CLI. If not, check the network or VPN.");
    expect(reasonText({ ...unreachable, authType: "exec" }).next).toMatch(/sign in again in a terminal/);
    expect(reasonText({ ...unreachable, authType: "token" })).toEqual({
      what: "The API server didn't answer.",
      next: "Check that the cluster is running and reachable from here (network, VPN), or remove the context.",
    });
  });
});

describe("shortReason", () => {
  it("says in a few words why a cluster isn't checked", () => {
    expect(shortReason({ ...unreachable, error: "the cluster didn't answer" })).toBe("Doesn't answer");
    expect(shortReason({ ...unreachable, error: "the token you signed in with is for another cluster" })).toBe("Token for another cluster");
    expect(shortReason({ ...unreachable, error: "the cluster refused this user" })).toBe("No access");
    expect(shortReason({ ...unreachable, error: "the cluster refused the credentials" })).toBe("Credentials refused");
  });
});

// What kubectl says about a cluster it can't use, the rows say too, from
// the check's why: they all said "Doesn't answer" and pointed at the network.
describe("why a cluster can't be used", () => {
  const rowFor = (why: NonNullable<ClusterProblems["why"]>, authInfoType?: string) => buildRows({
    contexts: [{ name: "a", cluster: "a", isCurrent: false, authInfoType }],
    problems: [{ context: "a", reachable: false, error: "a sentence", why, counts: { error: 0, warn: 0 }, problems: [] }],
    current: "",
    pinned: [],
  })[0]!;

  it("names a credential plugin that isn't installed, and doesn't send you to the network", () => {
    const row = rowFor({ reason: "pluginMissing", program: "gke-gcloud-auth-plugin" }, "gcp-exec");
    expect(row.state).toBe("unreachable");
    expect(shortReason(row)).toBe("Plugin not installed");
    expect(reasonText(row).what).toBe("Its credential plugin, gke-gcloud-auth-plugin, isn't installed on the computer KubeGlass runs on, or isn't on KubeGlass's PATH.");
    expect(reasonText(row).next).not.toMatch(/network/);
  });

  it("says what a failing plugin said", () => {
    const row = rowFor({ reason: "pluginFailed", program: "aws", detail: "exec: executable aws failed with exit code 255" }, "aws-exec");
    expect(shortReason(row)).toBe("Plugin failed");
    expect(reasonText(row).what).toBe("Its credential plugin, aws, failed with exit code 255.");
    expect(reasonText(row).next).toMatch(/AWS CLI/);
  });

  it("says which names a certificate is for", () => {
    const row = rowFor({ reason: "certificateHost", host: "wrong-name.example", names: ["colima", "kubernetes"] });
    expect(shortReason(row)).toBe("Certificate for another name");
    expect(reasonText(row).what).toBe("Its API server's certificate is for colima and kubernetes, not wrong-name.example.");
    expect(reasonText(row).next).toMatch(/tls-server-name/);
    expect(shortReason(rowFor({ reason: "certificateAuthority" }))).toBe("Certificate not trusted");
  });

  it("doesn't count a slow cluster as unreachable", () => {
    const row = rowFor({ reason: "slow" });
    expect(row.state).toBe("slow");
    expect(isUnreachable(row)).toBe(false);
    expect(stateText(row)).toBe("Slow to answer");
    expect(filterRows([row], "unreachable")).toEqual([]);
    // Before the problems answer, fleet health's slow answer says the same.
    const [early] = buildRows({ contexts: [{ name: "a", cluster: "a", isCurrent: false }], fleet: [health("a", { status: "unknown", error: "the cluster was too slow to answer", why: { reason: "slow" } })], current: "", pinned: [] });
    expect(early?.state).toBe("slow");
  });

  // An API server that refuses answered: it isn't "Doesn't answer", and isn't counted as unreachable.
  it("gives refused credentials their own state, and an expired certificate its date", () => {
    const refused = rowFor({ reason: "credentials" }, "token");
    expect(refused.state).toBe("refused");
    expect(isUnreachable(refused)).toBe(false);
    expect(filterRows([refused], "unreachable")).toEqual([]);
    expect(stateLabel(refused)).toBe("Credentials refused");
    const expired = rowFor({ reason: "clientCertificateExpired", date: "2025-01-01T00:00:00Z" });
    expect(expired.state).toBe("refused");
    expect(shortReason(expired)).toBe("Credentials expired");
    expect(reasonText(expired).what).toBe(`The client certificate in its kubeconfig entry expired on ${formatDateTime("2025-01-01T00:00:00Z")}.`);
    // A server that sends no why yet still has its words read.
    const [old] = buildRows({ contexts: [{ name: "a", cluster: "a", isCurrent: false }], problems: [{ context: "a", reachable: false, error: "the cluster refused this user", counts: { error: 0, warn: 0 }, problems: [] }], current: "", pinned: [] });
    expect(old?.state).toBe("refused");
  });

  it("says why KubeGlass can't use a kubeconfig entry, and not that it doesn't answer", () => {
    const row = rowFor({ reason: "badEntry", detail: "the client certificate ~/.kube/gone.crt doesn't exist" });
    expect(row.state).toBe("unreachable");
    expect(shortReason(row)).toBe("Entry can't be used");
    expect(reasonText(row).what).toBe("KubeGlass can't use its kubeconfig entry: the client certificate ~/.kube/gone.crt doesn't exist.");
  });

  // An mTLS front that refuses the client certificate in the handshake answered: it isn't "Doesn't answer".
  it("says a front refused the client certificate in the TLS handshake", () => {
    const row = rowFor({ reason: "clientCertificateRejected", detail: "bad certificate" });
    expect(row.state).toBe("refused");
    expect(shortReason(row)).toBe("Client certificate refused");
    expect(reasonText(row).what).toBe("The API server, or a proxy in front of it, refused the client certificate in the TLS handshake (bad certificate).");
    const other = rowFor({ reason: "tlsRefused", detail: "protocol version not supported" });
    expect(other.state).toBe("refused");
    expect(shortReason(other)).toBe("TLS handshake refused");
  });

  it("still says doesn't answer for no answer", () => {
    const row = rowFor({ reason: "noAnswer" });
    expect(row.state).toBe("unreachable");
    expect(shortReason(row)).toBe("Doesn't answer");
    expect(reasonText(row).what).toBe("The API server didn't answer.");
  });
});

describe("shortVersion", () => {
  it("keeps major.minor.patch", () => {
    expect(shortVersion("v1.32.4-eks-1234abc")).toBe("1.32.4");
    expect(shortVersion("v1.35.0+k3s1")).toBe("1.35.0");
    expect(shortVersion(undefined)).toBeUndefined();
  });
});

describe("overviewHref", () => {
  it("names the cluster in ctx, as every other link to another cluster does", () => {
    expect(overviewHref("lab-eu")).toBe("/?ctx=lab-eu");
    expect(new URL(overviewHref("arn:aws:eks:eu/prod"), "http://x").searchParams.get("ctx")).toBe("arn:aws:eks:eu/prod");
  });
});
