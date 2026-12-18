// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Document outline panel for YAML - hierarchical tree with click-to-jump navigation. */
import {
  Box,
  ChevronDown,
  ChevronRight,
  Database,
  FileCode,
  Hash,
  Key,
  Layers,
  List,
  Package,
  Search,
  Server,
  Settings,
  Shield,
  Tag,
  X,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui";
import { t } from "@/i18n";
import { ariaKey, keyHere, keyOf, platformKey } from "@/lib/extension-keys";
import { cn, isMac } from "@/lib/utils";

/** Focuses the filter. */
const FILTER_KEY = "Mod-Shift-O";

interface YamlSymbol {
  /** The key name (e.g., "metadata", "spec", "containers") */
  key: string;
  /**
   * Where it is in the tree, the same as the lines above it change: each
   * key from the top down with the count of same-named keys before it among
   * its siblings ("spec#0 template#0", the second container "name#1").
   */
  path: string;
  /** The line number (1-based) where this key appears */
  line: number;
  /** Indentation depth (0 = root) */
  depth: number;
  /** Optional value preview (for scalar values) */
  value?: string;
  /** Whether this is a list item */
  isList: boolean;
  /** Whether this is a section (has children) */
  isSection: boolean;
  /** Child symbols */
  children: YamlSymbol[];
}

/**
 * Parse YAML into a symbol tree using line-by-line indentation analysis.
 * This avoids importing a full YAML parser - we just need structural navigation.
 */
function parseYamlSymbols(yaml: string): YamlSymbol[] {
  const lines = yaml.split("\n");
  const root: YamlSymbol[] = [];
  const rootSeen = new Map<string, number>();
  const stack: { depth: number; symbol: YamlSymbol; seen: Map<string, number> }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();

    // Skip empty lines and comments
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = line.length - trimmed.length;
    const isList = trimmed.startsWith("- ");
    const effective = isList ? trimmed.slice(2) : trimmed;

    // Parse key: value
    const colonIdx = effective.indexOf(":");
    if (colonIdx <= 0) continue; // No key found

    const key = effective.slice(0, colonIdx).trim();
    const rawValue = effective.slice(colonIdx + 1).trim();

    // Skip if key looks like a multi-line string indicator
    if (key.includes(" ")) continue;

    const hasValue = rawValue.length > 0 && rawValue !== "|" && rawValue !== ">" && rawValue !== "|-" && rawValue !== ">-";

    // Check if next line is indented more (has children)
    let hasChildren = false;
    if (i + 1 < lines.length) {
      const nextLine = lines[i + 1]!;
      const nextTrimmed = nextLine.trimStart();
      if (nextTrimmed && !nextTrimmed.startsWith("#")) {
        const nextIndent = nextLine.length - nextTrimmed.length;
        hasChildren = nextIndent > indent;
      }
    }

    // Pop stack entries that are at same or higher indent
    while (stack.length > 0 && stack[stack.length - 1]!.depth >= indent) {
      stack.pop();
    }
    const parent = stack.at(-1);
    const seen = parent?.seen ?? rootSeen;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);

    const symbol: YamlSymbol = {
      key,
      // Keys hold no spaces (those lines are skipped above), and n ends each step.
      path: `${parent ? `${parent.symbol.path} ` : ""}${key}#${n}`,
      line: i + 1,
      depth: indent,
      value: hasValue && !hasChildren ? rawValue : undefined,
      isList,
      isSection: hasChildren && !hasValue,
      children: [],
    };

    // Attach to parent or root
    (parent ? parent.symbol.children : root).push(symbol);

    // Push onto stack if it's a section
    if (hasChildren) {
      stack.push({ depth: indent, symbol, seen: new Map() });
    }
  }

  return root;
}

const SECTION_ICONS: Record<string, React.ElementType> = {
  metadata: Tag,
  spec: Settings,
  status: Hash,
  template: FileCode,
  containers: Box,
  initContainers: Box,
  volumes: Database,
  ports: Server,
  env: Key,
  envFrom: Key,
  resources: Package,
  labels: Tag,
  annotations: Tag,
  selector: Shield,
  rules: Shield,
  subjects: Shield,
  roleRef: Shield,
  data: Database,
  stringData: Database,
  type: Layers,
  kind: Layers,
  apiVersion: Layers,
  items: List,
};

