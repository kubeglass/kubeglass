// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useState } from "react";

/** The parts of a query's result useLastError reads; E is its error type. */
export interface QueryErrorState<E> {
  error: E | null;
  data: unknown;
  isFetching: boolean;
  errorUpdatedAt: number;
}

/**
 * A query's error, kept while it asks again after failing (a refresh, Try
 * again, or QueryError's own retry), so the page goes on showing the error
 * until an answer comes rather than going back to loading: React Query
 * forgets the error of a query that has no data when it fetches again.
 * key is the query's, so another query's error isn't kept for it. A reset,
 * as Act As and a switch to another cluster make, forgets when the query
 * failed (errorUpdatedAt 0), and the error is no longer kept: it was
 * another identity's or cluster's.
 */
export function useLastError<E>(query: QueryErrorState<E>, key: string): E | null {
  const [last, setLast] = useState<{ key: string; error: E | null }>({ key, error: null });
  const asksAgain = query.data === undefined && query.isFetching && query.errorUpdatedAt > 0;
  const shown = query.error ?? (last.key === key && asksAgain ? last.error : null);
  if (last.key !== key || last.error !== shown) setLast({ key, error: shown });
  return shown;
}
