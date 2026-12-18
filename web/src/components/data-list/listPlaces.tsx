// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { createContext, type ReactNode, useState } from "react";

/** Where a list was: its scroll position and the row with the cursor. */
export interface ListPlace {
  top: number;
  focused?: string;
}
const MAX_PLACES = 200;

/** The lists' places, by history entry and list, for the router that ListPlacesProvider is under. */
export const ListPlaces = createContext<Map<string, ListPlace> | null>(null);

/**
 * Lets the lists under it keep their places for Back (DataList's
 * useListPlace); lists outside one don't. App holds one, so it lasts as
 * long as the page.
 */
export function ListPlacesProvider({ children }: { children: ReactNode }) {
  const [places] = useState(() => new Map<string, ListPlace>());
  return <ListPlaces value={places}>{children}</ListPlaces>;
}

export function rememberPlace(places: Map<string, ListPlace>, key: string, place: ListPlace) {
  places.delete(key);
  places.set(key, place);
  if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
}
