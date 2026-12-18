// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { matchRank } from "../match-rank";

describe("matchRank", () => {
  // shop and shop-staging both start with "shop": the name typed in full comes first.
  it("puts the name itself first, then names that start with it, then the ones that have it", () => {
    const names = ["my-shop", "shop-staging", "shop", "other"];
    const sorted = [...names].sort((a, b) => matchRank(a, "shop") - matchRank(b, "shop"));
    expect(sorted).toEqual(["shop", "shop-staging", "my-shop", "other"]);
    expect(matchRank("Shop", " SHOP ")).toBe(0);
    expect(matchRank("anything", "")).toBe(0);
  });
});
