// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Where everything lives. The sidebar, the hub pages' tabs and the command
 * palette all read this, so a page appears in one place with one name.
 */
import {
  AppWindow,
  ArrowLeftRight,
  ArrowUpCircle,
  BellRing,
  Boxes,
  Code,
  FileKey,
  FolderKanban,
  Gauge,
  GitBranch,
  GitCompare,
  History,
  Image,
  Layers,
  LayoutDashboard,
  Map as MapIcon,
  Package,
  Plug,
  Repeat,
  Rocket,
  Scale,
  ScrollText,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Split,
  UserCog,
} from "lucide-react";
import type { ElementType } from "react";

import type { MetricsSource } from "@/hooks/observability/useUsageHistory";
import { t } from "@/i18n";
import { parseResourcePath } from "@/kinds/paths";
import { currentRegistry } from "@/kinds/registry";
import type { CapabilityProfile } from "@/types/capability-profile";
import type { ClusterInfo } from "@/types/cluster";

/** What decides whether a page or tab is shown. Either may still be loading. */
export interface NavContext {
  profile?: CapabilityProfile;
  cluster?: Partial<ClusterInfo>;
  /** Where the cluster's usage comes from, and the Prometheus the user may query. */
  metrics?: Pick<MetricsSource, "prometheus">;
}

type Visible = (ctx: NavContext) => boolean;

export interface NavTab {
  id: string;
  label: string;
  icon: ElementType;
  /** Extra words the command palette matches. */
  keywords?: string[];
  visible?: Visible;
  /** Why it isn't shown, once ctx says so, for a link that asked for it; undefined while ctx doesn't know. */
  hiddenWhy?: (ctx: NavContext) => string | undefined;
}

export interface NavItem {
  id: string;
  label: string;
  description: string;
  path: string;
  icon: ElementType;
  keywords?: string[];
  /** Tabs of a hub page, in order; the first is the default. */
  tabs?: NavTab[];
  visible?: Visible;
}

interface NavSection {
  id: string;
  /** No label for the first section. */
  label?: string;
  /** Drawn from the kind registry instead of items. */
  kinds?: boolean;
  items: NavItem[];
}

function item(id: string, path: string, icon: ElementType, extra?: Pick<NavItem, "keywords" | "tabs" | "visible">): NavItem {
  return {
    id,
    path,
    icon,
    get label() { return t(`navigation.items.${id}.label`); },
    get description() { return t(`navigation.items.${id}.description`); },
    ...extra,
  };
}

function tab(hub: string, id: string, icon: ElementType, extra?: Pick<NavTab, "keywords" | "visible" | "hiddenWhy">): NavTab {
  return {
    id,
    icon,
    get label() { return t(`navigation.tabs.${hub}.${id}`); },
    ...extra,
  };
}

// A profile that is still loading counts as allowed, so nothing flickers away.
const can = (check: (p: CapabilityProfile) => boolean): Visible => ({ profile }) => !profile || profile.loading || check(profile);
const clusterWide = can((p) => p.scope === "cluster-admin" || p.scope === "cluster-read");
const has = (flag: keyof ClusterInfo): Visible => ({ cluster }) => !!cluster?.[flag];
/** Port forwarding works only when KubeGlass runs on your machine, outside read-only mode. */
export const canPortForward: Visible = can((p) => p.portForward !== false);

type HiddenWhy = NonNullable<NavTab["hiddenWhy"]>;
/** Why a tab that needs one of flags isn't there, once the cluster's info is in: while it loads, has() is false for all of them. */
const lacks = (key: string, ...flags: (keyof ClusterInfo)[]): HiddenWhy => ({ cluster }) => (cluster && !flags.some((f) => cluster[f]) ? t(key) : undefined);
/** Why a tab the user's profile rules out isn't there, once the profile is in. */
const refused = (check: (p: CapabilityProfile) => boolean, key: string): HiddenWhy => ({ profile }) => (profile && !profile.loading && !check(profile) ? t(key) : undefined);
const isAdmin = (p: CapabilityProfile) => !!p.isAdmin;

