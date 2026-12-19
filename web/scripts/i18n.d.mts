// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Types for what tests use of i18n.mjs. */
import type ts from "typescript";

export interface Finding {
  id: string;
  line: number;
  kind: string;
  msg: string;
}

/** The user-visible English text hard-coded in sf. */
export function findings(sf: ts.SourceFile): Finding[];

/** The placeholders in a message, each once, in order of name, joined with commas. */
export function placeholders(s: string): string;
