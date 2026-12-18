// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { describe, expect, it } from "vitest";

import { shouldShowOnboardingTips } from "../onboarding";

describe("onboarding helpers", () => {

  it("shows onboarding tips only after the tour and during early visits", () => {
    expect(shouldShowOnboardingTips({ visitCount: 3, tourCompleted: true, activeTipCount: 1 })).toBe(true);
    expect(shouldShowOnboardingTips({ visitCount: 6, tourCompleted: true, activeTipCount: 1 })).toBe(false);
    expect(shouldShowOnboardingTips({ visitCount: 3, tourCompleted: false, activeTipCount: 1 })).toBe(false);
  });
});