// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Security › Access: what a user, group or service account may do (the
 * access matrix), who may do something (who can), and a guided way to
 * create a role or binding. The RBAC objects themselves are lists under
 * Resources › Access.
 */
import { Check, ChevronRight, Minus, Plus, PlusCircle, Search, Shield, ShieldCheck, ShieldX } from "lucide-react";
import { type ReactNode, type SubmitEvent, useCallback, useId, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { kubeToast } from "@/components/notifications/Toast";
import { QueryError } from "@/components/shared/QueryError";
import { Button, Select, ViewSwitch } from "@/components/ui";
import { MiddleTruncate } from "@/components/ui/MiddleTruncate";
import { useReadOnly } from "@/hooks/security/usePermissions";
import {
  type CreateBindingRequest,
  type CreateRoleRequest,
  type PolicyRule,
  type SubjectQuery,
  useAccessMatrix,
  useClusterIdentity,
  useCreateBinding,
  useCreateRole,
  useOwnAccess,
  useWhoCan,
} from "@/hooks/security/useRBAC";
import { useIsMobile } from "@/hooks/ui/useIsMobile";
import { useDraftSearchParam, useListFilterParam } from "@/hooks/useDraftSearchParam";
import { useLastError } from "@/hooks/useLastError";
import { useOnChange } from "@/hooks/useOnChange";
import { useSearchParam } from "@/hooks/useSearchParam";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { useUpdateSearchParams } from "@/hooks/useUpdateSearchParams";
import { sentenceGap, t, Trans } from "@/i18n";
import { hrefFor, listHref } from "@/kinds/paths";
import { ApiError } from "@/lib/api";
import { joinWords } from "@/lib/kinds-text";
import { plainError, refusedIdentity } from "@/lib/plain-error";
import { parseServiceAccount, SA_PREFIX, type ServiceAccountInput } from "@/lib/service-account";
import { cn, namesWithMore } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import type { AccessGrant, AccessRule, OwnRule, RefusedList, SubjectKind, WhoCanEntry } from "@/types/rbac";

type AccessView = "matrix" | "whocan" | "create";
const ACCESS_VIEWS = ["matrix", "whocan", "create"] as const;
/** The list a created object shows up in. */
type RBACList = "roles" | "clusterroles" | "rolebindings" | "clusterrolebindings";

const RBAC_API = "rbac.authorization.k8s.io/v1";
/** A binding's subject and role kinds, named as the API names them. */
const SUBJECT_KINDS = (["User", "Group", "ServiceAccount"] as const satisfies readonly SubjectKind[]).map((k) => ({ value: k, label: k }));
const ROLE_KINDS = (["ClusterRole", "Role"] as const).map((k) => ({ value: k, label: k }));

/** Access in the namespace picked in the top bar, or in `namespace` (a project's page picks one of its own). */
export default function AccessPage({ namespace }: { namespace?: string } = {}) {
  const readOnly = useReadOnly();
  const views = readOnly ? ACCESS_VIEWS.filter((v) => v !== "create") : ACCESS_VIEWS;
  const [view, setView] = useTabSearchParam<AccessView>("view", "matrix", views);
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const ns = namespace ?? (currentNamespace === "all" ? undefined : currentNamespace);
  const navigate = useNavigate();
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 animate-fade-in">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ViewSwitch
          label={t("rbac.view.label")}
          value={view}
          onChange={setView}
          options={views.map((v) => ({ value: v, label: t(`rbac.view.${v}`) }))}
        />
        <p className="text-xs text-content-tertiary">{t(`rbac.intro.${view}`)}</p>
      </div>
      {view === "matrix" && <MatrixView namespace={ns} />}
      {view === "whocan" && <WhoCanView namespace={ns} />}
      {view === "create" && <CreateView namespace={ns} onOpenList={(list) => void navigate(listHref(list))} />}
    </div>
  );
}

// Links

const objectLink = (kind: string, name: string, namespace?: string) => hrefFor({ apiVersion: RBAC_API, kind, name, namespace });

/** A link to a role or binding, after its kind unless `bare` (a phone's narrow column). */
/** A link to a role or binding; its name is cut in the middle, keeping at most tail characters of its end (12 by default). */
function ObjectLink({ kind, name, namespace, bare, tail }: { kind: string; name: string; namespace?: string; bare?: boolean; tail?: number }) {
  const href = objectLink(kind, name, namespace);
  // Cut in the middle, as the lists cut names: the end tells roles apart.
  const text = <MiddleTruncate text={name} max={tail} className="font-mono" />;
  return (
    <span className="inline-flex min-w-0 max-w-full items-baseline gap-1.5">
      {!bare && <span className="shrink-0 text-xs text-content-tertiary">{kind}</span>}
      {href ? <Link to={href} className="min-w-0 text-content hover:text-accent hover:underline" title={name}>{text}</Link> : <span className="min-w-0">{text}</span>}
    </span>
  );
}

const Everywhere = () => <span className="text-content-tertiary">{t("rbac.matrix.everywhere")}</span>;

/** The API server refused to let you read what the page needs, rather than refusing who you act as. */
const isRefusal = (error: unknown) => error instanceof ApiError && error.status === 403 && !refusedIdentity(error);

// Access matrix

const VERBS = ["get", "list", "watch", "create", "update", "patch", "delete"] as const;
const VERB_SET = new Set<string>(VERBS);

/** A row of verbs on one resource: the matrix's, or your own from the API server. */
type VerbRow = Pick<AccessRule, "apiGroup" | "resource" | "resourceNames" | "verbs">;

const allows = (rule: VerbRow, verb: string) => rule.verbs.includes("*") || rule.verbs.includes(verb);
const otherVerbs = (rule: VerbRow) => (rule.verbs.includes("*") ? [] : rule.verbs.filter((v) => !VERB_SET.has(v)));

function VerbCell({ allowed }: { allowed: boolean }) {
  return allowed ? (
    <>
      <Check className="inline size-3.5 text-status-success" aria-hidden />
      <span className="sr-only">{t("rbac.matrix.allowed")}</span>
    </>
  ) : (
    <>
      <Minus className="inline size-3.5 text-content-tertiary/50" aria-hidden />
      <span className="sr-only">{t("rbac.matrix.notAllowed")}</span>
    </>
  );
}

function ResourceCell({ rule }: { rule: VerbRow }) {
  const group = rule.apiGroup === "*" ? t("rbac.matrix.allGroups") : rule.apiGroup || t("rbac.matrix.coreGroup");
  return (
    <span className="inline-flex min-w-0 items-baseline gap-1.5">
      <span className="truncate font-mono text-content">{rule.resource === "*" ? t("rbac.matrix.allResources") : rule.resource}</span>
      <span className="shrink-0 text-xs text-content-tertiary">{group}</span>
      {rule.resourceNames?.length ? (
        <span className="truncate text-xs text-content-secondary" title={rule.resourceNames.join(", ")}>
          {t("rbac.matrix.onlyNames", { names: rule.resourceNames.join(", ") })}
        </span>
      ) : null}
    </span>
  );
}

