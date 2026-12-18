// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import type { Application } from "@/lib/applications";

import { matchApplications } from "../useApplications";

const app = (name: string, namespace: string) => ({ key: `${namespace}/${name}`, name, namespace }) as Application;

describe("matchApplications", () => {
  it("puts the namespace in view first among apps that match as well", () => {
    const apps = [app("crashy", "kg-audit-test"), app("crashy", "kg-jobs"), app("crashy", "kg-labs")];
    expect(matchApplications(apps, "crashy", 6, "kg-jobs").map((a) => a.namespace)).toEqual(["kg-jobs", "kg-audit-test", "kg-labs"]);
    // Without one, by name and then as they came.
    expect(matchApplications(apps, "crashy").map((a) => a.namespace)).toEqual(["kg-audit-test", "kg-jobs", "kg-labs"]);
  });

  it("puts a better match first whatever its namespace", () => {
    const apps = [app("web-frontend", "shop"), app("web", "other"), app("api-web", "shop")];
    expect(matchApplications(apps, "web", 6, "shop").map((a) => a.key)).toEqual(["other/web", "shop/web-frontend", "shop/api-web"]);
  });

  it("needs two letters", () => {
    expect(matchApplications([app("web", "shop")], "w")).toEqual([]);
  });
});