/** The entries with children: the top level's, or those below it. */
function pathsWithChildren(symbols: YamlSymbol[], top: boolean): Set<string> {
  const out = new Set<string>();
  const walk = (syms: YamlSymbol[], depth: number) => {
    for (const s of syms) {
      if (s.children.length === 0) continue;
      if ((depth === 0) === top) out.add(s.path);
      if (!top) walk(s.children, depth + 1);
    }
  };
  walk(symbols, 0);
  return out;
}

interface YamlSymbolOutlineProps {
  /** The YAML content to parse */
  yaml: string;
  /** Callback when user clicks a symbol to navigate */
  onNavigate?: (line: number) => void;
  /** Current active line in the editor (for highlighting) */
  activeLine?: number;
  /** Additional CSS classes */
  className?: string;
  /** Max depth to render (default: 6) */
  maxDepth?: number;
}

/**
 * One visible entry of the tree: the tree is flat, each entry saying its
 * level (aria-level). Only plain values, so an entry an edit didn't touch
 * isn't drawn again.
 */
interface OutlineRow {
  /** The symbol's path. */
  key: string;
  name: string;
  line: number;
  value?: string;
  isSection: boolean;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  parent?: string;
}

/**
 * The entries shown: open entries' children, those within maxDepth, and with
 * a filter those that match or have a child that does. The top level's
 * entries are open unless toggled, the others closed unless toggled.
 */
function visibleRows(symbols: YamlSymbol[], toggled: Set<string>, filter: string, maxDepth: number): OutlineRow[] {
  const out: OutlineRow[] = [];
  const lc = filter.toLowerCase();
  const walk = (syms: YamlSymbol[], depth: number, parent?: string) => {
    if (depth > maxDepth) return;
    for (const s of syms) {
      const matches = !lc || s.key.toLowerCase().includes(lc) || s.children.some((c) => c.key.toLowerCase().includes(lc));
      if (!matches) continue;
      const hasChildren = s.children.length > 0;
      const open = hasChildren && (depth === 0) !== toggled.has(s.path);
      out.push({ key: s.path, name: s.key, line: s.line, value: s.value, isSection: s.isSection, depth, hasChildren, expanded: open, parent });
      if (open) walk(s.children, depth + 1, s.path);
    }
  };
  walk(symbols, 0);
  return out;
}

/** An entry of the tree: the item itself takes the focus, so the tree is one Tab stop. */
const SymbolRow = memo(function SymbolRow({ row, active, selected, focusable, onActivate, onFocus, register }: {
  row: OutlineRow;
  active: boolean;
  selected: boolean;
  focusable: boolean;
  onActivate: (row: OutlineRow) => void;
  onFocus: (key: string) => void;
  register: (key: string, el: HTMLDivElement | null) => void;
}) {
  const { key, name, line, value, isSection, depth, hasChildren, expanded } = row;
  const Icon = SECTION_ICONS[name] ?? Hash;
  const highlighted = active || selected;
  const itemRef = useCallback((el: HTMLDivElement | null) => register(key, el), [register, key]);
  return (
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events -- the tree's onKeyDown handles Enter and the arrows for every entry
    <div
      ref={itemRef}
      role="treeitem"
      tabIndex={focusable ? 0 : -1}
      aria-selected={selected}
      aria-expanded={hasChildren ? expanded : undefined}
      aria-level={depth + 1}
      aria-label={name}
      onClick={() => onActivate(row)}
      onFocus={() => onFocus(key)}
      className={cn(
        "flex items-center gap-1 w-full text-left py-0.5 px-1 rounded-sm text-xs cursor-pointer",
        "hover:bg-surface-inset transition-colors duration-75",
        "group focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
        highlighted && "bg-accent/10 text-accent",
      )}
      style={{ paddingLeft: `${depth * 12 + 4}px` }}
      title={t("yamlOutline.symbolTitle", { symbol: value ? `${name}: ${value}` : name, line })}
      data-line={line}
      data-key={key}
    >
      {/* Expand/collapse chevron */}
      <span className="w-3 h-3 shrink-0 flex items-center justify-center" aria-hidden="true">
        {hasChildren && (expanded ? <ChevronDown className="w-2.5 h-2.5 text-content-tertiary" /> : <ChevronRight className="w-2.5 h-2.5 text-content-tertiary" />)}
      </span>
      <Icon className={cn("w-3 h-3 shrink-0", highlighted ? "text-accent" : "text-content-tertiary")} aria-hidden="true" />
      <span className={cn("truncate", isSection ? "font-medium text-content" : "text-content-secondary", highlighted && "text-accent font-medium")}>
        {name}
      </span>
      {value && (
        <span className="truncate text-content-tertiary ml-1 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity" aria-hidden="true">
          {value.length > 30 ? `${value.slice(0, 30)}…` : value}
        </span>
      )}
      <span className="ml-auto text-xs text-content-tertiary tabular-nums opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity shrink-0" aria-hidden="true">
        L{line}
      </span>
    </div>
  );
}, (a, b) =>
  a.active === b.active && a.selected === b.selected && a.focusable === b.focusable && a.onActivate === b.onActivate &&
  a.onFocus === b.onFocus && a.register === b.register && sameRow(a.row, b.row));

