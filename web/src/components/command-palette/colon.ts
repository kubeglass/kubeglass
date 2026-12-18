// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The palette's ":" commands, as in k9s: every kind by its names (":po",
 * ":deploy", ":cert"), the extensions file's aliases, and the pages that
 * aren't kinds (":helm", ":pulse", ":popeye", ":xray", ":pf").
 */
import {
  Activity,
  AppWindow,
  ArrowLeftRight,
  ArrowUpCircle,
  Bell,
  Bug,
  FileDiff,
  Gauge,
  GitBranch,
  Globe,
  Hexagon,
  Image,
  List,
  Lock,
  Network,
  Package,
  RotateCcw,
  ScrollText,
  Settings,
  Shield,
  ShieldCheck,
  TerminalSquare,
  X,
} from "lucide-react";
import type { ElementType } from "react";

import { t } from "@/i18n";
import { listHref } from "@/kinds/paths";
import type { KindDef } from "@/kinds/types";

import { rankItems } from "./rank";

/** What a ":" command does. */
export type ColonAction =
  /** Opens a page; scoped ones take a namespace (":po kube-system"). */
  | { route: string; scoped?: boolean }
  /** Turns the palette into another mode: "@" contexts, "#" namespaces, or the list of every command. */
  | { mode: "@" | "#" | "aliases" }
  /** Closes the palette, as :q closes vim. */
  | { close: true }
  /** The open object's related resources, or Applications elsewhere. */
  | { xray: true }
  /** A kind KubeGlass knows that this cluster doesn't serve (an add-on not installed): it says so. */
  | { missing: true };

export interface ColonCommand {
  /** What is typed after ":". */
  cmd: string;
  /** Commands with the same group go to the same place; the palette shows one of them. */
  group: string;
  desc: string;
  icon: ElementType;
  action: ColonAction;
}

interface Sources {
  kinds: readonly KindDef[];
  /** From the extensions file: { cert: "certificates.cert-manager.io" }. */
  aliases?: Record<string, string>;
  resolve: (name: string) => KindDef | undefined;
  /**
   * Whether the sidebar shows the page an address opens (navRouteVisible);
   * the words for pages it hides are left out (":pf" where ports can't be
   * forwarded, ":audit" for someone who isn't an admin). Without it, every page.
   */
  visible?: (route: string) => boolean;
  /** Kinds KubeGlass knows that the cluster doesn't serve: their names say so instead of finding another kind. */
  missing?: readonly KindDef[];
}

/** A built-in kind's name; a discovered one's kind and group, or its kind alone for the core group. */
const kindDesc = (k: KindDef) => (k.builtin ? k.label() : k.group ? `${k.kind} · ${k.group}` : k.kind);

/**
 * The aliases k9s writes on its first run (internal/config/templates/aliases.yaml),
 * so a k9s user's :dp and :crb go where they do there, and ep, kubectl's
 * name for Endpoints, whose successor KubeGlass lists.
 */
const K9S_ALIASES: Record<string, string> = {
  dp: "deployments", sec: "secrets", jo: "jobs", cr: "clusterroles", crb: "clusterrolebindings",
  ro: "roles", rb: "rolebindings", np: "networkpolicies", ep: "endpointslices",
};

/**
 * Every ":" command, in the order that breaks ties: the extensions file
 * first, then the commands that take a kind's name for a page (":events"
 * is the Timeline's events), then the kinds, then the other pages.
 */
