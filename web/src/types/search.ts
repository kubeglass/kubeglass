// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Search types

import type { Summary } from "@/kinds/types";

/** One item of POST /api/v1/search: a resource the user may see, best first. */
export interface SearchResponseItem {
  readonly type: string;
  readonly score: number;
  readonly resource?: {
    readonly group?: string;
    readonly version?: string;
    readonly resource?: string;
    readonly kind: string;
    readonly name: string;
    readonly namespace?: string;
    readonly status?: string;
    readonly summary?: Summary;
  };
}

/** POST /api/v1/search's meta: how many matched, and where it couldn't look. */
export interface SearchMeta {
  readonly total?: number;
  /** How many of each kind matched, by kind name. */
  readonly kinds?: Record<string, number>;
  /** Where the kinds the user may not list across the cluster were searched instead. */
  readonly namespaces?: string[];
  /** The kinds the user may list in none of the places searched. */
  readonly unsearched?: string[];
}

/** A matched resource, flattened from {@link SearchResponseItem}. */
export interface SearchResult {
  readonly group?: string;
  readonly version?: string;
  readonly kind: string;
  readonly name: string;
  readonly namespace?: string;
  readonly status?: string;
  readonly summary?: Summary;
  readonly score: number;
}
