// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Saving what a list shows: CSV of its rows, or any text as a file. */

/** Starts a download of content as name. */
export function download(name: string, type: string, content: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * A value a spreadsheet would read as a formula (=, +, -, @, or a tab or
 * carriage return first, as OWASP lists them), which a label or an
 * annotation can hold: =HYPERLINK(…) sends a click elsewhere, and older
 * Excel runs commands. A number and a lone "-" are not formulas.
 */
function readsAsFormula(v: string): boolean {
  return /^[=+\-@\t\r]/.test(v) && v !== "-" && !/^[+-]?\d+(\.\d+)?$/.test(v);
}

/**
 * A table as CSV: every cell quoted, so commas, quotes and line breaks in
 * values survive, and a cell a spreadsheet would read as a formula starts
 * with ' so it opens as text.
 */
export function toCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const cell = (v: string) => `"${(readsAsFormula(v) ? `'${v}` : v).replace(/"/g, '""')}"`;
  return [header, ...rows].map((r) => r.map(cell).join(",")).join("\n");
}

/**
 * Starts a download of a table as a CSV file. The file starts with a byte
 * order mark: without one Excel reads it in the system's code page, and
 * translated headers and names outside ASCII come out garbled.
 */
export function downloadCsv(name: string, header: readonly string[], rows: readonly (readonly string[])[]): void {
  download(name, "text/csv;charset=utf-8", `\uFEFF${toCsv(header, rows)}`);
}

/** kubeglass-<what>-<yyyy-mm-dd>.<ext> */
export function exportName(what: string, ext: string): string {
  return `kubeglass-${what}-${new Date().toISOString().slice(0, 10)}.${ext}`;
}