export function colonCommands({ kinds, aliases, resolve, visible, missing = [] }: Sources): ColonCommand[] {
  const out: ColonCommand[] = [];
  for (const [alias, target] of Object.entries(aliases ?? {})) {
    const k = resolve(target);
    if (k) out.push({ cmd: alias, group: `kind:${k.id}`, desc: kindDesc(k), icon: k.icon, action: { route: listHref(k), scoped: k.namespaced } });
  }
  const page = (names: string[], desc: string, icon: ElementType, action: ColonAction) => {
    if ("route" in action && visible && !visible(action.route)) return;
    const group = `page:${names[0]}`;
    for (const cmd of names) out.push({ cmd, group, desc, icon, action });
  };

  page(["q", "quit"], t("palette.colon.quit"), X, { close: true });
  page(["ctx", "context", "contexts"], t("palette.colon.ctx"), Globe, { mode: "@" });
  page(["events", "ev", "event"], t("palette.colon.events"), FileDiff, { route: "/timeline?show=events", scoped: true });

  for (const k of kinds) {
    for (const cmd of [k.id, k.resource, k.kind.toLowerCase(), ...k.shortNames]) {
      out.push({ cmd, group: `kind:${k.id}`, desc: kindDesc(k), icon: k.icon, action: { route: listHref(k), scoped: k.namespaced } });
    }
  }
  for (const [cmd, target] of Object.entries(K9S_ALIASES)) {
    const k = kinds.find((kind) => kind.builtin && kind.resource === target);
    if (k) out.push({ cmd, group: `kind:${k.id}`, desc: kindDesc(k), icon: k.icon, action: { route: listHref(k), scoped: k.namespaced } });
  }

  page(["apps", "applications"], t("navigation.items.apps.label"), AppWindow, { route: "/apps" });
  page(["helm", "releases"], t("navigation.tabs.apps.helm"), Package, { route: "/apps?tab=helm" });
  page(["catalog", "charts"], t("palette.quick.catalog"), Package, { route: "/apps?tab=catalog" });
  page(["rollouts"], t("palette.quick.rollouts"), GitBranch, { route: "/apps?tab=rollouts" });
  page(["pulse", "pulses"], t("navigation.items.overview.label"), Activity, { route: "/" });
  page(["xray"], t("palette.colon.xray"), Network, { xray: true });
  page(["timeline"], t("navigation.items.timeline.label"), FileDiff, { route: "/timeline", scoped: true });
  page(["changes"], t("palette.colon.changes"), FileDiff, { route: "/timeline?show=changes", scoped: true });
  page(["audit"], t("palette.quick.audit"), ScrollText, { route: "/timeline?tab=audit" });
  page(["metrics"], t("palette.quick.metrics"), Gauge, { route: "/monitoring" });
  page(["flaky", "restarts"], t("navigation.tabs.monitoring.restarts"), RotateCcw, { route: "/monitoring?tab=restarts" });
  page(["alerts"], t("navigation.tabs.monitoring.alerts"), Bell, { route: "/monitoring?tab=alerts" });
  page(["explorer", "promql"], t("palette.quick.explorer"), TerminalSquare, { route: "/monitoring?tab=query" });
  page(["checks", "popeye"], t("navigation.tabs.security.checks"), ShieldCheck, { route: "/security?tab=checks" });
  page(["rbac", "access"], t("palette.quick.rbac"), Shield, { route: "/security?tab=access" });
  page(["certificates"], t("palette.quick.certificates"), Lock, { route: "/security?tab=certificates" });
  page(["vulnerabilities", "vulns", "cve"], t("palette.quick.vulnerabilities"), Bug, { route: "/security?tab=vulnerabilities" });
  page(["images"], t("navigation.tabs.security.images"), Image, { route: "/security?tab=images" });
  page(["policy"], t("palette.quick.policy"), Shield, { route: "/security?tab=policies" });
  page(["fleet", "clusters"], t("palette.quick.fleet"), Globe, { route: "/clusters" });
  page(["upgrade"], t("palette.quick.upgrade"), ArrowUpCircle, { route: "/clusters?tab=upgrade" });
  page(["pf", "portforward", "portforwards"], t("navigation.tabs.clusters.forwards"), ArrowLeftRight, { route: "/clusters?tab=forwards" });
  page(["kinds", "api-resources"], t("kindsIndex.title"), Hexagon, { route: "/resources" });
  page(["settings"], t("navigation.items.settings.label"), Settings, { route: "/settings" });
  page(["aliases", "alias"], t("palette.colon.aliases"), List, { mode: "aliases" });

  // Last, so a name the cluster serves wins.
  for (const k of missing) {
    for (const cmd of [k.resource, k.kind.toLowerCase(), ...k.shortNames]) {
      out.push({ cmd, group: `missing:${k.id}`, desc: t("palette.colon.notServed", { kinds: k.label(), group: k.group || "core" }), icon: k.icon, action: { missing: true } });
    }
  }

  // A name used twice goes to its first place.
  const seen = new Set<string>();
  return out.filter((c) => !seen.has(c.cmd) && seen.add(c.cmd));
}

/** What was typed after ":": the command, and a namespace or name after it. */
export function parseColon(search: string): { word: string; arg: string; hasArg: boolean } {
  const rest = search.replace(/^:/, "").trimStart();
  const [word = "", ...args] = rest.split(/\s+/);
  return { word: word.toLowerCase(), arg: args.join(" ").trim(), hasArg: /\s/.test(rest) };
}

/** What follows a kind in a ":" command, read as k9s reads it. */
export interface ColonArgs {
  /** The bare words: a namespace, matched against the cluster's. */
  namespace: string;
  /** For the list's filter (?q=): text, a label selector (app=web, -l …) or -f's loose match. */
  filter: string;
  /** The words that make the filter, as typed. */
  filterTyped: string;
  /** @name: a cluster context. */
  context?: string;
}

