// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The extensions file (internal/extensions) in the browser: which actions,
 * columns, links, panels and hotkeys apply where (kinds and when:),
 * filling in their placeholders, and reading fields from an object.
 */
import { BarChart3, Bell, BookOpen, Box, Bug, Cloud, Database, Gauge, GitBranch, Globe, LayoutDashboard, Link2, Rocket, ScrollText, Shield, SquareTerminal } from "lucide-react";
import type { ElementType } from "react";

import type { KindDef } from "@/kinds/types";
import { parseSelectorString, requirementsMatch, type SelectorRequirement } from "@/lib/selector";

/** Where an entry applies (When in internal/extensions). */
export interface ExtensionWhen {
  contexts?: string[];
  namespaces?: string[];
  kinds?: string[];
  /** A label selector, as kubectl's -l. */
  labels?: string;
}

export interface ExtensionAction {
  name: string;
  kinds: string[];
  url?: string;
  command?: string;
  /** Normalized, as Shift-L (lib/extension-keys). */
  key?: string;
  when?: ExtensionWhen;
}

export interface ExtensionColumn {
  kind: string;
  name: string;
  path: string;
  when?: ExtensionWhen;
}

export interface ExtensionHotkey {
  /** A command of the palette's ":", as ":dp" or ":po kube-system". */
  command: string;
  description?: string;
  when?: ExtensionWhen;
}

export interface ExtensionLink {
  label: string;
  url: string;
  icon?: string;
  when?: ExtensionWhen;
}

export interface ExtensionField {
  name: string;
  path: string;
}

export interface ExtensionPanel {
  name: string;
  kinds: string[];
  iframe?: string;
  height?: number;
  fields?: ExtensionField[];
  when?: ExtensionWhen;
}

/** A mistake in the file, on its line when known. */
export interface ExtensionProblem {
  text: string;
  line?: number;
}

/** What the file adds (extensions.File). */
export interface ExtensionsFile {
  actions?: ExtensionAction[];
  columns?: ExtensionColumn[];
  aliases?: Record<string, string>;
  /** By normalized key. */
  hotkeys?: Record<string, ExtensionHotkey>;
  links?: ExtensionLink[];
  panels?: ExtensionPanel[];
  allowedOrigins?: string[];
}

/** GET /api/v1/extensions (extensions.Loaded). */
export interface Extensions extends ExtensionsFile {
  path: string;
  found: boolean;
  problems?: ExtensionProblem[];
}

/** The iframe height a panel has without one in the file (extensions.DefaultPanelHeight). */
export const DEFAULT_PANEL_HEIGHT = 300;

/** The icons a link can have (extensions.LinkIcons), drawn as these. */
export const LINK_ICONS: Record<string, ElementType> = {
  link: Link2,
  dashboard: LayoutDashboard,
  chart: BarChart3,
  logs: ScrollText,
  git: GitBranch,
  book: BookOpen,
  bug: Bug,
  bell: Bell,
  cloud: Cloud,
  database: Database,
  shield: Shield,
  terminal: SquareTerminal,
  globe: Globe,
  rocket: Rocket,
  gauge: Gauge,
  box: Box,
};

type KindNames = Pick<KindDef, "kind" | "id" | "group" | "resource"> & { shortNames?: readonly string[] };

/** Whether a kind in the file (Deployment, deployments, deploy, certificates.cert-manager.io, *) means kind. */
export function kindMatches(spec: string, kind: KindNames): boolean {
  const s = spec.trim().toLowerCase();
  if (s === "*") return true;
  const names = [kind.kind, kind.id, kind.resource, ...(kind.shortNames ?? []), kind.group ? `${kind.kind}.${kind.group}` : "", kind.group ? `${kind.resource}.${kind.group}` : ""];
  return names.some((n) => n && n.toLowerCase() === s);
}

/** Where an entry would show: the cluster, a namespace, a kind and an object's labels. */
export interface Scene {
  context: string;
  /** The object's namespace, or the one picked; "" for all of them and for cluster-scoped objects. */
  namespace?: string;
  kind?: KindNames;
  /** The object's labels; undefined where there is no one object. */
  labels?: Record<string, string>;
}

