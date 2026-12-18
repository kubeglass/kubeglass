// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One row per kubeconfig context, put together from three answers: the
 * context list (instant, from the kubeconfig), /fleet/health (version,
 * provider, nodes) and /contexts/problems (reachable, problem counts and
 * the worst problems). Also what to do about a cluster that doesn't answer.
 */
import type { AlertRow, ClusterProblems, ProblemRow } from "@/hooks/cluster/useProblems";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { kindsText } from "@/lib/kinds-text";
import { withCluster } from "@/lib/list-clusters";
import { providerLabel } from "@/lib/provider-palette";
import type { ClusterHealthSummary, KubeContext, Unreached } from "@/types/cluster";

/**
 * ok, warn and error come from the problem counts; the rest mean there are
 * none to show. unknown: it answered but no problems were found in what could
 * be checked (it was too slow, or the user may not list some kinds), or the
 * check itself failed, so it isn't known to be fine. slow: its first request
 * ran out of time, twice: it isn't known to be down, and isn't counted so.
 * refused: its API server answered, refusing the credentials or the user:
 * it isn't down either.
 */
export type ClusterState = "ok" | "warn" | "error" | "unreachable" | "slow" | "refused" | "signIn" | "checking" | "unknown";

/** The state dot's classes, the same in the cluster list and the switcher. */
export const STATE_DOT: Record<ClusterState, string> = {
  ok: "bg-status-success",
  warn: "bg-status-warning",
  error: "bg-status-error",
  unreachable: "bg-content-tertiary",
  refused: "border border-status-error",
  signIn: "border border-content-tertiary",
  checking: "bg-content-tertiary/40 animate-pulse",
  slow: "border border-status-warning animate-pulse",
  unknown: "border border-dashed border-content-tertiary",
};

export interface FleetRow {
  name: string;
  current: boolean;
  pinned: boolean;
  state: ClusterState;
  provider?: string;
  /** e.g. 1.35.0; fullVersion is the server's (v1.35.0+k3s1). */
  version?: string;
  fullVersion?: string;
  nodes?: { ready: number; total: number };
  /** The user may not list nodes there. */
  nodesHidden: boolean;
  errors: number;
  warnings: number;
  /** The server ran out of time, so there may be more problems. */
  partial: boolean;
  /** Kinds the user may not list there, so their problems aren't counted. */
  unavailable: string[];
  /** Kinds whose list got no answer there while the others did: checking again may count them. */
  unanswered: string[];
  problems: ProblemRow[];
  /** Firing alerts that name no object. */
  alerts: AlertRow[];
  /** From the kubeconfig: token, certificate, exec, aws-exec… */
  authType?: string;
  /** Why the server couldn't check it, in the server's words. */
  error?: string;
  /** Why it couldn't check it, for the page's words. */
  why?: Unreached;
}

// Messages the server sends for a context it left alone or couldn't finish
// (internal/api/problems_handlers.go and fleet_handlers.go).
const NOT_SIGNED_IN = "not signed in yet";
const NOT_CHECKED = "not checked until opened";
const TOO_SLOW = "too slow";
// Fleet health ran out of time for the cluster: it may well answer.
const NOT_CHECKED_IN_TIME = "not checked in time";
const NO_NODES = "cannot list nodes";
const NO_CLIENT = /no clients|failed to obtain client/;
// A pasted token goes to its own cluster only (auth mode "token").
const TOKEN_OTHER = "the token you signed in with is for another cluster";
// The API server answered, with a refusal (internal/api/clients_middleware.go).
const REFUSED_CREDENTIALS = "the cluster refused the credentials";
const MAY_NOT_ACT_FOR_YOU = "KubeGlass's credentials for the cluster may not act for you";
const REFUSED_USER = "the cluster refused this user";
const REFUSAL_TEXTS = new Set([REFUSED_CREDENTIALS, MAY_NOT_ACT_FOR_YOU, REFUSED_USER]);
/** The check's reasons (api.Unreached) for an API server that answered with a refusal. */
const REFUSALS = new Set(["credentials", "clientCertificateExpired", "clientCertificateRejected", "tlsRefused", "actFor", "refusedUser"]);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** "v1.32.4-eks-1234abc" → "1.32.4". */
export function shortVersion(version: string | undefined): string | undefined {
  if (!version) return undefined;
  return /^v?(\d+\.\d+(?:\.\d+)?)/.exec(version)?.[1] ?? version;
}