/**
 * Splits what follows a kind as k9s does (its README has ":pod /fred",
 * ":pod app=fred,env=dev" and ":pod @ctx1"): /text filters by text (or by
 * a regular expression, /^api-/), a word with = or -l and the words after
 * it select by label, -f and the word after it match loosely, @name is a
 * cluster, and the other words are the namespace. -l's selector ends at a
 * /text, an @name or a -f. The list's filter reads -f and -l to the end of
 * its input, so they go last in filter, -l after -f.
 */
export function colonArgs(arg: string): ColonArgs {
  const words: string[] = [];
  const plain: string[] = [];
  const typed: string[] = [];
  let loose = "";
  let selector = "";
  let context: string | undefined;
  const parts = arg.split(/\s+/).filter(Boolean);
  const isContext = (part: string) => part.startsWith("@") && part.length > 1;
  const isText = (part: string) => part.startsWith("/") && part.length > 1;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part === "-l") {
      // A selector may have spaces, as kubectl's -l takes "env in (a, b)".
      let end = i + 1;
      while (end < parts.length && !isText(parts[end]!) && !isContext(parts[end]!) && parts[end] !== "-f") end++;
      selector = parts.slice(i, end).join(" ");
      typed.push(selector);
      i = end - 1;
    } else if (part === "-f") {
      loose = parts.slice(i, i + 2).join(" ");
      typed.push(loose);
      i++;
    } else if (isContext(part)) {
      context = part.slice(1);
    } else if (isText(part)) {
      // k9s's /fred is the list's fred; /^api-/ stays a regular expression.
      plain.push(/^\/.+\/$/.test(part) ? part : part.slice(1));
      typed.push(part);
    } else if (part.includes("=")) {
      plain.push(part);
      typed.push(part);
    } else {
      words.push(part);
    }
  }
  return { namespace: words.join(" "), filter: [...plain, loose, selector].filter(Boolean).join(" "), filterTyped: typed.join(" "), context };
}

/**
 * Whether name has query's letters in order from its first, with at most
 * one gap: "dpl" for "deploy", not "bogus" for "mutatingwebhookconfigurations".
 */
function nearLetters(query: string, name: string): boolean {
  const q = query.toLowerCase();
  const s = name.toLowerCase();
  if (!q || s[0] !== q[0]) return false;
  let qi = 1;
  let last = 0;
  let gaps = 0;
  for (let ti = 1; ti < s.length && qi < q.length; ti++) {
    if (s[ti] !== q[qi]) continue;
    if (ti !== last + 1) gaps++;
    last = ti;
    qi++;
  }
  return qi === q.length && gaps <= 1;
}

/**
 * The commands that match query, best first, one per place: ":dep" shows
 * ":deploy", not also ":deployment" and ":deployments". A name matches
 * from its start, as k9s takes a command by its name and suggests the
 * names that start with what was typed: query starts it, or has its
 * letters in order from the first with one gap; ":oy" isn't ":deploy".
 * Enter runs the first row, and an unknown command finds nothing, as k9s
 * says "command not found".
 */
export function matchColon(commands: readonly ColonCommand[], query: string): ColonCommand[] {
  // A kind the cluster doesn't serve shows for its whole name only, first,
  // so ":vpa" says there are none instead of opening ValidatingAdmissionPolicies.
  const q = query.toLowerCase();
  const exactMissing = commands.filter((c) => "missing" in c.action && c.cmd === q);
  if (exactMissing.length > 0) return exactMissing.slice(0, 1);
  const ranked = rankItems(commands.filter((c) => !("missing" in c.action)), query, (c) => [c.cmd], { subsequence: true })
    .filter((c) => c.cmd.startsWith(q) || nearLetters(q, c.cmd));
  const shown = new Set<string>();
  return ranked.filter((c) => !shown.has(c.group) && shown.add(c.group));
}

/** One entry per place for ":aliases": its names, the first one shown. */
export interface AliasGroup {
  names: string[];
  first: ColonCommand;
}

/** Every place with all its names, by name; filter keeps the places whose names or description match. */
export function aliasGroups(commands: readonly ColonCommand[], filter = ""): AliasGroup[] {
  const byGroup = new Map<string, AliasGroup>();
  for (const c of commands) {
    const g = byGroup.get(c.group);
    if (g) g.names.push(c.cmd);
    else byGroup.set(c.group, { names: [c.cmd], first: c });
  }
  const groups = [...byGroup.values()].sort((a, b) => a.names[0]!.localeCompare(b.names[0]!));
  return filter ? rankItems(groups, filter, (g) => [...g.names, g.first.desc]) : groups;
}
