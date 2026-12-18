// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Links between Kubernetes resources in detail views: DrillableLink,
 * DrillableNamespace, DrillableNode, DrillableOwner, DrillableLabelSet,
 * DrillableAnnotations.
 *
 * They are React Router links with the object's address, keeping the
 * cluster and namespace in view (useScopedHref), so ⌘-click, middle-click
 * and Copy link work as on any web page. Tooltips say where they go.
 */
import { Container, ExternalLink, Filter } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { Link } from "react-router";

import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t } from "@/i18n";
import { listHref } from "@/kinds/paths";
import { cn, formatBytes, resourceDetailHref } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

import { ResourceHoverCard } from "./ResourceHoverCard";
/** Build the SPA path for a resource detail page. */
export function buildResourcePath(kind: string, namespace: string, name: string): string {
  return resourceDetailHref(kind, namespace, name);
}

interface DrillableLinkProps {
  /** K8s kind (case-insensitive, e.g. "Deployment", "service") */
  kind: string;
  /** Resource name */
  name: string;
  /** Namespace ("" or "_" for cluster-scoped) */
  namespace?: string;
  /** Optional display text override (defaults to name) */
  displayText?: string;
  /** Additional CSS classes */
  className?: string;
  /** Show kind prefix like "Deployment/my-app" */
  showKind?: boolean;
  /** Mono font for the link text */
  mono?: boolean;
  /** Enable hover preview card (default: true) */
  hoverPreview?: boolean;
  /** Cut a name that doesn't fit with an ellipsis instead of overflowing. */
  truncate?: boolean;
}

/** Navigable link to any Kubernetes resource detail page with optional hover preview. */
export const DrillableLink = memo(function DrillableLink({
  kind,
  name,
  namespace = "",
  displayText,
  className,
  showKind = false,
  mono = true,
  hoverPreview = true,
  truncate = false,
}: DrillableLinkProps) {
  const scoped = useScopedHref();
  const path = buildResourcePath(kind, namespace, name);
  const label = displayText ?? (showKind ? `${kind}/${name}` : name);

  const link = (
    <Link
      to={scoped(path)}
      title={namespace && namespace !== "_" ? t("drillableLink.goToIn", { kind, name, namespace }) : t("drillableLink.goTo", { kind, name })}
      className={cn(
        // 24 px tall for a finger (WCAG 2.5.8) with a 16 px line, without taller rows. Padding, not
        // leading-5: cn drops a leading-* for a text size in className (text-xs), which left 20 px.
        "-my-1 inline-flex items-center gap-1 py-1 text-accent hover:text-accent/80",
        "hover:underline underline-offset-2 decoration-accent/40",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:rounded-sm",
        "transition-colors duration-150 cursor-pointer",
        mono && "font-mono",
        "text-xs",
        truncate && "min-w-0 max-w-full",
        className,
      )}
    >
      {truncate ? <span className="min-w-0 truncate">{label}</span> : label}
    </Link>
  );

  if (!hoverPreview) return link;

  return (
    <ResourceHoverCard kind={kind} name={name} namespace={namespace} className={truncate ? "min-w-0 max-w-full" : undefined}>
      {link}
    </ResourceHoverCard>
  );
});

interface DrillableNamespaceProps {
  namespace: string;
  className?: string;
}

/** Clickable namespace that navigates to namespace detail and/or sets global namespace filter. */
export const DrillableNamespace = memo(function DrillableNamespace({
  namespace,
  className,
}: DrillableNamespaceProps) {
  const scoped = useScopedHref();
  const setCurrentNamespace = useAppStore((s) => s.setCurrentNamespace);

  const handleFilter = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      setCurrentNamespace(namespace);
    },
    [setCurrentNamespace, namespace],
  );

  return (
    <span className="inline-flex items-center gap-1">
      <Link
        to={scoped(buildResourcePath("namespace", "_", namespace))}
        title={t("drillableLink.viewNamespace", { namespace })}
        className={cn(
          // 24 px tall for a finger (WCAG 2.5.8), from padding as DrillableLink's, and the filter button beside it as tall.
          "-my-1 inline-block py-1",
          "text-accent hover:text-accent/80 hover:underline underline-offset-2 decoration-accent/40",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:rounded-sm",
          "transition-colors duration-150 cursor-pointer font-mono text-xs",
          className,
        )}
      >
        {namespace}
      </Link>
      <button
        type="button"
        onClick={handleFilter}
        title={t("drillableLink.filterToNamespace", { namespace })}
        className="-my-1 text-content-tertiary hover:text-accent transition-colors p-1.5 rounded hover:bg-accent-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
        aria-label={t("drillableLink.filterToNamespace2", { namespace })}
      >
        <Filter className="w-3 h-3" />
      </button>
    </span>
  );
});

interface DrillableNodeProps {
  name: string;
  className?: string;
}

