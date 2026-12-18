// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

import { BUILTIN_KINDS } from "@/kinds/builtin";

import { hasWrittenTemplate, templateFor } from "../createTemplates";

describe("templateFor", () => {
  // The dialog's namespace field says where they go.
  it("gives every built-in kind a template of that kind, without a namespace", () => {
    for (const kind of BUILTIN_KINDS) {
      const obj = load(templateFor(kind)) as { apiVersion: string; kind: string; metadata: { name: string; namespace?: string } };
      expect(obj.kind).toBe(kind.kind);
      expect(obj.apiVersion.startsWith(kind.group ? `${kind.group}/` : "v")).toBe(true);
      expect(obj.metadata.name).toMatch(/^[a-z0-9-]+$/);
      expect(obj.metadata.namespace).toBeUndefined();
    }
    expect(hasWrittenTemplate({ group: "apps", kind: "Deployment" })).toBe(true);
  });

  it("builds the smallest object for kinds without a written template", () => {
    expect(templateFor({ group: "cert-manager.io", version: "v1", kind: "ClusterIssuer" })).toBe(
      "apiVersion: cert-manager.io/v1\nkind: ClusterIssuer\nmetadata:\n  name: my-cluster-issuer\nspec: {}\n",
    );
    expect(templateFor({ group: "storage.k8s.io", version: "v1", kind: "StorageClass" })).not.toContain("spec");
  });
});