function sameRow(a: OutlineRow, b: OutlineRow): boolean {
  return a.key === b.key && a.name === b.name && a.line === b.line && a.value === b.value && a.isSection === b.isSection &&
    a.depth === b.depth && a.hasChildren === b.hasChildren && a.expanded === b.expanded && a.parent === b.parent;
}

export const YamlSymbolOutline = memo(function YamlSymbolOutline({
  yaml,
  onNavigate,
  activeLine,
  className,
  maxDepth = 6,
}: YamlSymbolOutlineProps) {
  const [filter, setFilter] = useState("");
  const filterRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const symbols = useMemo(() => parseYamlSymbols(yaml), [yaml]);

  // The entries opened or closed against the default (the top level open,
  // the rest closed), by path: they stay so as the editor's text changes.
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const toggleExpand = useCallback((key: string) => {
    setToggled((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
  const expandAll = useCallback(() => setToggled(pathsWithChildren(symbols, false)), [symbols]);
  const collapseAll = useCallback(() => setToggled(pathsWithChildren(symbols, true)), [symbols]);

  // ⌘⇧O (Ctrl+Shift+O elsewhere) focuses the filter, as VS Code's Go to Symbol.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (keyOf(e) === platformKey(FILTER_KEY, isMac)) {
        e.preventDefault();
        filterRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  // The entries shown, the one with the focus (the tree's one Tab stop) and the one last gone to.
  const rows = useMemo(() => visibleRows(symbols, toggled, filter, maxDepth), [symbols, toggled, filter, maxDepth]);
  const [focusKey, setFocusKey] = useState<string>();
  const [selectedKey, setSelectedKey] = useState<string>();
  const itemRefs = useRef(new Map<string, HTMLDivElement>());
  const tabStop = rows.some((r) => r.key === focusKey) ? focusKey : rows[0]?.key;
  const focusRow = (key: string | undefined) => {
    if (!key) return;
    setFocusKey(key);
    itemRefs.current.get(key)?.focus();
  };
  const register = useCallback((key: string, el: HTMLDivElement | null) => {
    if (el) itemRefs.current.set(key, el);
    else itemRefs.current.delete(key);
  }, []);
  const setOpen = (row: OutlineRow, open: boolean) => {
    if (row.expanded !== open) toggleExpand(row.key);
  };
  // A click opens or closes an entry with children, and goes to its line.
  const activate = useCallback((row: OutlineRow, toggle = true) => {
    if (toggle && row.hasChildren) toggleExpand(row.key);
    setSelectedKey(row.key);
    setFocusKey(row.key);
    onNavigate?.(row.line);
  }, [onNavigate, toggleExpand]);
  const onTreeKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    // The entry the key was pressed on, which has the focus.
    const on = (e.target as HTMLElement).closest<HTMLElement>("[role=treeitem]")?.dataset.key ?? tabStop;
    const i = rows.findIndex((r) => r.key === on);
    const row = rows[i];
    if (!row) return;
    const go = (key: string | undefined) => {
      e.preventDefault();
      focusRow(key);
    };
    if (e.key === "ArrowDown") go(rows[i + 1]?.key ?? row.key);
    else if (e.key === "ArrowUp") go(rows[i - 1]?.key ?? row.key);
    else if (e.key === "Home") go(rows[0]?.key);
    else if (e.key === "End") go(rows.at(-1)?.key);
    else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (row.hasChildren && !row.expanded) setOpen(row, true);
      else if (row.expanded) focusRow(rows[i + 1]?.key);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (row.expanded) setOpen(row, false);
      else focusRow(row.parent);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      activate(row, false);
    }
  };

  // Total symbol count
  const totalCount = useMemo(() => {
    let count = 0;
    function walk(syms: YamlSymbol[]) {
      for (const s of syms) {
        count++;
        walk(s.children);
      }
    }
    walk(symbols);
    return count;
  }, [symbols]);

  if (!yaml || yaml.trim().length === 0) {
    return (
      <div className={cn("flex items-center justify-center h-32 text-xs text-content-tertiary", className)}>
        {t("yamlOutline.noYamlContent")}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "flex flex-col h-full bg-surface border-l border-border",
        className,
      )}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3 py-2 border-b border-border shrink-0">
        <span className="text-xs font-semibold text-content-secondary">
          {t("yamlOutline.outline")}
        </span>
        <div className="flex items-center gap-1">
          <span className="text-xs text-content-tertiary tabular-nums">{t("yamlOutline.symbols", { totalCount })}</span>
          <Button
            onClick={expandAll}
            className="p-0.5 text-xs"
            title={t("yamlOutline.expandAll")}
          >
            <ChevronDown className="w-3 h-3" />
          </Button>
          <Button
            onClick={collapseAll}
            className="p-0.5 text-xs"
            title={t("yamlOutline.collapseAll")}
          >
            <ChevronRight className="w-3 h-3" />
          </Button>
        </div>
      </div>

      {/* Filter */}
      <div className="relative px-2 py-1.5 border-b border-border shrink-0">
        <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-3 h-3 text-content-tertiary pointer-events-none" />
        <input
          ref={filterRef}
          type="text"
          placeholder={t("yamlOutline.filterSymbolsKey", { key: keyHere(FILTER_KEY) })}
          aria-keyshortcuts={ariaKey(FILTER_KEY, isMac)}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className={cn(
            "w-full pl-6 pr-6 py-1 text-xs rounded bg-surface-inset border border-border/50",
            "placeholder:text-content-tertiary",
            "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-border-focus focus-visible:border-accent/30",
          )}
        />
        {filter && (
          <button
            onClick={() => setFilter("")}
            className="absolute right-3.5 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-surface-inset"
            aria-label={t("yamlOutline.clearFilter")}
          >
            <X className="w-3 h-3 text-content-tertiary" />
          </button>
        )}
      </div>

      {/* Tree: only its entries are in it; the header and filter above aren't part of it. */}
      {rows.length === 0 ? (
        <div className="px-3 py-4 text-xs text-content-tertiary text-center">
          {t("yamlOutline.noSymbolsFound")}
        </div>
      ) : (
        // eslint-disable-next-line jsx-a11y/interactive-supports-focus -- its entries take the focus, one at a time (roving tabindex), as a tree's do
        <div
          ref={containerRef}
          role="tree"
          aria-label={t("yamlOutline.yamlDocumentOutline")}
          onKeyDown={onTreeKey}
          className="flex-1 overflow-y-auto overflow-x-hidden py-1"
        >
          {rows.map((row) => (
            <SymbolRow
              key={row.key}
              row={row}
              active={activeLine !== undefined && activeLine === row.line}
              selected={row.key === selectedKey}
              focusable={row.key === tabStop}
              onActivate={activate}
              onFocus={setFocusKey}
              register={register}
            />
          ))}
        </div>
      )}
    </div>
  );
});