/** Navigable link to a cluster node detail view. */
export const DrillableNode = memo(function DrillableNode({ name, className }: DrillableNodeProps) {
  return <DrillableLink kind="node" name={name} namespace="_" className={className} />;
});

interface DrillableOwnerProps {
  kind: string;
  name: string;
  namespace?: string;
  className?: string;
}

/** Navigable link to an owner reference (shows Kind/Name format). */
export const DrillableOwner = memo(function DrillableOwner({
  kind,
  name,
  namespace = "",
  className,
}: DrillableOwnerProps) {
  return (
    <DrillableLink
      kind={kind}
      name={name}
      namespace={namespace}
      showKind
      className={className}
    />
  );
});

interface DrillableLabelSetProps {
  /** Record of key=value labels. */
  labels: Record<string, string> | null | undefined;
  /** Max labels to show before "+N more". 0 = show all. */
  max?: number;
  /**
   * The list a pair opens, filtered by it: the object's own kind for its
   * labels, pods for a selector (the default), namespaces for a namespace
   * selector.
   */
  list?: string;
  /** Additional CSS on the wrapper. */
  className?: string;
}

/**
 * key=value pairs as chips, one style for labels and selectors alike. Each
 * opens its list filtered by the pair, as k9s's -l does.
 */
export const DrillableLabelSet = memo(function DrillableLabelSet({
  labels,
  max = 8,
  list = "pods",
  className,
}: DrillableLabelSetProps) {
  const [expanded, setExpanded] = useState(false);
  const entries = useMemo(() => Object.entries(labels ?? {}).sort(([a], [b]) => a.localeCompare(b)), [labels]);
  const visible = max > 0 && !expanded ? entries.slice(0, max) : entries;
  const hasMore = max > 0 && entries.length > max;

  return (
    <ul className={cn("flex flex-wrap gap-1.5", className)}>
      {visible.map(([k, v]) => (
        <li key={k} className="min-w-0 max-w-full">
          <LabelChip labelKey={k} labelValue={v} list={list} />
        </li>
      ))}
      {hasMore && (
        <li>
          <button
            type="button"
            onClick={() => setExpanded((e) => !e)}
            aria-expanded={expanded}
            className="rounded-md border border-border bg-surface-inset px-2 py-0.5 text-xs text-content-tertiary transition-colors hover:text-content-secondary"
          >
            {expanded ? t("drillableLink.showLess") : t("drillableLink.more", { value: entries.length - max })}
          </button>
        </li>
      )}
    </ul>
  );
});

const LabelChip = memo(function LabelChip({ labelKey, labelValue, list }: { labelKey: string; labelValue: string; list: string }) {
  const selector = `${labelKey}=${labelValue}`;
  return (
    <Link
      to={listHref(list, { q: selector })}
      title={t("drillable.filterBy", { selector })}
      className={cn(
        "inline-flex max-w-full items-center rounded-md border border-border bg-surface-inset px-2 py-0.5 font-mono text-xs",
        "transition-colors hover:border-accent/40 hover:bg-accent-subtle",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus",
      )}
    >
      <span className="truncate text-content-secondary">{labelKey}</span>
      <span className="px-px text-content-tertiary">=</span>
      <span className="truncate text-content">{labelValue}</span>
    </Link>
  );
});

interface DrillableAnnotationsProps {
  annotations: Record<string, string> | null | undefined;
  /** Max annotations before collapsing. Default 6. */
  max?: number;
  className?: string;
}

/** Well-known annotation prefixes that link to docs or have special meaning. */
const KNOWN_ANNOTATION_PREFIXES: Record<string, { label: string; url?: string }> = {
  "kubernetes.io/": { get label() { return t("drillableLink.kubernetes"); }, url: "https://kubernetes.io/docs/reference/labels-annotations-taints/" },
  "kubectl.kubernetes.io/": { label: "kubectl" },
  "app.kubernetes.io/": { get label() { return t("drillableLink.appStandard"); }, url: "https://kubernetes.io/docs/concepts/overview/working-with-objects/common-labels/" },
  "helm.sh/": { label: "Helm" },
  "argocd.argoproj.io/": { get label() { return t("drillableLink.argocd"); } },
  "fluxcd.io/": { get label() { return t("drillableLink.fluxcd"); } },
  "cert-manager.io/": { label: "cert-manager" },
  "prometheus.io/": { label: "Prometheus" },
};

function annotationMeta(key: string): { label?: string; url?: string } | undefined {
  for (const [prefix, meta] of Object.entries(KNOWN_ANNOTATION_PREFIXES)) {
    if (key.startsWith(prefix)) return meta;
  }
  return undefined;
}

interface DrillableImageProps {
  /** Full container image reference (e.g. "nginx:1.25", "registry.io/app:v2") */
  image: string;
  className?: string;
}

