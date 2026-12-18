// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The words a row shows for an object's problem or state ("Crash-looping",
 * "Scaled to zero"; kinds/status problemLabel and stateText) are the web's
 * own. The server's search knows them in English (internal/api/search.go
 * stateWords), and the codes in every language; in another language the
 * palette looks for the English words too.
 */
import { currentLocale, t } from "@/i18n";
import en from "@/i18n/locales/en.json";

/** What problemLabel fills a state's placeholders with. */
const PARAMS = { resource: "", alert: "" };

const KEYS = [
  ...Object.keys(en.podProblem.short).map((code) => `podProblem.short.${code}`),
  ...Object.keys(en.objectState).map((state) => `objectState.${state}`),
];

/** The English text at key, its placeholders left out. */
function english(key: string): string {
  let at: unknown = en;
  for (const part of key.split(".")) at = (at as Record<string, unknown>)[part];
  return typeof at === "string" ? at.replace(/\{\{\w+\}\}/g, "") : "";
}

const fold = (text: string) => text.toLocaleLowerCase().replace(/\s+/g, " ").trim();
/** Text in a script without spaces between words, as Chinese and Japanese are written. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether typed starts words (one of them or all) shows; anywhere in it for text without spaces. */
function starts(words: string, typed: string): boolean {
  return words.startsWith(typed) || new RegExp(`[\\s\\-/]${escape(typed)}`).test(words) || (UNSPACED.test(typed) && words.includes(typed));
}

/**
 * query with the state it ends with, typed in the UI's language as the
 * rows show it ("web Absturzschleife", or its start, "absturz"), in the
 * English words the server's search knows ("web crash-looping"). Undefined
 * in English, without such a state, or when what was typed starts the
 * words of several states with other English words ("kann").
 */
export function englishStateWords(query: string): string | undefined {
  if (/^en\b/.test(currentLocale())) return undefined;
  const states = KEYS.map((key) => ({ here: fold(t(key, PARAMS)), english: fold(english(key)) })).filter((s) => s.here && s.english && s.here !== s.english);
  const words = query.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const typed = fold(words.slice(i).join(" "));
    // Fewer letters start too many words; in Chinese or Japanese two say more.
    if (typed.length < (UNSPACED.test(typed) ? 2 : 3)) return undefined;
    const found = new Set(states.filter((s) => starts(s.here, typed)).map((s) => s.english));
    if (found.size > 1) return undefined;
    const [inEnglish] = found;
    if (inEnglish) return [...words.slice(0, i), inEnglish].join(" ");
  }
  return undefined;
}
