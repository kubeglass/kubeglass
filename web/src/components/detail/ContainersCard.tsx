// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { CircleCheck, CircleDashed, FileText, History, Layers, TerminalSquare } from "lucide-react";
import { memo, useMemo } from "react";
import { Link } from "react-router";

import { isNoiseMessage } from "@/components/problems/ProblemEvidence";
import { usePodMetrics } from "@/hooks/observability/useMetrics";
import { useObjectAccess } from "@/hooks/security/useObjectAccess";
import { useNow } from "@/hooks/useNow";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { lastTermination, type PodLike, podStatus } from "@/lib/pod-status";
import { formatAmount, formatCores, formatMemoryUsage, quantityValue } from "@/lib/quantity";
import { cn, formatAge } from "@/lib/utils";

import { DrillableImage } from "./DrillableLink";

interface Probe {
  httpGet?: { path?: string; port?: number | string; scheme?: string };
  tcpSocket?: { port?: number | string };
  grpc?: { port?: number };
  exec?: { command?: string[] };
  periodSeconds?: number;
}

interface ContainerSpec {
  name: string;
  image?: string;
  ports?: Array<{ containerPort: number; protocol?: string; name?: string }>;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  readinessProbe?: Probe;
  livenessProbe?: Probe;
  startupProbe?: Probe;
  restartPolicy?: string;
}

interface Terminated { reason?: string; exitCode?: number; finishedAt?: string; startedAt?: string; message?: string }

interface ContainerStatus {
  name: string;
  ready?: boolean;
  started?: boolean;
  restartCount?: number;
  image?: string;
  state?: { running?: { startedAt?: string }; waiting?: { reason?: string; message?: string }; terminated?: Terminated };
  lastState?: { terminated?: Terminated };
}

interface PodLikeForContainers {
  metadata?: { name?: string; namespace?: string };
  spec?: { containers?: ContainerSpec[]; initContainers?: ContainerSpec[]; ephemeralContainers?: ContainerSpec[] };
  status?: {
    containerStatuses?: ContainerStatus[];
    initContainerStatuses?: ContainerStatus[];
    ephemeralContainerStatuses?: ContainerStatus[];
    phase?: string;
    // Whether the pod initialized, for its restarts (podStatus).
    conditions?: { type: string; status: string }[];
  };
}

type Role = "init" | "sidecar" | "main" | "debug";

/** One line describing how a probe checks the container. */
function probeText(p: Probe): string {
  const how = p.httpGet
    ? `HTTP GET :${p.httpGet.port ?? ""}${p.httpGet.path ?? "/"}`
    : p.tcpSocket ? `TCP :${p.tcpSocket.port ?? ""}`
    : p.grpc ? `gRPC :${p.grpc.port ?? ""}`
    : p.exec ? (p.exec.command ?? []).join(" ")
    : "";
  return t("containersCard.probe", { how, seconds: p.periodSeconds ?? 10 });
}

/** The container's current state, in a few words. */
function containerState(s: ContainerStatus | undefined): { text: string; tone: "ok" | "warn" | "bad" | "muted" } {
  const st = s?.state;
  if (st?.running) {
    const since = st.running.startedAt ? formatAge(st.running.startedAt) : "";
    return { text: since ? t("containersCard.runningFor", { age: since }) : t("containersCard.running"), tone: s?.ready === false ? "warn" : "ok" };
  }
  if (st?.waiting) {
    const reason = st.waiting.reason ?? t("containersCard.waiting");
    return { text: reason, tone: /BackOff|Err|Invalid/.test(reason) ? "bad" : "warn" };
  }
  if (st?.terminated) {
    const term = st.terminated;
    const code = term.exitCode ?? 0;
    return { text: t("containersCard.exited", { reason: term.reason || t("containersCard.exitedNoReason"), code }), tone: code === 0 ? "muted" : "bad" };
  }
  return { text: t("containersCard.noStatus"), tone: "muted" };
}