export function buildRows(input: {
  contexts?: KubeContext[];
  fleet?: ClusterHealthSummary[];
  problems?: ClusterProblems[];
  /** The problems request's error: then no row is "checking" any more. */
  problemsError?: unknown;
  current: string;
  pinned: string[];
}): FleetRow[] {
  const problemsFailed = !!input.problemsError && !input.problems;
  const fleet = new Map((input.fleet ?? []).map((c) => [c.context, c]));
  const problems = new Map((input.problems ?? []).map((c) => [c.context, c]));
  const auth = new Map((input.contexts ?? []).map((c) => [c.name, c.authInfoType]));
  const names = input.contexts?.length ? input.contexts.map((c) => c.name) : [...new Set([...fleet.keys(), ...problems.keys()])];
  const pinned = new Set(input.pinned);

  const rows = names.map((name): FleetRow => {
    const f = fleet.get(name);
    const p = problems.get(name);
    const signIn = p?.error === NOT_SIGNED_IN || (f?.status === "unknown" && !!f.error?.startsWith(NOT_CHECKED));
    const slow = f?.status === "unknown" && f.error === NOT_CHECKED_IN_TIME;
    // The problems check decides here too; fleet health's until it answers.
    const why = p ? (p.reachable ? undefined : p.why) : f?.why;
    // The problems check is the newer of the two and decides.
    const reachable = p ? p.reachable : f && !slow ? f.status !== "unreachable" && f.status !== "unknown" : undefined;
    const errors = p?.counts.error ?? 0;
    const warnings = p?.counts.warn ?? 0;
    const partial = !!p?.reachable && !!p.error?.includes(TOO_SLOW);
    const unavailable = p?.unavailable ?? [];
    const unanswered = p?.unanswered ?? [];
    const refused = reachable === false && (why ? REFUSALS.has(why.reason) : REFUSAL_TEXTS.has(p?.error ?? f?.error ?? ""));
    const state: ClusterState = signIn ? "signIn"
      : why?.reason === "slow" ? "slow"
        : refused ? "refused"
        : reachable === false ? "unreachable"
        : !p ? problemsFailed || slow ? "unknown" : "checking"
          : errors ? "error" : warnings ? "warn"
            : partial || unavailable.length || unanswered.length ? "unknown" : "ok";
    const answered = reachable !== false && f && f.status !== "unreachable" && f.status !== "unknown";
    const nodesHidden = !!answered && f.error === NO_NODES;
    return {
      name,
      current: name === input.current,
      pinned: pinned.has(name),
      state,
      provider: answered ? providerLabel(f.provider) : undefined,
      version: answered ? shortVersion(f.version) : undefined,
      fullVersion: answered ? f.version : undefined,
      nodes: answered && !nodesHidden && f.nodeCount > 0 ? { ready: f.readyNodeCount ?? f.nodeCount, total: f.nodeCount } : undefined,
      nodesHidden,
      errors,
      warnings,
      partial,
      unavailable,
      unanswered,
      problems: p?.problems ?? [],
      alerts: p?.alerts ?? [],
      authType: auth.get(name),
      error: p?.error ?? f?.error,
      why,
    };
  });
  // Pinned clusters first, then by name; the order doesn't move as health changes.
  return rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || collator.compare(a.name, b.name));
}

/**
 * A row for a cluster known only by why it can't be used (the connection
 * check's answer), for the words reasonText and shortReason give it.
 */
export function reachRow(name: string, why: Unreached | undefined, authType?: string): FleetRow {
  return {
    name, current: true, pinned: false, state: why?.reason === "slow" ? "slow" : "unreachable", nodesHidden: false, errors: 0, warnings: 0,
    partial: false, unavailable: [], unanswered: [], problems: [], alerts: [], authType, why,
  };
}

/** The Overview of a cluster; following the link switches to it. */
export const overviewHref = (cluster: string) => withCluster("/", cluster);