function resourceColumn<R extends VerbRow>(): TableColumn<R> {
  return {
    key: "resource", label: t("rbac.matrix.resource"), width: "minmax(12rem, 2fr)", hideable: false,
    render: (r) => <ResourceCell rule={r} />,
    sortValue: (r) => `${r.resource} ${r.apiGroup}`,
    searchValue: (r) => `${r.resource} ${r.apiGroup} ${(r.resourceNames ?? []).join(" ")}`,
  };
}

/** A phone's one column for the verbs. */
function verbsColumn<R extends VerbRow>(): TableColumn<R> {
  return {
    key: "verbs", label: t("rbac.matrix.verbs"), width: "8rem", mobile: true, wrap: true,
    render: (r) => <span className="text-xs text-content-secondary">{r.verbs.includes("*") ? t("rbac.matrix.everyVerb") : r.verbs.join(", ")}</span>,
  };
}

/** A column for each common verb, and one for the others. */
function verbColumns<R extends VerbRow>(): TableColumn<R>[] {
  return [
    ...VERBS.map((v): TableColumn<R> => ({
      key: v, label: v, headerTitle: t(`rbac.verbHelp.${v}`), width: "4rem", align: "center",
      render: (r) => <VerbCell allowed={allows(r, v)} />,
      sortValue: (r) => (allows(r, v) ? 1 : 0),
      searchValue: (r) => (allows(r, v) ? v : ""),
    })),
    {
      key: "other", label: t("rbac.matrix.otherVerbs"), width: "minmax(7rem, 1fr)",
      render: (r) => {
        if (r.verbs.includes("*")) return <span className="text-xs text-content">{t("rbac.matrix.everyVerb")}</span>;
        const other = otherVerbs(r);
        return other.length ? <span className="font-mono text-xs text-content-secondary" title={other.join(", ")}>{other.join(", ")}</span> : <span className="text-content-tertiary">–</span>;
      },
      searchValue: (r) => (r.verbs.includes("*") ? "*" : otherVerbs(r).join(" ")),
    },
  ];
}