/** A glob as the file writes them: * is any text, ? one character. */
export function globMatches(glob: string, text: string): boolean {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`).test(text);
}

/** when.labels selectors as parsed; the same few are checked on every row. */
const parsedSelectors = new Map<string, readonly SelectorRequirement[] | null>();

/** Whether labels satisfy a selector in kubectl's syntax; one that doesn't parse matches nothing. */
function labelsMatch(selector: string, labels: Record<string, string>): boolean {
  let reqs = parsedSelectors.get(selector);
  if (reqs === undefined) {
    const parsed = parseSelectorString(selector);
    reqs = "error" in parsed ? null : parsed.requirements;
    if (parsedSelectors.size >= 200) parsedSelectors.clear();
    parsedSelectors.set(selector, reqs);
  }
  return !!reqs && requirementsMatch(reqs, labels);
}

/** Whether an entry's when: lets it show in scene. Every list given must have an item that matches. */
export function whenMatches(when: ExtensionWhen | undefined, scene: Scene): boolean {
  if (!when) return true;
  if (when.contexts?.length && !when.contexts.some((g) => globMatches(g, scene.context))) return false;
  if (when.namespaces?.length && !(scene.namespace && when.namespaces.some((g) => globMatches(g, scene.namespace!)))) return false;
  if (when.kinds?.length && !(scene.kind && when.kinds.some((k) => kindMatches(k, scene.kind!)))) return false;
  if (when.labels && !(scene.labels && labelsMatch(when.labels, scene.labels))) return false;
  return true;
}

/** when: without what only an object decides (namespaces, labels), for a whole list. */
function listWhen(when: ExtensionWhen | undefined): ExtensionWhen | undefined {
  return when && (when.labels || when.namespaces?.length) ? { ...when, labels: undefined, namespaces: undefined } : when;
}

/** The actions on an object of kind, where scene is the object's. */
export function actionsFor(ext: Extensions | undefined, kind: KindDef, scene: Scene): ExtensionAction[] {
  return (ext?.actions ?? []).filter((a) => a.kinds.some((k) => kindMatches(k, kind)) && whenMatches(a.when, { ...scene, kind }));
}

/** The actions some object of kind may have on this cluster, before its namespace and labels are known. */
export function actionsForKind(ext: Extensions | undefined, kind: KindDef, context: string): ExtensionAction[] {
  return (ext?.actions ?? []).filter((a) => a.kinds.some((k) => kindMatches(k, kind)) && whenMatches(listWhen(a.when), { context, kind }));
}

/**
 * Whether a can act for an object of a cluster other than the one open,
 * with {context} filled with that cluster: a link, or a command that names
 * {context}. Any other command would act on the open cluster, where
 * kubectl in a local shell starts.
 */
export function worksOnOtherCluster(a: Pick<ExtensionAction, "url" | "command">): boolean {
  return !!a.url || !!a.command?.includes("{context}");
}

/**
 * The columns for kind's list on this cluster. A column's namespaces and
 * labels decide which rows have a value: whenMatches with the row's scene.
 */
export function columnsFor(ext: Extensions | undefined, kind: KindDef, context: string): ExtensionColumn[] {
  return (ext?.columns ?? []).filter((c) => kindMatches(c.kind, kind) && whenMatches(listWhen(c.when), { context, kind }));
}

/** The panels on the page of an object of kind. */
export function panelsFor(ext: Extensions | undefined, kind: KindDef, scene: Scene): ExtensionPanel[] {
  return (ext?.panels ?? []).filter((p) => p.kinds.some((k) => kindMatches(k, kind)) && whenMatches(p.when, { ...scene, kind }));
}

/** The sidebar's links for the page. */
export function linksFor(ext: Extensions | undefined, scene: Scene): ExtensionLink[] {
  return (ext?.links ?? []).filter((l) => whenMatches(l.when, scene));
}

/** What placeholders are filled from: an object, and where it is. */
export interface ActionObject {
  kind: string;
  name: string;
  namespace?: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  /** The kind's plural resource name, API group and version. */
  resource?: string;
  group?: string;
  version?: string;
  /** The object's containers; {container} is the first unless one is picked. */
  containers?: string[];
  container?: string;
}

/** The value of a placeholder ({name}, {labels.app}); undefined when it isn't one or has none. */
function placeholderValue(obj: ActionObject, context: string, field: string, key?: string): string | undefined {
  if (key !== undefined) {
    if (field === "labels") return obj.labels?.[key];
    if (field === "annotations") return obj.annotations?.[key];
    return undefined;
  }
  switch (field) {
    case "name": return obj.name;
    case "namespace": return obj.namespace;
    case "kind": return obj.kind;
    case "uid": return obj.uid;
    case "context": return context;
    case "resource": return obj.resource;
    case "group": return obj.group;
    case "version": return obj.version;
    case "container": return obj.container ?? obj.containers?.[0];
  }
  return undefined;
}

const PLACEHOLDER = /\{([a-zA-Z]+)(?:\.([^}]+))?\}/g;
const PLACEHOLDER_AT = new RegExp(PLACEHOLDER.source, "y");

/** Whether a template has {container}, so a pod's container is picked before it runs. */
export function usesContainer(template: string | undefined): boolean {
  return !!template && template.includes("{container}");
}

/**
 * The template with its placeholders filled in, each value passed through
 * encode. Placeholders it doesn't know, or without a value, stay as they are.
 */
function fillTemplate(template: string, obj: ActionObject, context: string, encode: (v: string) => string): string {
  return template.replace(PLACEHOLDER, (whole, field: string, key?: string) => {
    const value = placeholderValue(obj, context, field, key);
    return value === undefined ? whole : encode(value);
  });
}

const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

/** A value as one word for a POSIX shell. */
export function shellWord(v: string): string {
  return PLAIN_WORD.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`;
}

