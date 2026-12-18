// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { commitSha, commitUrl, madeByGitOps, syncFor } from "@/hooks/operations/useChangeCommit";

describe("commitSha", () => {
  it("reads Argo CD's SHA and Flux's branch@sha1:SHA", () => {
    expect(commitSha("a3f8b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4")).toBe("a3f8b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4");
    expect(commitSha("main@sha1:a3f8b2c4d5e6")).toBe("a3f8b2c4d5e6");
    expect(commitSha("v1.2.3")).toBeUndefined();
  });
});

describe("commitUrl", () => {
  it("links commits on the hosts it knows", () => {
    expect(commitUrl("https://github.com/shop/k8s.git", "abc1234")).toBe("https://github.com/shop/k8s/commit/abc1234");
    expect(commitUrl("git@github.com:shop/k8s.git", "abc1234")).toBe("https://github.com/shop/k8s/commit/abc1234");
    expect(commitUrl("https://gitlab.com/shop/k8s", "abc1234")).toBe("https://gitlab.com/shop/k8s/-/commit/abc1234");
    expect(commitUrl("https://bitbucket.org/shop/k8s", "abc1234")).toBe("https://bitbucket.org/shop/k8s/commits/abc1234");
  });
  it("leaves out hosts it doesn't know and chart repositories", () => {
    expect(commitUrl("https://git.example.com/shop/k8s", "abc1234")).toBeUndefined();
    expect(commitUrl("oci://registry/charts", "abc1234")).toBeUndefined();
    expect(commitUrl(undefined, "abc1234")).toBeUndefined();
  });
});

describe("syncFor", () => {
  const history = [
    { id: 1, revision: "aaa1111", deployedAt: "2026-10-05T10:00:00Z" },
    { id: 2, revision: "bbb2222", deployedAt: "2026-10-05T11:00:05Z" },
    { id: 3, revision: "ccc3333", deployedAt: "2026-10-05T12:00:00Z" },
  ];
  it("picks the sync that finished at or just after the change", () => {
    expect(syncFor(history, "2026-10-05T11:00:00Z")?.revision).toBe("bbb2222");
    expect(syncFor(history, "2026-10-05T11:00:10Z")?.revision).toBe("bbb2222");
  });
  it("falls back to the last sync", () => {
    expect(syncFor(history, "2026-10-05T13:00:00Z")?.revision).toBe("ccc3333");
  });
});

describe("madeByGitOps", () => {
  it("knows the controllers' field managers", () => {
    expect(madeByGitOps({ manager: "argocd-controller" })).toBe(true);
    expect(madeByGitOps({ manager: "kustomize-controller" })).toBe(true);
    expect(madeByGitOps({ manager: "kubectl-edit" })).toBe(false);
  });
});
