// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Making a project, or changing one: its name, the namespaces it has and
 * new ones to make in it. Review asks the API server with a dry run what
 * each change would do, as the signed-in user, before anything changes;
 * then the changes are made and their results shown.
 *
 * A namespace the user may not label can't be picked or taken out, and
 * renaming or removing a project takes labeling every one of its
 * namespaces. The project's namespaces and the allowed ones are asked
 * about when the dialog opens (the page asked about most already); any
 * other when it is checked, and the changes wait for its answer. Until the
 * project's are known, Remove project, their boxes and a rename wait too;
 * a name may be typed meanwhile, and only a lock puts it back.
 * For a user who may not list namespaces (scoped), KubeGlass sees only
 * some of the project, so it changes only the namespaces listed, never
 * renames or removes the project, says namespaces were added to a project
 * rather than that one was made, and adds a namespace it creates to the
 * cluster's allowed namespaces, where the pages find it.
 */
import { AlertCircle, ArrowRight, CheckCircle2, Info, Loader2, Plus, X } from "lucide-react";
import { memo, type SubmitEvent, useDeferredValue, useId, useMemo, useState } from "react";

import { kubeToast } from "@/components/notifications/Toast";
import { Refused } from "@/components/PermissionGate";
import { Button, Checkbox } from "@/components/ui";
import { Dialog } from "@/components/ui/Dialog";
import { labelBinding, labelState, useLabelAccess } from "@/hooks/cluster/useLabelAccess";
import { useApplyProject } from "@/hooks/cluster/useProjects";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import { t } from "@/i18n";
import type { KubeObject } from "@/kinds/types";
import { kindsText } from "@/lib/kinds-text";
import { namespaceNameProblem } from "@/lib/namespace-name";
import { plainError } from "@/lib/plain-error";
import {
  HEADLAMP_PROJECT_LABEL,
  type Project,
  PROJECT_LABEL,
  type ProjectApplyResponse,
  projectNameProblem,
  projectOf,
  projectPlan,
  type ProjectResult,
} from "@/lib/projects";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";

/** Namespaces the cluster and its add-ons run in, listed after the others. */
const isSystem = (ns: string) => ns.startsWith("kube-") || ns.startsWith("openshift-") || ns.endsWith("-system");

type Step = "edit" | "review" | "done";

interface Props {
  /** Every namespace, with its labels; with scoped, those the user may read. */
  namespaces: readonly KubeObject[];
  /** The user may not list namespaces, so KubeGlass sees only some of each project. */
  scoped?: boolean;
  projects: readonly Project[];
  /** The project to change; without one, a new project. */
  project?: Project;
  /** A new project's name to start from. */
  initialName?: string;
  onClose: () => void;
  /** After the changes are made: the project's name, or undefined when it has no namespaces left. */
  onDone: (name: string | undefined) => void;
}