/** A filled-in command, and the placeholders whose values needed quoting. */
export interface FilledCommand {
  command: string;
  quoted: string[];
  /**
   * Placeholders whose values can't go into a shell safely, so the command
   * mustn't be run or copied: control is a value with a control character
   * (a terminal acts on Ctrl-U, Ctrl-C or Enter as they are typed, quoted
   * or not), nested one inside $(…), ${…} or backticks within "…", where
   * the quoting below doesn't hold, option one that starts with - where it
   * starts a word, quoted or not, so the program would read it as an option
   * (--server=…, --all), unless a word -- came before it in that command.
   */
  refused: { control: string[]; nested: string[]; option: string[] };
}

// eslint-disable-next-line no-control-regex -- the control characters are what it looks for
const CONTROL = /[\x00-\x1f\x7f]/g;

/** A value with its control characters as the symbols for them (␛ for Escape, ␕ for Ctrl-U), so a dialog shows them. */
export function showControl(v: string): string {
  return v.replace(CONTROL, (c) => String.fromCharCode(c === "\x7f" ? 0x2421 : 0x2400 + c.charCodeAt(0)));
}

/**
 * Fills a command's placeholders so a POSIX shell reads each value as
 * text: a bare one becomes a quoted word when it needs to, and inside '…'
 * or "…" the value is quoted for where it is. A script inside the command
 * (sh -c '…') reads the value again; quoted lists the values for which
 * that matters. refused lists those no quoting makes safe; their control
 * characters show as symbols in command.
 */