function GrantsList({ grants }: { grants: readonly AccessGrant[] }) {
  return (
    <table className="text-xs">
      <thead className="text-left text-content-tertiary">
        <tr>
          <th className="pb-1 pr-6 font-medium">{t("rbac.matrix.role")}</th>
          <th className="pb-1 pr-6 font-medium">{t("rbac.matrix.binding")}</th>
          <th className="pb-1 font-medium">{t("rbac.matrix.where")}</th>
        </tr>
      </thead>
      <tbody>
        {grants.map((g) => (
          <tr key={`${g.bindingKind}/${g.namespace ?? ""}/${g.binding}/${g.role}`}>
            <td className="py-0.5 pr-6"><ObjectLink kind={g.roleKind} name={g.role} namespace={g.namespace} /></td>
            <td className="py-0.5 pr-6"><ObjectLink kind={g.bindingKind} name={g.binding} namespace={g.namespace} /></td>
            <td className="py-0.5 font-mono text-content-secondary">{g.namespace ?? <Everywhere />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** The subject in the address: ?subject=jane&kind=User, or a service account's full name. */
function subjectFromParams(kind: string, subject: string): SubjectQuery | undefined {
  if (!subject) return undefined;
  if (subject.startsWith(SA_PREFIX)) {
    const [namespace = "", name = ""] = subject.slice(SA_PREFIX.length).split(":");
    return { kind: "ServiceAccount", name, namespace };
  }
  return { kind: kind === "Group" ? "Group" : "User", name: subject };
}

/** Why what was typed can't be a ServiceAccount. */
function serviceAccountProblem(sa: Extract<ServiceAccountInput, { error: string }>): string {
  return sa.error === "namespace" ? t("rbac.matrix.badSaNamespace", { namespace: sa.value }) : t("rbac.matrix.badSaName", { name: sa.value });
}

function MatrixView({ namespace }: { namespace?: string }) {
  const [kindParam] = useSearchParam("kind");
  const [subjectParam] = useSearchParam("subject");
  // In the address, so Back to the list keeps it; each table has its own.
  const { draft: filter, setDraft: setFilter } = useDraftSearchParam("q");
  const update = useUpdateSearchParams();
  const asked = useMemo(() => subjectFromParams(kindParam, subjectParam), [kindParam, subjectParam]);
  const identity = useClusterIdentity();
  const compact = useIsMobile();
  const problemId = useId();

  // Without a subject in the address, the matrix is the signed-in user's.
  const mine = useMemo<SubjectQuery | undefined>(
    () => (identity.data?.user ? { kind: "User", name: identity.data.user, groups: identity.data.groups } : undefined),
    [identity.data],
  );
  const subject = asked ?? mine;
  const matrix = useAccessMatrix(subject, namespace);

  // The form starts from the subject shown and follows it when the address
  // changes. A ServiceAccount's namespace is the address's, else the
  // namespace picked (which can arrive after the first render), until the
  // user types one.
  const [kind, setKind] = useState<SubjectKind>(asked?.kind ?? "User");
  const [name, setName] = useState(asked?.name ?? "");
  const [saTyped, setSaTyped] = useState<string>();
  const saNamespace = saTyped ?? asked?.namespace ?? namespace ?? "default";
  const [problem, setProblem] = useState<string>();
  useOnChange(asked, (a) => {
    setKind(a?.kind ?? "User");
    setName(a?.name ?? "");
    setSaTyped(undefined);
    setProblem(undefined);
  });

  const show = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const n = name.trim();
    if (!n) return;
    // A ServiceAccount typed as namespace/name or by its user name is split; what can't be one says why.
    const sa = kind === "ServiceAccount" ? parseServiceAccount(n, saNamespace || "default") : undefined;
    if (sa && "error" in sa) {
      setProblem(serviceAccountProblem(sa));
      return;
    }
    setProblem(undefined);
    update((p) => {
      if (sa) {
        p.set("subject", `${SA_PREFIX}${sa.namespace}:${sa.name}`);
        p.delete("kind");
      } else {
        p.set("subject", n);
        if (kind === "Group") p.set("kind", "Group");
        else p.delete("kind");
      }
    });
  };
  const showMine = () => update((p) => { p.delete("subject"); p.delete("kind"); });

  const columns = useMemo<TableColumn<AccessRule>[]>(() => {
    if (compact) return [resourceColumn(), verbsColumn()];
    return [
      resourceColumn(),
      {
        key: "where", label: t("rbac.matrix.where"), width: "minmax(8rem, 1fr)",
        render: (r) => (r.namespace ? <span className="font-mono text-xs text-content-secondary">{r.namespace}</span> : <span className="text-xs"><Everywhere /></span>),
        sortValue: (r) => r.namespace,
        searchValue: (r) => r.namespace,
      },
      ...verbColumns<AccessRule>(),
      {
        key: "grants", label: t("rbac.matrix.grantedBy"), width: "minmax(12rem, 1.5fr)",
        render: (r) => {
          const [first, ...rest] = r.grants;
          if (!first) return null;
          return (
            <span className="inline-flex min-w-0 items-baseline gap-2 text-xs">
              <ObjectLink kind={first.roleKind} name={first.role} namespace={first.namespace} />
              {rest.length > 0 && <span className="shrink-0 text-content-tertiary">{t("rbac.matrix.moreGrants", { count: rest.length })}</span>}
            </span>
          );
        },
        sortValue: (r) => r.grants[0]?.role ?? "",
        searchValue: (r) => r.grants.map((g) => `${g.role} ${g.binding}`).join(" "),
      },
    ];
  }, [compact]);

  const isMine = !asked && !!mine;
  const data = matrix.data;
  const matrixError = useLastError(matrix, [subject?.kind, subject?.namespace, subject?.name, namespace].join("/"));
  // You may not read the bindings: what the API server says you may do takes the matrix's place.
  const refused = !data && isRefusal(matrixError);
  // Some of the lists were refused. For your own access in a namespace the
  // API server's answer is whole, so it takes the matrix's place too.
  const partial = data?.refused?.length ? data.refused : undefined;
  const ownInstead = !!partial && isMine && !!namespace;
  const groups = data?.groups ?? [];
  const intro = !subject || refused ? null : (
    <p className="text-xs text-content-secondary">
      {isMine
        ? <Trans k="rbac.matrix.forYou" values={{ user: <span className="font-mono text-content">{subject.name}</span> }} />
        : <Trans k="rbac.matrix.forSubject" values={{ kind: subject.kind, name: <span className="font-mono text-content">{subject.namespace ? `${subject.namespace}/${subject.name}` : subject.name}</span> }} />}
      {groups.length > 0 && sentenceGap() + t("rbac.matrix.groupsCount", { groups: groups.join(", ") })}
      {sentenceGap() + (namespace ? t("rbac.matrix.inNamespace", { namespace }) : t("rbac.matrix.allNamespaces"))}
    </p>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <form onSubmit={show} className="flex flex-wrap items-center gap-2" aria-label={t("rbac.matrix.formLabel")}>
        <Select
          value={kind}
          onChange={(v) => setKind(v as SubjectKind)}
          aria-label={t("rbac.subjectKind")}
          className="h-7 py-0 text-xs"
          options={SUBJECT_KINDS}
        />
        {kind === "ServiceAccount" && (
          <input
            type="text"
            value={saNamespace}
            onChange={(e) => { setSaTyped(e.target.value); setProblem(undefined); }}
            aria-label={t("rbac.matrix.saNamespace")}
            placeholder={t("common.namespace")}
            className="kg-input h-7 w-36 py-0 font-mono text-xs"
          />
        )}
        <input
          type="text"
          value={name}
          onChange={(e) => { setName(e.target.value); setProblem(undefined); }}
          aria-label={t("rbac.subjectName")}
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem ? problemId : undefined}
          placeholder={t(`rbac.matrix.placeholder.${kind}`)}
          className="kg-input h-7 min-w-0 flex-1 basis-48 py-0 font-mono text-xs sm:max-w-sm"
        />
        <Button type="submit" size="sm" variant="primary" disabled={!name.trim()}>{t("rbac.matrix.show")}</Button>
        {asked && mine && <Button type="button" size="sm" variant="ghost" onClick={showMine}>{t("rbac.matrix.showMine")}</Button>}
        {problem && <p id={problemId} role="alert" className="basis-full text-xs text-status-error">{problem}</p>}
      </form>

      {intro}

      {!subject && !identity.isLoading ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-content-tertiary">
          {t("rbac.matrix.noIdentity")}
        </p>
      ) : refused ? (
        <OwnAccessView namespace={namespace} other={asked}><RefusedNotice namespace={namespace} error={matrixError} /></OwnAccessView>
      ) : ownInstead ? (
        <OwnAccessView namespace={namespace}><PartialNotice refused={partial} unread={data?.unread ?? []} mine /></OwnAccessView>
      ) : matrixError && !data ? (
        <QueryError error={matrixError} onRetry={() => void matrix.refetch()} headings={{ failed: t("rbac.matrix.errorLoad") }} />
      ) : (
        <>
          {partial && <PartialNotice refused={partial} unread={data?.unread ?? []} />}
          <DataTable<AccessRule>
            tableId="rbac-matrix"
            label={t("rbac.view.matrix")}
            columns={columns}
            data={data?.rules ?? []}
            isLoading={identity.isLoading || matrix.isLoading}
            rowKey={(r) => [r.apiGroup, r.resource, r.namespace, (r.resourceNames ?? []).join(",")].join("/")}
            defaultSort={{ column: "" }}
            renderExpandedRow={(r) => <GrantsList grants={r.grants} />}
            emptyMessage={partial ? t("rbac.partial.empty") : t("rbac.matrix.empty")}
            filterPlaceholder={t("rbac.matrix.filter")}
            filter={filter}
            onFilterChange={setFilter}
            exportName="access"
          />
        </>
      )}
    </div>
  );
}

const noticeBox = "flex items-start gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-xs";

/** The API server's own words, for whoever wants them. */
function Reasons({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <details className="text-content-tertiary">
      <summary className="cursor-pointer select-none hover:text-content-secondary">{t("listState.details")}</summary>
      <p className="mt-1 whitespace-pre-line break-words font-mono">{text}</p>
    </details>
  );
}

/** That you may not read the bindings, in the API server's words. */
function RefusedNotice({ namespace, error }: { namespace?: string; error: unknown }) {
  return (
    <div className={noticeBox}>
      <ShieldX className="mt-0.5 size-4 shrink-0 text-status-warning" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <h3 className="text-sm font-medium text-content">{namespace ? t("rbac.refused.titleIn", { namespace }) : t("rbac.refused.title")}</h3>
        <p className="text-content-secondary">{t("rbac.refused.body")}</p>
        <Reasons text={plainError(error).detail} />
      </div>
    </div>
  );
}

/**
 * Over an answer worked out from some of the lists: those you may not
 * read, and the bindings to roles you may not read. For your own access
 * (mine), what follows is the API server's list.
 */
function PartialNotice({ refused, unread, mine = false }: { refused: readonly RefusedList[]; unread: readonly AccessGrant[]; mine?: boolean }) {
  const kinds = joinWords(refused.map((r) => r.kind));
  return (
    <div role="status" className={noticeBox}>
      <ShieldX className="mt-0.5 size-4 shrink-0 text-status-warning" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-content">{mine ? t("rbac.partial.refusedMine", { kinds }) : t("rbac.partial.refused", { kinds })}</p>
        {unread.length > 0 && (
          <>
            <p className="text-content-secondary">{mine ? t("rbac.partial.unreadMine") : t("rbac.partial.unread")}</p>
            <div className="overflow-x-auto"><GrantsList grants={unread} /></div>
          </>
        )}
        <Reasons text={refused.map((r) => r.reason).join("\n")} />
      </div>
    </div>
  );
}

/**
 * In place of the matrix when you may not read the bindings it needs: why
 * (children, a notice), and what the API server says you may do yourself
 * in the namespace (a SelfSubjectRulesReview, which it answers for anyone).
 * other is the subject asked about, when it isn't you.
 */
function OwnAccessView({ namespace, other, children }: { namespace?: string; other?: SubjectQuery; children: ReactNode }) {
  const own = useOwnAccess(namespace, true);
  const { draft: filter, setDraft: setFilter } = useListFilterParam("q-own");
  const ownError = useLastError(own, namespace ?? "");
  const compact = useIsMobile();
  const titleId = useId();
  const columns = useMemo<TableColumn<OwnRule>[]>(() => (compact ? [resourceColumn(), verbsColumn()] : [resourceColumn(), ...verbColumns<OwnRule>()]), [compact]);
  const otherName = other && (other.namespace ? `${other.namespace}/${other.name}` : other.name);
  return (
    <>
      {children}
      {!namespace ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-content-tertiary">{t("rbac.own.pickNamespace")}</p>
      ) : (
        <section aria-labelledby={titleId} className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="space-y-0.5">
            <h3 id={titleId} className="text-sm font-medium text-content">{t("rbac.own.title", { namespace })}</h3>
            <p className="text-xs text-content-secondary">
              {t("rbac.own.intro")}
              {otherName && sentenceGap() + t("rbac.own.notTheirs", { name: otherName })}
              {own.data?.incomplete && sentenceGap() + t("rbac.own.incomplete")}
              {own.data?.evaluationError && sentenceGap() + t("rbac.own.evaluationError")}
            </p>
            {own.data?.evaluationError && <div className="text-xs"><Reasons text={own.data.evaluationError} /></div>}
          </div>
          {ownError && !own.data ? (
            <QueryError compact error={ownError} onRetry={() => void own.refetch()} headings={{ failed: t("rbac.own.errorLoad") }} forbiddenCause={t("rbac.own.refusedCause")} />
          ) : (
            <DataTable<OwnRule>
              tableId="rbac-own"
              label={t("rbac.own.label")}
              columns={columns}
              data={own.data?.rules ?? []}
              isLoading={own.isLoading}
              rowKey={(r) => [r.apiGroup, r.resource, (r.resourceNames ?? []).join(",")].join("/")}
              defaultSort={{ column: "" }}
              emptyMessage={t("rbac.own.empty")}
              filterPlaceholder={t("rbac.own.filter")}
              filter={filter}
              onFilterChange={setFilter}
              exportName="my-access"
            />
          )}
        </section>
      )}
    </>
  );
}

// Who can

const WHO_CAN_VERBS = ["get", "list", "watch", "create", "update", "patch", "delete", "deletecollection", "*"];

/**
 * Whether a rule covers verb on the resource asked about ("pods",
 * "deployments.apps", "pods/log"), as the server's Who can matches roles:
 * in the group asked for, or else the one the server matched it in
 * (matched: "" for pods, "apps" for deployments). When neither is known, a
 * rule naming the resource counts in any group, and a wildcard only over
 * every group's. A rule limited to some objects doesn't count.
 */
function covers(rule: { apiGroup: string; resource: string; verbs: readonly string[]; resourceNames?: readonly string[] }, verb: string, asked: string, matched?: string): boolean {
  if (rule.resourceNames?.length) return false;
  if (!rule.verbs.includes(verb) && !rule.verbs.includes("*")) return false;
  // The server reads the resource in any case, as "Pods" for pods.
  const [base = "", ...sub] = asked.toLowerCase().split("/");
  const subresource = sub.join("/");
  const dot = base.indexOf(".");
  const name = dot < 0 ? base : base.slice(0, dot);
  const group = dot < 0 ? matched : base.slice(dot + 1);
  const named = rule.resource === (subresource ? `${name}/${subresource}` : name) || (!!subresource && rule.resource === `*/${subresource}`);
  const groupMatch = rule.apiGroup === "*" || (group !== undefined && rule.apiGroup === group);
  return (named && (groupMatch || group === undefined)) || (rule.resource === "*" && groupMatch);
}

/**
 * What lets you yourself do verb on resource in namespace, when the API
 * server's rules review says you may: your bindings to roles that grant it,
 * from your own access matrix, else your bindings to roles you may not read
 * (unread). Undefined when you may not, or until both answers are in; only
 * in a namespace, where a rules review is asked.
 */
function useYourAccess(verb: string, resource: string, group: string | undefined, namespace: string | undefined, enabled: boolean): { grants: AccessGrant[]; unread: boolean } | undefined {
  const identity = useClusterIdentity();
  const on = enabled && !!namespace;
  const own = useOwnAccess(namespace, on);
  const me = useMemo<SubjectQuery | undefined>(
    () => (on && identity.data?.user ? { kind: "User", name: identity.data.user, groups: identity.data.groups } : undefined),
    [on, identity.data],
  );
  const matrix = useAccessMatrix(me, namespace);
  if (!on || !own.data?.rules.some((r) => covers(r, verb, resource, group))) return undefined;
  const granting = (matrix.data?.rules ?? []).filter((r) => covers(r, verb, resource, group)).flatMap((r) => r.grants);
  const unique = (list: AccessGrant[]) => [...new Map(list.map((g) => [`${g.bindingKind}/${g.namespace ?? ""}/${g.binding}`, g])).values()];
  if (granting.length > 0) return { grants: unique(granting), unread: false };
  return { grants: unique([...(matrix.data?.unread ?? [])]), unread: true };
}

/** You may do what was asked: first, over the bindings that give others the same. */
function YouMay({ verb, resource, you }: { verb: string; resource: string; you: { grants: AccessGrant[]; unread: boolean } }) {
  const { grants, unread } = you;
  const words = grants.length === 0 ? "rbac.whoCan.youHaveUnseen" : unread ? "rbac.whoCan.youHaveUnread" : "rbac.whoCan.youHave";
  return (
    <div role="status" className={noticeBox}>
      <ShieldCheck className="mt-0.5 size-4 shrink-0 text-status-success" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-content">{t(words, { verb, resource })}</p>
        {grants.length > 0 && <div className="overflow-x-auto"><GrantsList grants={grants} /></div>}
      </div>
    </div>
  );
}

function WhoCanView({ namespace }: { namespace?: string }) {
  const [verbParam, setVerbParam] = useSearchParam("verb");
  const [resourceParam, setResourceParam] = useSearchParam("resource");
  const { draft: filter, setDraft: setFilter } = useListFilterParam("q-who-can");
  const [verb, setVerb] = useState(verbParam || "get");
  const [resource, setResource] = useState(resourceParam || "pods");
  const compact = useIsMobile();
  const whoCan = useWhoCan(verbParam, resourceParam, namespace, !!verbParam && !!resourceParam);
  const { data, isLoading, refetch } = whoCan;
  // You first, when the API server says you may: a namespace's admin who
  // may not read the admin role was told nobody may.
  const you = useYourAccess(verbParam, resourceParam, data?.group, namespace, !!data);
  const error = useLastError(whoCan, [verbParam, resourceParam, namespace].join("/"));

  const ask = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!verb || !resource.trim()) return;
    setVerbParam(verb);
    setResourceParam(resource.trim());
  };

  const columns = useMemo<TableColumn<WhoCanEntry>[]>(() => [
    {
      key: "subject", label: t("rbac.whoCan.subject"), width: "minmax(12rem, 2fr)", hideable: false,
      // Cut in the middle, as the lists cut names: a phone shows the end that tells them apart.
      render: (s) => {
        const name = s.namespace ? `${s.namespace}/${s.subject}` : s.subject;
        return (
          <span className="inline-flex min-w-0 max-w-full items-baseline gap-1.5">
            <span className="shrink-0 text-xs text-content-tertiary">{s.subjectKind}</span>
            <span className="min-w-0 font-mono text-content" title={name}><MiddleTruncate text={name} /></span>
          </span>
        );
      },
      sortValue: (s) => `${s.subjectKind} ${s.subject}`,
      searchValue: (s) => `${s.subjectKind} ${s.namespace ?? ""} ${s.subject}`,
    },
    {
      key: "role", label: t("rbac.whoCan.role"), width: "minmax(10rem, 1.5fr)", mobile: true,
      // A role whose rules name the objects gives the access on those only.
      render: (s) => (
        <span className="flex min-w-0 flex-col">
          {/* A phone's column has room for about eleven characters: a shorter end leaves some of the start. */}
          <ObjectLink kind={s.roleKind} name={s.roleName} namespace={s.bindingNamespace} bare={compact} tail={compact ? 7 : undefined} />
          {/* It wraps: a phone has room for little of it, and the names are the point. */}
          {!!s.limitedTo?.length && (
            <span className="whitespace-normal break-words text-xs text-content-tertiary" title={s.limitedTo.join(", ")}>
              {t("rbac.whoCan.onlyNamed", { names: namesWithMore(s.limitedTo) })}
            </span>
          )}
        </span>
      ),
      sortValue: (s) => s.roleName,
      searchValue: (s) => `${s.roleKind} ${s.roleName} ${s.limitedTo?.join(" ") ?? ""}`,
    },
    ...(compact ? [] : [{
      key: "binding", label: t("rbac.whoCan.binding"), width: "minmax(10rem, 1.5fr)",
      render: (s: WhoCanEntry) => <ObjectLink kind={s.bindingKind} name={s.binding} namespace={s.bindingNamespace} />,
      sortValue: (s: WhoCanEntry) => s.binding,
      searchValue: (s: WhoCanEntry) => `${s.bindingKind} ${s.binding}`,
    }, {
      key: "where", label: t("rbac.whoCan.where"), width: "minmax(8rem, 1fr)",
      render: (s: WhoCanEntry) => (s.bindingNamespace ? <span className="font-mono text-xs text-content-secondary">{s.bindingNamespace}</span> : <span className="text-xs"><Everywhere /></span>),
      sortValue: (s: WhoCanEntry) => s.bindingNamespace ?? "",
    }]),
  ], [compact]);

  const askedFor = verbParam && resourceParam;
  // A name the cluster serves no resource by: nobody can do anything to it.
  const notServed = !!data?.notServed;
  const resourceRef = useRef<HTMLInputElement>(null);
  // The button goes with the notice: focus moves to the question, which now names the resource.
  const askAbout = (name: string) => {
    setResource(name);
    setResourceParam(name);
    resourceRef.current?.focus();
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <form onSubmit={ask} className="flex flex-wrap items-center gap-2" aria-label={t("rbac.whoCan.formLabel")}>
        <Select
          value={verb}
          onChange={setVerb}
          aria-label={t("rbac.verb")}
          className="h-7 py-0 font-mono text-xs"
          options={WHO_CAN_VERBS.map((v) => ({ value: v, label: v }))}
        />
        <input
          ref={resourceRef}
          type="text"
          value={resource}
          onChange={(e) => setResource(e.target.value)}
          aria-label={t("rbac.resource")}
          placeholder={t("rbac.whoCan.resourcePlaceholder")}
          className="kg-input h-7 min-w-0 flex-1 basis-48 py-0 font-mono text-xs sm:max-w-xs"
        />
        <Button type="submit" size="sm" variant="primary" disabled={!verb || !resource.trim()} iconLeft={<Search className="size-3.5" aria-hidden />}>
          {t("rbac.whoCan.find")}
        </Button>
      </form>

      {askedFor && (
        <p className="text-xs text-content-secondary">
          <Trans
            k={namespace ? "rbac.whoCan.questionIn" : "rbac.whoCan.question"}
            values={{ verb: <span className="font-mono text-content">{verbParam}</span>, resource: <span className="font-mono text-content">{resourceParam}</span>, namespace: <span className="font-mono text-content">{namespace ?? ""}</span> }}
          />
          {sentenceGap() + t("rbac.whoCan.groupsNote")}
        </p>
      )}

      {!askedFor ? (
        <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-content-tertiary">{t("rbac.whoCan.prompt")}</p>
      ) : error && !data ? (
        <QueryError
          error={error}
          onRetry={() => void refetch()}
          headings={{ failed: t("rbac.whoCan.errorLoad"), forbidden: namespace ? t("rbac.refused.titleIn", { namespace }) : t("rbac.refused.title") }}
          forbiddenCause={t("rbac.refused.body")}
        />
      ) : (
        <>
          {notServed && (
            <div role="status" className={noticeBox}>
              <ShieldX className="mt-0.5 size-4 shrink-0 text-status-warning" aria-hidden />
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="break-words text-content">
                  {data?.servedAs
                    ? t("rbac.whoCan.notServedAs", { resource: resourceParam, servedAs: data.servedAs })
                    : t("rbac.whoCan.notServed", { resource: resourceParam, verb: verbParam })}
                </p>
                {data?.servedAs && (
                  <Button size="sm" onClick={() => askAbout(data.servedAs!)}>{t("rbac.whoCan.askAbout", { resource: data.servedAs })}</Button>
                )}
              </div>
            </div>
          )}
          {!notServed && you && <YouMay verb={verbParam} resource={resourceParam} you={you} />}
          {!!data?.refused?.length && !notServed && <PartialNotice refused={data.refused} unread={data.unread ?? []} />}
          {data?.namedRulesIgnored && !notServed && (
            <p className="text-xs text-content-secondary">{t("rbac.whoCan.namedIgnored", { verb: verbParam })}</p>
          )}
          {data?.discoveryUnavailable && (
            <p className="break-words text-xs text-content-secondary">{t("rbac.whoCan.discoveryUnavailable", { resource: resourceParam })}</p>
          )}
          {!notServed && <DataTable<WhoCanEntry>
            tableId="rbac-who-can"
            label={t("rbac.view.whocan")}
            columns={columns}
            data={data?.entries ?? []}
            isLoading={isLoading}
            rowKey={(s) => [s.subjectKind, s.namespace ?? "", s.subject, s.bindingKind, s.bindingNamespace ?? "", s.binding].join("/")}
            emptyMessage={t(data?.refused?.length ? "rbac.whoCan.emptyPartial" : "rbac.whoCan.empty", { verb: verbParam, resource: resourceParam })}
            filterPlaceholder={t("rbac.whoCan.filter")}
            filter={filter}
            onFilterChange={setFilter}
            exportName="who-can"
          />}
        </>
      )}
    </div>
  );
}