const NAV_SECTIONS: NavSection[] = [
  {
    id: "home",
    items: [
      item("overview", "/", LayoutDashboard, { keywords: ["dashboard", "home", "health", "problems", "needs attention"] }),
      item("apps", "/apps", AppWindow, {
        tabs: [
          tab("apps", "applications", Boxes, { keywords: ["apps", "releases", "argo cd applications", "part-of"] }),
          tab("apps", "map", MapIcon, { keywords: ["topology", "graph", "resource map", "dependencies", "relationships", "what is broken", "xray"] }),
          tab("apps", "helm", Package, { keywords: ["helm releases", "charts", "upgrade", "rollback"] }),
          tab("apps", "catalog", Layers, { keywords: ["helm repositories", "install chart"] }),
          // Only where Argo CD or Flux runs: elsewhere the tab would be an empty page.
          tab("apps", "gitops", GitBranch, { keywords: ["argo cd", "flux"], visible: (ctx) => has("hasArgoCD")(ctx) || has("hasFluxCD")(ctx), hiddenWhy: lacks("navigation.hidden.gitops", "hasArgoCD", "hasFluxCD") }),
          tab("apps", "rollouts", Rocket, { keywords: ["argo rollouts", "canary", "blue green"], visible: has("hasArgoRollouts"), hiddenWhy: lacks("navigation.hidden.rollouts", "hasArgoRollouts") }),
        ],
      }),
      item("projects", "/projects", FolderKanban, { keywords: ["project", "team", "namespaces", "group namespaces", "headlamp projects"] }),
    ],
  },
  {
    // Above the kinds: under the whole kinds tree, these pages would be out
    // of sight in a window 900 px tall.
    id: "operate",
    items: [
      item("timeline", "/timeline", History, {
        keywords: ["changes", "history", "what changed", "who changed", "events", "what happened"],
        tabs: [
          tab("timeline", "timeline", History, { keywords: ["changes", "events", "warnings", "diff"] }),
          tab("timeline", "audit", ScrollText, { keywords: ["audit log", "who did"], visible: can(isAdmin), hiddenWhy: refused(isAdmin, "navigation.hidden.adminsOnly") }),
        ],
      }),
      item("monitoring", "/monitoring", Gauge, {
        keywords: ["metrics", "usage", "top", "cpu", "memory"],
        tabs: [
          tab("monitoring", "restarts", Repeat, { keywords: ["flaky", "restarting", "probe failures", "oomkilled"] }),
          tab("monitoring", "alerts", BellRing, { keywords: ["alertmanager", "silences", "firing"] }),
          // Shown to everyone: the page says which namespaces it can't read.
          tab("monitoring", "rightsizing", Scale, { keywords: ["requests", "limits"] }),
          // Only when KubeGlass has a Prometheus for the cluster that the user may query.
          tab("monitoring", "query", Code, {
            keywords: ["promql", "prometheus"],
            visible: ({ metrics }) => !!metrics?.prometheus,
            hiddenWhy: ({ metrics }) => (metrics && !metrics.prometheus ? t("navigation.hidden.monitoringQuery") : undefined),
          }),
        ],
      }),
      item("security", "/security", Shield, {
        tabs: [
          tab("security", "checks", ShieldCheck, { keywords: ["health scan", "best practices", "popeye", "lint", "findings"] }),
          // For everyone: a user who may not read roles and bindings sees what they may do themselves.
          tab("security", "access", UserCog, { keywords: ["rbac", "who can", "access matrix", "permissions"] }),
          tab("security", "certificates", FileKey, { keywords: ["tls", "cert-manager", "expiry"] }),
          tab("security", "vulnerabilities", ShieldAlert, { keywords: ["cve", "trivy"] }),
          tab("security", "images", Image, { keywords: ["container images", "registries", "latest"] }),
          tab("security", "policies", ShieldX, { keywords: ["opa", "gatekeeper", "kyverno"], visible: (ctx) => has("hasOPA")(ctx) || has("hasKyverno")(ctx), hiddenWhy: lacks("navigation.hidden.policies", "hasOPA", "hasKyverno") }),
        ],
      }),
      item("clusters", "/clusters", Layers, {
        keywords: ["fleet", "contexts", "kubeconfig", "multi-cluster"],
        tabs: [
          tab("clusters", "fleet", Layers),
          tab("clusters", "compare", GitCompare, { keywords: ["cross-cluster", "diff"] }),
          tab("clusters", "drift", Split, { keywords: ["configuration drift"], visible: can(isAdmin), hiddenWhy: refused(isAdmin, "navigation.hidden.adminsOnly") }),
          tab("clusters", "upgrade", ArrowUpCircle, { keywords: ["deprecated apis"], visible: clusterWide, hiddenWhy: refused((p) => p.scope === "cluster-admin" || p.scope === "cluster-read", "navigation.hidden.upgrade") }),
          tab("clusters", "forwards", ArrowLeftRight, { keywords: ["port forward", "port-forward", "pf", "tunnel", "localhost"], visible: canPortForward, hiddenWhy: refused((p) => p.portForward !== false, "navigation.hidden.forwards") }),
          tab("clusters", "add", Plug, { keywords: ["connect", "kubeconfig", "eks", "gke", "aks"] }),
        ],
      }),
    ],
  },
  {
    // The sidebar draws this section from the kind registry (KindTree).
    id: "resources",
    get label() { return t("navigation.sections.resources"); },
    kinds: true,
    items: [],
  },
];

/** The settings page, pinned to the bottom of the sidebar. */
export const SETTINGS_ITEM: NavItem = item("settings", "/settings", Settings, { keywords: ["preferences", "theme", "language"] });

const allItems = (): NavItem[] => [...NAV_SECTIONS.flatMap((s) => s.items), SETTINGS_ITEM];

/** Sections with the items and tabs visible for ctx. */
export function visibleSections(ctx: NavContext): NavSection[] {
  return NAV_SECTIONS
    .map((section) => ({
      ...section,
      items: section.items
        .filter((it) => !it.visible || it.visible(ctx))
        .map((it) => (it.tabs ? { ...it, tabs: it.tabs.filter((tb) => !tb.visible || tb.visible(ctx)) } : it)),
    }))
    .filter((section) => section.kinds || section.items.length > 0);
}

