// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import server from "../../../../internal/api/testdata/route-timeouts.json";
import { ROUTE_TIMEOUTS, routeTimeoutMs } from "../route-timeouts";

describe("route timeouts", () => {
  it("are the server's, so the page waits as long as each route may run", () => {
    expect(ROUTE_TIMEOUTS).toEqual(server);
  });

  it("wait a little longer than the server, and less than a proxy's minute", () => {
    for (const route of Object.keys(ROUTE_TIMEOUTS) as (keyof typeof ROUTE_TIMEOUTS)[]) {
      expect(routeTimeoutMs(route)).toBeGreaterThan(ROUTE_TIMEOUTS[route] * 1000);
      expect(ROUTE_TIMEOUTS[route]).toBeLessThan(60);
    }
  });
});