// New role or binding

type WizardMode = "role" | "binding";
type WizardStep = 1 | 2 | 3;

const COMMON_RESOURCES = [
  "pods", "pods/log", "deployments", "services", "configmaps", "secrets",
  "namespaces", "nodes", "persistentvolumeclaims", "ingresses",
  "jobs", "cronjobs", "statefulsets", "daemonsets", "replicasets",
  "serviceaccounts", "roles", "rolebindings", "clusterroles", "clusterrolebindings",
];
const COMMON_VERBS = ["get", "list", "watch", "create", "update", "patch", "delete"];

/** The API group each of COMMON_RESOURCES is in. */
const RESOURCE_GROUP: Record<string, string> = {
  pods: "", "pods/log": "", services: "", configmaps: "", secrets: "", namespaces: "", nodes: "", persistentvolumeclaims: "", serviceaccounts: "",
  deployments: "apps", statefulsets: "apps", daemonsets: "apps", replicasets: "apps",
  jobs: "batch", cronjobs: "batch",
  ingresses: "networking.k8s.io",
  roles: "rbac.authorization.k8s.io", rolebindings: "rbac.authorization.k8s.io", clusterroles: "rbac.authorization.k8s.io", clusterrolebindings: "rbac.authorization.k8s.io",
};

/**
 * The rules a role gets: one per API group, with the resources of that
 * group, as kubectl create role writes them. A rule naming deployments in
 * the core group would grant nothing on them.
 */
