// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { coversPage, pageHandlesConnection, reachOf } from "@/hooks/cluster/useHealthCheck";

describe("reachOf", () => {
  it("is connecting, not failing, for the first ten seconds without an answer", () => {
    expect(reachOf(undefined, false, false)).toBe("connecting");
    expect(reachOf(undefined, true, true)).toBe("connecting");
    expect(reachOf(undefined, false, true)).toBe("noServer");
  });

  it("tells a cluster that doesn't answer apart from a server that doesn't", () => {
    expect(reachOf({ healthy: true }, true, false)).toBe("ok");
    expect(reachOf({ healthy: false, reason: "cluster" }, true, false)).toBe("cluster");
    expect(reachOf({ healthy: false, reason: "network" }, false, false)).toBe("noServer");
    expect(reachOf({ healthy: false, reason: "timeout" }, true, false)).toBe("lost");
    expect(reachOf({ healthy: false, reason: "server", statusCode: 500 }, true, false)).toBe("lost");
  });
});

describe("reachOf offline", () => {
  it("says offline when a check fails while the browser is offline", () => {
    expect(reachOf({ healthy: false, reason: "network" }, true, false, false)).toBe("offline");
    expect(reachOf({ healthy: true }, true, false, false)).toBe("ok");
  });
});

describe("coversPage", () => {
  it("covers a page with nothing to show, not one a cluster that answered filled", () => {
    expect(coversPage("ok", false)).toBe(false);
    expect(coversPage("connecting", true)).toBe(true);
    expect(coversPage("cluster", false)).toBe(true);
    expect(coversPage("cluster", true)).toBe(false);
    expect(coversPage("lost", true)).toBe(false);
    expect(coversPage("offline", true)).toBe(false);
  });
});

// On a slow API server the first check took seconds while the list's rows were in, under the cover.
describe("coversPage with the page's data in", () => {
  it("shows a page whose data arrived while the first check is under way, and still covers one when the cluster doesn't answer", () => {
    expect(coversPage("connecting", false, true)).toBe(false);
    expect(coversPage("connecting", false, false)).toBe(true);
    // A list can come from the server's cache after the cluster went down: that isn't the cluster answering.
    expect(coversPage("cluster", false, true)).toBe(true);
    expect(coversPage("noServer", false, true)).toBe(true);
  });
});

describe("pageHandlesConnection", () => {
  it("is Settings and Clusters › Add cluster", () => {
    expect(pageHandlesConnection("/settings", "")).toBe(true);
    expect(pageHandlesConnection("/clusters", "?tab=add&method=token")).toBe(true);
    expect(pageHandlesConnection("/clusters", "")).toBe(false);
    expect(pageHandlesConnection("/", "")).toBe(false);
  });
});