/**
 * Clickable container image that links to the Images page filtered by this image.
 * Shows registry/image:tag with smart truncation and a hover tooltip.
 */
export const DrillableImage = memo(function DrillableImage({ image, className }: DrillableImageProps) {
  const scoped = useScopedHref();

  const { registry, repo, tag } = useMemo(() => {
    // Parse image reference: registry/repo:tag or repo:tag
    const lastColon = image.lastIndexOf(":");
    const hasTag = lastColon > 0 && !image.substring(lastColon).includes("/");
    const tag = hasTag ? image.substring(lastColon + 1) : "latest";
    const full = hasTag ? image.substring(0, lastColon) : image;
    const firstSlash = full.indexOf("/");
    const hasRegistry = firstSlash > 0 && (full.substring(0, firstSlash).includes(".") || full.substring(0, firstSlash).includes(":"));
    return {
      registry: hasRegistry ? full.substring(0, firstSlash) : "",
      repo: hasRegistry ? full.substring(firstSlash + 1) : full,
      tag,
    };
  }, [image]);

  return (
    <Link
      to={scoped(`/security?tab=images&q=${encodeURIComponent(image)}`)}
      title={t("drillableLink.viewImageInImages", { image })}
      className={cn(
        "inline-flex items-center gap-1.5 text-xs font-mono",
        "text-accent-purple hover:text-accent-purple/80",
        "hover:underline underline-offset-2 decoration-accent-purple/40",
        "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:rounded-sm",
        "transition-colors duration-150 cursor-pointer",
        className,
      )}
    >
      <Container className="w-3 h-3 shrink-0 opacity-60" />
      {registry && <span className="opacity-50">{registry}/</span>}
      <span>{repo}</span>
      <span className="opacity-50">:</span>
      <span className="text-accent-purple">{tag}</span>
    </Link>
  );
});

/**
 * Expandable annotation list with smart grouping and known-prefix badges.
 * Annotations that reference resource names are drillable.
 */
/** The parsed value, or undefined if it isn't JSON. */
function tryParseJSON(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

export const DrillableAnnotations = memo(function DrillableAnnotations({
  annotations,
  max = 6,
  className,
}: DrillableAnnotationsProps) {
  const [expanded, setExpanded] = useState(false);
  const entries = useMemo(
    () => Object.entries(annotations ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    [annotations],
  );
  const visible = expanded ? entries : entries.slice(0, max);
  const hasMore = entries.length > max;
  const [open, setOpen] = useState<string | null>(null);

  return (
    <div className={cn("space-y-1", className)}>
      {visible.map(([k, v]) => {
        const meta = annotationMeta(k);
        const value = String(v);
        const json = /^\s*[[{]/.test(value) ? tryParseJSON(value) : undefined;
        const isOpen = open === k;
        return (
          <div key={k} className="group border-b border-border py-1.5 text-xs last:border-0">
            <div className="flex min-w-0 items-center gap-1 font-mono text-content-tertiary">
              {meta && (
                <span className="inline-flex shrink-0 items-center rounded border border-border bg-surface-inset px-1 py-px font-sans text-xs font-medium text-content-tertiary">
                  {meta.label}
                </span>
              )}
              <span className="break-all">{k}</span>
              {meta?.url && (
                <a
                  href={meta.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-content-tertiary opacity-0 transition-colors hover:text-accent group-hover:opacity-100"
                  title={t("drillableLink.viewDocumentation")}
                  aria-label={t("drillableLink.documentationFor", { k })}
                >
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              )}
            </div>
            {json !== undefined ? (
              <>
                <button
                  type="button"
                  onClick={() => setOpen(isOpen ? null : k)}
                  aria-expanded={isOpen}
                  className="mt-0.5 text-xs text-accent hover:text-accent/80"
                >
                  {isOpen ? t("drillableLink.hideJson") : t("drillableLink.showJson", { size: formatBytes(value.length) })}
                </button>
                {isOpen && (
                  <pre className="mt-1 max-h-72 overflow-auto rounded-md border border-border bg-surface-inset p-2 font-mono text-xs text-content-secondary">
                    {JSON.stringify(json, null, 2)}
                  </pre>
                )}
              </>
            ) : (
              <button
                type="button"
                onClick={() => setOpen(isOpen ? null : k)}
                aria-expanded={isOpen}
                title={isOpen ? undefined : value}
                className={cn("mt-0.5 block w-full break-all text-left font-mono text-content-secondary", !isOpen && "line-clamp-2")}
              >
                {value}
              </button>
            )}
          </div>
        );
      })}
      {hasMore && (
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="text-xs text-content-tertiary hover:text-accent transition-colors mt-1 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus rounded px-1"
        >
          {expanded ? t("common.showLess") : t("drillableLink.moreAnnotations", { value: entries.length - max })}
        </button>
      )}
    </div>
  );
});