export const ProjectDialog = memo(function ProjectDialog({ namespaces, scoped = false, projects, project, initialName, onClose, onDone }: Props) {
  const editing = !!project;
  const [step, setStep] = useState<Step>("edit");
  const [name, setName] = useState(project?.name ?? initialName ?? "");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(project?.namespaces ?? []));
  const [created, setCreated] = useState<string[]>([]);
  const [newNs, setNewNs] = useState("");
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter.trim().toLowerCase());
  const [touched, setTouched] = useState(false);
  // Whether Review was pressed. "Pick a namespace" waits for it: shown when the
  // name field loses focus, it grew the dialog under the pointer on its way
  // to a namespace, and the click missed.
  const [tried, setTried] = useState(false);
  const [checked, setChecked] = useState<ProjectApplyResponse[]>();
  const [applied, setApplied] = useState<ProjectApplyResponse[]>();
  // Namespaces created and added to the allowed namespaces, for a scoped user.
  const [remembered, setRemembered] = useState<string[]>([]);
  const apply = useApplyProject();
  const setAllowedNamespaces = useAppStore((s) => s.setAllowedNamespaces);
  const ids = { name: useId(), nameHint: useId(), list: useId(), newNs: useId(), newNsHint: useId() };

  const names = useMemo(() => namespaces.map((ns) => ns.metadata.name), [namespaces]);
  const existing = useMemo(() => new Set(names), [names]);
  // What the changes are made from: the picked namespaces that are still listed. One deleted while the
  // dialog is open (or, for a scoped user, no longer readable) drops out and can't be unchecked, as it
  // isn't listed. Derived rather than pruned: a reset under Act As empties the list for a moment, and the
  // picks come back with it.
  const picked = useMemo(() => new Set([...selected].filter((ns) => existing.has(ns))), [selected, existing]);
  const gone = names.length > 0 ? [...selected].filter((ns) => !existing.has(ns)) : [];
  const allowed = useAllowedNamespaces();
  const initial = useMemo(() => new Set(project?.namespaces ?? []), [project]);
  // Namespaces asked about because the user checked them; the project's and the allowed ones are asked about up front.
  const [checkedByUser, setCheckedByUser] = useState<ReadonlySet<string>>(() => new Set());
  const asked = useMemo(
    () => [...new Set([...(project?.namespaces ?? []), ...allowed.filter((ns) => existing.has(ns)), ...checkedByUser])],
    [project, allowed, existing, checkedByUser],
  );
  const access = useLabelAccess(asked);
  const stateOf = (ns: string) => labelState(access, ns);
  // The project's namespaces the user may not label, and whether any is still being asked about.
  const lockedIn = (project?.namespaces ?? []).filter((ns) => stateOf(ns) === "no");
  const projectPending = (project?.namespaces ?? []).some((ns) => stateOf(ns) === "pending");
  // Renaming relabels every namespace of the project and removing it takes every one out: both need all of them, seen and labelable.
  const whole: "yes" | "no" | "pending" = !editing ? "yes" : scoped || lockedIn.length > 0 ? "no" : projectPending ? "pending" : "yes";
  const wholeProject = whole === "yes";

  // A lock that arrives puts what it locks back as it was: a box checked meanwhile, a name typed before.
  const refusedKey = asked.filter((ns) => stateOf(ns) === "no").join("\n");
  const [seenRefused, setSeenRefused] = useState(refusedKey);
  if (seenRefused !== refusedKey) {
    setSeenRefused(refusedKey);
    const locks = refusedKey ? refusedKey.split("\n") : [];
    if (locks.some((ns) => selected.has(ns) !== initial.has(ns))) {
      const next = new Set(selected);
      for (const ns of locks) if (initial.has(ns)) next.add(ns); else next.delete(ns);
      setSelected(next);
    }
  }
  // Only a lock puts the name back: while the answers are on its way it may be typed, and Review waits.
  if (editing && whole === "no" && name !== project.name) setName(project.name);
  const listed = useMemo(() => [...namespaces]
    .sort((a, b) => Number(isSystem(a.metadata.name)) - Number(isSystem(b.metadata.name)) || a.metadata.name.localeCompare(b.metadata.name))
    .filter((ns) => !deferredFilter || ns.metadata.name.includes(deferredFilter) || selected.has(ns.metadata.name)), [namespaces, deferredFilter, selected]);

  const trimmed = name.trim();
  const nameProblem = projectNameProblem(trimmed);
  const joins = !editing && projects.some((p) => p.name === trimmed);
  const newProblem = newNs.trim()
    ? namespaceNameProblem(newNs.trim()) ?? (existing.has(newNs.trim()) || created.includes(newNs.trim()) ? t("projects.form.namespaceExists") : undefined)
    : undefined;
  const plan = useMemo(() => projectPlan({ name: trimmed, previousName: project?.name, current: project?.namespaces ?? [], wanted: [...picked], created }), [trimmed, project, picked, created]);
  const nothing = plan.length === 0;
  // Namespaces picked or taken out whose answer hasn't come: the changes wait for it.
  // A new name relabels every one of the project's namespaces, so it waits for them all.
  const renaming = editing && trimmed !== project.name;
  const waitingOn = names.filter((ns) => (selected.has(ns) !== initial.has(ns) || (renaming && initial.has(ns))) && stateOf(ns) === "pending");
  // With nothing left picked: the project is gone, or for a scoped user only the namespaces listed are out of it.
  const leftNone = picked.size === 0 && created.length === 0;
  const removesAll = editing && wholeProject && leftNone;

  const toggle = (ns: string, on: boolean) => {
    const state = stateOf(ns);
    // Not one the user may not label, nor one asked about up front whose answer hasn't come.
    if (state === "no" || (state === "pending" && !checkedByUser.has(ns))) return;
    if (state === "unasked") setCheckedByUser((prev) => new Set(prev).add(ns));
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(ns);
      else next.delete(ns);
      return next;
    });
  };
  const addNew = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = newNs.trim();
    if (!v || newProblem) return;
    setCreated((prev) => [...prev, v]);
    setNewNs("");
  };

  /** Adds the namespaces the changes created to the cluster's allowed namespaces (Settings), so a scoped user's pages read them. */
  const remember = (results: readonly ProjectApplyResponse[]): string[] => {
    if (!scoped) return [];
    const made = results.flatMap((r) => r.results).filter((r) => r.change === "create" && r.action === "create").map((r) => r.namespace);
    if (made.length > 0) {
      const { currentContext, allowedNamespacesByContext } = useAppStore.getState();
      setAllowedNamespaces(currentContext, [...(allowedNamespacesByContext[currentContext] ?? []), ...made]);
    }
    setRemembered(made);
    return made;
  };

  const run = async (dryRun: boolean): Promise<ProjectApplyResponse[] | undefined> => {
    const out: ProjectApplyResponse[] = [];
    for (const req of plan) {
      const res = await apply.mutateAsync({ plan: req, dryRun });
      if (res) out.push(res);
    }
    return out;
  };
  const review = async () => {
    setTouched(true);
    setTried(true);
    if (nameProblem || nothing || waitingOn.length > 0) return;
    try {
      setChecked(await run(true));
      setStep("review");
    } catch {
      // The error shows under the form.
    }
  };
  const commit = async () => {
    try {
      const results = await run(false) ?? [];
      const made = remember(results);
      const failed = results.reduce((n, r) => n + r.failed, 0);
      if (failed === 0) {
        // Namespaces that joined a project, one the user can see or one with namespaces they can't, didn't make it.
        const done = removesAll ? t("projects.form.removed", { name: project?.name ?? trimmed })
          : editing ? t("projects.form.saved", { name: trimmed })
            : joins || scoped ? t("projects.form.addedTo", { name: trimmed }) : t("projects.form.created", { name: trimmed });
        kubeToast.success(done, undefined, made.length > 0 ? t("projects.form.addedToAllowed", { count: made.length, namespaces: kindsText(made, 3) }) : undefined);
        onDone(leftNone ? undefined : trimmed);
        return;
      }
      setApplied(results);
      setStep("done");
    } catch {
      // The error shows in the review.
    }
  };

  const results = (step === "done" ? applied : checked) ?? [];
  const flat = results.flatMap((r) => r.results.map((x) => ({ ...x, project: r.project })));
  const failing = flat.filter((r) => r.action === "error").length;
  const working = flat.length - failing;

  // As the commit button says it, for the name as typed.
  const title = editing ? t("projects.form.editTitle", { name: project.name }) : (joins || scoped) && trimmed ? t("projects.page.addTo", { name: trimmed }) : t("projects.form.newTitle");
  return (
    <Dialog open onClose={onClose} title={title} description={step === "edit" ? t("projects.form.intro") : undefined} size="xl" busy={apply.isPending}>
      {step === "edit" ? (
        <div className="space-y-4">
          {editing && scoped && (
            <p role="note" className="flex items-start gap-2 rounded-md border border-border bg-surface-inset px-3 py-2 text-xs text-content-secondary">
              <Info className="mt-px size-3.5 shrink-0 text-content-tertiary" aria-hidden />
              {t("projects.form.scopedNote")}
            </p>
          )}
          <div>
            <label htmlFor={ids.name} className="mb-1 block text-xs font-medium text-content-secondary">{t("projects.form.name")}</label>
            <input
              id={ids.name}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => setTouched(true)}
              // Focusable, so the hint that says why (or that it is being checked) is read with it.
              readOnly={whole === "no"}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={touched && !!nameProblem}
              aria-describedby={ids.nameHint}
              className={cn("kg-input h-8 w-full px-2.5 font-mono text-sm sm:w-80", touched && nameProblem && "border-status-error", whole === "no" && "cursor-not-allowed bg-surface-inset text-content-secondary")}
              // The name is what a new project starts from.
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus={!editing}
            />
            <p id={ids.nameHint} className={cn("mt-1 text-xs", touched && nameProblem ? "text-status-error" : "text-content-tertiary")}>
              {whole === "pending" ? t("projects.form.checkingProject")
                : whole === "no" ? scoped ? t("projects.form.renameScoped") : t("projects.form.renameRefused", { namespaces: kindsText(lockedIn, 3) })
                : touched && nameProblem ? nameProblem : joins ? t("projects.form.joins", { name: trimmed }) : t("projects.form.nameHint", { label: PROJECT_LABEL })}
            </p>
          </div>

          <fieldset className="space-y-2">
            <legend className="mb-1 text-xs font-medium text-content-secondary">
              {t("projects.form.namespaces")} <span className="font-normal text-content-tertiary">{t("projects.form.selected", { count: picked.size })}</span>
            </legend>
            <input
              type="search"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder={t("projects.form.filter")}
              aria-label={t("projects.form.filter")}
              aria-controls={ids.list}
              className="kg-input h-8 w-full px-2.5 text-sm"
            />
            <ul id={ids.list} className="max-h-64 overflow-y-auto rounded-md border border-border" aria-label={t("projects.form.namespaces")}>
              {listed.length === 0 && <li className="px-3 py-3 text-xs text-content-tertiary">{t("projects.form.noNamespaces")}</li>}
              {listed.map((ns) => {
                const n = ns.metadata.name;
                const other = projectOf(ns.metadata.labels);
                const elsewhere = other && other.name !== project?.name ? other : undefined;
                const state = stateOf(n);
                // Neither added nor taken out: the label can't change. One asked about up front waits for its answer.
                const locked = state === "no";
                const checking = state === "pending";
                const why = `${ids.list}-${n}-why`;
                return (
                  <li key={n} className="border-b border-border/60 px-3 py-1.5 last:border-b-0">
                    <Checkbox checked={selected.has(n)} onChange={(on) => toggle(n, on)} locked={locked || (checking && !checkedByUser.has(n))} aria-describedby={locked || checking ? why : undefined}>
                      <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                        <span className="font-mono text-sm text-content">{n}</span>
                        {elsewhere && (
                          <span className="text-xs text-content-tertiary">
                            {elsewhere.headlamp ? t("projects.form.inHeadlampProject", { name: elsewhere.name }) : t("projects.form.inProject", { name: elsewhere.name })}
                          </span>
                        )}
                      </span>
                    </Checkbox>
                    {locked && <p id={why} className="ml-6 text-xs text-content-tertiary">{t("projects.form.cantLabel")}</p>}
                    {checking && (
                      <p id={why} className="ml-6 flex items-center gap-1 text-xs text-content-tertiary">
                        <Loader2 className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
                        {t("projects.form.checkingLabel")}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
            {gone.length > 0 && <p role="status" className="text-xs text-content-tertiary">{t(scoped ? "projects.form.goneScoped" : "projects.form.gone", { count: gone.length, namespaces: kindsText(gone, 3) })}</p>}
          </fieldset>

          <div>
            <form onSubmit={addNew} className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1 sm:flex-none">
                <label htmlFor={ids.newNs} className="mb-1 block text-xs font-medium text-content-secondary">{t("projects.form.newNamespace")}</label>
                <input
                  id={ids.newNs}
                  value={newNs}
                  onChange={(e) => setNewNs(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={trimmed && !nameProblem ? /* i18n-ignore */ `${trimmed.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-dev` : undefined}
                  aria-invalid={!!newProblem}
                  aria-describedby={ids.newNsHint}
                  className={cn("kg-input h-8 w-full px-2.5 font-mono text-sm sm:w-64", newProblem && "border-status-error")}
                />
              </div>
              <Button type="submit" size="sm" className="mt-5" disabled={!newNs.trim() || !!newProblem} iconLeft={<Plus className="size-3.5" aria-hidden />}>{t("projects.form.add")}</Button>
            </form>
            <p id={ids.newNsHint} aria-live="polite" className={cn("mt-1 text-xs", newProblem ? "text-status-error" : "text-content-tertiary")}>
              {newProblem ?? t("projects.form.newNamespaceHint")}
            </p>
            {created.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={t("projects.form.toCreate")}>
                {created.map((ns) => (
                  <li key={ns} className="kg-badge gap-1 bg-accent-muted font-mono text-xs text-content">
                    {ns}
                    <button type="button" onClick={() => setCreated((prev) => prev.filter((x) => x !== ns))} aria-label={t("projects.form.dontCreate", { name: ns })} className="kg-hit rounded text-content-tertiary hover:text-content">
                      <X className="size-3" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {tried && nothing && !nameProblem && <p className="text-xs text-status-warning">{editing ? t("projects.form.noChange") : t("projects.form.pickOne")}</p>}
          {waitingOn.length > 0 && <p role="status" className="text-xs text-content-tertiary">{t("projects.form.waitingOn", { namespaces: kindsText(waitingOn, 3) })}</p>}
          {apply.error && <p role="alert" className="text-xs text-status-error">{plainError(apply.error).cause}</p>}
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-content-secondary">
            {step === "review"
              ? failing === 0 ? t("projects.review.allGood") : t("projects.review.someFail", { count: failing })
              : t("projects.review.doneWithFailures", { count: failing })}
          </p>
          <ul className="divide-y divide-border/60 rounded-md border border-border" aria-label={t("projects.review.changes")}>
            {flat.map((r) => <ResultRow key={`${r.project}/${r.namespace}`} r={r} project={r.project} done={step === "done"} />)}
          </ul>
          {step === "done" && remembered.length > 0 && (
            <p className="text-xs text-content-secondary">{t("projects.form.addedToAllowed", { count: remembered.length, namespaces: kindsText(remembered, 3) })}</p>
          )}
          {apply.error && <p role="alert" className="text-xs text-status-error">{plainError(apply.error).cause}</p>}
        </div>
      )}
      <Dialog.Footer className="flex-wrap">
        {step === "edit" && editing && picked.size > 0 && (whole === "yes" ? (
          <Button variant="ghost" className="mr-auto text-status-error" onClick={() => { setSelected(new Set()); setCreated([]); setTouched(true); }}>
            {t("projects.form.removeProject")}
          </Button>
        ) : whole === "pending" ? (
          // Until every namespace of the project is known to be labelable. Held, not disabled: it stays in
          // the tab order, so the name's hint, which says what it waits for, is read with it.
          <Button variant="ghost" className="mr-auto cursor-not-allowed text-status-error opacity-50" aria-disabled="true" aria-describedby={ids.nameHint} iconLeft={<Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}>
            {t("projects.form.removeProject")}
          </Button>
        ) : (
          // The footer's first item, on the left as the button it stands for is.
          <span className="mr-auto inline-flex">
            <Refused
              label={scoped ? t("projects.access.listAction") : t("projects.access.action")}
              reason={scoped ? t("projects.form.removeScoped") : [t("projects.form.removeRefused", { namespaces: kindsText(lockedIn, 3) }), labelBinding(access, lockedIn[0])].filter(Boolean).join("\n\n")}
            >
              <Button variant="ghost" className="text-status-error">{t("projects.form.removeProject")}</Button>
            </Refused>
          </span>
        ))}
        {step === "edit" && (
          <>
            <Button onClick={onClose}>{t("common.cancel")}</Button>
            <Button variant="primary" onClick={() => void review()} disabled={apply.isPending || waitingOn.length > 0} iconLeft={apply.isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : undefined}>
              {removesAll ? t("projects.form.reviewRemoval") : t("projects.form.review")}
            </Button>
          </>
        )}
        {step === "review" && (
          <>
            <Button onClick={() => setStep("edit")} disabled={apply.isPending}>{t("projects.review.back")}</Button>
            <Button variant={removesAll ? "danger" : "primary"} onClick={() => void commit()} disabled={apply.isPending || working === 0} iconLeft={apply.isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : undefined}>
              {removesAll ? t("projects.review.remove") : editing ? t("projects.review.save") : joins || scoped ? t("projects.review.addTo", { name: trimmed }) : t("projects.review.create")}
            </Button>
          </>
        )}
        {step === "done" && <Button variant="primary" onClick={() => onDone(leftNone ? undefined : trimmed)}>{t("common.close")}</Button>}
      </Dialog.Footer>
    </Dialog>
  );
});

/** A label's change, as "key: before → after". */
function labelChange(key: string, r: ProjectResult): string | undefined {
  const before = r.before?.[key];
  const after = r.after?.[key];
  if (r.action === "error" || before === after) return undefined;
  return `${key}: ${before ?? "–"} → ${after ?? "–"}`;
}

const ResultRow = memo(function ResultRow({ r, project, done }: { r: ProjectResult; project: string; done: boolean }) {
  const failed = r.action === "error";
  const what = r.change === "create"
    ? t("projects.review.createNamespace", { name: r.namespace })
    : r.change === "remove"
      ? t("projects.review.removeFrom", { name: r.namespace, project })
      : r.fromProject ? t("projects.review.move", { name: r.namespace, from: r.fromProject }) : t("projects.review.add", { name: r.namespace });
  const changes = r.change === "create" && !failed
    ? [`${PROJECT_LABEL}=${project}`]
    : [labelChange(PROJECT_LABEL, r), labelChange(HEADLAMP_PROJECT_LABEL, r)].filter((c): c is string => !!c);
  const state = failed
    ? t(done ? "projects.review.failed" : "projects.review.wouldFail")
    : r.action === "unchanged" ? t("projects.review.unchanged") : t(done ? "projects.review.applied" : "projects.review.wouldWork");
  return (
    <li className="flex gap-2.5 px-3 py-2">
      {failed
        ? <AlertCircle className="mt-0.5 size-4 shrink-0 text-status-error" aria-hidden />
        : <CheckCircle2 className={cn("mt-0.5 size-4 shrink-0", r.action === "unchanged" ? "text-content-tertiary" : "text-status-success")} aria-hidden />}
      <div className="min-w-0 flex-1">
        <p className="text-sm text-content">
          {what} <span className={cn("text-xs", failed ? "text-status-error" : "text-content-tertiary")}>· {state}</span>
        </p>
        {changes.map((c) => (
          <p key={c} className="flex items-center gap-1 font-mono text-xs text-content-secondary">
            <ArrowRight className="size-3 shrink-0 text-content-tertiary" aria-hidden />
            <span className="break-words">{c}</span>
          </p>
        ))}
        {failed && r.message && <p className="mt-0.5 break-words text-xs text-content-secondary">{r.reason ? `${r.reason}: ` : ""}{r.message}</p>}
      </div>
    </li>
  );
});