export interface RowActions {
  switchTo: (name: string) => void;
  togglePin: (name: string) => void;
  /** Undefined when the user may not change the kubeconfig. */
  remove?: (name: string) => void;
  recheck: () => void;
  /** The cluster being switched to. */
  switching: string | null;
}

/** "3 errors" and "1 warning", leaving out a count of 0, each in its state's color. */
export function problemCounts(row: FleetRow): { text: string; className: string }[] {
  const parts = [];
  if (row.errors > 0) parts.push({ text: t("fleet.errors", { count: row.errors }), className: "text-status-error" });
  if (row.warnings > 0) parts.push({ text: t("fleet.warnings", { count: row.warnings }), className: "text-status-warning" });
  return parts;
}

export const isProblem = (row: FleetRow) => row.state === "error" || row.state === "warn";
export const isUnreachable = (row: FleetRow) => row.state === "unreachable" || row.state === "signIn";

/** The words that filter by state, in English and the user's language. */
function keyword(word: "problems" | "unreachable" | "pinned"): Set<string> {
  return new Set([word, t(`fleet.keyword.${word}`).toLowerCase()]);
}

/** The letters of `term` appear in `text` in order: "usep" matches "us-east-prod". */
export function fuzzyMatch(text: string, term: string): boolean {
  let at = 0;
  for (const ch of text) {
    if (at === term.length) break;
    if (ch === term[at]) at++;
  }
  return at === term.length;
}

/**
 * Every term must match: a part of the name, provider or version, or one of
 * the words "problems", "unreachable" and "pinned". With `fuzzy`, a term also
 * matches a name that has its letters in order.
 */
export function filterRows(rows: FleetRow[], query: string, opts?: { fuzzy?: boolean }): FleetRow[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return rows;
  const problems = keyword("problems");
  const unreachable = keyword("unreachable");
  const pinned = keyword("pinned");
  return rows.filter((row) => {
    const text = [row.name, row.provider, row.version].filter(Boolean).join(" ").toLowerCase();
    return terms.every((term) => {
      if (problems.has(term)) return isProblem(row);
      if (unreachable.has(term)) return isUnreachable(row);
      if (pinned.has(term)) return row.pinned;
      return text.includes(term) || (!!opts?.fuzzy && fuzzyMatch(row.name.toLowerCase(), term));
    });
  });
}

/** Adds or removes a state word from the filter. */
export function toggleKeyword(query: string, word: "problems" | "unreachable"): string {
  const words = keyword(word);
  const terms = query.split(/\s+/).filter(Boolean);
  const without = terms.filter((term) => !words.has(term.toLowerCase()));
  return (without.length === terms.length ? [...terms, t(`fleet.keyword.${word}`)] : without).join(" ");
}

export function hasKeyword(query: string, word: "problems" | "unreachable"): boolean {
  const words = keyword(word);
  return query.split(/\s+/).some((term) => words.has(term.toLowerCase()));
}

export type Reason = "signIn" | "tokenOther" | "badEntry" | "credentials" | "clientCertificateExpired" | "clientCertificateRejected" | "tlsRefused"
  | "actFor" | "refused" | "noAnswer" | "slow"
  | "pluginMissing" | "pluginFailed" | "certificateHost" | "certificateAuthority" | "certificateExpired" | "certificate";

/** Contexts whose credentials come from a plugin or a login, which can expire. */
const EXEC_AUTH = /exec|oidc|auth-provider/;

/** Tools that sign in for the kubeconfig's credential plugins, by auth type. */
const SIGN_IN_TOOLS: Record<string, string> = {
  /* i18n-ignore */ "aws-exec": "AWS CLI",
  /* i18n-ignore */ "gcp-exec": "gcloud CLI",
  /* i18n-ignore */ "openshift-exec": "oc CLI",
};

/** The check's reasons (api.Unreached) and the row's for each. */
const WHY_REASON: Record<string, Reason> = {
  noAnswer: "noAnswer",
  slow: "slow",
  pluginMissing: "pluginMissing",
  pluginFailed: "pluginFailed",
  certificateHost: "certificateHost",
  certificateAuthority: "certificateAuthority",
  certificateExpired: "certificateExpired",
  certificate: "certificate",
  credentials: "credentials",
  clientCertificateExpired: "clientCertificateExpired",
  clientCertificateRejected: "clientCertificateRejected",
  tlsRefused: "tlsRefused",
  actFor: "actFor",
  refusedUser: "refused",
  badEntry: "badEntry",
  tokenOther: "tokenOther",
};

