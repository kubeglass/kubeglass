// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * What a new user sees before there is a cluster to show, instead of the
 * app around an error: the server has no usable kubeconfig (setup mode),
 * or the KubeGlass server isn't answering at all. One sentence, then the
 * ways in side by side: the kubeconfig's own contexts or a local cluster,
 * a kubeconfig to paste or upload, and sample data.
 */
import { Check, ChevronDown, Cloud, Copy, FileUp, FlaskConical, Loader2, RotateCw, Terminal } from "lucide-react";
import { type ChangeEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";

import { BrandHexagon } from "@/components/brand/BrandHexagon";
import { kubeToast } from "@/components/notifications/Toast";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { InlineError } from "@/components/ui/InlineError";
import { useLatest } from "@/hooks/useLatest";
import { t } from "@/i18n";
import { BASE_URL } from "@/lib/api";
import { writeClipboard } from "@/lib/clipboard";
import { CLOUD_COMMANDS } from "@/lib/cloud-commands";
import { type ClusterSetupInfo, type DemoConfig, setupInfoFrom, useClusterSetup } from "@/lib/cluster-setup";
import { launchDemoWorkspace } from "@/lib/demo";
import { cn } from "@/lib/utils";

const LOCAL_CLUSTERS = ["kind create cluster", "minikube start", "colima start --kubernetes"];

/** How often the screen asks whether a cluster (or the server) is there yet. */
const POLL_MS = 3000;

/** Each context shown at once; the list scrolls past this. */
const CONTEXTS_SHOWN = 6;

/** How long after a pick the server may still wait for a cluster before the screen says it couldn't open it. */
const OPEN_TIMEOUT_MS = 10_000;

/** A command to copy; wrap shows a long one whole, over several lines. */
function CopyCommand({ command, wrap }: { command: string; wrap?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center justify-between gap-2 rounded-md bg-surface-inset py-1 pr-1 pl-3 font-mono text-xs text-content">
      <span className={cn("min-w-0", wrap ? "wrap-anywhere" : "truncate")}>{command}</span>
      <button
        type="button"
        onClick={() => {
          void writeClipboard(command).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }, () => kubeToast.error(t("resourceList.copyFailed")));
        }}
        className="kg-hit inline-flex size-7 shrink-0 items-center justify-center rounded text-content-tertiary hover:bg-surface-hover hover:text-content"
        aria-label={t("setup.copy", { command })}
      >
        {copied ? <Check className="size-3.5 text-status-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      </button>
    </div>
  );
}

function Card({ title, icon: Icon, children, className }: { title: string; icon: typeof Terminal; children: ReactNode; className?: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={cn("flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface-elevated p-4", className)}>
      <h2 id={id} className="kg-section-title">
        <Icon aria-hidden />
        {title}
      </h2>
      {children}
    </section>
  );
}

/** What a setup request answered: nothing for a success, else why not and its error code. */
interface SetupAnswer {
  failed?: string;
  code?: string;
  /** Where the kubeconfig that couldn't be read went, when it was moved aside. */
  movedTo?: string;
}

