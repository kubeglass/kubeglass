// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { namespaceProblem } from "@/components/cluster-settings/ClusterSettingsFields";
import { namespaceError } from "@/components/helm/HelmInstallDialog";

import { isNamespaceChoice, isNamespaceName, namespaceNameProblem } from "../namespace-name";

const NOT_ONE = "A namespace name has only lowercase letters, digits and hyphens, at most 63 characters, and starts and ends with a letter or digit.";

describe("isNamespaceName", () => {
  it.each(["shop", "a", "0", "kg-apps", "1-2-3", "a".repeat(63)])("takes %s", (name) => {
    expect(isNamespaceName(name)).toBe(true);
  });

  it.each(["", "a".repeat(64), "-shop", "shop-", "Shop", "shop_dev", "shop.dev", " shop", "kg-apps web", "/web", "app=web"])("refuses %j", (name) => {
    expect(isNamespaceName(name)).toBe(false);
  });

  it("takes all for every namespace as a choice, not as a name", () => {
    expect(isNamespaceChoice("all")).toBe(true);
    expect(isNamespaceChoice("shop")).toBe(true);
    expect(isNamespaceChoice("All")).toBe(false);
  });
});

describe("namespaceNameProblem", () => {
  it("says what a namespace name has, and nothing for one", () => {
    expect(namespaceNameProblem("shop")).toBeUndefined();
    expect(namespaceNameProblem("Shop")).toBe(NOT_ONE);
  });

  // Create, Install chart and the cluster's default namespace left out the rule for
  // the first and last characters, so "-shop" was refused by words it met.
  it.each([
    ["Settings › Clusters", namespaceProblem],
    ["Install chart", namespaceError],
  ])("is what %s says", (_form, problem) => {
    for (const name of ["-shop", "shop-", "Shop", "a".repeat(64)]) expect(problem(name)).toBe(NOT_ONE);
    expect(problem("shop")).toBeUndefined();
  });
});