/** A plugin that failed: client-go says with which exit code. */
const EXIT_CODE = /failed with exit code (\d+)/;

/** Why the row's cluster can't be checked, as reasonText and shortReason put it. */
export function reasonOf(row: FleetRow): Reason {
  if (row.state === "signIn") return "signIn";
  const fromWhy = row.why && WHY_REASON[row.why.reason];
  if (fromWhy) return fromWhy;
  if (row.error === TOKEN_OTHER) return "tokenOther";
  if (row.error === REFUSED_CREDENTIALS) return "credentials";
  if (row.error === MAY_NOT_ACT_FOR_YOU) return "actFor";
  if (row.error === REFUSED_USER) return "refused";
  return NO_CLIENT.test(row.error ?? "") ? "badEntry" : "noAnswer";
}

/** Why a cluster doesn't answer, or what it answered, in plain words, and what to do about it. */
export function reasonText(row: FleetRow): { what: string; next: string } {
  const tool = SIGN_IN_TOOLS[row.authType ?? ""];
  const signInAgain = tool ? t("fleet.reason.signInAgainWith", { tool }) : t("fleet.reason.signInAgain");
  const why = row.why ?? { reason: "" };
  const program = why.program ?? "";
  switch (reasonOf(row)) {
    case "slow":
      return { what: program ? t("fleet.reason.pluginSlow", { program }) : t("fleet.reason.slow"), next: t("fleet.reason.slowNext") };
    case "pluginMissing":
      return { what: t("fleet.reason.pluginMissing", { program }), next: why.detail || t("fleet.reason.pluginMissingNext", { program }) };
    case "pluginFailed": {
      const code = EXIT_CODE.exec(why.detail ?? "")?.[1];
      const what = code ? t("fleet.reason.pluginExited", { program, code }) : t("fleet.reason.pluginFailed", { program, detail: why.detail ?? "" });
      return { what, next: tool ? signInAgain : t("fleet.reason.pluginFailedNext", { program }) };
    }
    case "certificateHost":
      return { what: t("fleet.reason.certificateHost", { names: kindsText(why.names ?? [], 4), host: why.host ?? "" }), next: t("fleet.reason.certificateHostNext") };
    case "certificateAuthority":
      return { what: t("fleet.reason.certificateAuthority"), next: t("fleet.reason.certificateAuthorityNext") };
    case "certificateExpired":
      return { what: t("fleet.reason.certificateExpired", { date: formatDateTime(why.date ?? "") }), next: t("fleet.reason.certificateExpiredNext") };
    case "certificate":
      return { what: t("fleet.reason.certificate", { detail: why.detail ?? "" }), next: t("fleet.reason.entryNext") };
    case "signIn": return { what: t("fleet.reason.signIn"), next: t("fleet.reason.signInNext") };
    case "tokenOther": return { what: t("plainError.tokenOtherCluster"), next: t("fleet.reason.tokenOtherNext") };
    case "badEntry":
      return { what: why.detail ? t("fleet.reason.badEntryWhy", { detail: why.detail }) : t("fleet.reason.badEntry"), next: t("fleet.reason.entryNext") };
    case "credentials":
      return { what: t("fleet.reason.credentials"), next: EXEC_AUTH.test(row.authType ?? "") ? signInAgain : t("fleet.reason.entryNext") };
    case "clientCertificateExpired":
      return { what: t("fleet.reason.clientCertificateExpired", { date: formatDateTime(why.date ?? "") }), next: t("fleet.reason.clientCertificateExpiredNext") };
    case "clientCertificateRejected":
      return { what: t("fleet.reason.clientCertificateRejected", { detail: why.detail ?? "" }), next: t("fleet.reason.clientCertificateRejectedNext") };
    case "tlsRefused": return { what: t("fleet.reason.tlsRefused", { detail: why.detail ?? "" }), next: t("fleet.reason.entryNext") };
    case "actFor": return { what: t("fleet.reason.actFor"), next: t("fleet.reason.refusedNext") };
    case "refused": return { what: t("fleet.reason.refused"), next: t("fleet.reason.refusedNext") };
    case "noAnswer":
      return { what: t("fleet.reason.noAnswer"), next: EXEC_AUTH.test(row.authType ?? "") ? signInAgain : t("fleet.reason.networkNext") };
  }
}