const TONE: Record<string, string> = {
  ok: "text-status-success bg-status-success-muted",
  warn: "text-status-warning bg-status-warning-muted",
  bad: "text-status-error bg-status-error-muted",
  muted: "text-content-tertiary bg-surface-inset",
};

/**
 * Usage against request and limit: the bar is the share of the limit (or
 * the request if no limit). A container that isn't running has no usage
 * now, and says so rather than show a last sample as current. The request
 * and limit are the spec's quantities, written as the lists and quotas
 * write them (formatAmount); usage as the lists write it (format).
 */
function UsageBar({ label, used: sample, request: requestQ, limit: limitQ, unit, format, running }: {
  label: string;
  used?: number;
  request?: string;
  limit?: string;
  unit: "cores" | "bytes";
  format: (n: number) => string;
  running: boolean;
}) {
  const used = running ? sample : undefined;
  const request = quantityValue(requestQ);
  const limit = quantityValue(limitQ);
  const scale = limit ?? request;
  const pct = used !== undefined && scale ? Math.min(100, (used / scale) * 100) : 0;
  const over = used !== undefined && limit !== undefined && used / limit > 0.9;
  const parts = [
    used !== undefined ? t("containersCard.used", { value: format(used) }) : running ? t("containersCard.notMeasured") : t("containersCard.notRunningNow"),
    request !== undefined ? t("containersCard.requested", { value: formatAmount(unit, requestQ!) }) : t("containersCard.noRequest"),
    limit !== undefined ? t("containersCard.limit", { value: formatAmount(unit, limitQ!) }) : t("containersCard.noLimit"),
  ];
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="text-content-tertiary">{label}</span>
        <span className="font-mono text-content-secondary">{parts.join(" · ")}</span>
      </div>
      <div className="relative h-1.5 overflow-hidden rounded-full bg-surface-inset" aria-hidden="true">
        <div className={cn("h-full rounded-full", over ? "bg-status-error" : "bg-accent")} style={{ width: `${pct}%` }} />
        {limit !== undefined && request !== undefined && request < limit && (
          <div className="absolute inset-y-0 w-px bg-content-tertiary" style={{ left: `${(request / limit) * 100}%` }} />
        )}
      </div>
    </div>
  );
}

/** The pod's page on tab, opened on container (and its run before, with previous). */
function containerHref(namespace: string, pod: string, tab: "logs" | "shell", container: string, previous = false): string | undefined {
  const page = hrefFor({ kind: "Pod", namespace, name: pod });
  if (!page) return undefined;
  const q = new URLSearchParams({ tab, container });
  if (previous) q.set("previous", "1");
  return `${page}?${q}`;
}

/**
 * Every container in a pod: what state it's in, how it last exited, live
 * CPU and memory against its requests and limits, its ports and probes,
 * and links to its logs, the logs of the run before a restart and a shell
 * in it, where the user may read logs or exec into the pod (the page's
 * Logs and Shell tabs ask the same).
 */
