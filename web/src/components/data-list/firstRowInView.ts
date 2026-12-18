// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The index of the first row a list's grid shows whole under its header
 * (with none whole, the first it shows): where Tab and the first j go
 * while the list has no cursor, so that neither scrolls it. Undefined
 * before the list is laid out.
 */
export function firstRowInView(grid: HTMLElement): number | undefined {
  const box = grid.getBoundingClientRect();
  const top = grid.querySelector(":scope > .kg-list-header")?.getBoundingClientRect().bottom ?? box.top;
  const bottom = box.top + grid.clientTop + grid.clientHeight;
  let partly: number | undefined;
  for (const row of grid.querySelectorAll<HTMLElement>(":scope > [role=rowgroup] > [role=row][data-index]")) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= top + 0.5) continue;
    if (r.top >= bottom) break;
    if (r.top >= top - 0.5) return Number(row.dataset.index);
    partly ??= Number(row.dataset.index);
  }
  return partly;
}
