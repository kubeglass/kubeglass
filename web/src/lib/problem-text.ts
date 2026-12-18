// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";
import type { ProblemCode } from "@/lib/problems";

/** A few words naming the problem, e.g. "Crash-looping". */
export function problemLabel(code: ProblemCode, resource?: string): string {
  return t(`podProblem.short.${code}`, { resource: resource ? t(`podProblem.resource.${resource}`) : "" });
}

/** What the problem means and where to look. */
export function problemExplanation(code: ProblemCode, resource?: string): string {
  return t(`podProblem.explain.${code}`, { resource: resource ? t(`podProblem.resource.${resource}`) : "" });
}
