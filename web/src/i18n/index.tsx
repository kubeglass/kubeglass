// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * i18n runtime: dot-key lookup, `{{param}}` interpolation, plurals and rich
 * text. English is bundled with the app and is the fallback for every missing
 * key; other locales load on demand.
 */
import {
  createContext,
  Fragment,
  memo,
  type ReactNode,
  use,
  useCallback,
  useEffect,
  useState,
} from "react";

import en from "./locales/en.json";

/** Nested JSON messages; keys are resolved with dot notation. */
type Messages = Record<string, unknown>;

/**
 * Values for `{{name}}` placeholders. Missing values render as an empty
 * string. Numbers get the locale's digit grouping (1,200), except under the
 * names in {@link IDENTIFIER_PARAMS}; pass any other identifier, a port or
 * a revision under another name, as a string.
 */
type TParams = Record<string, string | number | null | undefined>;

/**
 * Param names whose numbers are identifiers, shown as they are: a port is
 * localhost:18080, not localhost:18,080.
 */
const IDENTIFIER_PARAMS = new Set([
  "port", "localPort", "remotePort", "targetPort", "selectedPort", "nodePort", "containerPort", "hostPort",
  "pid", "revision", "rev", "year", "uid", "gid", "line", "code", "exitCode",
]);

interface Locale {
  code: string;
  label: string;
  /** Name of the language in that language, e.g. "Français". */
  native?: string;
}

/** Supported locales. Add an entry here and a matching JSON file in ./locales/. */
export const SUPPORTED_LOCALES: Locale[] = [
  { code: "en", label: "English" },
  { code: "zh", label: "Chinese", native: "中文" },
  { code: "de", label: "German", native: "Deutsch" },
  { code: "es", label: "Spanish", native: "Español" },
  { code: "fr", label: "French", native: "Français" },
  { code: "ja", label: "Japanese", native: "日本語" },
  { code: "ko", label: "Korean", native: "한국어" },
  { code: "pt", label: "Portuguese", native: "Português" },
];

const DEFAULT_LOCALE = "en";

/** Best supported locale for the browser's language list, or English. */
export function detectLocale(languages: readonly string[] = globalThis.navigator?.languages ?? []): string {
  for (const lang of languages) {
    const base = lang.toLowerCase().split("-")[0] ?? "";
    if (SUPPORTED_LOCALES.some((l) => l.code === base)) return base;
  }
  return DEFAULT_LOCALE;
}

const messageCache = new Map<string, Messages>([[DEFAULT_LOCALE, en]]);

const localeModules = import.meta.glob(["./locales/*.json", "!./locales/en.json"]) as Record<
  string,
  () => Promise<{ default: Messages }>
>;

async function loadMessages(code: string): Promise<Messages> {
  const cached = messageCache.get(code);
  if (cached) return cached;
  const loader = localeModules[`./locales/${code}.json`];
  if (!loader) return en;
  const mod = await loader();
  const messages = mod.default ?? mod;
  messageCache.set(code, messages);
  return messages;
}

function lookup(messages: Messages | undefined, key: string): string | undefined {
  let current: unknown = messages;
  for (const part of key.split(".")) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : undefined;
}

const pluralRules = new Map<string, Intl.PluralRules>();

function pluralCategory(locale: string, count: number): string {
  let rules = pluralRules.get(locale);
  if (!rules) {
    rules = new Intl.PluralRules(locale);
    pluralRules.set(locale, rules);
  }
  return rules.select(count);
}

/**
 * Find the message for `key` in `locale`, falling back to English. When
 * `params.count` is a number, `key_one`, `key_other` (and the locale's other
 * plural categories) are tried first.
 */
function resolve(locale: string, key: string, params?: TParams): string {
  const messages = messageCache.get(locale);
  const count = params?.count;
  if (typeof count === "number") {
    const localized = lookup(messages, `${key}_${pluralCategory(locale, count)}`) ?? lookup(messages, `${key}_other`);
    if (localized !== undefined) return localized;
    const english = lookup(en, `${key}_${pluralCategory(DEFAULT_LOCALE, count)}`) ?? lookup(en, `${key}_other`);
    if (english !== undefined) return english;
  }
  const found = lookup(messages, key) ?? lookup(en, key);
  if (found !== undefined) return found;
  if (import.meta.env.DEV) console.warn(`[i18n] missing key "${key}"`);
  return key;
}

function interpolate(template: string, locale: string, params?: TParams): string {
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    if (!(name in params)) return match;
    const val = params[name];
    if (val == null) return "";
    return typeof val === "number" && !IDENTIFIER_PARAMS.has(name) ? val.toLocaleString(locale) : String(val);
  });
}

/** Locale of the mounted provider, read by {@link t}. */
const active = { locale: DEFAULT_LOCALE };

function setActiveLocale(locale: string) {
  active.locale = locale;
}

/**
 * Translate a key. Safe to call anywhere, including render: the provider
 * remounts the app when the locale changes, so rendered text never goes stale.
 * Values computed at module load stay in the language they were built in, so
 * translate at render time or in a getter instead.
 */
export function t(key: string, params?: TParams): string {
  return interpolate(resolve(active.locale, key, params), active.locale, params);
}