function rulesByGroup(rules: readonly DraftRule[]): PolicyRule[] {
  return rules.flatMap((rule) => {
    const byGroup = new Map<string, string[]>();
    for (const r of rule.resources) {
      const group = RESOURCE_GROUP[r] ?? "";
      byGroup.set(group, [...(byGroup.get(group) ?? []), r]);
    }
    return [...byGroup].map(([group, resources]) => ({ apiGroups: [group], resources, verbs: [...rule.verbs] }));
  });
}

/** A rule as the form edits it; each resource's group comes with it. */
type DraftRule = { resources: string[]; verbs: string[]; _key: string };
type SubjectWithKey = { kind: SubjectKind; name: string; namespace?: string; _key: string };

let ruleSeq = 0;
const nextRuleKey = () => `rule-${++ruleSeq}`;
let subjectSeq = 0;
const nextSubjectKey = () => `subj-${++subjectSeq}`;
const firstRule = (): DraftRule => ({ resources: ["pods"], verbs: ["get", "list", "watch"], _key: nextRuleKey() });

/** A row of toggles, one per value, for picking several. */
function Chips({ label, values, selected, onToggle, render }: {
  label: string; values: readonly string[]; selected: readonly string[]; onToggle: (v: string) => void; render?: (v: string) => string;
}) {
  return (
    <div role="group" aria-label={label}>
      <span className="mb-1.5 block text-xs font-medium text-content-secondary">{label}</span>
      <div className="flex max-h-36 flex-wrap gap-1 overflow-y-auto scrollbar-thin">
        {values.map((v) => {
          const on = selected.includes(v);
          return (
            <button
              key={v}
              type="button"
              aria-pressed={on}
              onClick={() => onToggle(v)}
              className={cn(
                "rounded-md border px-2 py-0.5 font-mono text-xs transition-colors",
                on ? "border-accent bg-accent-muted text-accent" : "border-border bg-surface text-content-secondary hover:border-border-secondary hover:text-content",
              )}
            >
              {render ? render(v) : v}
            </button>
          );
        })}
      </div>
    </div>
  );
}

