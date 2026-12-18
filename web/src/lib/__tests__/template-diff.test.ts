// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { fieldLabel } from "../change-text";
import { flatten, templateChanges } from "../template-diff";

const template = (image: string, env: Record<string, string>, hash: string, extra: Record<string, unknown> = {}) => ({
  metadata: { labels: { app: "web", "pod-template-hash": hash }, creationTimestamp: null },
  spec: { containers: [{ name: "app", image, env: Object.entries(env).map(([name, value]) => ({ name, value })), ...extra }] },
});

describe("flatten", () => {
  it("names list items by their name and brackets keys with dots or slashes, as the change record does", () => {
    const out = flatten("spec.template", { metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": "t" } }, spec: { containers: [{ name: "app", ports: [{ containerPort: 80 }] }] } });
    expect([...out.keys()].sort()).toEqual([
      "spec.template.metadata.annotations[kubectl.kubernetes.io/restartedAt]",
      "spec.template.spec.containers[app].ports[0].containerPort",
    ]);
  });
});

describe("templateChanges", () => {
  it("lists what differs between two revisions, without the template hash", () => {
    const changes = templateChanges(template("web:6", { MODE: "fast" }, "aaa"), template("web:4", { MODE: "safe" }, "bbb"));
    expect(changes).toEqual([
      { path: "spec.template.spec.containers[app].env[MODE].value", old: "fast", new: "safe" },
      { path: "spec.template.spec.containers[app].image", old: "web:6", new: "web:4" },
    ]);
    expect(changes.map((c) => fieldLabel(c.path, "Deployment"))).toEqual(["MODE in app", "Image of app"]);
  });

  it("finds nothing between templates that differ only in their hash", () => {
    expect(templateChanges(template("web:1", {}, "a"), template("web:1", {}, "b"))).toEqual([]);
  });

  it("says an added env var once, under its name", () => {
    expect(templateChanges(template("web:1", {}, "a"), template("web:1", { FEATURE_X: "on" }, "b"))).toEqual([
      { path: "spec.template.spec.containers[app].env[FEATURE_X].value", old: undefined, new: "on" },
    ]);
  });

  // The rollback dialog said (none) → {} where the history and the server's Diff (internal/changes) say the name.
  it("gives a list item that is only a name its name, and a name-only item given a value one change", () => {
    const t = template("web:1", {}, "a");
    expect(templateChanges(t, { ...t, spec: { ...t.spec, imagePullSecrets: [{ name: "regcred" }] } })).toEqual([
      { path: "spec.template.spec.imagePullSecrets[regcred]", old: undefined, new: "regcred" },
    ]);
    const bare = { ...t, spec: { containers: [{ name: "app", image: "web:1", env: [{ name: "FOO" }] }] } };
    expect(templateChanges(bare, template("web:1", { FOO: "bar" }, "b"))).toEqual([
      { path: "spec.template.spec.containers[app].env[FOO].value", old: undefined, new: "bar" },
    ]);
  });

  it("reports added and removed fields once", () => {
    const changes = templateChanges(template("web:1", {}, "a"), template("web:1", {}, "b", { resources: { limits: { memory: "512Mi" } } }));
    expect(changes).toEqual([{ path: "spec.template.spec.containers[app].resources.limits.memory", old: undefined, new: "512Mi" }]);
  });
});

describe("templateChanges and empty maps and lists", () => {
  const container = (extra: Record<string, unknown>) => ({ spec: { containers: [{ name: "app", image: "web:1", ...extra }] } });

  it("says limits given to empty resources as the limit alone, and limits taken away the same", () => {
    const limits = { resources: { limits: { memory: "64Mi" } } };
    expect(templateChanges(container({ resources: {} }), container(limits))).toEqual([
      { path: "spec.template.spec.containers[app].resources.limits.memory", old: undefined, new: "64Mi" },
    ]);
    expect(templateChanges(container(limits), container({ resources: {} }))).toEqual([
      { path: "spec.template.spec.containers[app].resources.limits.memory", old: "64Mi", new: undefined },
    ]);
  });

  it("keeps an empty list that went when only a field whose name starts the same came", () => {
    expect(templateChanges(container({ env: [] }), container({ envFrom: [{ configMapRef: { name: "cfg" } }] }))).toEqual([
      { path: "spec.template.spec.containers[app].env", old: "[]", new: undefined },
      { path: "spec.template.spec.containers[app].envFrom[0].configMapRef.name", old: undefined, new: "cfg" },
    ]);
  });
});