/** The tabs of hub page id that are visible for ctx. */
export function hubTabs(id: string, ctx: NavContext): NavTab[] {
  return (navItem(id)?.tabs ?? []).filter((tb) => !tb.visible || tb.visible(ctx));
}

export function navItem(id: string): NavItem | undefined {
  return allItems().find((it) => it.id === id);
}

/** A place the command palette can go: a page, or a tab of a hub page. */
interface NavDestination {
  id: string;
  label: string;
  description: string;
  path: string;
  icon: ElementType;
  keywords: string[];
  /** The hub's label, for a tab. */
  parent?: string;
}

/** Every page and hub tab visible for ctx, for search. */
export function navDestinations(ctx: NavContext): NavDestination[] {
  const out: NavDestination[] = [];
  const push = (it: NavItem) => out.push({ id: it.id, label: it.label, description: it.description, path: it.path, icon: it.icon, keywords: it.keywords ?? [] });
  for (const section of visibleSections(ctx)) {
    for (const it of section.items) {
      push(it);
      for (const tb of it.tabs ?? []) {
        out.push({
          id: `${it.id}.${tb.id}`,
          label: tb.label,
          description: it.label,
          path: `${it.path}?tab=${tb.id}`,
          icon: tb.icon,
          keywords: tb.keywords ?? [],
          parent: it.label,
        });
      }
    }
  }
  push(SETTINGS_ITEM);
  return out;
}

/** The page or hub tab an address opens: "/timeline?tab=audit&ns=x" is "/timeline?tab=audit". */
function navPath(route: string): string {
  const [path = "", query = ""] = route.split("?", 2);
  const tab = new URLSearchParams(query).get("tab");
  return tab ? `${path}?tab=${tab}` : path;
}

/**
 * Whether an address goes to a page or tab the sidebar shows for ctx.
 * Addresses that aren't the sidebar's places (a kind's list) always are.
 */
export function navRouteVisible(ctx: NavContext): (route: string) => boolean {
  const known = new Set<string>();
  for (const it of allItems()) {
    known.add(it.path);
    for (const tb of it.tabs ?? []) known.add(`${it.path}?tab=${tb.id}`);
  }
  const shown = new Set(navDestinations(ctx).map((d) => d.path));
  return (route) => {
    const path = navPath(route);
    return !known.has(path) || shown.has(path);
  };
}

/**
 * The name of the page at an address, for the window title and screen
 * readers: "Rightsizing · Metrics", or "web-1 · Pod" on a detail page.
 */
export function pageTitle(pathname: string, search = ""): string {
  if (pathname.startsWith("/resources/")) {
    const addr = parseResourcePath(pathname.slice("/resources/".length));
    if (addr) {
      const kind = currentRegistry().resolve(addr.kindName);
      if (addr.name) return `${addr.name} · ${kind?.kind ?? addr.kindName}`;
      return kind ? kind.label() : addr.kindName;
    }
  }
  if (pathname === "/resources") return t("kindsIndex.title");
  const segs = pathname.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (segs[0] === "projects" && segs.length === 2) return t("projects.pageTitle", { name: segs[1] });
  // Its ?tab= is the application page's own (overview, map), not the hub's.
  if (segs[0] === "apps" && segs.length === 3) return t("appPage.pageTitle", { name: segs[2] });
  if (pathname === "/compare") return t("compare.compareResources");
  const item = navItemForPath(pathname);
  if (!item) return segs[segs.length - 1] ?? "";
  const tabId = new URLSearchParams(search).get("tab");
  const tab = tabId ? item.tabs?.find((tb) => tb.id === tabId) : undefined;
  return tab ? `${tab.label} · ${item.label}` : item.label;
}

/**
 * The Timeline's changes in these namespaces, a project's or an
 * application's. They go in its own ?namespaces=: ?ns= is the namespace
 * every page uses, and "shop,blog" would become that.
 */
export function timelineOf(namespaces: readonly string[]): string {
  const unique = [...new Set(namespaces)];
  return `/timeline?show=changes${unique.length > 0 ? `&namespaces=${encodeURIComponent(unique.join(","))}` : ""}`;
}

/** The handle the router's catch-all route carries: no page is at its address. */
export interface RouteHandle {
  notFound?: boolean;
}

/**
 * Whether the router's matches end on the catch-all route, whose page then
 * names itself by its heading rather than by the address's last segment.
 * pageTitle can't tell a typo from a page.
 */
export function matchedNotFound(matches: readonly { handle?: unknown }[]): boolean {
  return matches.some((m) => (m.handle as RouteHandle | undefined)?.notFound === true);
}

/** The nav item whose page is showing at pathname, if any. */
export function navItemForPath(pathname: string): NavItem | undefined {
  const all = allItems();
  if (pathname === "/") return all.find((it) => it.path === "/");
  return all
    .filter((it) => it.path !== "/" && (pathname === it.path || pathname.startsWith(`${it.path}/`)))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

