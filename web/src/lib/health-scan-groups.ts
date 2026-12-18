// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Health scan findings grouped by the rule that raised them, so one rule
 * that flags 130 ConfigMaps is one row and the critical rules come first.
 * The server sends one finding per object (or per container); this module
 * only regroups and filters them.
 */
import type { ScanFinding } from "@/hooks/observability/useHealthScan";
import { hasMessage, t } from "@/i18n";
import { stateText } from "@/kinds/status";

export type Severity = ScanFinding["severity"];
type Resource = ScanFinding["resource"];

const SEVERITY_RANK: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** 0 for critical, 1 for warning, 2 for info, 3 for anything else. */
export function severityRank(s: string): number {
  return SEVERITY_RANK[s as Severity] ?? 3;
}

/** One object a rule flagged, with every message the rule wrote about it (one per container, say). */
export interface RuleObject {
  key: string;
  resource: Resource;
  severity: Severity;
  messages: string[];
  /**
   * What to do about this object, when it differs between the rule's
   * objects (a kubectl command with its name). Undefined when the rule's
   * remediation covers it.
   */
  remediation?: string;
}

export interface RuleGroup {
  rule: string;
  /** The worst severity among its findings. */
  severity: Severity;
  category: string;
  /** What to do, said once for the rule. Undefined when every object needs its own. */
  remediation?: string;
  objects: RuleObject[];
  /** The kinds of its objects; one kind for every rule the server has today. */
  kinds: string[];
  /** Number of findings, which can be more than objects when a pod has several containers. */
  findings: number;
  /** Whether its findings have different severities: a rule may call some objects warnings and others critical. */
  mixedSeverity: boolean;
  /** The first message, for rules the UI has no title for. */
  firstMessage: string;
}

/** Rules whose message names nothing, so it needs no params. */
const PLAIN_MESSAGES = new Set(["CLD-001", "CLD-002"]);

/**
 * A finding's message in the UI language, from its rule and the values the
 * server sends with it. The server's English stays for a rule this build
 * has no words for, and when the values are missing.
 */
export function findingMessage(f: ScanFinding): string {
  const key = `healthScan.message.${f.rule}`;
  if (!(hasMessage(key) || hasMessage(`${key}_other`)) || (!f.params && !PLAIN_MESSAGES.has(f.rule))) return f.message;
  const p = f.params ?? {};
  return t(key, {
    ...p,
    ...(p.replicas !== undefined ? { count: Number(p.replicas) } : {}),
    // A PV's phase in the words the PV list uses.
    ...(p.phase !== undefined ? { phase: stateText(p.phase) } : {}),
  });
}

const objectKey = (r: Resource) => `${r.kind}/${r.namespace ?? ""}/${r.name}`;

/**
 * The remediation to show once for the rule, and per object when they
 * differ. Remediations of the form "Advice: command for this object" share
 * the advice; the commands stay with their objects.
 */
function splitRemediation(findings: ScanFinding[]): { shared?: string; head?: string; perObject: boolean } {
  const texts = findings.map((f) => f.remediation ?? "");
  const first = texts[0] ?? "";
  if (texts.every((r) => r === first)) return { shared: first || undefined, perObject: false };
  const heads = texts.map((r) => {
    const i = r.indexOf(": ");
    return i > 0 ? r.slice(0, i) : undefined;
  });
  const head = heads[0];
  if (head && heads.every((h) => h === head)) return { shared: /[.!?]$/.test(head) ? head : `${head}.`, head, perObject: true };
  return { shared: undefined, perObject: true };
}

/** The part of a remediation after the advice the rule's objects share. */
function tail(remediation: string, head: string | undefined): string {
  return head && remediation.startsWith(`${head}: `) ? remediation.slice(head.length + 2) : remediation;
}

/**
 * Findings grouped by rule: critical rules first, then warnings, then info,
 * and within a severity the rules that flag the most objects first. Objects
 * are sorted by severity, namespace and name.
 */
export function groupByRule(findings: readonly ScanFinding[]): RuleGroup[] {
  const byRule = new Map<string, ScanFinding[]>();
  for (const f of findings) {
    const list = byRule.get(f.rule);
    if (list) list.push(f);
    else byRule.set(f.rule, [f]);
  }

  const groups: RuleGroup[] = [];
  for (const [rule, list] of byRule) {
    const { shared, head, perObject } = splitRemediation(list);
    const objects = new Map<string, RuleObject>();
    let severity: Severity = list[0]!.severity;
    for (const f of list) {
      if (severityRank(f.severity) < severityRank(severity)) severity = f.severity;
      const resource = f.resource ?? { kind: "", name: "" };
      const key = objectKey(resource);
      const existing = objects.get(key);
      if (existing) {
        existing.messages.push(findingMessage(f));
        if (severityRank(f.severity) < severityRank(existing.severity)) existing.severity = f.severity;
      } else {
        objects.set(key, {
          key,
          resource,
          severity: f.severity,
          messages: [findingMessage(f)],
          remediation: perObject ? tail(f.remediation ?? "", head) || undefined : undefined,
        });
      }
    }
    const sorted = [...objects.values()].sort((a, b) =>
      severityRank(a.severity) - severityRank(b.severity)
      || (a.resource.namespace ?? "").localeCompare(b.resource.namespace ?? "", undefined, { numeric: true })
      || a.resource.name.localeCompare(b.resource.name, undefined, { numeric: true }),
    );
    groups.push({
      rule,
      severity,
      category: list[0]!.category,
      remediation: shared,
      objects: sorted,
      kinds: [...new Set(sorted.map((o) => o.resource.kind))],
      findings: list.length,
      mixedSeverity: list.some((f) => f.severity !== list[0]!.severity),
      firstMessage: findingMessage(list[0]!),
    });
  }

  return groups.sort((a, b) =>
    severityRank(a.severity) - severityRank(b.severity)
    || b.objects.length - a.objects.length
    || b.findings - a.findings
    || a.rule.localeCompare(b.rule),
  );
}

export interface FindingFilter {
  severity?: string;
  category?: string;
  /** Matched, case-insensitively, against the rule, its title, the message and the object. */
  query?: string;
  /** The title the page shows for a rule, so a search for it finds the rule. */
  titleOf?: (rule: string) => string;
}

/** The findings that pass the severity, category and text filters ("all" or empty passes everything). */
export function filterFindings(findings: readonly ScanFinding[], filter: FindingFilter): ScanFinding[] {
  const { severity, category, titleOf } = filter;
  const q = filter.query?.trim().toLowerCase() ?? "";
  const ruleMatches = new Map<string, boolean>();
  const ruleMatch = (f: ScanFinding) => {
    let m = ruleMatches.get(f.rule);
    if (m === undefined) {
      m = f.rule.toLowerCase().includes(q) || (titleOf?.(f.rule).toLowerCase().includes(q) ?? false);
      ruleMatches.set(f.rule, m);
    }
    return m;
  };
  return findings.filter((f) => {
    if (severity && severity !== "all" && f.severity !== severity) return false;
    if (category && category !== "all" && f.category !== category) return false;
    if (!q) return true;
    if (ruleMatch(f)) return true;
    const r = f.resource;
    return [f.message, findingMessage(f), r?.name, r?.namespace, r?.kind].some((s) => s?.toLowerCase().includes(q));
  });
}