const toggle = (list: readonly string[], v: string) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
const fieldLabel = "mb-1 block text-xs font-medium text-content-secondary";

function CreateView({ namespace, onOpenList }: { namespace?: string; onOpenList: (list: RBACList) => void }) {
  const [mode, setMode] = useState<WizardMode>("role");
  const [step, setStep] = useState<WizardStep>(1);

  // The namespaces follow the namespace picked (which can arrive after the
  // first render) until the user types one.
  const [roleName, setRoleName] = useState("");
  const [roleCluster, setRoleCluster] = useState(false);
  const [roleNamespaceTyped, setRoleNamespace] = useState<string>();
  const roleNamespace = roleNamespaceTyped ?? namespace ?? "default";
  const [rules, setRules] = useState<DraftRule[]>(() => [firstRule()]);
  const roleRules = rulesByGroup(rules);

  const [bindingName, setBindingName] = useState("");
  const [bindingCluster, setBindingCluster] = useState(false);
  const [bindingNamespaceTyped, setBindingNamespace] = useState<string>();
  const bindingNamespace = bindingNamespaceTyped ?? namespace ?? "default";
  const [roleRefKind, setRoleRefKind] = useState<"Role" | "ClusterRole">("ClusterRole");
  const [roleRefName, setRoleRefName] = useState("");
  const [subjects, setSubjects] = useState<SubjectWithKey[]>(() => [{ kind: "User", name: "", _key: nextSubjectKey() }]);

  const createRole = useCreateRole();
  const createBinding = useCreateBinding();
  const submitting = createRole.isPending || createBinding.isPending;

  const cluster = mode === "role" ? roleCluster : bindingCluster;
  const kind = mode === "role" ? (roleCluster ? "ClusterRole" : "Role") : (bindingCluster ? "ClusterRoleBinding" : "RoleBinding");
  const name = mode === "role" ? roleName : bindingName;
  const namedSubjects = subjects.filter((s) => s.name.trim());
  // A ServiceAccount is in the binding's namespace unless its own field
  // says otherwise; namespace/name and its user name are split.
  const saDefault = (bindingCluster ? namespace : bindingNamespace.trim()) || "default";
  const resolved = new Map(namedSubjects.map((s) => [s._key, s.kind === "ServiceAccount" ? parseServiceAccount(s.name, s.namespace?.trim() || saDefault) : undefined]));
  const subjectProblem = (s: SubjectWithKey) => {
    const sa = resolved.get(s._key);
    return sa && "error" in sa ? serviceAccountProblem(sa) : undefined;
  };
  const subjectOf = ({ _key, ...s }: SubjectWithKey) => {
    const sa = resolved.get(_key);
    return sa && !("error" in sa) ? { kind: s.kind, name: sa.name, namespace: sa.namespace } : { kind: s.kind, name: s.name.trim(), namespace: undefined };
  };

  const updateRule = useCallback((idx: number, patch: Partial<Omit<DraftRule, "_key">>) => {
    setRules((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  }, []);
  const updateSubject = useCallback((idx: number, patch: Partial<Omit<SubjectWithKey, "_key">>) => {
    setSubjects((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  }, []);

  const submit = () => {
    const done = () => {
      kubeToast.success(t("rbac.wizard.createdToast", { kind, name }));
      setStep(3);
    };
    if (mode === "role") {
      const req: CreateRoleRequest = {
        name: roleName.trim(),
        namespace: roleCluster ? undefined : roleNamespace.trim(),
        clusterScoped: roleCluster,
        rules: roleRules,
      };
      createRole.mutate(req, { onSuccess: done, onError: (e) => kubeToast.apiError(t("rbac.failedToCreateRole"), e) });
    } else {
      const req: CreateBindingRequest = {
        name: bindingName.trim(),
        namespace: bindingCluster ? undefined : bindingNamespace.trim(),
        clusterScoped: bindingCluster,
        roleRef: { kind: bindingCluster ? "ClusterRole" : roleRefKind, name: roleRefName.trim() },
        subjects: namedSubjects.map(subjectOf),
      };
      createBinding.mutate(req, { onSuccess: done, onError: (e) => kubeToast.apiError(t("rbac.failedToCreateBinding"), e) });
    }
  };

  const reset = () => {
    setStep(1);
    setRoleName("");
    setBindingName("");
    setRules([firstRule()]);
    setSubjects([{ kind: "User", name: "", _key: nextSubjectKey() }]);
    createRole.reset();
    createBinding.reset();
  };

  const ready = mode === "role"
    ? roleName.trim() !== "" && rules.length > 0 && rules.every((r) => r.resources.length > 0 && r.verbs.length > 0) && (roleCluster || roleNamespace.trim() !== "")
    : bindingName.trim() !== "" && roleRefName.trim() !== "" && namedSubjects.length > 0 && namedSubjects.every((s) => !subjectProblem(s)) && (bindingCluster || bindingNamespace.trim() !== "");

  const steps = [
    t(mode === "role" ? "rbac.configureRole" : "rbac.configureBinding"),
    t("rbac.reviewConfirm"),
    t("rbac.done"),
  ];

  return (
    <div className="max-w-4xl space-y-4">
      <ol className="flex items-center gap-2 text-xs" aria-label={t("rbac.wizard.steps")}>
        {steps.map((label, i) => {
          const n = (i + 1) as WizardStep;
          return (
            <li key={label} className="flex items-center gap-2" aria-current={step === n ? "step" : undefined}>
              {i > 0 && <ChevronRight className="size-3.5 text-content-tertiary" aria-hidden />}
              <span className={cn("flex items-center gap-1.5", step >= n ? "text-content" : "text-content-tertiary")}>
                <span className={cn(
                  "flex size-5 items-center justify-center rounded-full border text-xs font-semibold",
                  step > n ? "border-accent bg-accent text-white" : step === n ? "border-accent text-accent" : "border-border",
                )}>
                  {step > n ? <Check className="size-3" aria-hidden /> : n}
                </span>
                {label}
              </span>
            </li>
          );
        })}
      </ol>

      {step === 1 && (
        <div className="space-y-4 rounded-lg border border-border bg-surface p-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <ViewSwitch
              label={t("rbac.wizard.what")}
              value={mode}
              onChange={setMode}
              options={[{ value: "role", label: t("rbac.wizard.role") }, { value: "binding", label: t("rbac.wizard.binding") }]}
            />
            <ViewSwitch
              label={t("rbac.scope")}
              value={cluster ? "cluster" : "namespace"}
              onChange={(v) => (mode === "role" ? setRoleCluster(v === "cluster") : setBindingCluster(v === "cluster"))}
              options={[{ value: "namespace", label: t("rbac.namespaced") }, { value: "cluster", label: t("rbac.clusterWide") }]}
            />
            <p className="text-xs text-content-tertiary">{t(`rbac.wizard.about.${kind}`)}</p>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="rbac-name" className={fieldLabel}>{t("rbac.name")}</label>
              <input
                id="rbac-name"
                type="text"
                value={name}
                onChange={(e) => (mode === "role" ? setRoleName(e.target.value) : setBindingName(e.target.value))}
                className="kg-input w-full font-mono text-sm"
              />
            </div>
            {!cluster && (
              <div>
                <label htmlFor="rbac-namespace" className={fieldLabel}>{t("common.namespace")}</label>
                <input
                  id="rbac-namespace"
                  type="text"
                  value={mode === "role" ? roleNamespace : bindingNamespace}
                  onChange={(e) => (mode === "role" ? setRoleNamespace(e.target.value) : setBindingNamespace(e.target.value))}
                  className="kg-input w-full font-mono text-sm"
                />
              </div>
            )}
          </div>

          {mode === "role" ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-content-secondary">{t("rbac.policyRules")}</span>
                <Button size="xs" variant="ghost" onClick={() => setRules((p) => [...p, { resources: [], verbs: ["get"], _key: nextRuleKey() }])} iconLeft={<Plus className="size-3" aria-hidden />}>
                  {t("rbac.addRule")}
                </Button>
              </div>
              {rules.map((rule, idx) => (
                <fieldset key={rule._key} className="relative grid grid-cols-1 gap-3 rounded-md border border-border bg-surface-inset/40 p-3 sm:grid-cols-3">
                  <legend className="sr-only">{t("rbac.wizard.ruleN", { n: idx + 1 })}</legend>
                  <div className="sm:col-span-2">
                    <Chips label={t("rbac.resources")} values={COMMON_RESOURCES} selected={rule.resources} onToggle={(r) => updateRule(idx, { resources: toggle(rule.resources, r) })} />
                  </div>
                  <Chips label={t("rbac.verbs")} values={COMMON_VERBS} selected={rule.verbs} onToggle={(v) => updateRule(idx, { verbs: toggle(rule.verbs, v) })} />
                  {rules.length > 1 && (
                    <button
                      type="button"
                      onClick={() => setRules((p) => p.filter((_, i) => i !== idx))}
                      className="absolute right-2 top-2 rounded p-1 text-content-tertiary hover:bg-status-error-muted hover:text-status-error"
                      aria-label={t("rbac.removeRule")}
                    >
                      <Minus className="size-3" aria-hidden />
                    </button>
                  )}
                </fieldset>
              ))}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {!bindingCluster && (
                  <div>
                    <label htmlFor="rbac-role-ref-kind" className={fieldLabel}>{t("rbac.roleKind")}</label>
                    <Select
                      id="rbac-role-ref-kind"
                      value={roleRefKind}
                      onChange={(v) => setRoleRefKind(v as "Role" | "ClusterRole")}
                      className="w-full text-sm"
                      options={ROLE_KINDS}
                    />
                  </div>
                )}
                <div>
                  <label htmlFor="rbac-role-ref-name" className={fieldLabel}>{t("rbac.roleName")}</label>
                  <input
                    id="rbac-role-ref-name"
                    type="text"
                    value={roleRefName}
                    onChange={(e) => setRoleRefName(e.target.value)}
                    placeholder={t("rbac.eGViewEdit")}
                    className="kg-input w-full font-mono text-sm"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-content-secondary">{t("rbac.subjects")}</span>
                  <Button size="xs" variant="ghost" onClick={() => setSubjects((p) => [...p, { kind: "User", name: "", _key: nextSubjectKey() }])} iconLeft={<Plus className="size-3" aria-hidden />}>
                    {t("rbac.addSubject")}
                  </Button>
                </div>
                {subjects.map((s, idx) => {
                  const problem = s.name.trim() ? subjectProblem(s) : undefined;
                  return (
                  <div key={s._key} className="flex flex-wrap items-center gap-2">
                    <Select
                      value={s.kind}
                      onChange={(v) => updateSubject(idx, { kind: v as SubjectKind })}
                      className="w-40 text-xs"
                      aria-label={t("rbac.subjectKind")}
                      options={SUBJECT_KINDS}
                    />
                    {s.kind === "ServiceAccount" && (
                      <input
                        type="text"
                        value={s.namespace ?? ""}
                        onChange={(e) => updateSubject(idx, { namespace: e.target.value })}
                        placeholder={saDefault}
                        aria-label={t("rbac.matrix.saNamespace")}
                        className="kg-input w-32 font-mono text-xs"
                      />
                    )}
                    <input
                      type="text"
                      value={s.name}
                      onChange={(e) => updateSubject(idx, { name: e.target.value })}
                      placeholder={t(`rbac.matrix.placeholder.${s.kind}`)}
                      aria-label={t("rbac.subjectName")}
                      aria-invalid={problem ? true : undefined}
                      aria-describedby={problem ? `${s._key}-problem` : undefined}
                      className="kg-input min-w-0 flex-1 font-mono text-xs"
                    />
                    {subjects.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setSubjects((p) => p.filter((_, i) => i !== idx))}
                        className="rounded p-1 text-content-tertiary hover:bg-status-error-muted hover:text-status-error"
                        aria-label={t("rbac.removeSubject")}
                      >
                        <Minus className="size-3" aria-hidden />
                      </button>
                    )}
                    {problem && <p id={`${s._key}-problem`} role="alert" className="basis-full text-xs text-status-error">{problem}</p>}
                  </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="flex justify-end">
            <Button variant="primary" onClick={() => setStep(2)} disabled={!ready} iconRight={<ChevronRight className="size-4" aria-hidden />}>
              {t("rbac.nextReview")}
            </Button>
          </div>
        </div>
      )}

      {step === 2 && (
        <div className="space-y-4 rounded-lg border border-border bg-surface p-4">
          <h3 className="text-sm font-semibold text-content">{t("rbac.wizard.reviewTitle", { kind })}</h3>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1.5 text-xs">
            <dt className="text-content-tertiary">{t("rbac.name")}</dt>
            <dd className="font-mono text-content">{name}</dd>
            <dt className="text-content-tertiary">{t("rbac.scope")}</dt>
            <dd className="text-content">{cluster ? t("rbac.clusterWide") : <span className="font-mono">{mode === "role" ? roleNamespace : bindingNamespace}</span>}</dd>
            {mode === "binding" && (
              <>
                <dt className="text-content-tertiary">{t("rbac.roleReference")}</dt>
                <dd className="font-mono text-content">{bindingCluster ? "ClusterRole" : roleRefKind}/{roleRefName}</dd>
                <dt className="text-content-tertiary">{t("rbac.subjects")}</dt>
                <dd className="flex flex-wrap gap-1.5">
                  {namedSubjects.map((s) => {
                    const subject = subjectOf(s);
                    return (
                      <span key={s._key} className="rounded bg-surface-inset px-1.5 py-0.5 font-mono text-content">
                        {subject.kind}:{subject.namespace ? `${subject.namespace}/` : ""}{subject.name}
                      </span>
                    );
                  })}
                </dd>
              </>
            )}
          </dl>
          {mode === "role" && (
            <div className="space-y-1.5">
              <p className="text-xs text-content-tertiary">{t("rbac.policyRules2", { count: roleRules.length })}</p>
              {roleRules.map((rule, i) => (
                <p key={i} className="rounded-md bg-surface-inset/50 px-3 py-2 font-mono text-xs text-content">
                  {rule.verbs.join(", ")} <span className="text-content-tertiary">·</span> {rule.resources.join(", ")}{" "}
                  <span className="text-content-tertiary">({rule.apiGroups.map((g) => g || t("rbac.matrix.coreGroup")).join(", ")})</span>
                </p>
              ))}
            </div>
          )}
          <div className="flex items-center justify-between pt-1">
            <Button variant="ghost" size="sm" onClick={() => setStep(1)}>{t("rbac.back")}</Button>
            <Button
              variant="primary"
              onClick={submit}
              disabled={!ready || submitting}
              loading={submitting}
              iconLeft={!submitting ? <PlusCircle className="size-4" aria-hidden /> : undefined}
            >
              {t("rbac.wizard.createButton", { kind })}
            </Button>
          </div>
        </div>
      )}

      {step === 3 && (
        <div className="space-y-3 rounded-lg border border-border bg-surface p-6 text-center">
          <Check className="mx-auto size-6 text-status-success" aria-hidden />
          <h3 className="text-sm font-semibold text-content">{t("rbac.wizard.createdTitle", { kind })}</h3>
          <p className="text-xs text-content-tertiary">
            <Trans k="rbac.wizard.createdBody" values={{ name: <span className="font-mono text-content">{name}</span> }} />
          </p>
          <div className="flex items-center justify-center gap-2">
            <Button size="sm" onClick={reset} iconLeft={<Plus className="size-3.5" aria-hidden />}>{t("rbac.createAnother")}</Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                const list: RBACList = mode === "role" ? (roleCluster ? "clusterroles" : "roles") : (bindingCluster ? "clusterrolebindings" : "rolebindings");
                reset();
                onOpenList(list);
              }}
              iconLeft={<Shield className="size-3.5" aria-hidden />}
            >
              {t("rbac.wizard.openList", { kind })}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
