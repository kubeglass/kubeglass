// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useQueryClient } from "@tanstack/react-query";
import { Command } from "cmdk";
import {
  Activity,
  ArrowLeftRight,
  Box,
  Boxes,
  ChevronRight,
  Clock,
  Copy,
  FileCode,
  FileText,
  GitCompare,
  GitMerge,
  Globe,
  Hash,
  Keyboard,
  Layers,
  Loader2,
  Lock,
  Maximize,
  Network,
  PanelLeftClose,
  Pencil,
  Plus,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  SunMoon,
  TerminalSquare,
  Trash2,
  UserCheck,
  Wrench,
} from "lucide-react";
import { type ComponentProps, memo, type ReactNode, useCallback, useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { sourceText } from "@/components/applications/AppSource";
import { ClusterTag } from "@/components/cluster/ClusterTag";
import { shortWhy } from "@/components/fleet/fleetRows";
import { kubeToast } from "@/components/notifications/Toast";
import { closeAllDockTabs } from "@/components/terminal/dockTabs";
import { Kbd } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { useContexts, useNamespaces, useSearch } from "@/hooks/kube-query";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { stopPortForward, usePortForwards } from "@/hooks/operations/usePortForwards";
import { useFittingPlaceholder } from "@/hooks/ui/useFittingPlaceholder";
import { useNavContext } from "@/hooks/ui/useNavContext";
import { useExtensions } from "@/hooks/useExtensions";
import { useFocusTrap } from "@/hooks/useFocusTrap";
import { useOnChange } from "@/hooks/useOnChange";
import { sentenceGap, t } from "@/i18n";
import { BUILTIN_KINDS } from "@/kinds/builtin";
import { listHref, objectHref, parseResourcePath } from "@/kinds/paths";
import { problemLabel, stateLabel, TONE_DOT } from "@/kinds/status";
import type { Tone } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { OPEN_CLUSTER_SWITCHER_EVENT, OPEN_IMPERSONATE_EVENT } from "@/lib/app-events";
import { appHref } from "@/lib/applications";
import { writeClipboard } from "@/lib/clipboard";
import { useClusterMarks } from "@/lib/cluster-marks";
import { switchContext } from "@/lib/context";
import { dockKeyHint } from "@/lib/extension-keys";
import { HOLDS_NO_CHANGE } from "@/lib/key-scope";
import { KIND_DOT_BG } from "@/lib/kind-colors";
import { getKindIcon } from "@/lib/kindMappings";
import { isNamespaceChoice, isNamespaceName } from "@/lib/namespace-name";
import { navDestinations, navItemForPath, navRouteVisible } from "@/lib/navigation";
import { usePageCommands } from "@/lib/page-commands";
import { randomId } from "@/lib/random-id";
import { cn, isMac, resourceDetailHref } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { previousCluster, useFleetStore } from "@/stores/fleetStore";
import { newTerminalSessionId, terminalInputCallbacks, useTerminalStore } from "@/stores/terminalStore";

import { aliasGroups, colonArgs, type ColonCommand, colonCommands, matchColon, parseColon } from "./colon";
import { focusedElement, PALETTE_BACKDROP, PALETTE_FRAME, PALETTE_INPUT, PALETTE_INPUT_ROW, PALETTE_ROOT, paletteHandoff } from "./PaletteLoading";
import { bestRank, compareRank, type Rank, rankItems, rankText, Tier } from "./rank";
import { matchApplications, useApplications } from "./useApplications";
import { searchWhy, useClusterSearch } from "./useClusterSearch";
import { useContextStates } from "./useContextStates";
import { useSteadyClicks } from "./useSteadyClicks";

/** Shape of a single item that can be selected in the command palette. */
interface CommandItem {
  id: string;
  label: string;
  description?: string;
  /** More words the search matches, not shown. */
  keywords?: string[];
  icon: React.ElementType;
  section: "recent" | "resources" | "actions" | "navigation" | "quick";
  kind?: string;
  /** Health of a resource, from the server's summary. */
  tone?: Tone;
  /** The keys that do the same from anywhere, shown at the row's end. */
  shortcut?: string[];
  /** Selecting it changes what the palette shows instead of closing it. */
  keepOpen?: boolean;
  /** The cluster an object is on, in a search of every cluster. */
  cluster?: string;
  /** The namespace of an object or an application. */
  namespace?: string;
  /** Says something (a cluster that couldn't be searched) and can't be picked. */
  disabled?: boolean;
  onSelect: () => void;
}

/** A heading and its rows. */
interface Group {
  id: string;
  heading: ReactNode;
  items: CommandItem[];
}

/** How many results a search answers with (internal/api/search.go defaultSearchResults). */
const SEARCH_ANSWER_SIZE = 50;

/** Keys as this computer labels them: ⌘ and ⇧ on a Mac, Ctrl and Shift elsewhere. */
function keys(...k: string[]): string[] {
  return k.map((key) => (key === "mod" ? (isMac ? "⌘" : "Ctrl") : key === "shift" ? (isMac ? "⇧" : "Shift") : key));
}

/** The dock's new tab key on this platform: the browser keeps Ctrl+T and Ctrl+Shift+T off a Mac. */
function newTabKeys(): string[] | undefined {
  const hint = dockKeyHint("newTab");
  return hint ? [hint.label] : undefined;
}

/**
 * Pages suggested in the empty palette, keyed by the page you're on: a tab
 * ("metrics.cost") or, failing that, its page ("metrics"). Ids are from
 * lib/navigation.
 */
const RELATED_PAGES: Record<string, string[]> = {
  overview: ["timeline", "monitoring.restarts", "security.checks"],
  apps: ["clusters.drift", "apps.gitops"],
  "apps.gitops": ["clusters.drift", "apps.helm"],
  timeline: ["overview", "monitoring.alerts"],
  "timeline.audit": ["timeline", "security.access"],
  monitoring: ["monitoring.rightsizing", "monitoring.alerts"],
  "monitoring.rightsizing": ["monitoring.restarts", "monitoring.alerts"],
  "monitoring.restarts": ["overview", "timeline"],
  "monitoring.alerts": ["overview", "timeline"],
  security: ["security.access", "timeline.audit"],
  "security.checks": ["overview", "security.access"],
  clusters: ["clusters.compare", "clusters.upgrade"],
  "clusters.compare": ["clusters.fleet", "clusters.drift"],
};

/** route with params added to its query, those not set left out. */
function withParams(route: string, params: Record<string, string | undefined> = {}): string {
  const [path = "", search = ""] = route.split("?");
  const q = new URLSearchParams(search);
  for (const [key, value] of Object.entries(params)) if (value) q.set(key, value);
  const s = q.toString();
  return s ? `${path}?${s}` : path;
}

/** Pages match by their name, or less well by their keywords and section. */
function pageRank(query: string, label: string, extra: readonly (string | undefined)[]): Rank | undefined {
  const own = rankText(query, label);
  const other = bestRank(query, extra);
  // A keyword match ranks a tier below the same match on the name, and never above "starts a word".
  const demoted = other && { tier: Math.max(other.tier + 1, Tier.WordStart) as Tier, score: other.score };
  if (!own) return demoted;
  if (!demoted) return own;
  return compareRank(own, demoted) <= 0 ? own : demoted;
}

/** Return indices of characters in `text` that match `query`: a run where it appears, else its letters in order. */
function getMatchIndices(query: string, text: string): number[] {
  const q = query.toLowerCase();
  const hay = text.toLowerCase();
  const at = hay.indexOf(q);
  if (q && at >= 0) return Array.from({ length: q.length }, (_, i) => at + i);
  const indices: number[] = [];
  let qi = 0;
  for (let ti = 0; ti < hay.length && qi < q.length; ti++) {
    if (hay[ti] === q[qi]) {
      indices.push(ti);
      qi++;
    }
  }
  return qi === q.length ? indices : [];
}

/** Render text with matched characters highlighted in accent color. Groups consecutive chars into runs to avoid spacing artifacts. */
function HighlightedText({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const matchSet = new Set(getMatchIndices(query, text));
  if (matchSet.size === 0) return <>{text}</>;

  // Group consecutive characters into highlighted / plain runs
  const segments: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const hit = matchSet.has(i);
    const prev = segments[segments.length - 1];
    if (prev && prev.hit === hit) {
      prev.text += text[i];
    } else {
      segments.push({ text: text[i]!, hit });
    }
  }

  return (
    <span>
      {segments.map((seg, i) =>
        seg.hit ? (
          <span key={i} className="text-accent font-semibold">{seg.text}</span>
        ) : seg.text
      )}
    </span>
  );
}

/** Scrolls the detail page's Related resources into view once it has drawn. */
function revealRelated() {
  const label = t("relatedEntities.relatedResources");
  let tries = 0;
  const look = () => {
    const el = Array.from(document.querySelectorAll("section[aria-label]")).find((s) => s.getAttribute("aria-label") === label);
    if (el) el.scrollIntoView({ block: "start" });
    else if (++tries < 30) setTimeout(look, 100);
  };
  setTimeout(look, 50);
}

/** Section headings use the same small type. */
const heading = (text: string, accent = false) => (
  <span className={cn("text-xs font-medium px-2", accent ? "text-accent" : "text-content-tertiary")}>{text}</span>
);

/**
 * Global command palette (⌘K).
 *
 * Supports search across cluster resources, kubectl-style `:` commands,
 * `>` internal commands, `@` context switching, and `#` namespace switching.
 * Includes recent resources when the search field is empty.
 */
/**
 * The search box, whose hint gives way to a shorter one (the next of
 * `placeholders`) when the box is too narrow for it. It opens with the caret
 * after what it starts with (":", or what was typed while the palette's code
 * loaded), where the next key goes.
 */
function PaletteInput({ placeholders, ...props }: { placeholders: string[] } & Omit<ComponentProps<typeof Command.Input>, "placeholder" | "ref">) {
  const ref = useRef<HTMLInputElement>(null);
  const placeholder = useFittingPlaceholder(ref, placeholders);
  useLayoutEffect(() => {
    const end = ref.current?.value.length ?? 0;
    ref.current?.setSelectionRange(end, end);
  }, []);
  return <Command.Input ref={ref} placeholder={placeholder} {...props} />;
}

function CommandPaletteBase() {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const initialSearch = useAppStore((s) => s.commandPaletteInitialSearch);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const addSession = useTerminalStore((s) => s.addSession);
  const setPanelOpen = useTerminalStore((s) => s.setPanelOpen);
  const userCommands = useTerminalStore((s) => s.userCommands);
  const addUserCommand = useTerminalStore((s) => s.addUserCommand);
  const removeUserCommand = useTerminalStore((s) => s.removeUserCommand);
  const updateUserCommand = useTerminalStore((s) => s.updateUserCommand);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const cluster = useAppStore((s) => s.currentContext);
  const setClusterMark = useAppStore((s) => s.setClusterMark);
  const marks = useClusterMarks();
  const setShortcutsModalOpen = useAppStore((s) => s.setShortcutsModalOpen);
  const recentResources = useAppStore((s) => s.recentResources);
  const clearRecentResources = useAppStore((s) => s.clearRecentResources);
  const setNotificationsPanelOpen = useAppStore((s) => s.setNotificationsPanelOpen);
  const portForwards = usePortForwards();
  const currentContext = useAppStore((s) => s.currentContext);
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);
  // For ":ctx -" and ":ns -": the cluster switched from last, and this cluster's namespace before the current one.
  const recentClusters = useFleetStore((s) => s.recentClusters);
  const previousNamespace = useFleetStore((s) => s.previousNamespaces[currentContext]);
  // Opened before its code had loaded, it goes on from the box that stood in for it (PaletteLoading).
  const [search, setSearch] = useState(() => (open ? (paletteHandoff.get()?.text ?? initialSearch) || "" : ""));
  const [continued, setContinued] = useState(() => open && paletteHandoff.get() !== null);
  useOnChange(open, () => setContinued(false));
  // A key can reach the box after this first render read the handoff and before
  // it is on screen; the box hands each key over as it comes (the box's own value
  // isn't to be read: React puts it back as that key's render of the box is dropped).
  // Taken once: the next opening starts afresh.
  const [mountedOpen] = useState(open);
  useLayoutEffect(() => {
    const handed = paletteHandoff.get();
    paletteHandoff.set(null);
    if (!handed) return;
    // Esc closed the box in the render that put the palette in its place, so the
    // box never gave the focus back, and the focus went to the page with the box.
    if (!mountedOpen) {
      if (!focusedElement() && handed.opener?.isConnected) handed.opener.focus();
      return;
    }
    // Read from outside React, once the palette is on screen; before paint, so no frame shows the shorter text.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSearch((s) => (s === handed.text ? s : handed.text));
  }, [mountedOpen]);
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [saveLabel, setSaveLabel] = useState("");
  const [saveCmd, setSaveCmd] = useState("");
  const [saveDesc, setSaveDesc] = useState("");
  /** When set, save dialog is in edit mode for this command ID. */
  const [editingCmdId, setEditingCmdId] = useState<string | null>(null);
  const paletteTrapRef = useFocusTrap<HTMLDivElement>(open && !showSaveDialog);
  const instructionsId = useId();
  const statusId = useId();

  /** Execute a shell command in the active terminal. */
  const runInTerminal = useCallback((cmd: string) => {
    setPanelOpen(true);
    const { activeSessionId } = useTerminalStore.getState();
    if (activeSessionId) {
      const cb = terminalInputCallbacks[activeSessionId];
      if (cb) cb(cmd);
    }
  }, [setPanelOpen]);

  const navigate = useNavigate();
  const { pathname, search: locationSearch } = useLocation();
  const queryClient = useQueryClient();
  // What the page in view offers besides its tabs: Roll back, the problem banner's Revert change.
  const pageCommands = usePageCommands();

  // Until the arrow keys move it, the highlighted row is the best match.
  const [userMoved, setUserMoved] = useState(false);
  const changeSearch = useCallback((value: string) => {
    setUserMoved(false);
    setSearch(value);
  }, []);

  /** Turns the palette into another mode ("@", "#"), keeping it open with the cursor in the input. */
  const switchMode = useCallback((to: string) => {
    changeSearch(to);
    // A click on a row moves the focus to the palette's frame.
    // cmdk gives the input its own id, so it is found by an attribute.
    setTimeout(() => document.querySelector<HTMLInputElement>("[data-palette-input]")?.focus(), 0);
  }, [changeSearch]);

  const resetSaveDialog = useCallback(() => {
    setShowSaveDialog(false);
    setSaveLabel("");
    setSaveCmd("");
    setSaveDesc("");
    setEditingCmdId(null);
  }, []);

  const openCreateResource = useCallback((template?: string) => {
    window.dispatchEvent(new CustomEvent("kubeglass:create-resource", { detail: template ? { template } : {} }));
  }, []);

  const normalizedSaveLabel = saveLabel.trim().toLowerCase();
  const collidingCommand = useMemo(() => {
    if (!normalizedSaveLabel) return null;
    return (userCommands ?? []).find((cmd) =>
      cmd.label.trim().toLowerCase() === normalizedSaveLabel && (cmd.id ?? cmd.label) !== editingCmdId,
    ) ?? null;
  }, [userCommands, normalizedSaveLabel, editingCmdId]);

  const submitSaveDialog = useCallback(() => {
    const trimmedLabel = saveLabel.trim();
    const trimmedCmd = saveCmd.trim();
    const trimmedDesc = saveDesc.trim() || undefined;
    if (!trimmedLabel || !trimmedCmd) return;

    if (editingCmdId) {
      const previous = (userCommands ?? []).find((cmd) => (cmd.id ?? cmd.label) === editingCmdId);
      updateUserCommand(editingCmdId, {
        id: editingCmdId,
        label: trimmedLabel,
        cmd: `${trimmedCmd}\n`,
        description: trimmedDesc,
        isCustom: true,
      });
      if (previous) {
        kubeToast.action(t("palette.updated", { trimmedLabel }), t("undo.undo"), () => updateUserCommand(editingCmdId, previous));
      } else {
        kubeToast.success(t("palette.updatedToast", { trimmedLabel }));
      }
      resetSaveDialog();
      return;
    }

    if (collidingCommand) {
      const collisionId = collidingCommand.id ?? collidingCommand.label;
      const previous = { ...collidingCommand, id: collisionId, isCustom: true };
      updateUserCommand(collisionId, {
        id: collisionId,
        label: trimmedLabel,
        cmd: `${trimmedCmd}\n`,
        description: trimmedDesc,
        isCustom: true,
      });
      kubeToast.action(t("palette.updatedExistingCommand", { trimmedLabel }), t("undo.undo"), () => updateUserCommand(collisionId, previous));
      resetSaveDialog();
      return;
    }

    addUserCommand({
      id: randomId(),
      label: trimmedLabel,
      cmd: `${trimmedCmd}\n`,
      description: trimmedDesc,
      isCustom: true,
    });
    kubeToast.success(t("palette.savedToast", { trimmedLabel }));
    resetSaveDialog();
  }, [saveLabel, saveCmd, saveDesc, editingCmdId, collidingCommand, userCommands, updateUserCommand, addUserCommand, resetSaveDialog]);

  // Fetch cluster contexts and namespaces for @ and # prefix.
  // Only fetch when the palette is open to avoid unnecessary background requests.
  const { data: contexts, refetch: refetchContexts } = useContexts({ enabled: open });
  const { data: namespaces } = useNamespaces({ enabled: open });
  const contextNames = useMemo(() => (contexts ?? []).map((c) => (typeof c === "string" ? c : c.name)), [contexts]);
  const namespaceNames = useMemo(
    () => (namespaces ?? []).map((ns: { metadata?: { name?: string } }) => ns.metadata?.name ?? "").filter(Boolean),
    [namespaces],
  );

  // Prefix detection
  const isColonPrefix = search.startsWith(":");
  const isGtPrefix = search.startsWith(">");
  const isAtPrefix = search.startsWith("@");
  const isHashPrefix = search.startsWith("#");
  // @ (and :ctx, which turns into it) asks for the contexts again as it
  // opens, as k9s's :ctx reads the kubeconfig: the server reads the file
  // each time, so a context added with kubectl or a cloud CLI shows at once.
  useEffect(() => {
    if (open && isAtPrefix) void refetchContexts({ cancelRefetch: false });
  }, [open, isAtPrefix, refetchContexts]);
  const isPrefixMode = isColonPrefix || isGtPrefix || isAtPrefix || isHashPrefix;
  // The contexts' states, as the cluster switcher has them, while @ or :ctx lists them.
  const contextStates = useContextStates(contexts, currentContext, open && (isAtPrefix || /^:(ctx|contexts?)\s/.test(search)));
  const deferredSearch = useDeferredValue(search);
  const [debouncedBackendQuery, setDebouncedBackendQuery] = useState("");

  useEffect(() => {
    // Prefix modes never query the backend; backendQuery below ignores this value.
    if (isPrefixMode) return;

    const normalizedQuery = deferredSearch.trimStart();
    const timeout = window.setTimeout(
      () => setDebouncedBackendQuery(normalizedQuery),
      normalizedQuery.length >= 2 ? 140 : 0,
    );

    return () => window.clearTimeout(timeout);
  }, [deferredSearch, isPrefixMode]);

  const backendQuery = isPrefixMode ? "" : debouncedBackendQuery;
  const isSearchSettling = !isPrefixMode && search.trimStart().length >= 2 && search.trimStart() !== backendQuery;

  // Tab searches every cluster instead of the current one; each palette opens on the current one.
  const [everyCluster, setEveryCluster] = useState(false);
  const canSearchAll = contextNames.length > 1;
  const allScope = everyCluster && canSearchAll && !isPrefixMode;
  // Where to look for kinds the user may not list across the cluster: the
  // allowed namespaces from settings, or the namespace in view. The server
  // uses them only for such kinds, so an admin's search still covers all.
  const allowedNamespaces = useAllowedNamespaces();
  const spreadTo = useMemo(
    () => (allowedNamespaces.length > 0 ? allowedNamespaces : currentNamespace && currentNamespace !== "all" ? [currentNamespace] : []),
    [allowedNamespaces, currentNamespace],
  );
  const { data: searchAnswer, isFetching: oneLoading, isPlaceholderData: lastSearchShown } = useSearch(allScope ? "" : backendQuery, spreadTo);
  const searchResults = searchAnswer?.results;
  // Every cluster is searched in its allowed namespaces, this one where its own search looks.
  const allowedBy = useAppStore((s) => s.allowedNamespacesByContext);
  const clusterNamespaces = useMemo(() => {
    const out: Record<string, readonly string[]> = {};
    for (const c of contextNames) {
      const ns = c === currentContext ? spreadTo : usedAllowedNamespaces(allowedBy[c]) ?? [];
      if (ns.length > 0) out[c] = ns;
    }
    return out;
  }, [contextNames, currentContext, spreadTo, allowedBy]);
  const clusterSearch = useClusterSearch(backendQuery, contextNames, open && allScope, clusterNamespaces);
  const loading = allScope ? clusterSearch.searching : oneLoading;
  // Applications are the current cluster's; a search of every cluster lists objects only.
  const applications = useApplications(open && backendQuery.length >= 2 && !allScope);

  const navCtx = useNavContext();
  const registry = useKindRegistry();
  // Said under the results: where the search looked, for a user who may
  // list some kinds only in some namespaces, and, when no allowed
  // namespaces are set, that setting them has those kinds searched there.
  const scopeNote = !allScope && backendQuery.length >= 2 && searchAnswer
    ? [
        searchAnswer.namespaces.length > 0 ? t("palette.scope.searchedIn", { namespaces: searchAnswer.namespaces.join(", ") }) : "",
        searchAnswer.unsearched.length > 0 ? t("palette.scope.unsearched", { count: searchAnswer.unsearched.length, kinds: searchAnswer.unsearched.join(", ") }) : "",
        allowedNamespaces.length === 0 && searchAnswer.unsearched.some((k) => registry.resolve(k)?.namespaced) ? t("palette.scope.setAllowed") : "",
      ].filter(Boolean).join(" ")
    : "";
  // Said under the results of every cluster: where the search looked in a cluster
  // whose kinds the user may list only in some namespaces.
  const clusterScopeNote = allScope && backendQuery.length >= 2
    ? clusterSearch.clusters.flatMap((c) => (c.searchedIn?.length ? [t("palette.allClusters.searchedIn", { cluster: c.cluster, namespaces: c.searchedIn.join(", ") })] : [])).join(" ")
    : "";
  // Said under the results when the server sent only the first of what matched:
  // how to find the rest. Adding a kind shows all of it when its matches fit in
  // a search's answer, so the kind with the most left out of those is named
  // ("billing configmap"); where none would fit, or one kind is all there is,
  // typing more of the name is the way.
  // The heading over the objects says it too ("Resources · 50 of 287"): the note
  // comes after them, a long way down the list.
  // None while the objects shown are an earlier search's, which only those matching what is typed now are (resourceItems).
  const moreOf = useMemo(
    () => (allScope || isSearchSettling || lastSearchShown || backendQuery.length < 2 || !searchAnswer || searchAnswer.total <= searchAnswer.results.length ? null : { shown: searchAnswer.results.length, total: searchAnswer.total }),
    [allScope, isSearchSettling, lastSearchShown, backendQuery, searchAnswer],
  );
  const moreNote = useMemo(() => {
    if (!moreOf || !searchAnswer) return "";
    const shown = new Map<string, number>();
    for (const r of searchAnswer.results) shown.set(r.kind, (shown.get(r.kind) ?? 0) + 1);
    const counts = Object.entries(searchAnswer.kinds);
    let kind = "";
    let most = 0;
    for (const [k, n] of counts) {
      const left = n - (shown.get(k) ?? 0);
      if (n <= SEARCH_ANSWER_SIZE && left > most) [kind, most] = [k, left];
    }
    return counts.length > 1 && kind
      ? t("palette.more.addKind", { ...moreOf, example: `${backendQuery.trim()} ${kind.toLowerCase()}` })
      : t("palette.more.typeMore", moreOf);
  }, [moreOf, backendQuery, searchAnswer]);
  const { data: extensions } = useExtensions();
  const destinations = useMemo(() => navDestinations(navCtx), [navCtx]);

  // The object whose page is open: /resources/<kind>[/<namespace>]/<name>.
  const openObject = useMemo(() => {
    const addr = pathname.startsWith("/resources/") ? parseResourcePath(pathname.slice("/resources/".length)) : undefined;
    return addr?.name ? { ...addr, name: addr.name, kind: registry.resolve(addr.kindName) } : undefined;
  }, [pathname, registry]);
  const showRelated = useCallback(() => {
    void navigate(`${pathname}?tab=overview`);
    revealRelated();
  }, [navigate, pathname]);

  const allNavigationItems: CommandItem[] = useMemo(() => [
    ...destinations.map((d) => ({
      id: `nav-${d.id}`,
      label: d.label,
      description: d.parent ? d.parent : d.description,
      keywords: d.keywords,
      icon: d.icon,
      section: "navigation" as const,
      onSelect: () => navigate(d.path),
    })),
    // Every kind's list, so "ingress" or "certificates" opens it.
    ...registry.kinds.map((k) => ({
      id: `kind-${k.id}`,
      label: k.builtin ? k.label() : k.kind,
      // A discovered kind's category and group; the core group's has none to name.
      description: k.builtin || !k.group ? t(`kindCategory.${k.category}`) : `${t(`kindCategory.${k.category}`)} · ${k.group}`,
      keywords: [k.id, k.resource, k.kind, ...k.shortNames],
      icon: k.icon,
      section: "navigation" as const,
      onSelect: () => navigate(listHref(k)),
    })),
  ], [destinations, registry, navigate]);
  const rankedNavigation = useMemo(() => {
    const q = search.trim();
    if (!q || isPrefixMode) return [];
    return allNavigationItems
      .map((it, index) => ({ it, index, rank: pageRank(q, it.label, [...(it.keywords ?? []), it.description]) }))
      .filter((x): x is { it: CommandItem; index: number; rank: Rank } => x.rank !== undefined)
      .sort((a, b) => compareRank(a.rank, b.rank) || a.index - b.index)
      .slice(0, 12);
  }, [allNavigationItems, search, isPrefixMode]);
  const navigationItems = useMemo(() => {
    if (isPrefixMode) return [];
    if (!search.trim()) return allNavigationItems.filter((it) => it.id.startsWith("nav-"));
    return rankedNavigation.map((x) => x.it);
  }, [allNavigationItems, rankedNavigation, search, isPrefixMode]);

  const newTerminal = useCallback(() => {
    addSession({ id: newTerminalSessionId(), label: t("palette.terminalSession") });
    setPanelOpen(true);
  }, [addSession, setPanelOpen]);

  const actionItems: CommandItem[] = useMemo(() => [
    {
      id: "action-terminal",
      label: t("palette.actions.terminal.label"),
      description: t("palette.actions.terminal.description"),
      icon: TerminalSquare,
      section: "actions",
      shortcut: newTabKeys(),
      onSelect: newTerminal,
    },
    // The page's own actions first, named as its buttons.
    ...pageCommands.map((c, i): CommandItem => ({
      id: `action-page-${i}-${c.label}`,
      label: c.label,
      description: c.description,
      keywords: c.words ? [c.words] : undefined,
      icon: c.icon,
      section: "actions",
      shortcut: c.shortcut ? [c.shortcut] : undefined,
      onSelect: c.run,
    })),
    {
      id: "action-create-resource",
      label: t("palette.actions.create.label"),
      description: t("palette.actions.create.description"),
      icon: Plus,
      section: "actions",
      onSelect: () => openCreateResource(),
    },
    ...(cluster ? [
      {
        id: "action-production",
        label: t(marks.production ? "palette.actions.production.off" : "palette.actions.production.on"),
        description: cluster,
        keywords: ["production", "prod", "protect", "confirm"],
        icon: ShieldAlert,
        section: "actions" as const,
        onSelect: () => setClusterMark(cluster, { production: !marks.production }),
      },
      {
        id: "action-read-only",
        label: t(marks.readOnly ? "palette.actions.readOnly.off" : "palette.actions.readOnly.on"),
        description: cluster,
        keywords: ["read-only", "readonly", "lock", "safe"],
        icon: Lock,
        section: "actions" as const,
        onSelect: () => setClusterMark(cluster, { readOnly: marks.readOnly ? undefined : true }),
      },
    ] : []),
    {
      id: "action-compare",
      label: t("palette.actions.compare.label"),
      description: t("palette.actions.compare.description"),
      icon: GitCompare,
      section: "actions",
      onSelect: () => void navigate("/compare"),
    },
    {
      id: "action-cross-cluster-diff",
      label: t("palette.actions.crossCluster.label"),
      description: t("palette.actions.crossCluster.description"),
      icon: ArrowLeftRight,
      section: "actions",
      onSelect: () => void navigate("/clusters?tab=compare"),
    },
    {
      id: "action-drift-detection",
      label: t("palette.actions.drift.label"),
      description: t("palette.actions.drift.description"),
      icon: GitMerge,
      section: "actions",
      onSelect: () => void navigate("/clusters?tab=drift"),
    },
    // Preferences last.
    {
      id: "action-shortcuts",
      label: t("common.keyboardShortcuts"),
      description: t("palette.actions.shortcuts.description"),
      icon: Keyboard,
      section: "actions",
      shortcut: ["?"],
      onSelect: () => setShortcutsModalOpen(true),
    },
    {
      id: "action-sidebar",
      label: t("palette.actions.sidebar.label"),
      description: t("palette.actions.sidebar.description"),
      icon: PanelLeftClose,
      section: "actions",
      shortcut: keys("mod", "B"),
      onSelect: () => toggleSidebar(),
    },
    {
      id: "action-theme",
      label: t("palette.actions.theme.label"),
      description: t(`palette.actions.theme.${theme === "light" ? "toDark" : theme === "dark" ? "toSystem" : "toLight"}`),
      icon: SunMoon,
      section: "actions",
      onSelect: () => setTheme(theme === "light" ? "dark" : theme === "dark" ? "system" : "light"),
    },
    {
      id: "action-tour",
      label: t("palette.actions.tour.label"),
      description: t("palette.actions.tour.description"),
      icon: Search,
      section: "actions",
      onSelect: () => window.dispatchEvent(new Event("kubeglass:restart-tour")),
    },
  ], [navigate, newTerminal, theme, setTheme, toggleSidebar, setShortcutsModalOpen, openCreateResource, cluster, marks, setClusterMark, pageCommands]);

  const filteredActions = useMemo(() => {
    const q = search.trim();
    if (!q) return actionItems;
    return rankItems(actionItems, q, (it) => [it.label, it.description, ...(it.keywords ?? [])]);
  }, [actionItems, search]);

  // ":" prefix - kubectl and k9s style commands
  const colonList = useMemo(
    () => colonCommands({
      kinds: registry.kinds, aliases: extensions?.aliases, resolve: (name) => registry.resolve(name), visible: navRouteVisible(navCtx),
      // Until discovery answers every kind is assumed there.
      missing: registry.discovered ? BUILTIN_KINDS.filter((k) => !registry.kinds.some((r) => r.id === k.id)) : [],
    }),
    [registry, extensions, navCtx],
  );
  /** What a ":" command does when picked; scoped ones may get a namespace, a cluster and a filter. */
  const runColon = useCallback((c: ColonCommand, params?: { ns?: string; ctx?: string; q?: string }) => {
    const a = c.action;
    if ("route" in a) {
      void navigate(withParams(a.route, params));
    } else if ("mode" in a) {
      switchMode(a.mode === "aliases" ? ":aliases " : a.mode);
    } else if ("xray" in a) {
      if (openObject) showRelated();
      else void navigate("/apps");
    }
    // { close } needs nothing: picking a row closes the palette.
  }, [navigate, switchMode, openObject, showRelated]);
  const colonItem = useCallback((c: ColonCommand, label = `:${c.cmd}`, description = c.desc): CommandItem => ({
    id: `quick-${c.cmd}`,
    label,
    description: "xray" in c.action && openObject ? t("palette.colon.xrayHere", { name: openObject.name }) : "xray" in c.action ? t("navigation.items.apps.label") : description,
    icon: c.icon,
    section: "quick",
    shortcut: "close" in c.action ? ["Esc"] : undefined,
    keepOpen: "mode" in c.action,
    disabled: "missing" in c.action || undefined,
    onSelect: () => runColon(c),
  }), [runColon, openObject]);

  /** Namespaces that match q, best first: "kg-audit-many" puts that one first, not "all". */
  const matchNamespaces = useCallback((q: string): string[] => {
    const names = namespaceNames.filter((n) => n !== "all");
    if (!q) return ["all", ...names.sort((a, b) => (a === currentNamespace ? -1 : b === currentNamespace ? 1 : a.localeCompare(b)))];
    return rankItems(["all", ...names], q, (n) => [n], { subsequence: true });
  }, [namespaceNames, currentNamespace]);
  const namespaceItem = useCallback((name: string, label = name): CommandItem => ({
    id: `ns-${name}`,
    label,
    description: name === currentNamespace ? t("palette.namespace.current") : name === "all" ? t("common.allNamespaces") : t("palette.namespace.switch"),
    icon: Hash,
    section: "quick",
    onSelect: () => setCurrentNamespace(name),
  }), [currentNamespace, setCurrentNamespace]);

  /** A namespace typed that the list doesn't have: offered when it can be one, else said why not. */
  const typedNamespaceItem = useCallback((name: string, label = name): CommandItem => (isNamespaceName(name)
    ? { ...namespaceItem(name, label), id: "ns-typed", description: t("palette.namespace.useTyped") }
    : { id: "ns-typed", label, description: t("palette.namespace.notName", { name }), icon: Hash, section: "quick", disabled: true, onSelect: () => undefined }
  ), [namespaceItem]);

  /** Contexts that match q, best first; the current one first when nothing is typed. */
  const matchContexts = useCallback((q: string): string[] => {
    const names = rankItems(contextNames, q, (n) => [n], { subsequence: true });
    if (!q) names.sort((a, b) => (a === currentContext ? -1 : b === currentContext ? 1 : a.localeCompare(b)));
    return names.slice(0, 50);
  }, [contextNames, currentContext]);
  const contextItem = useCallback((name: string, label = name): CommandItem => ({
    id: `ctx-${name}`,
    label,
    description: [contextStates.get(name), name === currentContext ? t("palette.context.current") : t("palette.context.switch")].filter(Boolean).join(" · "),
    icon: Globe,
    section: "quick",
    onSelect: () => {
      if (name === currentContext) return;
      switchContext(name, queryClient).catch((e: unknown) => kubeToast.apiError(t("palette.failedToSwitchContext"), e));
    },
  }), [currentContext, queryClient, contextStates]);

  const colonItems: CommandItem[] = useMemo(() => {
    if (!isColonPrefix) return [];
    const { word, arg, hasArg } = parseColon(search);
    // Said in a row Enter can't pick, as k9s says "command not found".
    const noCommand: CommandItem = { id: "quick-none", label: search.trim(), description: t("palette.colon.noCommand", { name: word }), icon: ChevronRight, section: "quick", disabled: true, onSelect: () => undefined };
    if (!hasArg) {
      const found = matchColon(colonList, word);
      return found.length > 0 || !word ? found.map((c) => colonItem(c)) : [noCommand];
    }

    // ":ns shop" switches namespace; ":ctx prod" switches cluster. "-" goes
    // back to the one before, as kubens - and kubectx - do; no namespace is
    // called "-", and it would match every name with a hyphen.
    if (word === "ns" || word === "namespace" || word === "namespaces") {
      if (arg === "-") {
        const back = previousNamespace !== undefined && previousNamespace !== currentNamespace ? previousNamespace : undefined;
        if (back === undefined) return [{ id: "ns-back", label: `:${word} -`, description: t("palette.namespace.noPrevious"), icon: Hash, section: "quick", disabled: true, onSelect: () => undefined }];
        return [{ ...namespaceItem(back, `:${word} -`), id: "ns-back", description: back === "all" ? t("palette.namespace.backToAll") : t("palette.namespace.backTo", { namespace: back }) }];
      }
      const names = matchNamespaces(arg).slice(0, 12);
      // One the list doesn't have, as # offers it.
      if (names.length === 0) return [typedNamespaceItem(arg, `:ns ${arg}`)];
      return names.map((n) => namespaceItem(n, `:ns ${n}`));
    }
    if (word === "ctx" || word === "context" || word === "contexts") {
      if (arg === "-") {
        // Until the contexts are read, any recent one; then one still in the kubeconfig.
        const back = previousCluster(recentClusters, currentContext, contextNames.length > 0 ? contextNames : undefined);
        if (!back) return [{ id: "ctx-back", label: `:${word} -`, description: t("palette.context.noPrevious"), icon: Globe, section: "quick", disabled: true, onSelect: () => undefined }];
        return [{ ...contextItem(back, `:${word} -`), id: "ctx-back", description: [contextStates.get(back), t("palette.context.backTo", { context: back })].filter(Boolean).join(" · ") }];
      }
      return matchContexts(arg).map((n) => contextItem(n, `:ctx ${n}`));
    }
    // ":aliases" lists every command with its other names.
    if (word === "aliases" || word === "alias") {
      return aliasGroups(colonList, arg).map(({ names, first }) => colonItem(
        first,
        `:${names[0]}`,
        names.length > 1 ? `${first.desc} · ${names.slice(1).map((n) => `:${n}`).join(" ")}` : first.desc,
      ));
    }
    // ":po kube-system" opens pods in kube-system, ":po all" in every namespace; as in k9s,
    // ":po /web" and ":po app=web" filter the list, ":po @prod" opens it on that cluster.
    const cmd = colonList.find((c) => c.cmd === word);
    if (!cmd) return [noCommand];
    if (!("route" in cmd.action) || !cmd.action.scoped) return [];
    const { namespace, filter, filterTyped, context } = colonArgs(arg);
    const q = filter || undefined;
    const said = (ns?: string, ...more: string[]) => [cmd.desc, ns === "all" ? t("common.allNamespaces") : ns, filter && t("palette.colon.matching", { filter: filterTyped }), ...more].filter(Boolean).join(" · ");
    const row = (key: string, words: string[], description: string, params: { ns?: string; ctx?: string }): CommandItem => ({
      id: `quick-${cmd.cmd}-${key}`,
      label: [`:${cmd.cmd}`, ...words, filterTyped].filter(Boolean).join(" "),
      description,
      icon: cmd.icon,
      section: "quick",
      onSelect: () => runColon(cmd, { ...params, q }),
    });
    // Said instead of a row Enter could pick: a namespace no request would be answered for, a cluster not in the list.
    const cannot = (description: string): CommandItem => ({ id: `quick-${cmd.cmd}-cannot`, label: `:${cmd.cmd} ${arg}`, description, icon: cmd.icon, section: "quick", disabled: true, onSelect: () => undefined });
    if (namespace && !isNamespaceChoice(namespace) && (context !== undefined || matchNamespaces(namespace).length === 0)) {
      return [cannot(t("palette.colon.notNamespace", { name: namespace }))];
    }
    if (context !== undefined) {
      // The namespaces listed are this cluster's, so a named one goes as typed.
      const clusters = matchContexts(context).slice(0, 8);
      if (clusters.length === 0) return [cannot(t("palette.colon.noContext", { name: context }))];
      return clusters.map((c) => row(`@${c}-${namespace}`, [`@${c}`, namespace], said(namespace || undefined, t("palette.colon.onCluster", { context: c })), { ns: namespace || undefined, ctx: c }));
    }
    if (!namespace) return [row("filter", [], said(), {})];
    const matches = matchNamespaces(namespace).slice(0, 8);
    if (matches.length > 0) return matches.map((n) => row(n, [n], said(n), { ns: n }));
    // One the list doesn't have (the user may not list namespaces), as # offers it.
    return [row(`typed-${namespace}`, [namespace], said(namespace, t("palette.namespace.notListed")), { ns: namespace })];
  }, [search, isColonPrefix, colonList, colonItem, runColon, matchNamespaces, namespaceItem, typedNamespaceItem, matchContexts, contextItem, previousNamespace, currentNamespace, recentClusters, currentContext, contextNames, contextStates]);

  // ">" prefix - internal commands: switching first, then the open object, then the rest, preferences last.
  const gtItems: CommandItem[] = useMemo(() => {
    if (!isGtPrefix) return [];
    const q = search.slice(1).trim();
    type Gt = { cmd: string; label: string; desc: string; action: () => void; icon: React.ElementType; shortcut?: string[]; keepOpen?: boolean };
    const go = (to: string) => () => void navigate(to);
    const commands: Gt[] = [
      { cmd: "switch cluster context", label: /* i18n-ignore */ ">switch cluster", desc: t("palette.commands.switchCluster"), action: () => switchMode("@"), icon: Globe, shortcut: keys("mod", "shift", "K"), keepOpen: true },
      { cmd: "switch namespace", label: /* i18n-ignore */ ">switch namespace", desc: t("palette.commands.switchNamespace"), action: () => switchMode("#"), icon: Hash, shortcut: ["n"], keepOpen: true },
    ];
    if (openObject) {
      const { name } = openObject;
      const tab = (to: string, view?: string) => go(`${pathname}?tab=${to}${view ? `&view=${view}` : ""}`);
      if (openObject.kind?.features.logs) commands.push({ cmd: "logs", label: /* i18n-ignore */ ">logs", desc: t("palette.object.logs", { name }), action: tab("logs"), icon: FileText });
      if (openObject.kind?.features.shell) commands.push({ cmd: "shell exec", label: /* i18n-ignore */ ">shell", desc: t("palette.object.shell", { name }), action: tab("shell"), icon: TerminalSquare });
      commands.push(
        { cmd: "yaml edit", label: /* i18n-ignore */ ">yaml", desc: t("palette.object.yaml", { name }), action: tab("yaml"), icon: FileCode },
        { cmd: "describe", label: /* i18n-ignore */ ">describe", desc: t("palette.object.describe", { name }), action: tab("yaml", "describe"), icon: ScrollText },
        { cmd: "events", label: /* i18n-ignore */ ">events", desc: t("palette.object.events", { name }), action: tab("events"), icon: Activity },
        { cmd: "resource history changes", label: /* i18n-ignore */ ">history", desc: t("palette.commands.historyHere"), action: tab("history"), icon: Clock },
        { cmd: "related resources xray", label: /* i18n-ignore */ ">related", desc: t("palette.object.related", { name }), action: showRelated, icon: Network },
        {
          cmd: "copy name", label: /* i18n-ignore */ ">copy name", desc: t("palette.object.copyName", { name }), icon: Copy,
          action: () => void writeClipboard(name).then(() => kubeToast.success(t("palette.object.copied", { name })), () => kubeToast.error(t("palette.object.copyFailed"))),
        },
      );
    }
    // The page's own actions, named as its buttons are, in the UI's language.
    for (const c of pageCommands) {
      commands.push({ cmd: `${c.label} ${c.words ?? ""}`, label: `>${c.label}`, desc: c.description ?? "", action: c.run, icon: c.icon, shortcut: c.shortcut ? [c.shortcut] : undefined });
    }
    commands.push(
      { cmd: "terminal new", label: /* i18n-ignore */ ">terminal new", desc: t("palette.commands.terminalNew"), action: newTerminal, icon: TerminalSquare, shortcut: newTabKeys() },
      { cmd: "notifications", label: /* i18n-ignore */ ">notifications", desc: t("palette.commands.notifications"), action: () => setNotificationsPanelOpen(true), icon: Activity },
      { cmd: "create resource", label: /* i18n-ignore */ ">create resource", desc: t("palette.commands.createResource"), action: () => openCreateResource(), icon: Layers },
      { cmd: "create deployment", label: /* i18n-ignore */ ">create deployment", desc: t("palette.commands.createDeployment"), action: () => openCreateResource("deployment"), icon: Plus },
      { cmd: "create service", label: /* i18n-ignore */ ">create service", desc: t("palette.commands.createService"), action: () => openCreateResource("service"), icon: Plus },
      { cmd: "create configmap", label: /* i18n-ignore */ ">create configmap", desc: t("palette.commands.createConfigmap"), action: () => openCreateResource("configmap"), icon: Plus },
    );
    if (portForwards.length > 0) {
      commands.push({ cmd: "stop port forwards", label: /* i18n-ignore */ ">stop port forwards", desc: t("palette.commands.stopPortForwards", { count: portForwards.length }), icon: Trash2, action: () => {
        for (const f of portForwards) {
          stopPortForward(queryClient, f.id).catch((err: unknown) => kubeToast.apiError(t("portForward.failedToStopForward", { localPort: String(f.localPort) }), err));
        }
      } });
    }
    commands.push(
      { cmd: "save command", label: /* i18n-ignore */ ">save command", desc: t("palette.commands.saveCommand"), action: () => { resetSaveDialog(); setShowSaveDialog(true); }, icon: TerminalSquare },
      // Saved commands: >run, >edit, >delete
      ...(userCommands ?? []).flatMap((uc): Gt[] => {
        const ucId = uc.id ?? uc.label;
        return [
          { cmd: `run ${uc.label} ${uc.cmd}`, label: /* i18n-ignore */ `>run ${uc.label}`, desc: (uc.description || uc.cmd).replace(/\n$/, ""), action: () => runInTerminal(uc.cmd), icon: TerminalSquare },
          {
            cmd: `edit ${uc.label}`, label: /* i18n-ignore */ `>edit ${uc.label}`, desc: t("palette.commands.editSavedCommand"), icon: Pencil,
            action: () => { setEditingCmdId(ucId); setSaveLabel(uc.label); setSaveCmd(uc.cmd.replace(/\n$/, "")); setSaveDesc(uc.description ?? ""); setShowSaveDialog(true); },
          },
          {
            cmd: `delete ${uc.label}`, label: /* i18n-ignore */ `>delete ${uc.label}`, desc: t("palette.commands.removeSavedCommand"), icon: Trash2,
            action: () => {
              const snapshot = { ...uc, id: ucId };
              removeUserCommand(ucId);
              kubeToast.action(t("palette.deleted", { label: uc.label }), t("undo.undo"), () => addUserCommand(snapshot));
            },
          },
        ];
      }),
      { cmd: "compare resources", label: /* i18n-ignore */ ">compare resources", desc: t("palette.commands.compareResources"), action: go("/compare"), icon: GitCompare },
      { cmd: "impersonate act as", label: /* i18n-ignore */ ">impersonate", desc: t("palette.commands.impersonate"), action: () => window.dispatchEvent(new Event(OPEN_IMPERSONATE_EVENT)), icon: UserCheck },
      { cmd: "stop impersonating", label: /* i18n-ignore */ ">stop impersonating", desc: t("palette.commands.stopImpersonating"), action: () => useAppStore.getState().stopImpersonating(), icon: UserCheck },
      { cmd: "cluster switcher fleet", label: /* i18n-ignore */ ">cluster switcher", desc: t("palette.commands.clusterSwitcher"), action: () => window.dispatchEvent(new Event(OPEN_CLUSTER_SWITCHER_EVENT)), icon: Globe, shortcut: keys("mod", "shift", "K") },
      { cmd: "clear all terminals", label: /* i18n-ignore */ ">clear all terminals", desc: t("palette.commands.clearAllTerminals"), action: () => void closeAllDockTabs(), icon: Trash2 },
      { cmd: "keyboard shortcuts", label: /* i18n-ignore */ ">keyboard shortcuts", desc: t("palette.commands.keyboardShortcuts"), action: () => setShortcutsModalOpen(true), icon: Keyboard, shortcut: ["?"] },
      { cmd: "toggle sidebar", label: /* i18n-ignore */ ">toggle sidebar", desc: t("palette.commands.toggleSidebar"), action: () => toggleSidebar(), icon: PanelLeftClose, shortcut: keys("mod", "B") },
      { cmd: "theme dark", label: /* i18n-ignore */ ">theme dark", desc: t("palette.commands.themeDark"), action: () => setTheme("dark"), icon: SunMoon },
      { cmd: "theme light", label: /* i18n-ignore */ ">theme light", desc: t("palette.commands.themeLight"), action: () => setTheme("light"), icon: SunMoon },
      { cmd: "theme system", label: /* i18n-ignore */ ">theme system", desc: t("palette.commands.themeSystem"), action: () => setTheme("system"), icon: SunMoon },
      { cmd: "density comfortable", label: /* i18n-ignore */ ">density comfortable", desc: t("palette.commands.densityComfortable"), action: () => useFleetStore.getState().setDensityMode("comfortable"), icon: Maximize },
      { cmd: "density compact", label: /* i18n-ignore */ ">density compact", desc: t("palette.commands.densityCompact"), action: () => useFleetStore.getState().setDensityMode("compact"), icon: Settings },
      { cmd: "guided tour onboarding walkthrough", label: /* i18n-ignore */ ">guided tour", desc: t("palette.commands.guidedTour"), action: () => window.dispatchEvent(new Event("kubeglass:restart-tour")), icon: Search },
      { cmd: "clear recent", label: /* i18n-ignore */ ">clear recent", desc: t("palette.commands.clearRecent"), action: () => clearRecentResources(), icon: Trash2 },
      { cmd: "refresh reload", label: /* i18n-ignore */ ">refresh", desc: t("palette.commands.refresh"), action: () => window.location.reload(), icon: RotateCcw },
    );
    return rankItems(commands, q, (c) => [c.label.slice(1), c.cmd], { subsequence: true }).map((c) => ({
      id: `gt-${c.label}`,
      label: c.label,
      description: c.desc,
      icon: c.icon,
      section: "quick" as const,
      shortcut: c.shortcut,
      keepOpen: c.keepOpen,
      onSelect: c.action,
    }));
  }, [search, isGtPrefix, navigate, switchMode, openObject, pathname, showRelated, pageCommands, newTerminal, setNotificationsPanelOpen, openCreateResource, portForwards, queryClient, resetSaveDialog, userCommands, runInTerminal, removeUserCommand, addUserCommand, setShortcutsModalOpen, toggleSidebar, setTheme, clearRecentResources]);

  // "@" prefix - context/cluster switching
  const contextItems: CommandItem[] = useMemo(
    () => (isAtPrefix ? matchContexts(search.slice(1).trim()).map((n) => contextItem(n)) : []),
    [isAtPrefix, search, matchContexts, contextItem],
  );

  // "#" prefix - namespace switching
  const namespaceItems: CommandItem[] = useMemo(() => {
    if (!isHashPrefix) return [];
    const q = search.slice(1).trim();
    const names = matchNamespaces(q).slice(0, 51);
    // A namespace the list doesn't have (it can't be listed, or isn't there yet).
    if (q && names.length === 0) return [typedNamespaceItem(q)];
    return names.map((n) => namespaceItem(n));
  }, [isHashPrefix, search, matchNamespaces, namespaceItem, typedNamespaceItem]);

  // Contextual items based on current page - shown when search is empty
  const contextualItems: CommandItem[] = useMemo(() => {
    if (search.length > 0 || isPrefixMode) return [];

    const items: CommandItem[] = [];

    const current = navItemForPath(pathname);
    const tab = current?.tabs ? (new URLSearchParams(locationSearch).get("tab") ?? current.tabs[0]?.id) : undefined;
    const currentIds = new Set([current?.id, tab && `${current?.id}.${tab}`].filter(Boolean));

    /** Suggest another page or tab, using its sidebar name. */
    const addPage = (destinationId: string) => {
      const dest = destinations.find((d) => d.id === destinationId);
      if (!dest || currentIds.has(dest.id) || items.some((it) => it.id === `ctx-${dest.id}`)) return;
      items.push({ id: `ctx-${dest.id}`, label: dest.label, description: dest.parent ?? dest.description, icon: dest.icon, section: "quick" as const, onSelect: () => void navigate(dest.path) });
    };

    const addAction = (id: string, label: string, desc: string, icon: React.ElementType, onSelect: () => void, keepOpen = false) => {
      items.push({ id: `ctx-${id}`, label, description: desc, icon, section: "quick" as const, onSelect, keepOpen });
    };

    if (openObject) {
      const name = openObject.name;
      addAction("resource-events", t("palette.context.events", { name }), t("palette.context.eventsDescription"), Shield, () => void navigate(`${pathname}?tab=events`));
      if (openObject.kind?.kind === "Pod") {
        addAction("resource-troubleshoot", t("palette.context.diagnose", { name }), t("palette.context.diagnoseDescription"), Wrench, () => void navigate(`${pathname}?checks=run`));
      }
      addAction("resource-search", t("palette.context.search", { name }), t("palette.context.searchDescription"), Search, () => changeSearch(name), true);
      ["timeline", "overview"].forEach(addPage);
      return items;
    }

    if (!current) return items;
    for (const id of RELATED_PAGES[`${current.id}.${tab}`] ?? RELATED_PAGES[current.id] ?? []) addPage(id);
    return items;
  }, [search, isPrefixMode, pathname, locationSearch, navigate, destinations, openObject, changeSearch]);

  const quickAccessItems = useMemo(
    () => [...colonItems, ...gtItems, ...contextItems, ...namespaceItems],
    [colonItems, gtItems, contextItems, namespaceItems]
  );

  // Objects whose name matches what was typed come first; then the ones the server found by label, image or state.
  /** Opens an object; one on another cluster after switching to it. */
  const openObjectOn = useCallback((cluster: string | undefined, href: string) => {
    if (!cluster || cluster === currentContext) {
      void navigate(href);
      return;
    }
    void switchContext(cluster, queryClient).then((ok) => { if (ok) void navigate(href); });
  }, [currentContext, navigate, queryClient]);

  /** 0 for a row in the namespace in view on this cluster, 1 for any other. */
  const away = useCallback((it: CommandItem) => (
    currentNamespace !== "all" && it.namespace === currentNamespace && (!it.cluster || it.cluster === currentContext) ? 0 : 1
  ), [currentNamespace, currentContext]);

  const resourceItems: CommandItem[] = useMemo(() => {
    // While the typing rests, or this search loads, the objects are an earlier word's
    // answer (the last search's, kept as this one adds to its words): only those whose
    // names match what is typed now show, the ones this search finds again.
    const stale = isSearchSettling || (!allScope && lastSearchShown);
    const found = (allScope ? clusterSearch.results : searchResults)?.filter((r) => !stale || rankText(search.trim(), r.name) !== undefined);
    if (!found || found.length === 0) return [];
    // The current cluster's first among equal matches.
    const order = new Map(contextNames.map((c, i) => [c, c === currentContext ? -1 : i]));
    const items = found.map((r) => {
      const cluster = "cluster" in r ? (r.cluster as string) : undefined;
      const kind = registry.forObject(r.group ? `${r.group}/${r.version}` : r.version, r.kind) ?? registry.resolve(r.kind);
      const state = r.summary ? stateLabel(r.summary) : r.status;
      const problem = r.summary ? problemLabel(r.summary) : "";
      const href = kind ? objectHref(kind, r.namespace, r.name) : resourceDetailHref(r.kind ?? "", r.namespace, r.name);
      return {
        id: `res-${cluster ?? ""}-${r.group ?? ""}-${r.kind}-${r.namespace}-${r.name}`,
        label: r.name,
        description: [r.kind, r.namespace ?? t("palette.clusterScoped"), problem || state].filter(Boolean).join(" · "),
        icon: kind?.icon ?? getKindIcon((r.kind ?? "").toLowerCase()) ?? Box,
        section: "resources" as const,
        kind: r.kind,
        tone: r.summary?.tone,
        cluster,
        namespace: r.namespace ?? undefined,
        onSelect: () => openObjectOn(cluster, href),
      };
    });
    const q = backendQuery.trim();
    const byName = (it: CommandItem) => rankText(q, it.label) ?? { tier: Tier.Subsequence, score: 0 };
    // Among equal matches, the namespace in view first: "web" there before another namespace's "web".
    const ranked = items
      .map((it, index) => ({ it, index, rank: byName(it), here: away(it), at: order.get(it.cluster ?? "") ?? 0 }))
      .sort((a, b) => compareRank(a.rank, b.rank) || a.here - b.here || a.at - b.at || a.index - b.index)
      .map((x) => x.it);
    return ranked;
  }, [allScope, clusterSearch.results, searchResults, isSearchSettling, lastSearchShown, search, registry, backendQuery, contextNames, currentContext, away, openObjectOn]);

  // Clusters that couldn't be searched, said beside their names; and those still answering.
  const clusterNotes: CommandItem[] = useMemo(() => {
    if (!allScope || backendQuery.length < 2) return [];
    // A warning dot, as the switcher marks a cluster that is down; not the cluster's color, which read as healthy.
    const notes: CommandItem[] = clusterSearch.clusters.filter((c) => c.error).map((c) => ({
      id: `cluster-note-${c.cluster}`,
      label: c.cluster,
      description: t("palette.allClusters.couldNot", { why: c.why ? shortWhy(c.why) : searchWhy(c.error ?? "") }),
      icon: Globe,
      section: "resources" as const,
      tone: "warn" as const,
      cluster: c.cluster,
      disabled: true,
      onSelect: () => undefined,
    }));
    const pending = clusterSearch.clusters.filter((c) => c.pending).length;
    if (pending > 0) {
      notes.push({ id: "cluster-note-pending", label: t("palette.allClusters.pending", { count: pending }), icon: Loader2, section: "resources", disabled: true, onSelect: () => undefined });
    }
    return notes;
  }, [allScope, backendQuery, clusterSearch.clusters]);

  // Matched here, so by what is typed now: one an earlier word matched would go when the typing rests.
  // Those in the namespace in view first among equal matches, as objects are.
  const appItems: CommandItem[] = useMemo(() => (allScope ? [] : matchApplications(applications, isSearchSettling ? search : backendQuery, 6, currentNamespace !== "all" ? currentNamespace : undefined)).map((a) => ({
    id: `app-${a.key}`,
    label: a.name,
    description: [t("palette.application"), a.namespace, a.source ? sourceText(a.source) : ""].filter(Boolean).join(" · "),
    icon: Boxes,
    section: "resources" as const,
    tone: a.health === "error" ? "error" : a.health === "warning" ? "warn" : undefined,
    namespace: a.namespace,
    onSelect: () => navigate(appHref(a)),
  })), [allScope, applications, isSearchSettling, search, backendQuery, currentNamespace, navigate]);

  // Applications come before objects unless the best object matches better, or
  // as well in the namespace in view while the best app is in another: there
  // kg-audit-test's badimage app was first, over the badimage pod in view.
  const objectsFirst = useMemo(() => {
    const app = appItems[0];
    const object = resourceItems[0];
    if (!app || !object) return false;
    const q = search.trim();
    const byName = (it: CommandItem) => rankText(q, it.label) ?? { tier: Tier.Subsequence, score: 0 };
    return (compareRank(byName(object), byName(app)) || away(object) - away(app)) < 0;
  }, [appItems, resourceItems, search, away]);

  // Pages come first only when they match better than any object's name:
  // "pods" opens Pods, "api" finds api-gateway before API services.
  const pagesFirst = useMemo(() => {
    const page = rankedNavigation[0]?.rank;
    if (!page) return false;
    // Against what is typed now; the objects may still be for the last search.
    const object = bestRank(search.trim(), [...appItems, ...resourceItems].map((it) => it.label));
    return !object || page.tier < object.tier;
  }, [rankedNavigation, appItems, resourceItems, search]);

  // Recent resources - shown when search is empty and not in prefix mode
  const recentItems: CommandItem[] = useMemo(() => {
    if (search.length > 0) return [];
    // This cluster's: another's object of the same name is another object.
    return recentResources.filter((r) => r.cluster === currentContext).slice(0, 6).map((r) => {
      const k = r.kind ?? "";
      const Icon = getKindIcon(k.toLowerCase()) ?? Box;
      // Detail addresses use "_" for no namespace; cluster-scoped objects have none to show.
      const ns = r.namespace && r.namespace !== "_" && r.namespace !== "-" ? r.namespace : "";
      const kindName = registry.resolve(k)?.kind ?? k;
      return {
        id: `recent-${r.kind}-${r.namespace}-${r.name}`,
        label: r.name,
        description: ns ? `${kindName} · ${ns}` : kindName,
        icon: Icon,
        section: "recent" as const,
        onSelect: () => navigate(r.path),
      };
    });
  }, [recentResources, currentContext, search, navigate, registry]);

  const handleSelect = useCallback(
    (item: CommandItem) => {
      item.onSelect();
      if (item.keepOpen) return;
      setOpen(false);
      changeSearch("");
    },
    [setOpen, changeSearch]
  );

  // Each time the palette opens, start from initialSearch (e.g. "#" when the
  // status bar opens namespace switching) or an empty query.
  useOnChange(open ? `open:${initialSearch ?? ""}` : "closed", (state) => {
    if (state !== "closed") {
      changeSearch(initialSearch || "");
      setEveryCluster(false);
    }
  });

  // What had the focus as the palette opened (the search button, a row),
  // read while rendering: by the time an effect runs, the palette's input
  // has it. Closing gives it back there.
  const [opener, setOpener] = useState<HTMLElement | null>(() => (open ? paletteHandoff.get()?.opener ?? null : null));
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpener(document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null);
  }
  useEffect(() => {
    if (open) window.dispatchEvent(new Event("kubeglass:command-palette-opened"));
  }, [open, initialSearch]);
  useEffect(() => {
    if (!open && opener?.isConnected) opener.focus();
  }, [open, opener]);

  const rankedGroups: Group[] = useMemo(() => {
    const out: Group[] = [];
    const add = (id: string, head: ReactNode, items: CommandItem[]) => {
      if (items.length > 0) out.push({ id, heading: head, items });
    };
    if (isPrefixMode) {
      add("quick", heading(
        isAtPrefix ? t("palette.sections.contexts", { count: quickAccessItems.length }) :
        isHashPrefix ? t("palette.sections.namespaces", { count: quickAccessItems.length }) :
        isGtPrefix ? t("palette.sections.commands", { count: quickAccessItems.length }) :
        /^:\s*alias(es)?\s/i.test(search) ? t("palette.colon.aliases") :
        t("palette.sections.quick"),
      ), quickAccessItems);
      return out;
    }
    if (search.length === 0) {
      add("suggested", heading(t("palette.sections.suggested"), true), contextualItems);
      add("recent", heading(t("palette.sections.recent")), recentItems);
    }
    const pages = () => add("pages", heading(t("palette.sections.navigation")), navigationItems);
    if (pagesFirst) pages();
    if (search.length >= 2) {
      const apps = () => add("apps", heading(t("palette.sections.applications")), appItems);
      if (!objectsFirst) apps();
      add("resources", heading(allScope ? t("palette.allClusters.heading", { count: contextNames.length }) : moreOf ? t("palette.sections.resourcesOf", moreOf) : t("palette.sections.resources")), [...resourceItems, ...clusterNotes]);
      if (objectsFirst) apps();
    }
    if (!pagesFirst) pages();
    add("actions", heading(t("palette.sections.actions")), filteredActions);
    return out;
  }, [isPrefixMode, isAtPrefix, isHashPrefix, isGtPrefix, quickAccessItems, search, contextualItems, recentItems, pagesFirst, navigationItems, appItems, objectsFirst, resourceItems, filteredActions, allScope, clusterNotes, contextNames.length, moreOf]);

  // While the pointer moves over the list, or a press on it is under way, the rows on
  // screen keep their places, and the ones that come later (objects, applications,
  // more rows of a group shown) go below them: no row moves under a click aimed at it
  // ("api" put api-gateway where API services was). Otherwise the ranking's order
  // stands, the best match first, as keys want it. Once the user has picked a row,
  // the rows stay as they were when the pointer leaves, until the next key: sorted
  // again, the pick went out of sight, and Enter opened a row the user couldn't see.
  const [held, setHeld] = useState<{ on: string; groups: { id: string; items: string[] }[] } | null>(null);
  const [aimed, setAimed] = useState(false);
  const holdOn = `${allScope ? "all" : "one"}:${search}`;
  if (aimed && (!held || held.on !== holdOn)) setHeld({ on: holdOn, groups: rankedGroups.map((g) => ({ id: g.id, items: g.items.map((it) => it.id) })) });
  else if (!aimed && held && (!userMoved || held.on !== holdOn)) setHeld(null);
  const groups = useMemo(() => {
    if (!held || held.on !== holdOn) return rankedGroups;
    const placed: Group[] = [];
    // Rows of the groups shown that came since, under one heading of their own (not their group's again).
    const later: CommandItem[] = [];
    for (const shown of held.groups) {
      const now = rankedGroups.find((g) => g.id === shown.id);
      if (!now) continue;
      // In the order they were shown, though a later answer ranks them otherwise.
      const kept = shown.items.flatMap((id) => now.items.filter((it) => it.id === id));
      const added = now.items.filter((it) => !shown.items.includes(it.id));
      if (kept.length > 0) placed.push({ ...now, items: kept });
      later.push(...added);
    }
    const unseen = rankedGroups.filter((g) => !held.groups.some((s) => s.id === g.id));
    const more: Group[] = later.length > 0 ? [{ id: "later", heading: heading(t("palette.sections.more")), items: later }] : [];
    return [...placed, ...unseen, ...more];
  }, [rankedGroups, held, holdOn]);

  // The rows in order: a click on one that just moved under a still pointer waits until they stay put.
  const rowsShown = useMemo(() => groups.map((g) => `${g.id}:${g.items.map((it) => it.id).join(",")}`).join("|"), [groups]);
  const steadyClicks = useSteadyClicks(rowsShown, open);
  const { onPointerMove: pointerMoved, onPointerDown, onListClickCapture, backdropClickCounts } = steadyClicks;
  // A row the pointer moves onto is the user's pick, also while the search settles,
  // when cmdk's pick isn't told from the palette's (the highlight went to row 0 under it).
  const onPointerMove = useCallback((e: React.PointerEvent) => {
    pointerMoved(e);
    if (e.target instanceof Element && e.target.closest("[cmdk-item]")) setUserMoved(true);
  }, [pointerMoved]);
  if (steadyClicks.aiming !== aimed) setAimed(steadyClicks.aiming);

  // The highlighted row is the best match for what was typed, also when
  // results arrive after the typing, until the arrow keys move it.
  const firstId = isSearchSettling ? "" : (groups[0]?.items[0]?.id ?? "");
  const [selected, setSelected] = useState("");
  // A key's search starts with no row of the last one's highlighted. Handed that row, cmdk
  // scrolled to it wherever the new ranking put it (Probe, below the objects for "pro") before
  // it marked the first row, and left the list scrolled down under a pointer over it. cmdk
  // then highlights the first row itself, at the list's top.
  const [selectedFor, setSelectedFor] = useState(search);
  if (selectedFor !== search) {
    setSelectedFor(search);
    setSelected("");
  }
  // Adjusted during render, as useOnChange does: no frame shows the old row.
  const want = !userMoved && firstId ? firstId : undefined;
  if (want && want !== selected) setSelected(want);
  // cmdk scrolls to a row the keys pick, not to one picked here: the best match, first,
  // shows from the list's top (it was left scrolled down, the first row out of sight).
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (want && !aimed) listRef.current?.scrollTo({ top: 0 });
  }, [want, aimed]);
  // The box and the list name the highlighted row as their active descendant. cmdk names
  // the row it finds marked highlighted when it moves the highlight itself (the keys), and
  // nothing when the palette moves it (the first row after a key, the best match after the
  // results): screen readers heard nothing, or the row before. On opening too: what
  // the name depends on was worked out while the palette was closed, with no list.
  useLayoutEffect(() => {
    const list = listRef.current;
    const input = paletteTrapRef.current?.querySelector("[data-palette-input]");
    if (!list || !input) return;
    const row = selected ? list.querySelector(`[cmdk-item][data-value="${CSS.escape(selected)}"]`) : null;
    for (const el of [input, list]) {
      if (row?.id) el.setAttribute("aria-activedescendant", row.id);
      else el.removeAttribute("aria-activedescendant");
    }
  }, [selected, rowsShown, open, paletteTrapRef]);

  /** What the palette opened with; Esc goes back to it before closing. */
  const opening = initialSearch || "";
  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End" || (e.ctrlKey && /^[jknp]$/.test(e.key))) {
      setUserMoved(true);
      return;
    }
    // Tab in the search box searches every cluster, or this one again.
    if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && canSearchAll && !isPrefixMode
      && e.target instanceof HTMLElement && e.target.hasAttribute("data-palette-input")) {
      e.preventDefault();
      setUserMoved(false);
      setEveryCluster((on) => !on);
      return;
    }
    if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    // Esc goes back to what the palette opened with first (":dep", or the
    // "@" that ":ctx" turned into, back to ":"; to an empty box from ⌘K), then closes.
    if (isPrefixMode && search !== opening && search.trim() !== "") {
      changeSearch(opening);
      return;
    }
    setOpen(false);
  }, [isPrefixMode, search, opening, setOpen, changeSearch, canSearchAll]);

  const isSavedCommandsZeroState = isGtPrefix && /^run\b/.test(search.slice(1).trim().toLowerCase()) && (userCommands?.length ?? 0) === 0;
  const trimmedSearch = search.trim();
  // The typing hasn't rested yet, or the search is under way.
  const searching = isSearchSettling || (!isPrefixMode && loading && backendQuery.length >= 2);
  const liveStatus = useMemo(() => {
    if (showSaveDialog) {
      if (editingCmdId) return t("palette.status.editDialog");
      if (collidingCommand) return t("palette.status.updateDialog", { label: collidingCommand.label });
      return t("palette.status.saveDialog");
    }

    // Every cluster: results come cluster by cluster, so say what is in and what is still coming.
    if (allScope && !isSearchSettling) {
      if (trimmedSearch.length < 2) return t("palette.status.allClustersIdle", { count: contextNames.length });
      const pending = clusterSearch.clusters.filter((c) => c.pending).length;
      const found = t("palette.status.allClustersResults", { count: resourceItems.length, query: trimmedSearch });
      return pending ? `${found} ${t("palette.allClusters.pending", { count: pending })}` : found;
    }

    if (searching) {
      return trimmedSearch ? t("palette.status.searchingFor", { query: trimmedSearch }) : t("palette.status.searching");
    }

    if (isSavedCommandsZeroState) return t("palette.status.noSavedCommands");

    const mode = isAtPrefix ? "context" : isHashPrefix ? "namespace" : isGtPrefix ? "command" : isColonPrefix ? "kind" : null;
    if (mode) {
      const modeName = t(`palette.status.modes.${mode}`);
      // A row Enter can't pick isn't a result: it says why nothing can be (":bogus", "#Bad_Name").
      const results = quickAccessItems.filter((it) => !it.disabled).length;
      const note = quickAccessItems.find((it) => it.disabled)?.description;
      if (results > 0) return t("palette.status.modeResults", { mode: modeName, count: results });
      return note ? t("palette.status.modeNote", { mode: modeName, note }) : t("palette.status.modeEmpty", { mode: modeName });
    }

    if (trimmedSearch.length === 0) {
      const summaries: string[] = [];
      if (contextualItems.length > 0) summaries.push(t("palette.status.suggested", { count: contextualItems.length }));
      if (recentItems.length > 0) summaries.push(t("palette.status.recent", { count: recentItems.length }));
      if (navigationItems.length > 0) summaries.push(t("palette.status.pages", { count: navigationItems.length }));
      if (actionItems.length > 0) summaries.push(t("palette.status.actions", { count: actionItems.length }));
      return summaries.length > 0
        ? t("palette.status.quickAccess", { items: summaries.join(", ") })
        : t("palette.status.idle");
    }

    // Every row shown: "deploy" said "No results" with the Deployments page shown and highlighted.
    const rows = groups.reduce((n, g) => n + g.items.filter((it) => !it.disabled).length, 0);
    const results = rows > 0 ? t("palette.status.results", { count: rows, query: trimmedSearch }) : "";
    if (trimmedSearch.length === 1) return results ? `${results} ${t("palette.status.oneMore")}` : t("palette.status.oneMore");
    if (results && moreNote) return `${results} ${moreNote}`;
    return results || t("palette.status.noResults", { query: trimmedSearch });
  }, [
    actionItems.length,
    collidingCommand,
    contextualItems.length,
    editingCmdId,
    isAtPrefix,
    isColonPrefix,
    isGtPrefix,
    isHashPrefix,
    isSavedCommandsZeroState,
    isSearchSettling,
    navigationItems.length,
    quickAccessItems,
    recentItems.length,
    resourceItems.length,
    searching,
    showSaveDialog,
    trimmedSearch,
    allScope,
    clusterSearch.clusters,
    contextNames.length,
    groups,
    moreNote,
  ]);

  if (!open) return null;

  return (
    <div ref={paletteTrapRef} className={PALETTE_ROOT} role="dialog" aria-modal="true" aria-label={t("palette.label")} onPointerMove={onPointerMove} onPointerDown={onPointerDown} onPointerUp={steadyClicks.onPointerUp} onPointerCancel={steadyClicks.onPointerCancel} {...{ [HOLDS_NO_CHANGE]: "" }}>
      {/* Overlay; already in place when the loading box stood in for the palette. */}
      <div
        className={cn(PALETTE_BACKDROP, !continued && "animate-fade-in")}
        aria-hidden="true"
        onClick={(e) => { if (backdropClickCounts(e)) setOpen(false); }}
      />

      {/* Palette */}
      <p id={instructionsId} className="sr-only">
        {t("palette.srHelp")}
        {canSearchAll && sentenceGap() + t("palette.srHelpAllClusters")}
      </p>
      <div id={statusId} className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveStatus}
      </div>
      <Command
        className={cn(PALETTE_FRAME, !continued && "animate-slide-down")}
        label={t("palette.label")}
        shouldFilter={false}
        loop
        value={selected}
        onValueChange={(v) => {
          setSelected(v);
          // The pointer or a key picked another row; cmdk's own picks are the first row.
          if (firstId && v !== firstId) setUserMoved(true);
        }}
        onKeyDown={onKeyDown}
      >
        {/* Input */}
        <div className={PALETTE_INPUT_ROW}>
          {loading || isSearchSettling ? (
            <Loader2 className="w-5 h-5 text-accent animate-spin shrink-0" />
          ) : isAtPrefix ? (
            <Globe className="w-5 h-5 text-accent shrink-0" />
          ) : isHashPrefix ? (
            <Hash className="w-5 h-5 text-accent shrink-0" />
          ) : isPrefixMode ? (
            <ChevronRight className="w-5 h-5 text-accent shrink-0" />
          ) : (
            <Search className="w-5 h-5 text-content-tertiary shrink-0" />
          )}
          {/* eslint-disable jsx-a11y/no-autofocus */}
          <PaletteInput
            data-palette-input=""
            value={search}
            onValueChange={changeSearch}
            placeholders={
              isAtPrefix ? [t("palette.placeholder.context")] :
              isHashPrefix ? [t("palette.placeholder.namespace")] :
              isColonPrefix ? [t("palette.placeholder.quick")] :
              isGtPrefix ? [t("palette.placeholder.command")] :
              allScope ? [t("palette.placeholder.allClusters"), t("common.searchPlaceholder")] :
              // The footer lists the prefixes, so a narrow box can do without them.
              [t("palette.placeholder.default"), t("topBar.searchPlaceholder"), t("common.searchPlaceholder")]
            }
            className={PALETTE_INPUT}
            aria-describedby={`${instructionsId} ${statusId}`}
            aria-expanded={true}
            autoFocus
          />
          {/* eslint-enable jsx-a11y/no-autofocus */}
          {/* What the search covers; Tab in the box does the same. */}
          {canSearchAll && !isPrefixMode && (
            <button
              type="button"
              onClick={() => {
                setUserMoved(false);
                setEveryCluster(!everyCluster);
                document.querySelector<HTMLInputElement>("[data-palette-input]")?.focus();
              }}
              aria-pressed={everyCluster}
              aria-keyshortcuts="Tab"
              title={t("palette.scope.hint")}
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
                everyCluster ? "border-accent bg-accent-muted text-accent" : "border-border text-content-secondary hover:text-content",
              )}
            >
              <Layers className="size-3.5" aria-hidden />
              {/* On a phone the icon alone, so the box keeps room to type. */}
              <span className="sr-only sm:not-sr-only">{everyCluster ? t("palette.scope.all") : t("palette.scope.current")}</span>
              <Kbd className="border-current/30 pointer-coarse:hidden" aria-hidden>{/* i18n-ignore */}Tab</Kbd>
            </button>
          )}
          {/* A touch screen has no Esc key. */}
          <Kbd className="shrink-0 text-content-tertiary pointer-coarse:hidden">{/* i18n-ignore */}
            ESC
          </Kbd>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="hidden shrink-0 rounded-md px-2 py-1.5 text-sm text-accent hover:bg-surface-inset pointer-coarse:inline-flex"
          >
            {t("common.cancel")}
          </button>
        </div>

        {/* Results */}
        {/* While the typing settles, the box's spinner and the status for screen readers say so; a row saying it here moved every row below it when it went. */}
        <Command.List
          ref={listRef}
          className="max-h-[50vh] sm:max-h-[360px] overflow-y-auto p-2"
          onClickCapture={onListClickCapture}
          onPointerLeave={steadyClicks.onListPointerLeave}
        >
          <Command.Empty className="py-8 text-center text-sm text-content-tertiary" role="status">
            {/* What the search finds comes below; until then "No results" isn't so. */}
            {searching ? (
              <div className="flex items-center justify-center gap-2">
                <Loader2 className="size-4 animate-spin text-accent" aria-hidden />
                {trimmedSearch ? t("palette.status.searchingFor", { query: trimmedSearch }) : t("palette.status.searching")}
              </div>
            ) : isSavedCommandsZeroState ? (
              <div className="flex flex-col items-center gap-3 px-4">
                <TerminalSquare className="w-8 h-8 opacity-30" />
                <div className="text-content font-medium">{t("palette.savedEmpty.emptyTitle")}</div>
                <div className="max-w-sm text-xs leading-relaxed">
                  {t("palette.savedEmpty.emptyBody")} <Kbd>&gt;</Kbd>.
                </div>
                <button
                  type="button"
                  onClick={() => { resetSaveDialog(); setShowSaveDialog(true); }}
                  className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-contrast hover:bg-accent/90 transition-colors"
                >
                  {t("palette.savedEmpty.emptyAction")}
                </button>
                <div className="rounded-lg border border-border bg-surface-inset px-3 py-2 text-left text-xs text-content-secondary">
                  {t("palette.savedEmpty.example")} <span className="font-mono">{/* i18n-ignore */}kubectl get pods -A --sort-by=.metadata.creationTimestamp</span>
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center gap-3">
                <Search className="w-8 h-8 opacity-20" />
                <div>{t("palette.noResults")}</div>
                <div className="text-xs space-y-1">
                  <div>{t("palette.hint.try")} <Kbd>:</Kbd> {t("palette.hint.kinds")}</div>
                  <div><Kbd>@</Kbd> {t("palette.hint.context")} <Kbd>#</Kbd> {t("palette.hint.namespace")}</div>
                </div>
              </div>
            )}
          </Command.Empty>

          {groups.map((g) => (
            <Command.Group key={g.id} heading={g.heading}>
              {g.items.map((item) => (
                <CommandItemRow key={item.id} item={item} active={item.id === selected} onSelect={handleSelect} search={search} />
              ))}
              {/* Under the objects it is about, not under the pages and actions after them. */}
              {g.id === "resources" && moreNote && (
                <p className="px-3 py-2 text-xs text-content-tertiary">{moreNote}</p>
              )}
            </Command.Group>
          ))}

          {(scopeNote || clusterScopeNote) && (
            <p className="px-3 py-2 text-xs text-content-tertiary">{scopeNote || clusterScopeNote}</p>
          )}

          {/* Hint when search is 1 char - resources need 2+ */}
          {!isPrefixMode && search.length === 1 && (
            <div className="py-3 text-center text-xs text-content-tertiary">
              {t("palette.minChars")}
            </div>
          )}
        </Command.List>

        {/* Footer: keys for a keyboard, the prefixes for everyone. */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2.5 border-t border-border text-xs text-content-tertiary">
          <div className="flex items-center gap-3 pointer-coarse:hidden">
            <span className="inline-flex items-center gap-1">
              <Kbd>↑↓</Kbd>
              {t("palette.footer.navigate")}
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd>↵</Kbd>
              {t("palette.footer.select")}
            </span>
          </div>
          <div className="mx-1 h-3 w-px bg-border max-sm:hidden pointer-coarse:hidden" />
          <div className="flex items-center gap-2.5 sm:ml-auto pointer-fine:max-sm:hidden">
            <span className="inline-flex items-center gap-1">
              <Kbd className="text-accent">:</Kbd>
              <span>{t("palette.footer.kinds")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd className="text-accent-purple">{">"}</Kbd>
              <span>{t("palette.footer.commands")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd className="text-accent-teal">@</Kbd>
              <span>{t("palette.footer.context")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <Kbd className="text-accent-amber">#</Kbd>
              <span>{t("palette.footer.namespace")}</span>
            </span>
          </div>
        </div>
      </Command>

      <Dialog
        open={showSaveDialog}
        onClose={resetSaveDialog}
        title={editingCmdId ? t("palette.save.editTitle") : collidingCommand ? t("palette.save.updateTitle") : t("palette.save.title")}
        description={
          editingCmdId
            ? t("palette.save.editDescription")
            : collidingCommand
              ? t("palette.save.existsDescription", { label: collidingCommand.label })
              : t("palette.save.description")
        }
        size="sm"
      >
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (saveLabel.trim() && saveCmd.trim()) submitSaveDialog();
          }}
        >
          <div>
            <label htmlFor="save-cmd-label" className="text-xs text-content-tertiary block mb-1">{t("palette.save.name")}</label>
            <input
              id="save-cmd-label"
              type="text"
              maxLength={100}
              value={saveLabel}
              onChange={(e) => setSaveLabel(e.target.value)}
              placeholder={t("palette.save.namePlaceholder")}
              className="kg-input w-full px-2 py-1.5 text-sm"
            />
          </div>
          <div>
            <label htmlFor="save-cmd-command" className="text-xs text-content-tertiary block mb-1">{t("palette.save.command")}</label>
            <input
              id="save-cmd-command"
              type="text"
              maxLength={1000}
              value={saveCmd}
              onChange={(e) => setSaveCmd(e.target.value)}
              /* i18n-ignore */ placeholder="kubectl get pods -A"
              className="kg-input w-full px-2 py-1.5 text-sm font-mono"
            />
          </div>
          <div>
            <label htmlFor="save-cmd-desc" className="text-xs text-content-tertiary block mb-1">{t("palette.save.descriptionLabel")} <span>{t("palette.save.optional")}</span></label>
            <input
              id="save-cmd-desc"
              type="text"
              maxLength={200}
              value={saveDesc}
              onChange={(e) => setSaveDesc(e.target.value)}
              placeholder={t("palette.save.descriptionPlaceholder")}
              className="kg-input w-full px-2 py-1.5 text-sm"
            />
          </div>
          {collidingCommand && !editingCmdId && (
            <div className="rounded-lg border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-content-secondary">
              {t("palette.save.exists")}
            </div>
          )}
          {/* Key hints; a touch screen has the buttons below. */}
          <div className="text-xs text-content-tertiary pointer-coarse:hidden">
            <Kbd>↵</Kbd> {t("palette.footer.save")}
            {" · "}
            <Kbd>{/* i18n-ignore */}Esc</Kbd> {t("palette.footer.cancel")}
          </div>
        </form>
        <Dialog.Footer>
          <button
            type="button"
            onClick={resetSaveDialog}
            className="px-3 py-1.5 text-xs rounded-lg hover:bg-surface-inset text-content-secondary"
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={submitSaveDialog}
            disabled={!saveLabel.trim() || !saveCmd.trim()}
            className="px-3 py-1.5 text-xs rounded-lg bg-accent text-accent-contrast hover:bg-accent/90 disabled:opacity-50"
          >
            {editingCmdId ? t("palette.save.update") : collidingCommand ? t("palette.save.replace") : t("palette.save.save")}
          </button>
        </Dialog.Footer>
      </Dialog>
    </div>
  );
}

