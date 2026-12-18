// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { afterEach, describe, expect, it } from "vitest";

import { clusterIfMoved, looksLikeProduction, marksFor, sendsReadOnly, withReadOnly } from "@/lib/cluster-marks";
import { useAppStore } from "@/stores/appStore";

describe("looksLikeProduction", () => {
  it.each(["prod", "production", "shop-prod-eu", "eks_prd_1", "PROD", "prod2", "gke_acme_us-central1_prod"])("takes %s for production", (name) => {
    expect(looksLikeProduction(name)).toBe(true);
  });
  it.each(["", "staging", "preprod", "non-prod", "nonprod-eu", "products", "kind-dev", "reprod"])("doesn't take %s for production", (name) => {
    expect(looksLikeProduction(name)).toBe(false);
  });
});

describe("marksFor", () => {
  it("guesses production from the name until the user says", () => {
    expect(marksFor("shop-prod", undefined)).toEqual({ production: true, guessed: true, readOnly: false });
    expect(marksFor("shop-prod", { production: false })).toEqual({ production: false, guessed: false, readOnly: false });
    expect(marksFor("lab", { production: true, readOnly: true })).toEqual({ production: true, guessed: false, readOnly: true });
  });
});

describe("the store's marks", () => {
  afterEach(() => useAppStore.setState({ clusterMarks: {}, currentContext: "" }));

  it("forgets a cluster when nothing is left marked", () => {
    const { setClusterMark } = useAppStore.getState();
    setClusterMark("lab", { readOnly: true });
    setClusterMark("lab", { production: true });
    expect(useAppStore.getState().clusterMarks.lab).toEqual({ readOnly: true, production: true });
    setClusterMark("lab", { readOnly: undefined, production: undefined });
    expect(useAppStore.getState().clusterMarks).toEqual({});
  });

  it("marks requests to a read-only cluster, leaving KubeGlass's own alone", () => {
    useAppStore.setState({ currentContext: "lab", clusterMarks: { lab: { readOnly: true } } });
    expect(sendsReadOnly("/api/v1/namespaces/shop/pods/web")).toBe(true);
    expect(sendsReadOnly("/api/v1/helm/releases/shop/web?x=1")).toBe(true);
    expect(sendsReadOnly("/api/v1/settings")).toBe(false);
    expect(sendsReadOnly("/api/v1/contexts/other/switch")).toBe(false);
    useAppStore.setState({ currentContext: "other" });
    expect(sendsReadOnly("/api/v1/namespaces/shop/pods/web")).toBe(false);
  });
});

describe("withReadOnly", () => {
  it("lets reads through and refuses the rest", () => {
    const out = withReadOnly([{ verb: "list", allowed: true }, { verb: "delete", allowed: true }, { verb: "create", allowed: false }]);
    expect(out).toEqual([
      { verb: "list", allowed: true },
      { verb: "delete", allowed: false, readOnly: true },
      { verb: "create", allowed: false, readOnly: true },
    ]);
  });
});

describe("clusterIfMoved", () => {
  afterEach(() => useAppStore.setState({ currentContext: "", isSwitchingContext: false, switchingContextName: "" }));

  it("names the cluster a change was asked on only once the tab is off it", () => {
    useAppStore.setState({ currentContext: "prod", isSwitchingContext: false });
    expect(clusterIfMoved("prod")).toBeUndefined();
    useAppStore.setState({ currentContext: "staging" });
    expect(clusterIfMoved("prod")).toBe("prod");
    expect(clusterIfMoved(undefined)).toBeUndefined();
  });

  // A drain's status poll during a switch went to the cluster switched to, which knew of no drain.
  it("names it while the tab switches, when a request that names none goes to the cluster switched to", () => {
    useAppStore.setState({ currentContext: "prod", isSwitchingContext: true, switchingContextName: "staging" });
    expect(clusterIfMoved("prod")).toBe("prod");
  });
});