export function fillCommand(template: string, obj: ActionObject, context: string): FilledCommand {
  const quoted: string[] = [];
  const refused: FilledCommand["refused"] = { control: [], nested: [], option: [] };
  let out = "";
  let quote: "" | "'" | '"' = "";
  // After $(, ${ or a backtick inside "…" the shell parses a command (or a
  // word) of its own there, with quotes of its own, which this doesn't
  // follow: from then on a value that needs quoting is refused.
  let lost = false;
  // The shell word so far, without its quote marks, and whether a word --
  // ended the options of the command it is in.
  let word = "";
  let optionsEnded = false;
  for (let i = 0; i < template.length; i++) {
    const c = template[i]!;
    if (c === "{") {
      PLACEHOLDER_AT.lastIndex = i;
      const found = PLACEHOLDER_AT.exec(template);
      const value = found ? placeholderValue(obj, context, found[1]!, found[2]) : undefined;
      if (found && value !== undefined) {
        if (word === "" && !optionsEnded && value.startsWith("-")) refused.option.push(found[0]);
        word += value;
        if (PLAIN_WORD.test(value)) {
          out += value;
        } else {
          quoted.push(found[0]);
          if (showControl(value) !== value) refused.control.push(found[0]);
          else if (lost) refused.nested.push(found[0]);
          const safe = showControl(value).replace(/'/g, `'\\''`);
          out += quote === "'" ? safe : quote === '"' ? `"'${safe}'"` : `'${safe}'`;
        }
        i += found[0].length - 1;
        continue;
      }
    }
    out += c;
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (c === "\\" && i + 1 < template.length) {
      word += template[i + 1];
      out += template[++i];
    } else if (quote === '"') {
      if (c === '"') quote = "";
      else {
        word += c;
        if (c === "`" || (c === "$" && (template[i + 1] === "(" || template[i + 1] === "{"))) lost = true;
      }
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (/[\s;|&()<>]/.test(c)) {
      // A word ends; ;, | and & end the command, and its --.
      if (word === "--") optionsEnded = true;
      if (/[;|&()]/.test(c)) optionsEnded = false;
      word = "";
    } else {
      word += c;
    }
  }
  return { command: out, quoted, refused };
}

/** Whether a filled-in command may be run or copied: no value in it is refused. */
export function commandIsSafe(filled: FilledCommand): boolean {
  return filled.refused.control.length === 0 && filled.refused.nested.length === 0 && filled.refused.option.length === 0;
}

/** The address an action opens, or undefined when it isn't http(s) after filling in. */
export function actionUrl(a: Partial<ExtensionAction>, obj: ActionObject, context: string): string | undefined {
  if (!a.url) return undefined;
  const url = fillTemplate(a.url, obj, context, encodeURIComponent);
  return /^https?:\/\//.test(url) ? url : undefined;
}

/** A link's address with {context} and {namespace} filled in, or undefined when it isn't http(s). */
export function linkUrl(l: ExtensionLink, context: string, namespace: string): string | undefined {
  const url = l.url.replace(/\{(context|namespace)\}/g, (_, f: string) => encodeURIComponent(f === "context" ? context : namespace));
  return /^https?:\/\//.test(url) ? url : undefined;
}

/** A panel's iframe address, or why it can't be shown. */
export type PanelSource = { url: string; origin: string } | { refused: "origin" | "self" | "address"; origin?: string };

/**
 * A panel's iframe address for obj. Its origin must be one the file allows
 * (the server's Content-Security-Policy frames those) and not KubeGlass's
 * own, whose pages could reach into this one.
 */
export function panelSource(p: ExtensionPanel, obj: ActionObject, context: string, allowed: readonly string[], self: string): PanelSource {
  const filled = actionUrl({ url: p.iframe }, obj, context);
  if (!filled) return { refused: "address" };
  let origin: string;
  try {
    origin = new URL(filled).origin;
  } catch {
    return { refused: "address" };
  }
  if (origin === self) return { refused: "self", origin };
  if (!allowed.includes(origin)) return { refused: "origin", origin };
  return { url: filled, origin };
}

type Step = { key: string } | { index: number } | { where: [string, string] };

/** .spec.containers[0].image, .status.conditions[type=Ready].status, .metadata.labels["app.kubernetes.io/name"]. */
function parsePath(path: string): Step[] | undefined {
  const steps: Step[] = [];
  const re = /\.([A-Za-z0-9_-]+)|\[(\d+)\]|\[([A-Za-z0-9_.-]+)=([^\]]*)\]|\["([^"]+)"\]/gy;
  let m: RegExpExecArray | null;
  let at = 0;
  while (at < path.length) {
    re.lastIndex = at;
    m = re.exec(path);
    if (!m) return undefined;
    if (m[1] !== undefined) steps.push({ key: m[1] });
    else if (m[2] !== undefined) steps.push({ index: Number(m[2]) });
    else if (m[3] !== undefined) steps.push({ where: [m[3], m[4] ?? ""] });
    else if (m[5] !== undefined) steps.push({ key: m[5] });
    at = re.lastIndex;
  }
  return steps;
}

/** The value at path in obj, or undefined. */
export function fieldAt(obj: unknown, path: string): unknown {
  const steps = parsePath(path);
  if (!steps) return undefined;
  let cur: unknown = obj;
  for (const s of steps) {
    if (cur === null || cur === undefined) return undefined;
    if ("key" in s) cur = (cur as Record<string, unknown>)[s.key];
    else if ("index" in s) cur = Array.isArray(cur) ? cur[s.index] : undefined;
    else cur = Array.isArray(cur) ? cur.find((item) => String((item as Record<string, unknown>)?.[s.where[0]]) === s.where[1]) : undefined;
  }
  return cur;
}

/** A field's value as a list cell shows it. */
export function fieldText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(fieldText).join(", ");
  return JSON.stringify(v);
}
