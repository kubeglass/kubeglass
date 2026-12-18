// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { post, demo } = vi.hoisted(() => ({ post: vi.fn(), demo: { on: false } }));
vi.mock("@/lib/api", () => ({ apiClient: { post }, isDemoMode: () => demo.on }));

import { askCanI, UncheckedError } from "../can-i";

const logs = { verb: "get", resource: "pods", subresource: "log", namespace: "shop", group: "" };

describe("askCanI", () => {
  beforeEach(() => {
    post.mockReset();
    demo.on = false;
  });

  it("returns the server's answers", async () => {
    post.mockResolvedValue({ data: { user: "u", results: [{ ...logs, allowed: false, reason: "no binding" }] } });
    await expect(askCanI([logs])).resolves.toMatchObject({ results: [{ allowed: false, reason: "no binding" }] });
  });

  // "Not allowed" from a review that didn't run is no answer.
  it("throws when the server couldn't run a check", async () => {
    post.mockResolvedValue({ data: { user: "u", results: [{ ...logs, allowed: false, evaluationError: "SelfSubjectAccessReview failed: context canceled" }] } });
    await expect(askCanI([logs])).rejects.toBeInstanceOf(UncheckedError);
  });

  it("allows everything in demo mode without asking", async () => {
    demo.on = true;
    await expect(askCanI([logs])).resolves.toMatchObject({ results: [{ allowed: true }] });
    expect(post).not.toHaveBeenCalled();
  });
});