/** Why a cluster isn't checked, in a few words for a chip: "Doesn't answer", "Token for another cluster". */
export function shortReason(row: FleetRow): string {
  switch (reasonOf(row)) {
    case "signIn": return t("fleet.state.signIn");
    case "tokenOther": return t("fleet.state.tokenOther");
    case "credentials": return t("fleet.state.credentials");
    case "clientCertificateExpired": return t("fleet.state.clientCertificateExpired");
    case "clientCertificateRejected": return t("fleet.state.clientCertificateRejected");
    case "tlsRefused": return t("fleet.state.tlsRefused");
    case "actFor": return t("fleet.state.actFor");
    case "refused": return t("fleet.state.refused");
    case "badEntry": return t("fleet.state.badEntry");
    case "slow": return t("fleet.state.slow");
    case "pluginMissing": return t("fleet.state.pluginMissing");
    case "pluginFailed": return t("fleet.state.pluginFailed");
    case "certificateHost": return t("fleet.state.certificateHost");
    case "certificateAuthority": return t("fleet.state.certificateAuthority");
    case "certificateExpired": return t("fleet.state.certificateExpired");
    case "certificate": return t("fleet.state.certificate");
    case "noAnswer": return t("fleet.state.unreachable");
  }
}

/**
 * Why a cluster can't be used, in a few words for where only that is
 * said (a palette row, the cluster pill): shortReason's, with the date an
 * expired client certificate expired.
 */
export function shortWhy(why: Unreached): string {
  if (why.reason === "clientCertificateExpired" && why.date) return t("fleet.state.clientCertificateExpiredOn", { date: formatDateTime(why.date) });
  return shortReason(reachRow("", why));
}

/**
 * The row's state in a word or two, for its dot's tooltip and a screen
 * reader: Healthy, Has errors, or why it can't be checked ("Plugin not
 * installed"), where "Doesn't answer" would say less, or something untrue.
 */
export function stateLabel(row: FleetRow): string {
  return row.state === "unreachable" || row.state === "slow" || row.state === "refused" ? shortReason(row) : t(`fleet.state.${row.state}`);
}

/**
 * The state as a chip has room for (Other clusters, the palette): the
 * counts, Healthy, Checking…, Not fully checked, or why it can't be
 * checked in a few words.
 */
export function shortStateText(row: FleetRow): string {
  switch (row.state) {
    case "unknown": return t("fleet.state.unknown");
    case "unreachable":
    case "slow":
    case "refused": return shortReason(row);
    default: return stateText(row);
  }
}

/** Why a cluster with no problems found isn't known to be fine. */
export function unknownText(row: FleetRow): string {
  if (row.partial || row.error === NOT_CHECKED_IN_TIME) return t("fleet.unknown.partial");
  if (row.unavailable.length) return t("fleet.unknown.cantList", { kinds: kindsText(row.unavailable) });
  if (row.unanswered.length) return t("fleet.unknown.unanswered", { kinds: kindsText(row.unanswered) });
  return t("fleet.unknown.failed");
}

/**
 * What the Clusters page says about the cluster, in a few words: its problem
 * counts, Healthy, Checking…, why it doesn't answer, or that it needs a
 * sign-in. The cluster switcher and the Overview say the same.
 */
export function stateText(row: FleetRow): string {
  switch (row.state) {
    case "error":
    case "warn": {
      const counts = problemCounts(row).map((p) => p.text).join(", ");
      return row.partial ? `${counts} ${t("fleet.partialShort")}` : counts;
    }
    case "ok": return t("fleet.state.ok");
    case "checking": return t("fleet.checking");
    case "unknown": return unknownText(row);
    case "unreachable":
    case "refused": return reasonText(row).what;
    case "slow": return t("fleet.state.slow");
    case "signIn": return t("fleet.state.signIn");
  }
}
