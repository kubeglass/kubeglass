// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The server's relationship tree for an object (GET /api/v1/xray/...): its
 * owners up the chain, what it owns, the Services that select it, the node
 * it runs on, what it mounts. Each name opens that object.
 */
import {
  ArrowLeftRight,
  Box,
  ChevronDown,
  ChevronRight,
  CircleDot,
  Container,
  Database,
  Globe,
  HardDrive,
  Layers,
  Network,
  Server,
  Split,
  Timer,
} from "lucide-react";
import { memo, useState } from "react";

import type { XrayNode } from "@/hooks/resources/useXray";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { DrillableLink } from "./DrillableLink";

const KIND_ICONS: Record<string, React.ElementType> = {
  Pod: Box,
  Deployment: Layers,
  ReplicaSet: Split,
  StatefulSet: Container,
  DaemonSet: CircleDot,
  Job: Timer,
  CronJob: Timer,
  Service: Network,
  Ingress: ArrowLeftRight,
  Node: Server,
  PersistentVolumeClaim: HardDrive,
  PersistentVolume: Database,
  Endpoints: Globe,
  HorizontalPodAutoscaler: Split,
};

const STATUS_DOT: Record<XrayNode["status"], string> = {
  ok: "bg-status-success",
  warning: "bg-status-warning",
  error: "bg-status-error",
  inactive: "bg-content-tertiary/50",
  unknown: "bg-content-tertiary/50",
};

/** Relationship names the server sends, in words. */
const RELATIONS = new Set([
  "backend", "bound-to", "endpoints", "mounts", "owned", "owner", "routes-to", "runs-on",
  "scheduled-on", "selected-by", "selects", "selects-pod", "targets", "tls-secret", "volume-claim",
]);

function relationText(rel: string): string {
  return RELATIONS.has(rel) ? t(`relationTree.rel.${rel}`) : rel;
}

const TreeNode = memo(function TreeNode({ node, depth, rootNamespace }: { node: XrayNode; depth: number; rootNamespace?: string }) {
  const [expanded, setExpanded] = useState(depth < 3);
  const hasChildren = (node.children?.length ?? 0) > 0;
  const Icon = KIND_ICONS[node.kind] ?? Box;
  const self = node.relationship === "self";

  return (
    <li>
      <div className="flex min-w-0 items-center gap-2 rounded-md py-1 pr-2 hover:bg-surface-inset/60" style={{ paddingLeft: `${depth * 18 + 4}px` }}>
        {hasChildren ? (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            aria-expanded={expanded}
            aria-label={expanded ? t("relationTree.collapse", { name: node.name }) : t("relationTree.expand", { name: node.name })}
            className="rounded p-0.5 text-content-tertiary hover:text-content"
          >
            {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          </button>
        ) : (
          <span className="w-[18px] shrink-0" />
        )}
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[node.status] ?? STATUS_DOT.unknown)} title={node.status} />
        <Icon className="h-3.5 w-3.5 shrink-0 text-content-tertiary" aria-hidden="true" />
        <span className="shrink-0 text-xs text-content-tertiary">{node.kind}</span>
        {self ? (
          <span className="truncate font-mono text-xs font-medium text-content">{node.name}</span>
        ) : (
          <DrillableLink kind={node.kind} name={node.name} namespace={node.namespace ?? ""} truncate />
        )}
        {node.namespace && node.namespace !== rootNamespace && (
          <span className="shrink-0 font-mono text-xs text-content-tertiary">{node.namespace}</span>
        )}
        {!self && node.relationship && (
          <span className="ml-auto shrink-0 text-xs text-content-tertiary">{relationText(node.relationship)}</span>
        )}
      </div>
      {expanded && hasChildren && (
        <ul>
          {node.children!.map((child, i) => (
            <TreeNode key={`${child.kind}/${child.namespace ?? ""}/${child.name}/${i}`} node={child} depth={depth + 1} rootNamespace={rootNamespace} />
          ))}
        </ul>
      )}
    </li>
  );
});

export const RelationTree = memo(function RelationTree({ node }: { node: XrayNode }) {
  return (
    <ul aria-label={t("relationTree.label")}>
      <TreeNode node={node} depth={0} rootNamespace={node.namespace} />
    </ul>
  );
});