export const ContainersCard = memo(function ContainersCard({ data }: { data: PodLikeForContainers }) {
  // Re-render now and then so the ages stay current.
  useNow();
  const ns = data.metadata?.namespace ?? "";
  const pod = data.metadata?.name ?? "";
  // Metrics exist only for a container that runs: a pod in Running whose
  // containers all crash-loop or wait has none, and asking gets a 404.
  const running = data.status?.phase === "Running" && !!data.status.containerStatuses?.some((c) => c.state?.running);
  const { data: usage } = usePodMetrics(running ? ns : "", pod);
  // The page's own question (ResourceDetailPage), so the answer is shared.
  const access = useObjectAccess(pod ? { group: "", resource: "pods", namespace: ns, name: pod, logs: true, exec: true } : undefined);

  const containers = useMemo(() => {
    const out: Array<{ spec: ContainerSpec; status?: ContainerStatus; role: Role }> = [];
    const find = (list: ContainerStatus[] | undefined, name: string) => list?.find((s) => s.name === name);
    for (const c of data.spec?.initContainers ?? []) {
      out.push({ spec: c, status: find(data.status?.initContainerStatuses, c.name), role: c.restartPolicy === "Always" ? "sidecar" : "init" });
    }
    for (const c of data.spec?.containers ?? []) {
      out.push({ spec: c, status: find(data.status?.containerStatuses, c.name), role: "main" });
    }
    for (const c of data.spec?.ephemeralContainers ?? []) {
      out.push({ spec: c, status: find(data.status?.ephemeralContainerStatuses, c.name), role: "debug" });
    }
    return out;
  }, [data]);

  // As the pod list counts them (kubectl get pods): not an init container's that finished.
  const restarts = podStatus(data as PodLike).restarts;

  return (
    <section className="kg-card-flat p-4 space-y-3" aria-label={t("containersCard.title")}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="kg-section-title">
          <Layers className="h-4 w-4" aria-hidden="true" />
          {t("containersCard.titleCount", { n: containers.length })}
        </h2>
        {restarts > 0 && containers.length > 1 && (
          <span className={cn("rounded-full px-2 py-0.5 font-mono text-xs", restarts > 10 ? "bg-status-error-muted text-status-error" : "bg-status-warning-muted text-status-warning")}>
            {t("podOverview.n.restartTotal", { count: restarts })}
          </span>
        )}
      </div>

      <div className="space-y-3">
        {containers.map(({ spec, status, role }) => {
          const state = containerState(status);
          // The same exit the Checks report (lastTermination); shown here when the state above isn't it.
          const last = status?.state?.terminated ? undefined : lastTermination(status);
          // The kubelet's "back-off 5m0s restarting failed container=…" says only what the badge does.
          const waitingMessage = isNoiseMessage("CrashLoop", status?.state?.waiting?.message) ? undefined : status?.state?.waiting?.message;
          const u = usage?.containers?.find((c) => c.name === spec.name);
          const req = spec.resources?.requests ?? {};
          const lim = spec.resources?.limits ?? {};
          const probes = ([
            ["startup", spec.startupProbe],
            ["readiness", spec.readinessProbe],
            ["liveness", spec.livenessProbe],
          ] as const).filter(([, p]) => p);
          return (
            <div key={`${role}/${spec.name}`} className="space-y-2.5 rounded-lg border border-border bg-surface-inset/40 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-medium text-content">{spec.name}</span>
                {role !== "main" && (
                  <span className="kg-badge bg-surface-inset text-xs text-content-tertiary">{t(`containersCard.role.${role}`)}</span>
                )}
                <span className={cn("kg-badge text-xs", TONE[state.tone])}>{state.text}</span>
                {/* A debug container has no readiness: Kubernetes doesn't probe ephemeral containers. */}
                {status?.state?.running && role !== "debug" && (
                  status.ready
                    ? <span className="flex items-center gap-1 text-xs text-status-success"><CircleCheck className="h-3 w-3" aria-hidden="true" />{t("common.ready")}</span>
                    : <span className="flex items-center gap-1 text-xs text-status-warning"><CircleDashed className="h-3 w-3" aria-hidden="true" />{t("common.notReady")}</span>
                )}
                <span className={cn("ml-auto font-mono text-xs", (status?.restartCount ?? 0) > 0 ? "text-status-warning" : "text-content-tertiary")}>
                  {t("containersCard.restarts", { count: status?.restartCount ?? 0 })}
                </span>
              </div>

              <div className="text-xs"><DrillableImage image={status?.image || spec.image || ""} /></div>

              <ContainerLinks namespace={ns} pod={pod} name={spec.name} status={status} canLogs={access.logs} canExec={access.exec && role !== "init"} />

              {waitingMessage && (
                <p className="break-words font-mono text-xs text-content-secondary">{waitingMessage}</p>
              )}
              {last && (
                <p className="text-xs text-content-secondary">
                  <span className="text-content-tertiary">{t("containersCard.lastExit")} </span>
                  <span className={cn((last.exitCode ?? 0) !== 0 && "text-status-error")}>
                    {t("containersCard.exited", { reason: last.reason || t("containersCard.exitedNoReason"), code: last.exitCode ?? 0 })}
                  </span>
                  {last.finishedAt && <span className="text-content-tertiary">{` · ${t("containersCard.ago", { age: formatAge(last.finishedAt) })}`}</span>}
                  {last.message && <span className="block font-mono text-content-tertiary">{last.message}</span>}
                </p>
              )}

              {role !== "init" && (u || req.cpu || req.memory || lim.cpu || lim.memory) && (
                <div className="space-y-2">
                  <UsageBar label={t("containersCard.cpu")} used={u?.cpuCores} request={req.cpu} limit={lim.cpu} unit="cores" format={formatCores} running={!!status?.state?.running} />
                  <UsageBar label={t("containersCard.memory")} used={u?.memoryBytes} request={req.memory} limit={lim.memory} unit="bytes" format={formatMemoryUsage} running={!!status?.state?.running} />
                </div>
              )}
              {/* Ephemeral containers may not set resources, so their missing requests are no warning. */}
              {role !== "init" && role !== "debug" && !req.cpu && !req.memory && !lim.cpu && !lim.memory && (
                <p className="text-xs text-status-warning">{t("containersCard.noResources")}</p>
              )}

              {((spec.ports?.length ?? 0) > 0 || probes.length > 0) && (
                <dl className="grid gap-x-4 gap-y-1 text-xs @xl:grid-cols-[auto_1fr]">
                  {(spec.ports?.length ?? 0) > 0 && (
                    <>
                      <dt className="text-content-tertiary">{t("containersCard.ports")}</dt>
                      <dd className="font-mono text-content-secondary">
                        {spec.ports!.map((p) => `${p.containerPort}/${p.protocol ?? "TCP"}${p.name ? ` (${p.name})` : ""}`).join(", ")}
                      </dd>
                    </>
                  )}
                  {probes.map(([kind, p]) => (
                    <div key={kind} className="contents">
                      <dt className="text-content-tertiary">{t(`containersCard.probes.${kind}`)}</dt>
                      <dd className="break-all font-mono text-content-secondary">{probeText(p!)}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          );
        })}
        {containers.length === 0 && <p className="text-xs text-content-tertiary">{t("podOverview.noContainerStatusAvailable")}</p>}
      </div>
    </section>
  );
});

/**
 * A container's Logs (once it has run), the logs of its run before the
 * last restart (only when it restarted and that run's end is known), and
 * Shell while it runs. An init container's run is over, so it has no Shell.
 */
function ContainerLinks({ namespace, pod, name, status, canLogs, canExec }: {
  namespace: string;
  pod: string;
  name: string;
  status: ContainerStatus | undefined;
  canLogs: boolean;
  canExec: boolean;
}) {
  const ran = !!(status?.state?.running || status?.state?.terminated || status?.lastState?.terminated);
  const restarted = (status?.restartCount ?? 0) > 0 && !!status?.lastState?.terminated;
  const links = [
    canLogs && ran && { id: "logs", to: containerHref(namespace, pod, "logs", name), icon: FileText, text: t("resourceDetail.logs"), label: t("containersCard.logsOf", { container: name }) },
    canLogs && restarted && { id: "previous", to: containerHref(namespace, pod, "logs", name, true), icon: History, text: t("problemBanner.previousLogs"), label: t("containersCard.lastRunLogsOf", { container: name }) },
    canExec && status?.state?.running && { id: "shell", to: containerHref(namespace, pod, "shell", name), icon: TerminalSquare, text: t("resourceDetail.shell"), label: t("containersCard.shellIn", { container: name }) },
  ].filter((l) => !!l && !!l.to) as { id: string; to: string; icon: typeof FileText; text: string; label: string }[];
  if (!links.length) return null;
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
      {links.map(({ id, to, icon: Icon, text, label }) => (
        // 24 px tall for a finger (WCAG 2.5.8).
        <Link key={id} to={to} aria-label={label} title={label} className="-my-0.5 inline-flex items-center gap-1 py-0.5 leading-5 text-content-link hover:underline">
          <Icon className="size-3.5" aria-hidden="true" />
          {text}
        </Link>
      ))}
    </div>
  );
}