async function setupRequest(path: string, body: unknown): Promise<SetupAnswer> {
  const res = await fetch(`${BASE_URL}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as { message?: string; error?: string; movedTo?: string } | null;
  if (res.ok) return { movedTo: data?.movedTo };
  return { failed: data?.message ?? t("setup.theServerReturnedHttp", { status: res.status }), code: data?.error, movedTo: data?.movedTo };
}

async function postSetup(path: string, body: unknown): Promise<string | null> {
  return (await setupRequest(path, body)).failed ?? null;
}

/**
 * The kubeconfig's contexts, or the commands that make a local cluster.
 * KubeGlass starts on any context it can use, so with contexts here none
 * could be: each says why, the kubeconfig's current one is marked, and one
 * with no known problem can be picked.
 */
function KubeconfigCard({ setup, onPicked }: { setup: ClusterSetupInfo; onPicked: (context: string) => void }) {
  const [busy, setBusy] = useState<string>();
  const [refused, setRefused] = useState<{ name: string; message: string }>();
  const problems = setup.problems ?? {};
  const usable = setup.contexts.filter((name) => !problems[name]);
  const use = async (context: string) => {
    setBusy(context);
    setRefused(undefined);
    try {
      const message = await postSetup("/api/v1/setup/use-context", { context });
      if (message) setRefused({ name: context, message });
      else onPicked(context);
    } catch (e) {
      setRefused({ name: context, message: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <Card title={t("firstRun.kubeconfig.title")} icon={Terminal}>
      <p className="break-all font-mono text-xs text-content-secondary">{setup.kubeconfigPath}</p>
      {setup.contexts.length > 0 ? (
        <>
          {usable.length === 0 ? (
            // Each row says why; the server's sentence would say it again for the current one.
            <p className="kg-text-small text-content-secondary">{t("firstRun.kubeconfig.noneUsable", { count: setup.contexts.length })}</p>
          ) : (
            <>
              {setup.reason && <p className="kg-text-small text-content-secondary">{setup.reason}</p>}
              <p className="kg-text-small text-content-secondary">{t("firstRun.kubeconfig.pick", { count: setup.contexts.length })}</p>
            </>
          )}
          <ul className={cn("space-y-2", setup.contexts.length > CONTEXTS_SHOWN && "max-h-60 overflow-y-auto")}>
            {setup.contexts.map((name) => (
              <li key={name} className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate font-mono text-xs text-content" title={name}>{name}</span>
                    {name === setup.currentContext && <Badge className="shrink-0">{t("firstRun.kubeconfig.current")}</Badge>}
                  </div>
                  {problems[name] && <p className="mt-0.5 break-words text-xs text-content-secondary">{problems[name]}</p>}
                  {refused?.name === name && <InlineError message={refused.message} compact className="mt-1" />}
                </div>
                {!problems[name] && (
                  <Button size="sm" loading={busy === name} disabled={!!busy} onClick={() => void use(name)} aria-label={t("firstRun.kubeconfig.useNamed", { name })}>
                    {t("firstRun.kubeconfig.use")}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          <p className="kg-text-small text-content-tertiary">
            {usable.length > 0 ? t("firstRun.kubeconfig.useSetsCurrent") : t("firstRun.kubeconfig.fixHint")}
          </p>
        </>
      ) : (
        setup.unreadable ? (
          // kind, minikube and colima write to this file and fail on it as kubectl does.
          <>
            <p className="kg-text-small text-content-secondary">{setup.reason}</p>
            {setup.moveAside && <CopyCommand command={setup.moveAside} wrap />}
          </>
        ) : (
          <>
            <p className="kg-text-small text-content-secondary">{setup.reason || t("firstRun.kubeconfig.none")} {t("firstRun.kubeconfig.startLocal")}</p>
            <div className="grid gap-1.5">
              {LOCAL_CLUSTERS.map((c) => <CopyCommand key={c} command={c} />)}
            </div>
          </>
        )
      )}
    </Card>
  );
}

/**
 * A kubeconfig pasted or read from a file, added to the user's kubeconfig.
 * One that can't be read (unreadable) is moved aside first, once the person
 * agrees, so the pasted one takes its place.
 */
function PasteCard({ kubeconfigPath, unreadable, onAdded }: { kubeconfigPath: string; unreadable?: boolean; onAdded: () => void }) {
  const [kubeconfig, setKubeconfig] = useState("");
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  // Asking whether to move the file that can't be read aside.
  const [confirming, setConfirming] = useState(false);
  const [movedTo, setMovedTo] = useState<string>();
  const file = useRef<HTMLInputElement>(null);
  const textareaId = useId();
  const read = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) void f.text().then(setKubeconfig, () => setError(t("firstRun.paste.unreadable")));
    e.target.value = "";
  };
  const add = async (moveAside: boolean) => {
    if (unreadable && !moveAside) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setAdding(true);
    setError(undefined);
    try {
      const answer = await setupRequest("/api/v1/setup/kubeconfig", { kubeconfig, moveAside });
      if (answer.movedTo) setMovedTo(answer.movedTo);
      // It became unreadable after the screen loaded: ask now.
      if (answer.code === "unreadable_kubeconfig") setConfirming(true);
      else if (answer.failed) setError(answer.failed);
      else onAdded();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAdding(false);
    }
  };
  return (
    <Card title={t("firstRun.paste.title")} icon={FileUp}>
      <label htmlFor={textareaId} className="kg-text-small wrap-anywhere text-content-secondary">{t("setup.itsClustersUsersAnd", { kubeconfigPath })}</label>
      <textarea
        id={textareaId}
        value={kubeconfig}
        onChange={(e) => setKubeconfig(e.target.value)}
        rows={5}
        spellCheck={false}
        /* i18n-ignore */ placeholder={"apiVersion: v1\nkind: Config\nclusters: ..."}
        className="kg-input w-full flex-1 resize-y font-mono text-xs"
      />
      {error && <InlineError message={error} compact />}
      {movedTo && <p role="status" className="kg-text-small wrap-anywhere text-content-secondary">{t("firstRun.paste.movedTo", { path: movedTo })}</p>}
      {confirming ? (
        <div role="group" aria-label={t("firstRun.paste.moveAsideTitle")} className="flex flex-col gap-2 rounded-md border border-status-warning/30 bg-status-warning/10 p-3">
          <p className="kg-text-small wrap-anywhere text-content">{t("firstRun.paste.moveAsideConfirm", { path: kubeconfigPath })}</p>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>{t("common.cancel")}</Button>
            <Button variant="primary" size="sm" loading={adding} onClick={() => void add(true)}>{t("firstRun.paste.moveAsideAndSave")}</Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <input ref={file} type="file" accept=".yaml,.yml,.conf,.config,text/yaml,text/plain" className="sr-only" tabIndex={-1} aria-hidden onChange={read} />
          <Button variant="ghost" size="sm" iconLeft={<FileUp className="size-4" />} onClick={() => file.current?.click()}>{t("firstRun.paste.upload")}</Button>
          <Button variant="primary" size="sm" loading={adding} onClick={() => void add(false)} disabled={!kubeconfig.trim()}>{t("setup.addCluster")}</Button>
        </div>
      )}
    </Card>
  );
}

/**
 * More ways to connect, as setup mode can take them: the cloud CLIs write
 * the kubeconfig, which setup mode picks up by itself. Clusters › Add
 * cluster, with the ways that need KubeGlass's API, works once there is a
 * cluster: in setup mode that API answers 503.
 */
function CloudCard({ kubeconfigPath }: { kubeconfigPath: string }) {
  return (
    <Card title={t("firstRun.cloud.title")} icon={Cloud} className="lg:col-span-3">
      <p className="kg-text-small wrap-anywhere text-content-secondary">{t("firstRun.cloud.body", { path: kubeconfigPath })}</p>
      <dl className="grid gap-3 md:grid-cols-3">
        {CLOUD_COMMANDS.map((c) => (
          <div key={c.name} className="min-w-0">
            <dt className="kg-text-small mb-1 font-medium text-content">{c.name}</dt>
            <dd><CopyCommand command={c.command} wrap /></dd>
          </div>
        ))}
      </dl>
      <p className="kg-text-small text-content-tertiary">{t("firstRun.cloud.more")}</p>
    </Card>
  );
}

function SampleCard() {
  return (
    <Card title={t("firstRun.sample.title")} icon={FlaskConical}>
      <p className="kg-text-small flex-1 text-content-secondary">{t("firstRun.sample.body")}</p>
      <Button iconLeft={<FlaskConical className="size-4" />} onClick={launchDemoWorkspace} className="self-start">{t("setup.exploreWithSampleData")}</Button>
    </Card>
  );
}

/** Asks the server's demo-config every few seconds; `done` says when the page should reload. */
function usePollServer(done: (data: DemoConfig | null) => boolean) {
  const latest = useLatest(done);
  useEffect(() => {
    const timer = setInterval(() => {
      fetch(`${BASE_URL}/api/v1/demo-config`, { cache: "no-store" })
        .then((res) => (res.ok ? (res.json() as Promise<DemoConfig>) : null))
        .then((data) => { if (latest.current(data)) window.location.reload(); })
        .catch(() => {}); // still nothing there, or the server restarts as it finds a cluster
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [latest]);
}

export type FirstRunProps = { mode: "setup"; setup: ClusterSetupInfo } | { mode: "noServer"; onRetry: () => void; retrying: boolean };

export function FirstRunScreen(props: FirstRunProps) {
  const [opening, setOpening] = useState<{ name: string; since: number }>();
  const [moreWays, setMoreWays] = useState(false);
  const moreId = useId();
  const [openFailed, setOpenFailed] = useState<string>();
  const open = (name: string) => {
    setOpenFailed(undefined);
    setOpening({ name, since: Date.now() });
  };
  // Setup mode: reload once the server has a cluster, and show what it says
  // now meanwhile (a context fixed, or added). No server: reload once it
  // answers at all.
  usePollServer((data) => {
    if (props.mode !== "setup") return !!data;
    if (!data) return false;
    if (!data.waitingForCluster) return true;
    const info = setupInfoFrom(data);
    useClusterSetup.setState({ info });
    if (opening && Date.now() - opening.since > OPEN_TIMEOUT_MS) {
      // The pick was taken, but the server still has no cluster.
      const problem = info.problems?.[opening.name];
      setOpenFailed(problem ? t("firstRun.openFailedBecause", { name: opening.name, problem }) : t("firstRun.openFailed", { name: opening.name, reason: info.reason }));
      setOpening(undefined);
    }
    return false;
  });
  const host = window.location.host;

  return (
    <main className="min-h-dvh overflow-y-auto bg-surface-secondary px-4 py-10 sm:py-16">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-8">
        <header className="flex flex-col gap-3">
          <div className="flex items-center gap-2.5">
            <BrandHexagon className="size-8" />
            <span className="text-xl font-semibold tracking-tight text-content">Kube<span className="kg-brand-glass">Glass</span></span>
          </div>
          <h1 className="kg-page-title max-w-2xl">
            {props.mode === "setup" ? t("firstRun.setupSentence") : t("firstRun.noServerSentence", { host })}
          </h1>
          {opening && (
            <p role="status" className="inline-flex items-center gap-2 text-sm text-content-secondary">
              <Loader2 className="size-4 animate-spin" aria-hidden /> {t("firstRun.opening", { name: opening.name })}
            </p>
          )}
          {openFailed && <InlineError message={openFailed} compact className="max-w-2xl" />}
        </header>

        <div className={cn("grid gap-4", props.mode === "setup" ? "lg:grid-cols-3" : "md:grid-cols-2")}>
          {props.mode === "setup" ? (
            <>
              <KubeconfigCard setup={props.setup} onPicked={open} />
              <PasteCard kubeconfigPath={props.setup.kubeconfigPath} unreadable={props.setup.unreadable} onAdded={() => open(t("firstRun.newCluster"))} />
            </>
          ) : (
            <Card title={t("firstRun.start.title")} icon={Terminal}>
              <p className="kg-text-small text-content-secondary">{t("firstRun.start.body")}</p>
              <CopyCommand command="kubeglass" />
              <Button size="sm" loading={props.retrying} iconLeft={<RotateCw className="size-3.5" />} onClick={props.onRetry} className="self-start">{t("listState.tryAgain")}</Button>
            </Card>
          )}
          <SampleCard />
        </div>

        {props.mode === "setup" && (
          <>
            <button
              type="button"
              aria-expanded={moreWays}
              aria-controls={moreId}
              onClick={() => setMoreWays((v) => !v)}
              className="kg-hit inline-flex items-center gap-1 self-start text-sm text-content-link hover:underline"
            >
              {t("firstRun.moreWays")}
              <ChevronDown className={cn("size-3.5 transition-transform motion-reduce:transition-none", moreWays && "rotate-180")} aria-hidden />
            </button>
            <div id={moreId} hidden={!moreWays} className="grid gap-4 lg:grid-cols-3">
              {moreWays && <CloudCard kubeconfigPath={props.setup.kubeconfigPath} />}
            </div>
          </>
        )}
      </div>
    </main>
  );
}