/**
 * The UI language, for Intl formatting (numbers, dates, times) outside
 * React. Like {@link t}, it is current during render.
 */
export function currentLocale(): string {
  return active.locale;
}

/** What goes between two sentences: a space, except in Chinese and Japanese, which use none. */
export function sentenceGap(): string {
  return /^(zh|ja)\b/.test(active.locale) ? "" : " ";
}

/** Whether the English messages have `key`, for codes that may have no translation. */
export function hasMessage(key: string): boolean {
  return lookup(en, key) !== undefined;
}

/**
 * Translate a key whose value is a list of strings (e.g. diagnostic causes),
 * falling back to English. Returns an empty list when the key is missing.
 */
export function tList(key: string): string[] {
  const find = (messages: Messages | undefined): string[] | undefined => {
    let current: unknown = messages;
    for (const part of key.split(".")) {
      if (current == null || typeof current !== "object") return undefined;
      current = (current as Record<string, unknown>)[part];
    }
    return Array.isArray(current) && current.every((item) => typeof item === "string") ? current : undefined;
  };
  return find(messageCache.get(active.locale)) ?? find(en) ?? [];
}

interface I18nContextValue {
  locale: string;
  ready: boolean;
}

const I18nContext = createContext<I18nContextValue>({ locale: DEFAULT_LOCALE, ready: true });

interface I18nProviderProps {
  locale: string;
  children: ReactNode;
}

/**
 * Provides the active locale. Shows English until a lazily loaded locale
 * arrives, then remounts its children so every string is re-translated.
 * Router and query cache live above this provider, so a remount keeps the
 * current page and data.
 */
export const I18nProvider = memo(function I18nProvider({ locale, children }: I18nProviderProps) {
  const [loaded, setLoaded] = useState<string>(DEFAULT_LOCALE);
  const ready = messageCache.has(locale) || loaded === locale;
  const effective = ready ? locale : DEFAULT_LOCALE;
  // Set during render so children rendered in this pass already use it.
  setActiveLocale(effective);

  useEffect(() => {
    if (messageCache.has(locale)) return;
    let canceled = false;
    loadMessages(locale).then(
      () => {
        if (!canceled) setLoaded(locale);
      },
      // The UI stays in English; the next change of language tries again.
      (err: unknown) => console.warn(`Couldn't load the ${locale} translations`, err),
    );
    return () => {
      canceled = true;
    };
  }, [locale]);

  useEffect(() => {
    document.documentElement.lang = effective;
  }, [effective]);

  return (
    <I18nContext value={{ locale: effective, ready }}>
      <Fragment key={effective}>{children}</Fragment>
    </I18nContext>
  );
});

interface UseT {
  /** Translate a dot-notation key, with optional `{{param}}` values. */
  t: (key: string, params?: TParams) => string;
  /** Active locale code. */
  locale: string;
  /** False while a non-English bundle is still loading. */
  ready: boolean;
}

/** Hook for translations in components. */
export function useT(): UseT {
  const { locale, ready } = use(I18nContext);
  const translate = useCallback(
    (key: string, params?: TParams) => interpolate(resolve(locale, key, params), locale, params),
    [locale],
  );
  return { t: translate, locale, ready };
}

type TagRenderer = (children: ReactNode) => ReactNode;

interface TransProps {
  k: string;
  params?: TParams;
  /** Renderers for `<name>…</name>` tags in the message, e.g. `{ b: (c) => <strong>{c}</strong> }`. */
  tags?: Record<string, TagRenderer>;
  /** Values rendered in place of `{{name}}` that are elements rather than text. */
  values?: Record<string, ReactNode>;
}

/**
 * Renders a message that contains markup. Tags in the message map to the
 * `tags` renderers; unknown tags are dropped and their text is kept.
 *
 * @example <Trans k="settings.help" tags={{ link: (c) => <a href="/docs">{c}</a> }} />
 */
export function Trans({ k, params, tags = {}, values = {} }: TransProps) {
  const { t: translate } = useT();
  const text = translate(k, params);
  const parts = text.split(/(<\/?\w+>|\{\{\w+\}\})/);
  const out: ReactNode[] = [];
  const stack: { name: string; nodes: ReactNode[] }[] = [];
  const push = (node: ReactNode) => (stack.at(-1)?.nodes ?? out).push(node);
  parts.forEach((part, i) => {
    const open = /^<(\w+)>$/.exec(part)?.[1];
    const close = /^<\/(\w+)>$/.exec(part)?.[1];
    const value = /^\{\{(\w+)\}\}$/.exec(part)?.[1];
    const top = stack.at(-1);
    if (open) {
      stack.push({ name: open, nodes: [] });
    } else if (close && top?.name === close) {
      stack.pop();
      const render = tags[close];
      push(<Fragment key={i}>{render ? render(top.nodes) : top.nodes}</Fragment>);
    } else if (value && value in values) {
      push(<Fragment key={i}>{values[value]}</Fragment>);
    } else if (part) {
      push(part);
    }
  });
  // Unclosed tags keep their text.
  for (const frame of stack) out.push(...frame.nodes);
  return <>{out}</>;
}
