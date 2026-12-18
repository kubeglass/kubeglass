// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { isOtherCluster, listClustersFor, toggleListCluster, withCluster } from "@/lib/list-clusters";

describe("listClustersFor", () => {
  it("is the current cluster alone until others are picked", () => {
    expect(listClustersFor("lab", [])).toEqual(["lab"]);
    expect(listClustersFor("lab", ["lab"])).toEqual(["lab"]);
  });

  it("puts the current cluster first, keeps the picks' order and drops those the kubeconfig lost", () => {
    expect(listClustersFor("eu", ["lab", "us", "eu"])).toEqual(["eu", "lab", "us"]);
    expect(listClustersFor("lab", ["lab", "gone", "us"], ["lab", "us"])).toEqual(["lab", "us"]);
  });
});

describe("toggleListCluster", () => {
  it("adds a cluster with the current one, so switching between them keeps both", () => {
    expect(toggleListCluster([], "lab", "us")).toEqual(["lab", "us"]);
    // Switched to us: lab stays in.
    expect(listClustersFor("us", ["lab", "us"])).toEqual(["us", "lab"]);
  });

  it("drops a cluster, and goes back to the current one alone with the last", () => {
    expect(toggleListCluster(["lab", "us", "eu"], "lab", "us")).toEqual(["lab", "eu"]);
    expect(toggleListCluster(["lab", "us"], "lab", "us")).toEqual([]);
  });

  it("never drops the current cluster", () => {
    expect(toggleListCluster(["lab", "us"], "lab", "lab")).toEqual(["lab", "us"]);
  });

  it("stops at ten clusters", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `c${i}`);
    expect(toggleListCluster(ten, "c0", "more")).toEqual(ten);
  });
});

describe("withCluster", () => {
  it("adds the cluster to an address, keeping its query and hash", () => {
    expect(withCluster("/resources/pods/shop/web", "eu")).toBe("/resources/pods/shop/web?ctx=eu");
    expect(withCluster("/resources/pods/shop/web?tab=logs#l12", "eu")).toBe("/resources/pods/shop/web?tab=logs&ctx=eu#l12");
    expect(withCluster("/resources/pods?ctx=lab", "eu")).toBe("/resources/pods?ctx=eu");
    expect(withCluster("/x", undefined)).toBe("/x");
  });
});

describe("isOtherCluster", () => {
  it("is true only for a row of another cluster than the current one", () => {
    expect(isOtherCluster({ cluster: "eu" }, "lab")).toBe(true);
    expect(isOtherCluster({ cluster: "lab" }, "lab")).toBe(false);
    expect(isOtherCluster({}, "lab")).toBe(false);
  });
});
