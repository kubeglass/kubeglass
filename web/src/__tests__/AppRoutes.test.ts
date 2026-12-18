// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";

import { appRoutes } from "@/AppRoutes";
import { matchedNotFound } from "@/lib/navigation";

const notFoundAt = (path: string) => matchedNotFound((matchRoutes(appRoutes, path) ?? []).map((m) => ({ handle: m.route.handle })));

// The window title and the screen reader's "Opened …" name the 404 page by
// its heading, not by the address's last segment.
describe("appRoutes", () => {
  it("marks the page no route matches as not found, and only that one", () => {
    expect(notFoundAt("/no-such-page")).toBe(true);
    expect(notFoundAt("/apps/shop/web")).toBe(false);
    expect(notFoundAt("/timeline")).toBe(false);
    expect(notFoundAt("/resources/pods/shop/web-1/extra")).toBe(true);
    expect(notFoundAt("/resources/pods/shop/web-1")).toBe(false);
  });
});
