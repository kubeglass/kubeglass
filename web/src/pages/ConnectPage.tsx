// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Clusters › Add cluster: the ways to add a cluster on the left (?method=),
 * the chosen one on the right. Most ways post to /api/v1/connect/*, which
 * adds contexts to the kubeconfig KubeGlass reads; the cloud and Helm ways
 * are commands to run. Added clusters are listed under All clusters.
 */
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Loader2, RefreshCw, Upload } from "lucide-react";
import { type ReactNode, type SyntheticEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";

import { buildRows, isUnreachable } from "@/components/fleet/fleetRows";
import { useFleetHealth } from "@/components/fleet/useFleetData";
import { kubeToast } from "@/components/notifications/Toast";
import { Button, Checkbox, Select } from "@/components/ui";
import { InlineError } from "@/components/ui/InlineError";
import { useClustersProblems } from "@/hooks/cluster/useProblems";
import { useContexts } from "@/hooks/kube-query/resource-hooks";
import { useWhoAmI } from "@/hooks/security/usePermissions";
import { useCopyToClipboard } from "@/hooks/ui/useCopyToClipboard";
import { useTabSearchParam } from "@/hooks/useTabSearchParam";
import { hasMessage, t, Trans } from "@/i18n";
import { TONE_DOT, TONE_TEXT } from "@/kinds/status";
import type { Tone } from "@/kinds/types";
import { CLOUD_COMMANDS } from "@/lib/cloud-commands";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
import { useConnectStore } from "@/stores/connectStore";
import type { ConnectedCluster, ConnectField, ConnectMethod, ConnectResult, ImportWarning } from "@/types/connect";

/** One cluster at a time, then several; the order of the list on the left. */
const ONE = ["kubeconfig", "cloud", "token", "serviceaccount", "helm"] as const;
const MANY = ["multikubeconfig", "bulk", "directory", "sso", "bootstrap"] as const;
const WAYS = [...ONE, ...MANY] as const;
type Way = (typeof WAYS)[number];

/** Ways that are commands to run, with no server method behind them. */
const COMMAND_WAYS: ReadonlySet<Way> = new Set(["cloud", "helm"]);

/** English from the server when this UI has no text of its own for it. */
const copy = (key: string, fallback = "") => (hasMessage(key) ? t(key) : fallback);
const wayName = (way: string, method?: ConnectMethod) => copy(`connect.way.${way}.name`, method?.name ?? way);

const HELM_COMMAND = [
  "helm install kubeglass oci://ghcr.io/kubeglass/charts/kubeglass \\",
  "  --namespace kubeglass --create-namespace \\",
  "  --set config.authMode=local",
  "kubectl -n kubeglass port-forward svc/kubeglass 8090:8090",
].join("\n");

/** What an import left out, and why, in the user's language; the YAML parser's words stay as it wrote them. */
function importWarningText(w: ImportWarning): string {
  const file = w.file ?? (w.fileIndex ? t("connect.fileNumber", { n: w.fileIndex }) : "");
  switch (w.code) {
    case "missing_cluster":
    case "missing_user":
    case "kubeconfig_user":
    case "kubeconfig_cluster":
      return t(`connect.warning.${w.code}${file ? "InFile" : ""}`, { file, context: w.context, name: w.name });
    case "unreadable":
      return t("connect.warning.unreadable", { file, detail: w.detail ?? "" });
    case "too_large":
    case "read_failed":
      return t(`connect.warning.${w.code}`, { file });
  }
  return w.message;
}

/** Why a cluster in a result isn't connected, in the user's language; the server's English for a code this page has no words for. */
function rowStatusText(c: ConnectedCluster): string {
  const key = `connect.rowStatus.${c.statusCode ?? ""}`;
  if (!c.statusCode || !hasMessage(key)) return c.statusMessage ?? "";
  return t(key, { detail: c.statusDetail ?? "", seconds: c.statusSeconds ?? 0 });
}

/** A cluster in a connect result, as the list shows it. */
function resultTone(c: ConnectedCluster): Tone {
  if (c.status === "connected") return "ok";
  if (c.status === "warning") return "warn";
  if (c.status === "unknown") return "neutral";
  return "error";
}
const answered = (c: ConnectedCluster) => resultTone(c) !== "error";

export default function ConnectPage() {
  const queryClient = useQueryClient();
  const methods = useConnectStore((s) => s.methods);
  const step = useConnectStore((s) => s.step);
  const selectedMethod = useConnectStore((s) => s.selectedMethod);
  const lastResult = useConnectStore((s) => s.lastResult);
  const loading = useConnectStore((s) => s.loading);
  const error = useConnectStore((s) => s.error);
  const fetchMethods = useConnectStore((s) => s.fetchMethods);
  const selectMethod = useConnectStore((s) => s.selectMethod);
  const resetWizard = useConnectStore((s) => s.resetWizard);

  useEffect(() => {
    void fetchMethods();
  }, [fetchMethods]);
  // Leaving the page drops what was typed, tokens included, and stops an SSO wait.
  useEffect(() => () => resetWizard(), [resetWizard]);

  const [wayParam, setWay] = useTabSearchParam<Way>("method", "kubeconfig", WAYS);
  const offered = useMemo(() => new Set(methods.map((m) => m.id)), [methods]);
  // Until the server answers, every way is listed; then only the ones it offers.
  const available = useCallback((w: Way) => COMMAND_WAYS.has(w) || methods.length === 0 || offered.has(w), [methods.length, offered]);
  const way: Way = available(wayParam) ? wayParam : "kubeconfig";
  const method = methods.find((m) => m.id === way);

  // The store follows the way in the URL.
  useEffect(() => {
    if (method) {
      if (selectedMethod?.id !== method.id) selectMethod(method);
    } else if (selectedMethod) {
      resetWizard();
    }
  }, [method, selectedMethod, selectMethod, resetWizard]);

  const refreshClusters = useCallback(() => Promise.all([
    queryClient.invalidateQueries({ queryKey: ["contexts"] }),
    queryClient.invalidateQueries({ queryKey: ["fleet", "health"] }),
    queryClient.invalidateQueries({ queryKey: ["contexts-problems"] }),
  ]), [queryClient]);
  useEffect(() => {
    if (lastResult) void refreshClusters();
  }, [lastResult, refreshClusters]);

  const one = ONE.filter(available);
  const many = MANY.filter(available);
  const name = wayName(way, method);

  return (
    <div className="flex flex-col gap-4 animate-fade-in">
      <ClusterCount />

      <div className="grid gap-4 md:grid-cols-[12rem_minmax(0,1fr)] md:gap-8">
        <nav aria-label={t("connect.ways")} className="hidden md:block">
          <WayList label={t("connect.oneCluster")} ways={one} current={way} methods={methods} onPick={setWay} />
          <WayList label={t("connect.severalClusters")} ways={many} current={way} methods={methods} onPick={setWay} />
        </nav>
        <Select
          wrapperClassName="md:hidden"
          value={way}
          onChange={(v) => setWay(v as Way)}
          aria-label={t("connect.ways")}
          options={[...one, ...many].map((w) => ({ value: w, label: wayName(w, methods.find((m) => m.id === w)) }))}
        />

        <section aria-labelledby="connect-way-title" className="min-w-0 max-w-3xl space-y-4">
          <div>
            <h2 id="connect-way-title" className="text-base font-semibold text-content">{name}</h2>
            <WayAbout way={way} method={method} />
          </div>

          {way === "cloud" && <CloudWay onLookAgain={refreshClusters} onPaste={() => setWay("kubeconfig")} />}
          {way === "helm" && <HelmWay />}
          {!COMMAND_WAYS.has(way) && (
            !method ? (
              error && !loading ? (
                <InlineError message={t("connect.loadMethodsFailed")} detail={error} onRetry={() => void fetchMethods()} />
              ) : (
                <div className="space-y-2" aria-busy>
                  {[0, 1, 2].map((i) => <div key={i} className="h-8 max-w-xl kg-skeleton" />)}
                </div>
              )
            ) : step === "sso-auth" ? (
              <SignInStep />
            ) : step === "result" && lastResult ? (
              <ResultView way={way} result={lastResult} onAnother={() => selectMethod(method)} />
            ) : (
              <WayForm way={way} method={method} />
            )
          )}
        </section>
      </div>
    </div>
  );
}

/** "KubeGlass has 5 clusters (1 unreachable), listed under All clusters.", counted as that list counts. */
function ClusterCount() {
  const contexts = useContexts();
  const fleet = useFleetHealth();
  const problems = useClustersProblems();
  const rows = useMemo(
    () => buildRows({ contexts: contexts.data, fleet: fleet.data?.clusters, problems: problems.data, problemsError: problems.error, current: "", pinned: [] }),
    [contexts.data, fleet.data, problems.data, problems.error],
  );
  const unreachable = rows.filter(isUnreachable).length;
  const link = { link: (c: ReactNode) => <Link to="/clusters" className="text-content-link underline underline-offset-2">{c}</Link> };

  return (
    <p className="text-sm text-content-secondary">
      {contexts.data && (
        <>
          {rows.length === 0
            ? t("connect.haveNone")
            : <Trans
                k={unreachable > 0 ? "connect.haveUnreachable" : "connect.have"}
                params={{ clusters: t("fleet.count", { count: rows.length }), unreachable: t("fleet.unreachableCount", { count: unreachable }) }}
                tags={link}
              />}
          {" "}
        </>
      )}
      {t("connect.intro")}
    </p>
  );
}

function WayList({ label, ways, current, methods, onPick }: {
  label: string;
  ways: readonly Way[];
  current: Way;
  methods: ConnectMethod[];
  onPick: (w: Way) => void;
}) {
  if (ways.length === 0) return null;
  return (
    <div className="mb-4">
      <h2 className="mb-1 px-2 text-xs font-medium text-content-tertiary">{label}</h2>
      <ul className="space-y-0.5">
        {ways.map((w) => {
          const method = methods.find((m) => m.id === w);
          const on = w === current;
          return (
            <li key={w}>
              <button
                type="button"
                aria-current={on ? "true" : undefined}
                onClick={() => onPick(w)}
                className={cn(
                  "w-full rounded-md px-2 py-1 text-left text-sm",
                  on ? "bg-surface-inset font-medium text-content" : "text-content-secondary hover:bg-surface-inset hover:text-content",
                )}
              >
                {wayName(w, method)}
                {method?.recommended && <span className="ml-1.5 text-xs font-normal text-content-link">{t("connect.suggested")}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function WayAbout({ way, method }: { way: Way; method?: ConnectMethod }) {
  const cluster = useAppStore((s) => s.currentContext);
  const text = way === "serviceaccount"
    ? t("connect.way.serviceaccount.about", { cluster })
    : copy(`connect.way.${way}.about`, method?.description);
  return (
    <>
      <p className="mt-1 max-w-2xl text-sm text-content-secondary">{text}</p>
      {way === "token" && <p className="mt-1 max-w-2xl text-sm text-content-secondary">{t("connect.way.token.openshift")}</p>}
    </>
  );
}

/**
 * Why this KubeGlass can't add clusters right now, if it can't: the
 * server's read-only mode (a cluster marked read-only is about that
 * cluster, and adding another doesn't touch it), or a user who isn't a
 * KubeGlass admin, since the server takes changes under /api/v1/connect
 * from admins only. In local mode everyone is one.
 */
function useReadOnlyReason(): string | undefined {
  const me = useWhoAmI().data;
  if (me?.readOnly === true) return t("permissionGate.readOnly");
  if (me?.isAdmin === false) return t("connect.adminsOnly");
  return undefined;
}

function WayForm({ way, method }: { way: Way; method: ConnectMethod }) {
  const formValues = useConnectStore((s) => s.formValues);
  const setFormValue = useConnectStore((s) => s.setFormValue);
  const submitConnect = useConnectStore((s) => s.submitConnect);
  const loading = useConnectStore((s) => s.loading);
  const error = useConnectStore((s) => s.error);
  const readOnly = useReadOnlyReason();

  const fields = method.fields.filter((f) => !(way === "kubeconfig" && f.name === "kubeconfig"));
  const ready = method.fields.every((f) => !f.required || (formValues[f.name] ?? "").trim() !== "");
  const onSubmit = (e: SyntheticEvent) => {
    e.preventDefault();
    void submitConnect();
  };

  return (
    <form onSubmit={onSubmit} className="max-w-xl space-y-4">
      {way === "kubeconfig" && (
        <KubeconfigInput value={formValues.kubeconfig ?? ""} onChange={(v) => setFormValue("kubeconfig", v)} />
      )}
      {fields.map((f) => (
        <FormField key={f.name} way={way} field={f} value={formValues[f.name] ?? ""} onChange={(v) => setFormValue(f.name, v)} />
      ))}
      {error && <InlineError compact message={t("connect.connectionFailed")} detail={error} />}
      {readOnly && <p className="text-sm text-status-warning">{readOnly}</p>}
      <Button type="submit" variant="primary" loading={loading} disabled={!ready || !!readOnly}>
        {copy(`connect.way.${way}.submit`, t("connect.add"))}
      </Button>
    </form>
  );
}

function FormField({ way, field, value, onChange }: {
  way: Way;
  field: ConnectField;
  value: string;
  onChange: (v: string) => void;
}) {
  const id = useId();
  const base = `connect.form.${way}.${field.name}`;
  // A field this UI knows gets only its own text, not the server's English.
  const known = hasMessage(`${base}.label`);
  const label = known ? t(`${base}.label`) : field.label;
  const help = copy(`${base}.help`, known ? undefined : field.helpText);
  const placeholder = copy(`${base}.placeholder`, field.placeholder);
  const helpId = help ? `${id}-help` : undefined;

  if (field.type === "checkbox") {
    return (
      <div>
        <Checkbox checked={value === "true"} onChange={(on) => onChange(on ? "true" : "false")} label={label} />
        {help && <p className="ml-6 mt-0.5 text-xs text-content-tertiary">{help}</p>}
      </div>
    );
  }

  const control = field.type === "textarea" || field.type === "file"
    ? (
      <textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        required={field.required}
        aria-describedby={helpId}
        spellCheck={false}
        rows={6}
        className="kg-input w-full resize-y font-mono text-xs leading-relaxed"
      />
    )
    : (
      <input
        id={id}
        type={field.type === "password" ? "password" : field.type === "url" ? "url" : "text"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        required={field.required}
        aria-describedby={helpId}
        autoComplete="off"
        spellCheck={false}
        className="kg-input w-full"
      />
    );

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-content">
        {label}
        {!field.required && <span className="ml-1.5 text-xs font-normal text-content-tertiary">{t("connect.optional")}</span>}
      </label>
      {control}
      {help && <p id={helpId} className="text-xs text-content-tertiary">{help}</p>}
    </div>
  );
}

/** A kubeconfig pasted, dropped on the box or chosen as a file. */
function KubeconfigInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [fileName, setFileName] = useState<string>();

  const read = (file: File) => {
    setFileName(file.name);
    file.text().then(onChange, () => kubeToast.error(t("connect.failedToReadFile", { name: file.name })));
  };
  const contexts = (value.match(/^\s*-\s+context:/gm) ?? []).length;

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="sr-only">{t("connect.kubeconfig")}</label>
      <textarea
        id={id}
        value={value}
        onChange={(e) => { onChange(e.target.value); setFileName(undefined); }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          const file = e.dataTransfer.files[0];
          setDragging(false);
          if (!file) return;
          e.preventDefault();
          read(file);
        }}
        placeholder={t("connect.kubeconfigPlaceholder")}
        required
        spellCheck={false}
        rows={10}
        className={cn("kg-input w-full resize-y font-mono text-xs leading-relaxed", dragging && "border-accent ring-2 ring-accent/30")}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-content-tertiary">
        <Button size="xs" iconLeft={<Upload className="size-3.5" />} onClick={() => fileRef.current?.click()}>
          {t("connect.chooseFile")}
        </Button>
        <input
          ref={fileRef}
          type="file"
          tabIndex={-1}
          aria-hidden
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) read(file);
            e.target.value = "";
          }}
        />
        {fileName && <span className="font-mono">{fileName}</span>}
        {contexts > 0 && <span>{t("connect.contextsDetected", { count: contexts })}</span>}
      </div>
    </div>
  );
}

function CommandBlock({ command }: { command: string }) {
  const { copied, copy: copyText } = useCopyToClipboard();
  return (
    <div className="flex items-start gap-2 rounded-md border border-border bg-surface-inset py-1.5 pl-3 pr-1.5">
      <pre className="min-w-0 flex-1 overflow-x-auto py-0.5 font-mono text-xs leading-relaxed text-content">{command}</pre>
      <Button
        size="xs"
        variant="ghost"
        onClick={() => void copyText(command)}
        aria-label={copied ? t("common.copied") : t("common.copy")}
        title={copied ? t("common.copied") : t("common.copy")}
      >
        {copied ? <Check className="size-3.5 text-status-success" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
      </Button>
    </div>
  );
}

function CloudWay({ onLookAgain, onPaste }: { onLookAgain: () => Promise<unknown>; onPaste: () => void }) {
  const [looking, setLooking] = useState(false);
  const lookAgain = () => {
    setLooking(true);
    void onLookAgain().finally(() => setLooking(false));
  };
  return (
    <div className="max-w-2xl space-y-4">
      <dl className="space-y-3">
        {CLOUD_COMMANDS.map((c) => (
          <div key={c.name}>
            <dt className="mb-1 text-sm font-medium text-content">{c.name}</dt>
            <dd><CommandBlock command={c.command} /></dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-content-secondary">{t("connect.cloudSignIn")}</p>
      <Button size="sm" onClick={lookAgain} disabled={looking} iconLeft={<RefreshCw className={cn("size-3.5", looking && "animate-spin")} />}>
        {t("connect.lookAgain")}
      </Button>
      <p className="text-sm text-content-secondary">
        <Trans
          k="connect.cloudElsewhere"
          tags={{ link: (c) => <button type="button" onClick={onPaste} className="text-content-link underline underline-offset-2">{c}</button> }}
        />
      </p>
    </div>
  );
}

function HelmWay() {
  return (
    <div className="max-w-2xl space-y-3">
      <CommandBlock command={HELM_COMMAND} />
      <p className="text-sm text-content-secondary">{t("connect.helmOpen")}</p>
      <p className="text-sm text-content-secondary">{t("connect.helmLocal")}</p>
    </div>
  );
}

function SignInStep() {
  const authURL = useConnectStore((s) => s.ssoAuthURL) ?? "";
  const polling = useConnectStore((s) => s.ssoPolling);
  const loading = useConnectStore((s) => s.loading);
  const error = useConnectStore((s) => s.error);
  const startSSOPolling = useConnectStore((s) => s.startSSOPolling);
  const goBack = useConnectStore((s) => s.goBack);
  const { copied, copy: copyText } = useCopyToClipboard(2500);
  // Only a web address opens; anything else (javascript:, data:) is refused.
  const safe = /^https?:\/\//i.test(authURL);

  return (
    <div className="max-w-xl space-y-3">
      <p className="text-sm text-content-secondary">{t("connect.signInHow")}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          disabled={!safe || polling || loading}
          onClick={() => {
            window.open(authURL, "_blank", "noopener,noreferrer");
            startSSOPolling();
          }}
        >
          {t("connect.openSignIn")}
        </Button>
        <Button
          disabled={!safe || loading}
          iconLeft={copied ? <Check className="size-3.5 text-status-success" /> : <Copy className="size-3.5" />}
          onClick={() => {
            void copyText(authURL);
            if (!polling) startSSOPolling();
          }}
        >
          {copied ? t("connect.copied") : t("connect.copyLink")}
        </Button>
        <Button variant="ghost" onClick={goBack}>{t("connect.back")}</Button>
      </div>
      <p className="text-xs text-content-tertiary">{t("connect.copyLinkHint")}</p>
      {(polling || loading) && (
        <p role="status" className="flex items-center gap-2 text-sm text-content-secondary">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {loading ? t("connect.authenticationSucceededConnectingClusters") : t("connect.waitingForAuthentication")}
        </p>
      )}
      {error && <InlineError compact message={t("connect.authenticationFailed")} detail={error} />}
    </div>
  );
}

function ResultView({ way, result, onAnother }: { way: Way; result: ConnectResult; onAnother: () => void }) {
  const formValues = useConnectStore((s) => s.formValues);
  const { copied, copy: copyText } = useCopyToClipboard(2000);

  if (way === "serviceaccount" && result.token) {
    return (
      <div className="max-w-xl space-y-3" role="status">
        <p className="text-sm font-medium text-content">
          {t("connect.tokenMade", { namespace: formValues.namespace ?? "", name: formValues.name ?? "" })}
        </p>
        <div className="flex items-start gap-2 rounded-md border border-border bg-surface-inset py-1.5 pl-3 pr-1.5">
          <code className="min-w-0 flex-1 truncate py-0.5 font-mono text-xs text-content">{result.token}</code>
          <Button size="xs" variant="ghost" onClick={() => void copyText(result.token ?? "")}
            iconLeft={copied ? <Check className="size-3.5 text-status-success" /> : <Copy className="size-3.5" />}>
            {copied ? t("connect.copied") : t("connect.copy")}
          </Button>
        </div>
        <p className="text-xs text-content-tertiary">{t("connect.tokenOnce")}</p>
        <Button size="sm" onClick={onAnother}>{t("connect.makeAnother")}</Button>
      </div>
    );
  }

  // Demo mode answers every POST with a message and no clusters.
  const clusters = result.clusters ?? [];
  const ok = clusters.filter(answered).length;
  const bad = clusters.length - ok;
  return (
    <div className="max-w-2xl space-y-3">
      <p role="status" className="text-sm font-medium text-content">
        {ok > 0 && t("connect.added", { count: ok })}
        {ok > 0 && bad > 0 && " "}
        {bad > 0 && (ok > 0 ? t("connect.someDidntAnswer", { count: bad }) : t("connect.noneAnswered", { count: bad }))}
        {clusters.length === 0 && t("connect.noneAdded")}
      </p>
      {(result.unchecked ?? 0) > 0 && <p className="text-xs text-content-secondary">{t("connect.unchecked", { count: result.unchecked })}</p>}
      {result.replaced?.map((context) => <p key={context} className="text-xs text-content-secondary">{t("connect.replaced", { context })}</p>)}
      {result.warnings && result.warnings.length > 0 && (
        <ul aria-label={t("connect.notImported")} className="list-disc space-y-1 pl-5 text-sm text-content-secondary marker:text-status-warning">
          {result.warnings.map((w, i) => <li key={`${i}/${w.code}`} className="wrap-anywhere">{importWarningText(w)}</li>)}
        </ul>
      )}
      {clusters.length > 0 && (
        <ul className="divide-y divide-border/60 rounded-lg border border-border bg-surface text-sm">
          {clusters.map((c) => {
            const tone = resultTone(c);
            return (
              <li key={c.name} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-3 py-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
                  <span className="truncate font-mono text-content">{c.name}</span>
                </span>
                <span className="min-w-0 truncate font-mono text-xs text-content-tertiary">{c.server}</span>
                <span className={cn("ml-auto text-xs", TONE_TEXT[tone])}>
                  {t(`connect.resultState.${tone}`)}
                  {c.statusMessage && tone !== "ok" && <span className="text-content-tertiary">{` · ${rowStatusText(c)}`}</span>}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {result.renamed && result.renamed.length > 0 && (
        <ul aria-label={t("connect.renamedTitle")} className="list-disc space-y-1 pl-5 text-sm text-content-secondary">
          {result.renamed.map((r) => (
            <li key={`${r.context}/${r.kind}`}>{t(`connect.renamed.${r.kind}`, { context: r.context, from: r.from, to: r.to })}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Link to="/clusters" className="kg-btn-primary min-h-7 px-2.5 py-0 text-xs">{t("connect.openAllClusters")}</Link>
        <Button size="sm" onClick={onAnother}>{t("connect.addAnother")}</Button>
      </div>
    </div>
  );
}
