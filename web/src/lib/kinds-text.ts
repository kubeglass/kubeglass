// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { currentLocale, t } from "@/i18n";

/**
 * The UI language's lists. English ones leave out the comma before "and", as
 * the rest of the app's copy does; Intl's en-GB lists are written that way
 * and en-US ones aren't, so English uses en-GB for its lists alone.
 */
function listFormat(): Intl.ListFormat | undefined {
  const locale = currentLocale();
  try {
    return new Intl.ListFormat(locale === "en" ? "en-GB" : locale, { type: "conjunction" });
  } catch {
    return undefined;
  }
}

/** Words as a list in the UI language: "pods, deployments and jobs". */
export function joinWords(items: readonly string[]): string {
  return listFormat()?.format(items) ?? items.join(", ");
}

/**
 * What the UI language puts between a list's items before its last:
 * ", " in English or German, "、" in Chinese and Japanese. For lists that
 * end in "and 2 more", so their names are joined as joinWords joins them.
 */
export function listSeparator(): string {
  return listFormat()?.formatToParts(["a", "b", "c"]).find((p) => p.type === "literal")?.value ?? ", ";
}

/** "pods, deployments and 11 more": the first few kinds, as a headline or a row has room for. */
export function kindsText(kinds: readonly string[], shown = 2): string {
  if (kinds.length <= shown + 1) return joinWords(kinds);
  return t("overview.kindsAndMore", { kinds: kinds.slice(0, shown).join(listSeparator()), count: kinds.length - shown });
}
