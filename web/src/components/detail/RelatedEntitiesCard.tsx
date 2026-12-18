// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What an object is connected to: the server's relationship tree (owners,
 * what it owns, the Services that select it, its node) and what its spec
 * refers to (ConfigMaps, Secrets, claims, service accounts).
 */
import {
  Box,
  GitBranch,
  Lock,
  Network,
  Server,
  Shield,
} from "lucide-react";
import { memo, useMemo } from "react";

import type { XrayNode } from "@/hooks/resources/useXray";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";

import { DrillableLink } from "./DrillableLink";
import { RelationTree } from "./RelationTree";
import type { AnyKubeResource } from "./shared";
interface RelatedEntity {
  kind: string;
  name: string;
  namespace: string;
  /** How the object relates to this one; a key under relatedEntities.relation. */
  relation: "ownedBy" | "uses" | "mounts" | "envFrom" | "boundTo" | "routesTo";
  icon: React.ElementType;
  category: "owner" | "dependent" | "config" | "network" | "storage";
}

interface Props {
  kind: string;
  namespace: string;
  resourceData: AnyKubeResource;
  /** The relationship tree, when the server has one. It shows the owners, so the list leaves them out. */
  tree?: XrayNode | null;
  /** The tree is still loading: its place is held, so the card doesn't grow when it arrives. */
  treePending?: boolean;
}

const CATEGORY_CONFIG: Record<string, { label: string; icon: React.ElementType; color: string }> = {
  owner: { get label() { return t("relatedEntities.ownedBy"); }, icon: GitBranch, color: "text-accent" },
  dependent: { get label() { return t("relatedEntities.manages"); }, icon: Box, color: "text-accent-purple" },
  config: { get label() { return t("relatedEntities.references"); }, icon: Lock, color: "text-accent-amber" },
  network: { get label() { return t("relatedEntities.network"); }, icon: Network, color: "text-accent-teal" },
  storage: { get label() { return t("relatedEntities.storage"); }, icon: Server, color: "text-accent-purple" },
};

function extractRelations(kind: string, namespace: string, resource: AnyKubeResource): RelatedEntity[] {
  const relations: RelatedEntity[] = [];
  const r = resource as unknown as Record<string, Record<string, unknown>>;

  // Owner references
  const owners = Array.isArray(r.metadata?.ownerReferences) ? r.metadata.ownerReferences as Array<{ kind: string; name: string }> : [];
  for (const owner of owners) {
    if (owner.kind && owner.name) {
      relations.push({
        kind: owner.kind,
        name: owner.name,
        namespace,
        relation: "ownedBy",
        icon: GitBranch,
        category: "owner",
      });
    }
  }

  // Pod -> ServiceAccount
  if (kind === "pod" && typeof r.spec?.serviceAccountName === "string") {
    relations.push({
      kind: "ServiceAccount",
      name: r.spec.serviceAccountName,
      namespace,
      relation: "uses",
      icon: Shield,
      category: "config",
    });
  }

  // Pod -> ConfigMap refs, Secret refs, PVC refs
  if (kind === "pod" || kind === "deployment" || kind === "statefulset" || kind === "daemonset") {
    const template = kind === "pod" ? r.spec : (r.spec?.template as Record<string, unknown>)?.spec as Record<string, unknown> | undefined;
    if (template) {
      // Volumes
      const volumes = Array.isArray(template.volumes) ? template.volumes as Array<Record<string, unknown>> : [];
      for (const vol of volumes) {
        if (vol.configMap && typeof (vol.configMap as Record<string, unknown>).name === "string") {
          relations.push({
            kind: "ConfigMap",
            name: (vol.configMap as Record<string, unknown>).name as string,
            namespace,
            relation: "mounts",
            icon: Lock,
            category: "config",
          });
        }
        if (vol.secret && typeof (vol.secret as Record<string, unknown>).secretName === "string") {
          relations.push({
            kind: "Secret",
            name: (vol.secret as Record<string, unknown>).secretName as string,
            namespace,
            relation: "mounts",
            icon: Lock,
            category: "config",
          });
        }
        if (vol.persistentVolumeClaim && typeof (vol.persistentVolumeClaim as Record<string, unknown>).claimName === "string") {
          relations.push({
            kind: "PersistentVolumeClaim",
            name: (vol.persistentVolumeClaim as Record<string, unknown>).claimName as string,
            namespace,
            relation: "uses",
            icon: Server,
            category: "storage",
          });
        }
      }

      // Container envFrom
      const containers = Array.isArray(template.containers) ? template.containers as Array<Record<string, unknown>> : [];
      for (const c of containers) {
        const envFrom = Array.isArray(c.envFrom) ? c.envFrom as Array<Record<string, unknown>> : [];
        for (const ef of envFrom) {
          if (ef.configMapRef && typeof (ef.configMapRef as Record<string, unknown>).name === "string") {
            const name = (ef.configMapRef as Record<string, unknown>).name as string;
            if (!relations.some(r => r.kind === "ConfigMap" && r.name === name)) {
              relations.push({ kind: "ConfigMap", name, namespace, relation: "envFrom", icon: Lock, category: "config" });
            }
          }
          if (ef.secretRef && typeof (ef.secretRef as Record<string, unknown>).name === "string") {
            const name = (ef.secretRef as Record<string, unknown>).name as string;
            if (!relations.some(r => r.kind === "Secret" && r.name === name)) {
              relations.push({ kind: "Secret", name, namespace, relation: "envFrom", icon: Lock, category: "config" });
            }
          }
        }
      }
    }
  }

  // PVC -> PV
  if (kind === "persistentvolumeclaim" && typeof r.spec?.volumeName === "string") {
    relations.push({
      kind: "PersistentVolume",
      name: r.spec.volumeName,
      namespace: "_",
      relation: "boundTo",
      icon: Server,
      category: "storage",
    });
  }

  // Ingress -> Service refs
  if (kind === "ingress") {
    const rules = Array.isArray(r.spec?.rules) ? r.spec.rules as Array<Record<string, unknown>> : [];
    for (const rule of rules) {
      const http = rule.http as Record<string, unknown> | undefined;
      const paths = Array.isArray(http?.paths) ? http.paths as Array<Record<string, unknown>> : [];
      for (const path of paths) {
        const backend = path.backend as Record<string, unknown> | undefined;
        const svc = backend?.service as Record<string, unknown> | undefined;
        if (svc && typeof svc.name === "string") {
          if (!relations.some(r => r.kind === "Service" && r.name === svc.name)) {
            relations.push({
              kind: "Service",
              name: svc.name,
              namespace,
              relation: "routesTo",
              icon: Network,
              category: "network",
            });
          }
        }
      }
    }
  }

  // A Service doesn't name the Ingresses that route to it, so they aren't
  // listed here.

  return relations;
}

