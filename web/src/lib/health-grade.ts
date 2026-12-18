// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Health scan categories and grades. The server's health scan
 * (internal/healthscan) sends a 0-100 score and a letter grade; the page
 * doesn't show them, because the score drops to 0 on any real cluster.
 * gradeForScore repeats the server's bands so the demo data has the same
 * shape as a real scan.
 */

import { t } from "@/i18n";

type HealthGrade = "A" | "B" | "C" | "D" | "F";

/** Health scan categories the server sends (Category in internal/healthscan). */
const CATEGORIES = new Set(["cloud", "cluster", "config", "networking", "pods", "resources", "security", "storage", "workloads"]);

/** The display name for a health scan category ID, or the ID itself for one the UI doesn't know. */
export function healthCategoryLabel(id: string): string {
  return CATEGORIES.has(id) ? t(`healthScan.categories.${id}`) : id;
}

/** The letter for a score, with the bands computeScore in internal/healthscan/scanner.go uses. */
export function gradeForScore(score: number): HealthGrade {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}
