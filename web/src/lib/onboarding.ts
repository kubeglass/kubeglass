// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Maximum number of visits during which contextual onboarding tips appear. */
const MAX_ONBOARDING_VISITS = 5;

/** Gate contextual tips so they only appear for genuinely early visits after the tour. */
export function shouldShowOnboardingTips({
  visitCount,
  tourCompleted,
  activeTipCount,
}: {
  visitCount: number;
  tourCompleted: boolean;
  activeTipCount: number;
}): boolean {
  return tourCompleted && visitCount > 0 && visitCount <= MAX_ONBOARDING_VISITS && activeTipCount > 0;
}