export const CommandPalette = memo(CommandPaletteBase);

/** A single selectable row inside the command palette list. Memoized to avoid re-renders during typing. */
const CommandItemRow = memo(function CommandItemRow({
  item,
  onSelect,
  search,
}: {
  item: CommandItem;
  /**
   * Whether it is the highlighted row. Not read here: it is there to force the
   * two rows whose highlight changed to re-render in the commit that moves it,
   * so cmdk, which scrolls to and names the row marked highlighted in that
   * commit, finds the new row and not the one before. The keys test in
   * e2e/command-palette.spec.ts fails without it; jsdom re-renders every row
   * anyway, so no unit test can.
   */
  active: boolean;
  onSelect: (item: CommandItem) => void;
  search?: string;
}) {
  const Icon = item.icon;
  const isActive = item.description?.startsWith("●");
  const highlightEnabled = useAppStore((s) => s.cmdkHighlightMatches);
  const kindBadgesEnabled = useAppStore((s) => s.cmdkKindBadges);
  const query = (highlightEnabled && search) ? search.replace(/^[:>@#]/, "") : "";

  return (
    <Command.Item
      value={item.id}
      onSelect={() => onSelect(item)}
      disabled={item.disabled}
      className={cn(
        "flex items-center gap-3 px-3 py-2.5 rounded-lg",
        item.disabled ? "cursor-default" : "cursor-pointer",
        "text-sm text-content-secondary",
        "data-[selected=true]:bg-accent-muted data-[selected=true]:text-accent",
        "transition-colors duration-100 group/item",
        isActive && "bg-accent-muted/40"
      )}
    >
      <div className={cn(
        "flex items-center justify-center w-7 h-7 rounded-md shrink-0 transition-colors duration-100",
        "bg-surface-inset group-data-[selected=true]/item:bg-accent-muted",
        isActive && "bg-accent-muted"
      )}>
        <Icon className={cn(
          "w-4 h-4 shrink-0 transition-colors duration-100",
          isActive ? "text-accent" : "text-content-tertiary group-data-[selected=true]/item:text-accent"
        )} />
      </div>
      {item.tone ? (
        <span className={cn("size-2 shrink-0 rounded-full", TONE_DOT[item.tone])} aria-hidden="true" />
      ) : kindBadgesEnabled && item.kind && (
        <span className={cn(
          "w-2 h-2 rounded-full shrink-0",
          KIND_DOT_BG[item.kind.toLowerCase()] ?? "bg-content-tertiary"
        )} />
      )}
      <div className="flex-1 min-w-0">
        <div className="truncate flex items-center gap-2">
          {item.disabled && item.cluster ? <ClusterTag name={item.cluster} dot={false} className="text-content" /> : query ? <HighlightedText text={item.label} query={query} /> : item.label}
          {isActive && (
            <span className="w-1.5 h-1.5 rounded-full bg-accent shrink-0" />
          )}
        </div>
        {/* Two lines on a phone, which has no tooltips; one, with a tooltip, otherwise. */}
        {item.description && (
          <div title={item.description.replace("● ", "")} className={cn(
            "text-xs mt-0.5 max-sm:line-clamp-2 sm:truncate",
            isActive ? "text-accent" : "text-content-tertiary"
          )}>
            {isActive ? item.description.replace("● ", "") : item.description}
          </div>
        )}
      </div>
      {/* The object's cluster, in a search of every cluster. */}
      {item.cluster && !item.disabled && <ClusterTag pill name={item.cluster} className="max-w-[45%] shrink-0" />}
      {/* The keys that do the same from anywhere; a touch screen has none. */}
      {item.shortcut && (
        <span className="hidden shrink-0 items-center gap-0.5 pointer-fine:flex" aria-hidden="true">
          {item.shortcut.map((k) => (
            <Kbd key={k} className="text-content-tertiary">{k}</Kbd>
          ))}
        </span>
      )}
      <ChevronRight className={cn("w-3.5 h-3.5 shrink-0 opacity-0 group-data-[selected=true]/item:opacity-40 transition-opacity text-accent", item.shortcut && "pointer-fine:hidden")} />
    </Command.Item>
  );
})
