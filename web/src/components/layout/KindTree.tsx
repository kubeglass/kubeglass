// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The Resources part of the sidebar: every kind the cluster serves, in
 * categories that open and close (and stay that way), with custom resources
 * grouped by API group.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Box, ChevronRight, FileKey, HardDrive, Hexagon, Network, Server, UserCog } from "lucide-react";
import { type ElementType, memo, useCallback, useMemo, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router";

import { t } from "@/i18n";
import { listHref, parseResourcePath, RESOURCES_PATH } from "@/kinds/paths";
import type { SidebarGroup } from "@/kinds/registry";
import type { Category, KindDef } from "@/kinds/types";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { prefetchObjects } from "@/kinds/useObjects";
import { usedAllowedNamespaces } from "@/lib/allowed-namespaces";
import { isDemoMode } from "@/lib/api";
import { appStorage } from "@/lib/app-storage";
import { cn } from "@/lib/utils";
import { preloadRoute } from "@/pages/routes";
import { useAppStore } from "@/stores/appStore";

const CATEGORY_ICON: Record<Category, ElementType> = {
  workloads: Box,
  network: Network,
  storage: HardDrive,
  config: FileKey,
  access: UserCog,
  cluster: Server,
  custom: Hexagon,
};

const OPEN_KEY = "kg.sidebar.open";

function loadOpen(): Set<string> {
  try {
    const raw = appStorage.getItem(OPEN_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : ["workloads"]);
  } catch {
    return new Set(["workloads"]);
  }
}

const groupId = (g: SidebarGroup) => (g.group ? `custom:${g.group}` : g.category);

export const KindTree = memo(function KindTree({ narrow, attention }: { narrow: boolean; attention: Record<string, "warn" | "error"> }) {
  const registry = useKindRegistry();
  const groups = useMemo(() => registry.sidebar(), [registry]);
  const location = useLocation();
  const navigate = useNavigate();
  const activeKind = useMemo(() => {
    if (!location.pathname.startsWith(`${RESOURCES_PATH}/`)) return undefined;
    const addr = parseResourcePath(location.pathname.slice(RESOURCES_PATH.length + 1));
    return addr ? registry.resolve(addr.kindName) : undefined;
  }, [location.pathname, registry]);

  const [saved, setSaved] = useState(loadOpen);
  // Opening a kind from anywhere opens its category, so you can see where
  // you are, until you open or close a category yourself on that page.
  const [toggledOn, setToggledOn] = useState<KindDef | undefined>();
  const open = useMemo(() => {
    if (!activeKind || toggledOn === activeKind) return saved;
    const g = groups.find((x) => x.kinds.includes(activeKind));
    if (!g) return saved;
    const ids = activeKind.category === "custom" ? ["custom", groupId(g)] : [groupId(g)];
    return ids.every((id) => saved.has(id)) ? saved : new Set([...saved, ...ids]);
  }, [saved, activeKind, toggledOn, groups]);
  const toggle = useCallback((id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id); else next.add(id);
    try { appStorage.setItem(OPEN_KEY, JSON.stringify([...next])); } catch { /* storage full or blocked */ }
    setSaved(next);
    setToggledOn(activeKind);
  }, [open, activeKind]);

  const builtin = groups.filter((g) => g.category !== "custom");
  const custom = groups.filter((g) => g.category === "custom");

  if (narrow) {
    // Icons only: each category opens its first kind.
    const categories = [...builtin, ...(custom.length ? [{ category: "custom" as const, kinds: custom.flatMap((g) => g.kinds) }] : [])];
    return (
      <div className="space-y-0.5">
        {categories.map((g) => {
          const Icon = CATEGORY_ICON[g.category];
          const active = activeKind?.category === g.category;
          const first = g.kinds[0];
          // As the open tree draws it: amber for a warning, red for an error.
          const dot = worst(g.kinds, attention);
          const label = t(`kindCategory.${g.category}`);
          return (
            <button
              key={g.category}
              type="button"
              onClick={() => { if (first) void navigate(listHref(first)); }}
              title={label}
              aria-label={dot ? t("sidebar.needsAttention", { name: label }) : label}
              className={cn("relative flex h-8 w-full items-center justify-center rounded-md", active ? "bg-accent-muted text-accent" : "text-content-tertiary hover:bg-surface-inset hover:text-content")}
            >
              <Icon className="size-4" aria-hidden />
              {dot && <span className={cn("absolute top-1.5 right-1.5 size-1.5 rounded-full", dot === "error" ? "bg-status-error" : "bg-status-warning")} aria-hidden />}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-0.5">
      {builtin.map((g) => (
        <Category
          key={g.category}
          id={g.category}
          label={t(`kindCategory.${g.category}`)}
          icon={CATEGORY_ICON[g.category]}
          open={open.has(g.category)}
          onToggle={toggle}
          dot={worst(g.kinds, attention)}
        >
          {g.kinds.map((k) => <KindLink key={k.id} kind={k} active={k === activeKind} dot={attention[k.id]} />)}
        </Category>
      ))}
      {custom.length > 0 && (
        <Category id="custom" label={t("kindCategory.custom")} icon={Hexagon} open={open.has("custom")} onToggle={toggle}>
          {custom.map((g) => (
            <Category key={g.group} id={groupId(g)} label={g.group!} open={open.has(groupId(g))} onToggle={toggle} nested>
              {g.kinds.map((k) => <KindLink key={k.id} kind={k} active={k === activeKind} nested />)}
            </Category>
          ))}
        </Category>
      )}
    </div>
  );
});

function worst(kinds: KindDef[], attention: Record<string, "warn" | "error">): "warn" | "error" | undefined {
  let out: "warn" | "error" | undefined;
  for (const k of kinds) {
    if (attention[k.id] === "error") return "error";
    if (attention[k.id] === "warn") out = "warn";
  }
  return out;
}

function Category({ id, label, icon: Icon, open, onToggle, dot, nested, children }: {
  id: string;
  label: string;
  icon?: ElementType;
  open: boolean;
  onToggle: (id: string) => void;
  dot?: "warn" | "error";
  nested?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={() => onToggle(id)}
        aria-expanded={open}
        className={cn(
          "group flex h-8 w-full items-center gap-2.5 rounded-md px-2 text-left text-[0.8125rem] font-medium text-content-secondary hover:bg-surface-inset hover:text-content",
          nested && "h-7 pl-8 font-normal text-xs",
        )}
      >
        {Icon && <Icon className="size-4 shrink-0 text-content-tertiary group-hover:text-content-secondary" aria-hidden />}
        <span className="min-w-0 flex-1 truncate" title={label}>{label}</span>
        {!open && dot && <span className={cn("size-1.5 shrink-0 rounded-full", dot === "error" ? "bg-status-error" : "bg-status-warning")} aria-hidden />}
        <ChevronRight className={cn("size-3.5 shrink-0 text-content-tertiary transition-transform", open && "rotate-90")} aria-hidden />
      </button>
      {open && <div className="mt-0.5 space-y-px">{children}</div>}
    </div>
  );
}

const KindLink = memo(function KindLink({ kind, active, dot, nested }: { kind: KindDef; active: boolean; dot?: "warn" | "error"; nested?: boolean }) {
  const queryClient = useQueryClient();
  const warm = () => {
    if (isDemoMode()) return;
    preloadRoute(listHref(kind)).catch(() => undefined);
    const { currentNamespace, currentContext, allowedNamespacesByContext } = useAppStore.getState();
    void prefetchObjects(queryClient, kind, currentNamespace, usedAllowedNamespaces(allowedNamespacesByContext[currentContext]) ?? []);
  };
  return (
    <NavLink
      to={listHref(kind)}
      onMouseEnter={warm}
      onFocus={warm}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex h-7 items-center gap-2 rounded-md pr-2 text-[0.8125rem]",
        nested ? "pl-11" : "pl-8",
        active ? "bg-accent-muted font-medium text-accent" : "text-content-secondary hover:bg-surface-inset hover:text-content",
      )}
    >
      <span className="min-w-0 flex-1 truncate" title={kind.label()}>{kind.label()}</span>
      {dot && <span className={cn("size-1.5 shrink-0 rounded-full", dot === "error" ? "bg-status-error" : "bg-status-warning")} aria-label={t(dot === "error" ? "sidebar.issuesDetected" : "sidebar.warnings")} />}
    </NavLink>
  );
});
