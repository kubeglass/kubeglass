// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** VS Code-style inline peek panel for Kubernetes resource references in YAML. */
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Box, ChevronDown, ChevronRight, Database, Eye, FileKey, FolderKey, Loader2, Server, Shield, X } from "lucide-react";
import {
  memo,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";

import { MonacoEditor } from "@/components/editor/lazyMonaco";
import { Button } from "@/components/ui";
import { useScopedHref } from "@/hooks/ui/useScopedHref";
import { t } from "@/i18n";
import { apiClient } from "@/lib/api";
import { cn, pluralizeKind, resourceDetailHref } from "@/lib/utils";
import { selectResolvedTheme, useAppStore } from "@/stores/appStore";
/** A detected reference from one K8s resource to another. */
interface ResourceReference {
  /** The kind being referenced (e.g., "ConfigMap", "Secret"). */
  kind: string;
  /** The name of the referenced resource. */
  name: string;
  /** Namespace (defaults to the parent resource's namespace). */
  namespace?: string;
  /** The YAML path where this reference was found. */
  yamlPath: string;
  /** The line number in the source YAML. */
  line: number;
  /** How the reference was detected. */
  refType: "configMapRef" | "secretRef" | "serviceAccountName" | "claimName" | "serviceName" | "configMapKeyRef" | "secretKeyRef" | "volumeName" | "other";
}

// The detection logic uses targeted regex matching for each K8s reference type,
// applied inline during the YAML line scan below.

/**
 * Parse YAML content and detect references to other K8s resources.
 */
export function detectResourceReferences(yaml: string, defaultNamespace?: string): ResourceReference[] {
  const lines = yaml.split("\n");
  const refs: ResourceReference[] = [];
  const seen = new Set<string>();
  const pathStack: { indent: number; key: string }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;

    // Track YAML path
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx > 0) {
      const key = trimmed.slice(0, colonIdx).replace(/^-\s+/, "").trim();
      while (pathStack.length > 0 && pathStack[pathStack.length - 1]!.indent >= indent) {
        pathStack.pop();
      }
      pathStack.push({ indent, key });
    }

    const currentPath = pathStack.map((p) => p.key).join(".");

    // Check patterns that capture the name directly
    if (/serviceAccountName:\s+(\S+)/.test(trimmed)) {
      const match = trimmed.match(/serviceAccountName:\s+(\S+)/);
      if (match?.[1]) {
        const key = `ServiceAccount:${match[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({
            kind: "ServiceAccount",
            name: match[1],
            namespace: defaultNamespace,
            yamlPath: currentPath,
            line: i + 1,
            refType: "serviceAccountName",
          });
        }
      }
    }

    if (/claimName:\s+(\S+)/.test(trimmed)) {
      const match = trimmed.match(/claimName:\s+(\S+)/);
      if (match?.[1]) {
        const key = `PersistentVolumeClaim:${match[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({
            kind: "PersistentVolumeClaim",
            name: match[1],
            namespace: defaultNamespace,
            yamlPath: currentPath,
            line: i + 1,
            refType: "claimName",
          });
        }
      }
    }

    if (/secretName:\s+(\S+)/.test(trimmed)) {
      const match = trimmed.match(/secretName:\s+(\S+)/);
      if (match?.[1]) {
        const key = `Secret:${match[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({
            kind: "Secret",
            name: match[1],
            namespace: defaultNamespace,
            yamlPath: currentPath,
            line: i + 1,
            refType: "secretRef",
          });
        }
      }
    }

    if (/serviceName:\s+(\S+)/.test(trimmed)) {
      const match = trimmed.match(/serviceName:\s+(\S+)/);
      if (match?.[1]) {
        const key = `Service:${match[1]}`;
        if (!seen.has(key)) {
          seen.add(key);
          refs.push({
            kind: "Service",
            name: match[1],
            namespace: defaultNamespace,
            yamlPath: currentPath,
            line: i + 1,
            refType: "serviceName",
          });
        }
      }
    }

    // Detect configMapRef / secretRef blocks:
    // The _next_ sibling `name:` contains the resource name
    if (/configMapRef:\s*$/.test(trimmed) || /configMapKeyRef:\s*$/.test(trimmed)) {
      // Look ahead for the `name:` under this block
      const refKind = "ConfigMap";
      const refType = trimmed.includes("KeyRef") ? "configMapKeyRef" : "configMapRef";
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const nextLine = lines[j]!.trimStart();
        const nameMatch = nextLine.match(/^name:\s+(\S+)/);
        if (nameMatch?.[1]) {
          const key = `${refKind}:${nameMatch[1]}`;
          if (!seen.has(key)) {
            seen.add(key);
            refs.push({
              kind: refKind,
              name: nameMatch[1],
              namespace: defaultNamespace,
              yamlPath: `${currentPath  }.name`,
              line: j + 1,
              refType,
            });
          }
          break;
        }
      }
    }

    if (/secretRef:\s*$/.test(trimmed) || /secretKeyRef:\s*$/.test(trimmed)) {
      const refKind = "Secret";
      const refType = trimmed.includes("KeyRef") ? "secretKeyRef" : "secretRef";
      for (let j = i + 1; j < Math.min(i + 5, lines.length); j++) {
        const nextLine = lines[j]!.trimStart();
        const nameMatch = nextLine.match(/^name:\s+(\S+)/);
        if (nameMatch?.[1]) {
          const key = `${refKind}:${nameMatch[1]}`;
          if (!seen.has(key)) {
            seen.add(key);
            refs.push({
              kind: refKind,
              name: nameMatch[1],
              namespace: defaultNamespace,
              yamlPath: `${currentPath  }.name`,
              line: j + 1,
              refType,
            });
          }
          break;
        }
      }
    }
  }

  return refs;
}

const PEEK_ICONS: Readonly<Record<string, React.ElementType>> = {
  ConfigMap: FolderKey,
  Secret: FileKey,
  ServiceAccount: Shield,
  PersistentVolumeClaim: Database,
  Service: Server,
  Pod: Box,
  Deployment: Box,
};

interface ResourcePeekViewProps {
  /** Detected resource references */
  references: ResourceReference[];
  /** Default namespace for fetching */
  namespace: string;
  /** Callback when user clicks a reference to highlight its line */
  onHighlightLine?: (line: number) => void;
  /** Additional CSS classes */
  className?: string;
}

function PeekPanel({
  id,
  reference,
  namespace,
  onClose,
}: {
  id: string;
  reference: ResourceReference;
  namespace: string;
  /** focusWasIn: the focus was in the panel, which goes; its chip takes it back. */
  onClose: (focusWasIn: boolean) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const theme = useAppStore(selectResolvedTheme);
  const scoped = useScopedHref();
  const ns = reference.namespace ?? namespace;
  const kindPlural = pluralizeKind(reference.kind);
  const path = ns && ns !== "_"
    ? `/api/v1/namespaces/${encodeURIComponent(ns)}/${kindPlural}/${encodeURIComponent(reference.name)}`
    : `/api/v1/${kindPlural}/${encodeURIComponent(reference.name)}`;

  const peek = useQuery({
    queryKey: ["resource-peek", path],
    queryFn: async ({ signal }) => {
      const res = await apiClient.get<{ data: unknown }>(path, { signal });
      return res?.data ? JSON.stringify(res.data, null, 2) : null;
    },
  });
  const yamlContent = peek.data ?? null;
  const loading = peek.isPending;
  const error = peek.error ? (peek.error instanceof Error ? peek.error.message : t("peek.loadFailed")) : null;

  const close = () => onClose(!!rootRef.current?.contains(document.activeElement));
  const closeRef = useRef(close);
  useEffect(() => { closeRef.current = close; });
  // Escape closes it, and only it: the page's keys listen on window, after
  // the document, and skip a key already taken (as with ResourceHoverCard).
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  const Icon = PEEK_ICONS[reference.kind] ?? Box;

  return (
    <div
      className={cn(
        "border border-accent/30 rounded-lg overflow-hidden",
        "bg-surface-elevated shadow-lg",
        "animate-fade-in",
      )}
      ref={rootRef}
      id={id}
      // Shown under its chip, which says it is expanded; the focus stays where it was.
      role="region"
      aria-label={t("peekView.peek", { kind: reference.kind, name: reference.name })}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-accent/20 bg-accent/5">
        <div className="flex items-center gap-2 min-w-0">
          <Icon className="w-3.5 h-3.5 text-accent shrink-0" />
          <span className="text-xs font-semibold text-accent truncate">{reference.kind}</span>
          <span className="text-xs text-content-secondary truncate">{reference.name}</span>
          {ns && ns !== "_" && (
            <span className="text-xs text-content-tertiary">({ns})</span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {/* The object's own page */}
          <Link
            to={scoped(resourceDetailHref(reference.kind, ns, reference.name))}
            className="kg-btn min-h-8 p-1 text-xs"
            title={t("peekView.openResourceGoTo")}
            aria-label={t("peekView.openResourceGoTo")}
          >
            <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
          </Link>
          {/* Close peek */}
          <Button
            onClick={close}
            className="p-1 text-xs"
            title={t("peekView.closePeekEscape")}
          >
            <X className="w-3 h-3" />
          </Button>
        </div>
      </div>

      {/* Content */}
      <div style={{ height: 200 }}>
        {loading ? (
          <div className="flex items-center justify-center h-full">
            <Loader2 className="w-4 h-4 animate-spin text-accent" />
            <span className="ml-2 text-xs text-content-tertiary">{t("peekView.loading", { kind: reference.kind })}</span>
          </div>
        ) : error ? (
          <div className="flex items-center justify-center h-full px-4">
            <span className="text-xs text-status-error">{error}</span>
          </div>
        ) : yamlContent ? (
          <Suspense
            fallback={
              <div className="flex items-center justify-center h-full">
                <Loader2 className="w-4 h-4 animate-spin text-accent" />
              </div>
            }
          >
            <MonacoEditor
              height="100%"
              language="yaml"
              theme={theme === "dark" ? "vs-dark" : "vs"}
              value={yamlContent}
              options={{
                readOnly: true,
                fontSize: 11,
                fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
                minimap: { enabled: false },
                lineNumbers: "on",
                scrollBeyondLastLine: false,
                wordWrap: "on",
                padding: { top: 4, bottom: 4 },
                renderLineHighlight: "none",
                folding: true,
                foldingStrategy: "indentation",
                glyphMargin: false,
                lineDecorationsWidth: 0,
                lineNumbersMinChars: 3,
                overviewRulerLanes: 0,
                scrollbar: {
                  verticalScrollbarSize: 6,
                  horizontalScrollbarSize: 6,
                },
              }}
            />
          </Suspense>
        ) : (
          <div className="flex items-center justify-center h-full">
            <span className="text-xs text-content-tertiary">{t("peekView.noContent")}</span>
          </div>
        )}
      </div>

      {/* Footer: YAML path + line reference */}
      <div className="flex items-center justify-between px-3 py-1 border-t border-border/40 text-xs text-content-tertiary">
        <span className="truncate" title={reference.yamlPath}>
          {t("peekView.ref")} <code className="font-mono">{reference.yamlPath}</code>
        </span>
        <span className="tabular-nums shrink-0">{t("peekView.line", { line: reference.line })}</span>
      </div>
    </div>
  );
}

export const ResourcePeekView = memo(function ResourcePeekView({
  references,
  namespace,
  onHighlightLine,
  className,
}: ResourcePeekViewProps) {
  const [expandedRef, setExpandedRef] = useState<string | null>(null);
  const panelId = useId();
  const chips = useRef(new Map<string, HTMLButtonElement>());

  // Group references by kind - must be above early returns (rules of hooks).
  const grouped = useMemo(() => {
    const map = new Map<string, ResourceReference[]>();
    for (const ref of references) {
      const existing = map.get(ref.kind) ?? [];
      existing.push(ref);
      map.set(ref.kind, existing);
    }
    return Array.from(map.entries());
  }, [references]);

  if (references.length === 0) return null;

  return (
    <div
      className={cn("space-y-2", className)}
      role="region"
      aria-label={t("peekView.resourceReferences")}
    >
      {/* Header */}
      <div className="flex items-center gap-2 text-xs">
        <Eye className="w-3.5 h-3.5 text-accent" />
        <span className="font-semibold text-content-secondary">
          {t("peekView.references", { count: references.length })}
        </span>
        <span className="text-xs text-content-tertiary">
          {t("peekView.clickToPeekAlt")}
        </span>
      </div>

      {/* Reference chips grouped by kind */}
      <div className="space-y-3">
        {grouped.map(([kind, refs]) => {
          const Icon = PEEK_ICONS[kind] ?? Box;
          return (
            <div key={kind}>
              <div className="flex items-center gap-1.5 mb-1.5">
                <Icon className="w-3 h-3 text-content-tertiary" />
                <span className="text-xs font-medium text-content-secondary">{kind}</span>
                <span className="text-xs text-content-tertiary">({refs.length})</span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {refs.map((ref) => {
                  const refKey = `${ref.kind}:${ref.name}`;
                  const isExpanded = expandedRef === refKey;

                  return (
                    <div key={refKey} className="w-full">
                      <button
                        type="button"
                        ref={(el) => {
                          if (el) chips.current.set(refKey, el);
                          else chips.current.delete(refKey);
                        }}
                        aria-expanded={isExpanded}
                        aria-controls={isExpanded ? panelId : undefined}
                        onClick={() => {
                          setExpandedRef(isExpanded ? null : refKey);
                          onHighlightLine?.(ref.line);
                        }}
                        className={cn(
                          "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs",
                          "border transition-all duration-150",
                          "hover:shadow-sm",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border-focus",
                          isExpanded
                            ? "bg-accent/10 border-accent/30 text-accent"
                            : "bg-surface-inset border-border/40 text-content-secondary hover:border-accent/20 hover:text-accent",
                        )}
                        title={t("peekView.peekLine", { kind: ref.kind, name: ref.name, line: ref.line })}
                      >
                        <span className="font-medium">{ref.name}</span>
                        <span className="text-xs text-content-tertiary">L{ref.line}</span>
                        {isExpanded ? (
                          <ChevronDown className="w-3 h-3" />
                        ) : (
                          <ChevronRight className="w-3 h-3" />
                        )}
                      </button>

                      {/* Inline peek panel */}
                      {isExpanded && (
                        <div className="mt-1.5 mb-2">
                          <PeekPanel
                            id={panelId}
                            reference={ref}
                            namespace={namespace}
                            onClose={(focusWasIn) => {
                              setExpandedRef(null);
                              if (focusWasIn) chips.current.get(refKey)?.focus();
                            }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
});
