// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { ChangeEntry } from "@/hooks/observability/useChanges";
import { formatDateTime } from "@/lib/date-format";

import { actionLabel, changeSummary, fieldLabel, fieldText } from "../change-text";

const change = (fields: ChangeEntry["fields"], extra: Partial<ChangeEntry> = {}): ChangeEntry => ({
  id: 1, time: "2026-10-03T12:00:00Z", action: "updated", resource: "deployments", kind: "Deployment", name: "api", fields, ...extra,
});

describe("fieldLabel", () => {
  it("names the fields people change", () => {
    expect(fieldLabel("spec.template.spec.containers[app].image", "Deployment")).toBe("Image of app");
    expect(fieldLabel("spec.jobTemplate.spec.template.spec.containers[job].image", "CronJob")).toBe("Image of job");
    expect(fieldLabel("spec.template.spec.containers[app].env[LOG_LEVEL].value", "Deployment")).toBe("LOG_LEVEL in app");
    expect(fieldLabel("spec.template.spec.containers[app].resources.limits.memory", "Deployment")).toBe("Memory limit of app");
    expect(fieldLabel("spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]", "Deployment")).toBe("Restarted");
    expect(fieldLabel("metadata.labels[team]", "Service")).toBe("Label team");
    expect(fieldLabel("data[app.conf]", "ConfigMap")).toBe("app.conf");
    expect(fieldLabel("data.password", "Secret")).toBe("Secret key password");
    expect(fieldLabel("spec.ports[http].port", "Service")).toBe("spec.ports[http].port");
  });
});

describe("fieldText", () => {
  it("says when a value isn't kept", () => {
    expect(fieldText({ path: "data.password" }, "Secret").hidden).toBe(true);
    expect(fieldText({ path: "spec.replicas", old: "2", new: "3" }, "Deployment")).toEqual({ label: "Replicas", from: "2", to: "3", hidden: false });
  });
});

describe("changeSummary", () => {
  it("shows the first two fields and how many more", () => {
    expect(changeSummary(change([
      { path: "spec.template.spec.containers[app].image", old: "shop:1.0", new: "shop:1.1" },
      { path: "spec.replicas", old: "2", new: "3" },
      { path: "metadata.labels[version]", old: "1.0", new: "1.1" },
    ]))).toBe("Image of app: shop:1.0 → shop:1.1; Replicas: 2 → 3 and 1 more");
  });

  it("puts restarts, secrets, additions and removals in words", () => {
    expect(changeSummary(change([{ path: "spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]", new: "2026-10-03T12:00:00Z" }]))).toBe("Restarted");
    expect(changeSummary(change([{ path: "data.password" }], { kind: "Secret" }))).toBe("Secret key password changed");
    expect(changeSummary(change([{ path: "metadata.labels[team]", new: "web" }]))).toBe("Label team set to web");
    expect(changeSummary(change([{ path: "metadata.labels[team]", old: "web" }]))).toBe("Label team removed");
    expect(changeSummary(change(undefined, { action: "deleted" }))).toBe("Deleted");
  });
});

describe("changeSummary in a short list", () => {
  // Recent changes clamps the line to two: a long old value hid the new one.
  it("shortens each side to the length asked, so the arrow and the new value show", () => {
    const old = `echo starting; while true; do echo ok $(date); sleep 5; done${" #".repeat(30)}`;
    const now = `echo started; while true; do echo fine $(date); sleep 10; done${" #".repeat(30)}`;
    const fields = [{ path: "spec.template.spec.containers[app].command[2]", old, new: now }];
    const short = changeSummary(change(fields), 40);
    expect(short).toBe("command[2] of app: echo starting; while…# # # # # # # # # # → echo started; while …# # # # # # # # # #");
    expect(short.length).toBeLessThan(120);
    expect(changeSummary(change(fields))).toContain(`${old} → ${now}`);
    expect(changeSummary(change([{ path: "metadata.labels[note]", new: now }]), 40)).toBe("Label note set to echo started; while …# # # # # # # # # #");
  });
});

describe("changes from the cluster's records", () => {
  const helm = (fields: ChangeEntry["fields"], extra: Partial<ChangeEntry> = {}) => change(fields, { kind: "HelmRelease", group: "helm.sh", resource: "helmreleases", name: "web", source: "helm", ...extra });

  it("says what a Helm release changed", () => {
    expect(changeSummary(helm([{ path: "chart", old: "podinfo-6.5.0", new: "podinfo-6.7.0" }]))).toBe("Chart: podinfo 6.5.0 → 6.7.0");
    expect(changeSummary(helm([{ path: "chart", old: "cert-manager-v1.16.3", new: "cert-manager-v1.17.0" }]))).toBe("Chart: cert-manager v1.16.3 → v1.17.0");
    expect(changeSummary(helm([{ path: "chart", old: "nginx-1.0.0", new: "ingress-nginx-4.12.0" }]))).toBe("Chart: nginx-1.0.0 → ingress-nginx-4.12.0");
    expect(changeSummary(helm([{ path: "values.image.tag" }]))).toBe("Value image.tag changed");
    expect(fieldLabel("values.image.tag", "Deployment")).toBe("values.image.tag");
    expect(changeSummary(helm([]))).toBe("Same chart and values");
    expect(changeSummary(helm(undefined, { action: "created" }))).toBe("Installed");
    expect(changeSummary(helm(undefined, { action: "deleted" }))).toBe("Uninstalled");
  });

  it("calls a Helm rollback a rollback, to the revision it went back to", () => {
    expect(changeSummary(helm([{ path: "values.replicaCount" }], { revision: 3, rollbackTo: 1, cause: "Rollback to 1" }))).toBe("Rolled back to revision 1; Value replicaCount changed");
    expect(changeSummary(helm([], { revision: 3, rollbackTo: 1 }))).toBe("Rolled back to revision 1");
    expect(actionLabel({ action: "updated", kind: "HelmRelease", rollbackTo: 1 })).toBe("Rolled back");
    expect(actionLabel({ action: "updated", kind: "HelmRelease" })).toBe("Upgraded");
    expect(actionLabel({ action: "deleted", kind: "Pod" })).toBe("Deleted");
  });

  it("says when the values before an update aren't known", () => {
    expect(changeSummary(change(undefined, { kind: "ConfigMap", source: "metadata", fieldsUnknown: true }))).toBe("Values before this change aren't known");
    expect(changeSummary(helm(undefined, { fieldsUnknown: true }))).toBe("Values before this change aren't known");
  });
});

// The Roll back dialog read "Restarted 2026-10-23T02:03:47-04:00 → (removed)".
describe("fieldText of a restart", () => {
  it("says when, as a date and time", () => {
    const path = "spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]";
    const ft = fieldText({ path, old: "2026-10-23T02:03:47-04:00" }, "Deployment");
    expect(ft.from).toBe(formatDateTime("2026-10-23T02:03:47-04:00", { seconds: true }));
    expect(ft.from).not.toContain("T02:03");
    expect(ft.to).toBe("");
    // Something that isn't a time stays as it is.
    expect(fieldText({ path, new: "soon" }, "Deployment").to).toBe("soon");
  });
});