export const RelatedEntitiesCard = memo(function RelatedEntitiesCard({ kind, namespace, resourceData, tree, treePending = false }: Props) {
  const hasTree = (tree?.children?.length ?? 0) > 0;
  const all = useMemo(() => extractRelations(kind, namespace, resourceData), [kind, namespace, resourceData]);
  // An object with owners gets a tree that shows them: while it loads, hold
  // its place instead of listing the owners and then swapping them for it.
  const holdForTree = treePending && !hasTree && all.some((r) => r.category === "owner");
  const treeShowsOwners = hasTree || holdForTree;
  const relations = useMemo(() => all.filter((r) => !treeShowsOwners || r.category !== "owner"), [all, treeShowsOwners]);

  // Group by category - must be called unconditionally (Rules of Hooks).
  const grouped = useMemo(() => {
    const map = new Map<string, RelatedEntity[]>();
    for (const rel of relations) {
      const list = map.get(rel.category) || [];
      list.push(rel);
      map.set(rel.category, list);
    }
    return map;
  }, [relations]);

  if (relations.length === 0 && !hasTree && !holdForTree) return null;

  return (
    <section className="kg-card-flat p-4 space-y-4" aria-label={t("relatedEntities.relatedResources")}>
      <h2 className="kg-section-title">
        <GitBranch className="w-4 h-4" aria-hidden="true" />
        {t("relatedEntities.relatedResources")}
      </h2>

      {hasTree && <RelationTree node={tree!} />}
      {holdForTree && (
        <div className="space-y-2" aria-hidden="true">
          {[12, 16, 10, 14].map((w, i) => <div key={i} className="h-4 kg-skeleton" style={{ width: `${w}rem`, marginLeft: `${i}rem` }} />)}
        </div>
      )}

      <div className="grid grid-cols-1 @2xl:grid-cols-2 gap-3">
        {Array.from(grouped.entries()).map(([category, entities]) => {
          const config = CATEGORY_CONFIG[category];
          if (!config) return null;
          const CatIcon = config.icon;

          return (
            <div key={category} className="space-y-2">
              <h3 className="text-xs font-medium text-content-tertiary flex items-center gap-1.5">
                <CatIcon className={cn("w-3 h-3", config.color)} />
                {config.label}
              </h3>
              <div className="space-y-1">
                {entities.map((entity, i) => (
                  <div
                    key={`${entity.kind}-${entity.name}-${i}`}
                    className="flex items-center gap-2 px-2.5 py-1.5 rounded-md bg-surface-inset/40 hover:bg-surface-inset/80 transition-colors group"
                  >
                    <span className="shrink-0 text-xs text-content-tertiary px-1 py-0.5 rounded bg-surface-inset border border-border font-medium min-w-fit">
                      {entity.kind}
                    </span>
                    {/* The hover card's wrapper is the row's item, so it is the one that has to shrink: a volume's name is 40 characters. */}
                    <span className="flex min-w-0 flex-1">
                      <DrillableLink
                        kind={entity.kind}
                        name={entity.name}
                        namespace={entity.namespace}
                        truncate
                        hoverPreview
                      />
                    </span>
                    <span className="shrink-0 text-xs text-content-tertiary opacity-0 group-hover:opacity-100 transition-opacity">
                      {t(`relatedEntities.relation.${entity.relation}`)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
});
