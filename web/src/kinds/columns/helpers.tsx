// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { type ComponentProps, createContext, type ReactNode, use } from "react";
import { Link } from "react-router";

import { AgeText } from "@/components/shared/AgeText";
import { hrefFor } from "@/kinds/paths";
import type { Column, KubeObject, ListData, Row } from "@/kinds/types";
import { withCluster } from "@/lib/list-clusters";
import { cn } from "@/lib/utils";

export const ListDataContext = createContext<ListData>({});

/**
 * The cluster of the row a cell is in, when it is another cluster's than
 * the current one (a list that shows several): links in the cell open the
 * object on that cluster (?ctx=), as the row's name does.
 */
export const RowClusterContext = createContext<string | undefined>(undefined);

/** href on the cell's row's cluster. */
export function useRowHref(href: string): string;
export function useRowHref(href: string | undefined): string | undefined;
export function useRowHref(href: string | undefined): string | undefined {
  const cluster = use(RowClusterContext);
  return href && withCluster(href, cluster);
}

export function useListData(): ListData {
  return use(ListDataContext);
}

/** A value at a dotted path, e.g. get(obj, "spec.replicas"). */
export function get(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export const str = (obj: unknown, path: string): string => {
  const v = get(obj, path);
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
};

export const num = (obj: unknown, path: string): number | undefined => {
  const v = get(obj, path);
  return typeof v === "number" ? v : undefined;
};

export const Muted = ({ children }: { children?: ReactNode }) => <span className="text-content-tertiary">{children ?? "–"}</span>;

export const Mono = ({ children, className }: { children: ReactNode; className?: string }) => (
  <span className={cn("block truncate font-mono text-xs", className)}>{children}</span>
);

/** A link in a cell, on the row's cluster (RowClusterContext). */
export function CellLink({ to, ...rest }: ComponentProps<typeof Link> & { to: string }) {
  return <Link to={useRowHref(to)} {...rest} />;
}

/** A link to another object that sits above the row's own link. */
export function ObjectLink({ kind, apiVersion, namespace, name, children }: { kind: string; apiVersion?: string; namespace?: string; name: string; children?: ReactNode }) {
  const href = useRowHref(hrefFor({ kind, apiVersion, namespace, name }));
  const label = children ?? name;
  if (!href) return <span className="block truncate">{label}</span>;
  return (
    <Link to={href} className="kg-list-above block max-w-full truncate font-mono text-xs text-content-link hover:underline">
      {label}
    </Link>
  );
}

export function Age({ ts }: { ts: string | undefined }) {
  return ts ? <AgeText date={ts} className="tabular-nums text-content-secondary" /> : <Muted />;
}

/** "3/3" with the ready count highlighted when it falls short. */
export function Ratio({ ready, total }: { ready: number | undefined; total: number | undefined }) {
  if (total === undefined) return <Muted />;
  const r = ready ?? 0;
  return <span className={cn("tabular-nums", r < total && "text-status-warning")}>{r}/{total}</span>;
}

/** Container images, shortened to name:tag, all of them in the tooltip. */
export function images(obj: KubeObject, path = "spec.template.spec.containers"): string[] {
  const cs = get(obj, path);
  return Array.isArray(cs) ? cs.map((c) => str(c, "image")).filter(Boolean) : [];
}

export function Images({ list }: { list: string[] }) {
  if (list.length === 0) return <Muted />;
  const short = list.map((i) => i.split("/").slice(-1)[0]!);
  return (
    <span className="kg-list-above block truncate font-mono text-xs text-content-secondary" title={list.join("\n")}>
      {short[0]}
      {short.length > 1 && <span className="text-content-tertiary"> +{short.length - 1}</span>}
    </span>
  );
}

/** "app=web, tier=api" for a label selector's matchLabels. */
export function selectorText(sel: unknown): string {
  const ml = get(sel, "matchLabels");
  const labels = ml && typeof ml === "object" ? Object.entries(ml as Record<string, string>).map(([k, v]) => `${k}=${v}`) : [];
  const exprs = get(sel, "matchExpressions");
  const n = Array.isArray(exprs) ? exprs.length : 0;
  return [...labels, ...(n ? [`+${n}`] : [])].join(", ");
}

type ColumnSpec<T extends KubeObject> = Omit<Column<T>, "header"> & { header: () => string };

/** Defines a column; a helper so column lists stay compact. */
export function col<T extends KubeObject = KubeObject>(spec: ColumnSpec<T>): Column<T> {
  return spec;
}

export type { Column, KubeObject, ListData, Row };
