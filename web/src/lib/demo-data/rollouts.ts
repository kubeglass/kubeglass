// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Demo data - Argo Rollouts.
 *
 * The demo cluster runs Argo CD but not Argo Rollouts: there is no Rollouts
 * controller and no Rollout CRD, so handleListRollouts in
 * internal/api/rollout_handlers.go fails to list the resource and answers
 * with its empty response. Like the real handler, this is written without
 * the usual { data } envelope.
 */
function demoRolloutResponse() {
  return {
    rollouts: [],
    summary: { total: 0, byStatus: {}, byStrategy: {}, canary: 0, blueGreen: 0, progressing: 0, paused: 0 },
  };
}

export const routes: ReadonlyArray<readonly [string, () => unknown]> = [
  ["/api/v1/rollouts", () => demoRolloutResponse()],
];
