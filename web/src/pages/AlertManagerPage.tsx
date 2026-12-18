// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/** Alertmanager: firing alerts and silences. */
import { AlertTriangle, BellOff, BellRing, Loader2, Plus, Trash2, X } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import { useNavigate } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { kubeToast } from "@/components/notifications/Toast";
import { EmptyState, PageSkeleton } from "@/components/shared/EmptyState";
import { PageScaffold } from "@/components/shared/PageScaffold";
import { Select, Tooltip } from "@/components/ui";
import { Button } from "@/components/ui/Button";
import { Dialog } from "@/components/ui/Dialog";
import { InlineError } from "@/components/ui/InlineError";
import { useSwitchContext } from "@/hooks/cluster/useSwitchContext";
import {
  type AlertmanagerInfo,
  type FiringAlert,
  type Silence,
  type SilenceMatcher,
  useAlertmanagerStatus,
  useCreateSilence,
  useExpireSilence,
  useFiringAlerts,
  useSilences,
} from "@/hooks/observability/useAlertmanager";
import { useDraftSearchParam } from "@/hooks/useDraftSearchParam";
import { useNow } from "@/hooks/useNow";
import { useSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/date-format";
import { cn, formatSpan } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
const SEVERITY_STYLE: Record<FiringAlert["severity"], string> = {
  critical: "bg-status-error/10 text-status-error",
  warning: "bg-status-warning/10 text-status-warning",
  info: "bg-surface-inset text-content-secondary",
};

const SEVERITY_ORDER: Record<FiringAlert["severity"], number> = { critical: 0, warning: 1, info: 2 };

function formatTime(iso: string, hour12: boolean) {
  return formatDateTime(iso, { hour12 }) || iso;
}

const SummaryCard = memo(function SummaryCard({
  label,
  value,
  icon: Icon,
  color,
}: {
  label: string;
  value: number;
  icon: React.ElementType;
  color?: string;
}) {
  // A count of none is nothing to look at, so it is neutral.
  return (
    <div className="flex items-center gap-3 kg-card p-4">
      <div className={cn("rounded-lg p-2", value > 0 && color ? color : "bg-surface-inset text-content-tertiary")}>
        <Icon className="h-4 w-4" aria-hidden="true" />
      </div>
      <div>
        <p className="text-2xl font-semibold text-content tabular-nums">{value}</p>
        <p className="text-xs text-content-secondary">{label}</p>
      </div>
    </div>
  );
});

const MatcherList = memo(function MatcherList({ matchers }: { matchers: SilenceMatcher[] }) {
  return (
    <div className="flex flex-wrap gap-1">
      {matchers.map((m, i) => (
        <span key={i} className="inline-flex rounded-md bg-surface-inset px-1.5 py-0.5 font-mono text-xs text-content-secondary">
          {m.name}
          {operatorOf(m)}
          &quot;{m.value}&quot;
        </span>
      ))}
    </div>
  );
});

const ExpireButton = memo(function ExpireButton({ id }: { id: string }) {
  const expire = useExpireSilence();
  return (
    <Tooltip content={t("alertmanager.expireSilence")}>
      <button
        onClick={() => expire.mutate(id, { onSuccess: () => kubeToast.success(t("alertmanager.silenceExpired")) })}
        disabled={expire.isPending}
        className="rounded-lg p-1.5 text-content-tertiary transition hover:bg-status-error/10 hover:text-status-error"
        aria-label={t("alertmanager.expireSilence")}
      >
        {expire.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
      </button>
    </Tooltip>
  );
});

const DURATIONS = [
  { value: "1", get label() { return t("alertmanager.1Hour"); } },
  { value: "2", get label() { return t("alertmanager.2Hours"); } },
  { value: "4", get label() { return t("alertmanager.4Hours"); } },
  { value: "8", get label() { return t("alertmanager.8Hours"); } },
  { value: "24", get label() { return t("alertmanager.1Day"); } },
  { value: "168", get label() { return t("alertmanager.1Week"); } },
];

const OPERATORS = [
  { value: "=", label: "=" },
  { value: "!=", label: "!=" },
  { value: "=~", label: "=~" },
  { value: "!~", label: "!~" },
];

function operatorOf(m: SilenceMatcher) {
  return (m.isEqual ? "=" : "!") + (m.isRegex ? "~" : m.isEqual ? "" : "=");
}

const CreateSilenceDialog = memo(function CreateSilenceDialog({
  initialMatchers,
  onClose,
}: {
  initialMatchers: SilenceMatcher[];
  onClose: () => void;
}) {
  const [matchers, setMatchers] = useState(initialMatchers);
  const [hours, setHours] = useState("2");
  const [comment, setComment] = useState("");
  const createSilence = useCreateSilence();

  const update = useCallback((idx: number, patch: Partial<SilenceMatcher>) => {
    setMatchers((prev) => prev.map((m, i) => (i === idx ? { ...m, ...patch } : m)));
  }, []);

  const valid = matchers.filter((m) => m.name && m.value);

  const create = () => {
    const startsAt = new Date();
    const endsAt = new Date(startsAt.getTime() + Number(hours) * 3_600_000);
    createSilence.mutate(
      { matchers: valid, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), createdBy: "", comment },
      {
        onSuccess: () => {
          kubeToast.success(t("alertmanager.silenceCreated"));
          onClose();
        },
      },
    );
  };

  return (
    <Dialog open onClose={onClose} title={t("alertmanager.newSilence")} size="lg">
      <div className="space-y-4">
        <fieldset>
          <legend className="mb-2 text-sm font-medium text-content-secondary">{t("alertmanager.alertsToSilence")}</legend>
          <div className="space-y-2">
            {matchers.map((m, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  aria-label={t("alertmanager.labelName", { value: i + 1 })}
                  placeholder={t("alertmanager.labelEGAlertname")}
                  value={m.name}
                  onChange={(e) => update(i, { name: e.target.value })}
                  className="kg-input flex-1 py-1.5"
                />
                <Select
                  value={operatorOf(m)}
                  onChange={(v) => update(i, { isEqual: v.startsWith("="), isRegex: v.endsWith("~") })}
                  className="text-xs"
                  aria-label={t("alertmanager.operator", { value: i + 1 })}
                  options={OPERATORS}
                />
                <input
                  aria-label={t("alertmanager.labelValue", { value: i + 1 })}
                  placeholder={t("alertmanager.value")}
                  value={m.value}
                  onChange={(e) => update(i, { value: e.target.value })}
                  className="kg-input flex-1 py-1.5"
                />
                {matchers.length > 1 && (
                  <button
                    onClick={() => setMatchers((prev) => prev.filter((_, j) => j !== i))}
                    className="rounded-lg p-1 text-content-tertiary transition hover:bg-status-error/10 hover:text-status-error"
                    aria-label={t("alertmanager.removeMatcher", { value: i + 1 })}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <button
            onClick={() => setMatchers((prev) => [...prev, { name: "", value: "", isRegex: false, isEqual: true }])}
            className="mt-2 text-xs text-accent hover:underline"
          >
            {t("alertmanager.addMatcher")}
          </button>
        </fieldset>

        <div>
          <span className="text-sm font-medium text-content-secondary">{t("alertmanager.duration")}</span>
          <Select value={hours} onChange={setHours} className="mt-1 w-full" aria-label={t("alertmanager.duration")} options={DURATIONS} />
        </div>

        <label className="block">
          <span className="text-sm font-medium text-content-secondary">{t("common.reason")}</span>
          <textarea
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            rows={2}
            placeholder={t("alertmanager.eGPlannedDatabase")}
            className="kg-input mt-1 w-full resize-none"
          />
        </label>

        {createSilence.error && <InlineError message={String(createSilence.error)} compact />}

        <div className="flex justify-end gap-2 pt-2">
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            onClick={create}
            disabled={valid.length === 0 || !comment.trim()}
            loading={createSilence.isPending}
            iconLeft={<BellOff size={16} />}
          >
            {t("alertmanager.createSilence")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
});

function NotConnected({ info }: { info?: AlertmanagerInfo }) {
  const navigate = useNavigate();
  const { switchTo, switching } = useSwitchContext();
  const other = info?.otherCluster;
  if (other) {
    return (
      <EmptyState
        icon={<BellRing className="h-7 w-7 text-content-tertiary" />}
        title={t("alertmanager.otherClusterTitle")}
        description={t("alertmanager.otherClusterBody", { cluster: other })}
        action={{ label: t("alertmanager.switchTo", { cluster: other }), onClick: () => { if (!switching) void switchTo(other); } }}
      />
    );
  }
  return (
    <EmptyState
      icon={<BellRing className="h-7 w-7 text-content-tertiary" />}
      title={info?.error ? t("alertmanager.cannotReachAlertmanager") : t("alertmanager.noAlertmanagerFound")}
      description={
        info?.error
          ? info.error
          : t("alertmanager.kubeglassLooksForAn")
      }
      action={{ label: t("alertmanager.openIntegrationSettings"), onClick: () => void navigate("/settings?tab=integrations") }}
    />
  );
}

function AlertManagerPage() {
  const hour12 = useAppStore((s) => s.timeFormat === "12h");
  const now = useNow(60_000);
  // "all" is a value of its own: an empty one would read back as the default, active.
  const [stateFilter, setStateFilter] = useSearchParam("state", "active");
  // In the address, so Back to the page keeps them; each table has its own.
  const { draft: alertFilter, setDraft: setAlertFilter } = useDraftSearchParam("q");
  const { draft: silenceFilter, setDraft: setSilenceFilter } = useDraftSearchParam("q-silences");
  const [silenceFor, setSilenceFor] = useState<SilenceMatcher[] | null>(null);

  const status = useAlertmanagerStatus();
  const connected = status.data?.available === true && !status.data.error;
  const alerts = useFiringAlerts(connected);
  const silences = useSilences(connected);

  const firing = useMemo(
    () => [...(alerts.data ?? [])].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]),
    [alerts.data],
  );
  const allSilences = useMemo(() => silences.data ?? [], [silences.data]);
  const shownSilences = useMemo(
    () => (stateFilter === "all" ? allSilences : allSilences.filter((s) => s.status.state === stateFilter)),
    [allSilences, stateFilter],
  );
  const criticalCount = firing.filter((a) => a.severity === "critical").length;
  const activeSilenceCount = allSilences.filter((s) => s.status.state === "active").length;

  const alertColumns: TableColumn<FiringAlert>[] = useMemo(
    () => [
      {
        key: "severity", width: "6.5rem", mobile: true,
        label: t("alertmanager.severity"),
        minWidth: 96,
        sortValue: (a) => SEVERITY_ORDER[a.severity],
        render: (a) => (
          <span className={cn("rounded-md px-2 py-0.5 text-xs font-medium", SEVERITY_STYLE[a.severity])}>
            {t(`alertmanager.severityLevel.${a.severity}`)}
          </span>
        ),
      },
      {
        key: "name", width: "minmax(14rem, 2fr)", primary: true,
        label: t("alertmanager.alert"),
        sortValue: (a) => a.name,
        searchValue: (a) => `${a.name} ${a.message} ${a.namespace ?? ""}`,
        render: (a) => (
          <div className="min-w-0">
            <div className="font-medium text-content">{a.name}</div>
            {a.message && <div className="truncate text-xs text-content-secondary" title={a.message}>{a.message}</div>}
          </div>
        ),
      },
      {
        key: "namespace", width: "minmax(7rem, 0.8fr)",
        label: t("common.namespace"),
        minWidth: 140,
        sortValue: (a) => a.namespace ?? "",
        render: (a) => <span className="text-content-secondary">{a.namespace || t("alertmanager.clusterWide")}</span>,
      },
      {
        key: "since", width: "6rem", numeric: true,
        label: t("alertmanager.firingFor"),
        minWidth: 110,
        sortValue: (a) => a.firingSince,
        render: (a) => (
          <span title={formatTime(a.firingSince, hour12)} className="tabular-nums text-content-secondary">
            {formatSpan(now - new Date(a.firingSince).getTime())}
          </span>
        ),
      },
      {
        key: "actions", width: "8rem",
        label: "",
        minWidth: 96,
        render: (a) => (
          <Button
            size="sm"
            onClick={() =>
              setSilenceFor(
                Object.entries({ alertname: a.name, namespace: a.namespace ?? "" })
                  .filter(([, value]) => value)
                  .map(([name, value]) => ({ name, value, isEqual: true, isRegex: false })),
              )
            }
          >
            {t("alertmanager.silence")}
          </Button>
        ),
      },
    ],
    [hour12, now],
  );

  const silenceColumns: TableColumn<Silence>[] = useMemo(
    () => [
      {
        key: "matchers", width: "minmax(14rem, 2fr)",
        label: t("alertmanager.matchers"),
        sortValue: (s) => s.matchers.map((m) => m.value).join(","),
        searchValue: (s) => `${s.matchers.map((m) => `${m.name}=${m.value}`).join(" ")} ${s.comment} ${s.createdBy}`,
        render: (s) => <MatcherList matchers={s.matchers} />,
      },
      {
        key: "comment", width: "minmax(10rem, 1.5fr)",
        label: t("common.reason"),
        sortValue: (s) => s.comment,
        render: (s) => (
          <div className="min-w-0">
            <div className="truncate text-content" title={s.comment || undefined}>{s.comment || "-"}</div>
            <div className="text-xs text-content-tertiary">{s.createdBy}</div>
          </div>
        ),
      },
      {
        key: "ends", width: "8rem",
        label: t("alertmanager.ends"),
        minWidth: 160,
        sortValue: (s) => s.endsAt,
        render: (s) => (
          <span title={formatTime(s.endsAt, hour12)} className="tabular-nums text-content-secondary">
            {s.status.state === "expired" ? formatTime(s.endsAt, hour12) : t("alertmanager.in", { value: formatSpan(new Date(s.endsAt).getTime() - now) })}
          </span>
        ),
      },
      {
        key: "actions", width: "8rem",
        label: "",
        minWidth: 48,
        render: (s) => (s.status.state === "expired" ? null : <ExpireButton id={s.id} />),
      },
    ],
    [hour12, now],
  );

  const source =
    status.data?.source === "discovered" ? t("alertmanager.sourceDiscovered", { service: status.data.service }) : t("alertmanager.sourceSettings");

  return (
    <PageScaffold
      destinationId="monitoring.alerts"
      actions={
        connected && (
          <Button variant="primary" onClick={() => setSilenceFor([{ name: "alertname", value: "", isEqual: true, isRegex: false }])}>
            <Plus size={16} />
            {t("alertmanager.newSilence")}
          </Button>
        )
      }
    >
      {status.isLoading ? (
        <PageSkeleton rows={6} />
      ) : !connected ? (
        <NotConnected info={status.data} />
      ) : (
        <div className="flex flex-col gap-4">
          <p className="text-xs text-content-secondary">
            {source}
            {status.data?.version && /* i18n-ignore */ ` · Alertmanager ${status.data.version}`}
          </p>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <SummaryCard label={t("alertmanager.firingAlerts")} value={firing.length} icon={BellRing} color="bg-status-warning/10 text-status-warning" />
            <SummaryCard label={t("alertmanager.critical")} value={criticalCount} icon={AlertTriangle} color="bg-status-error/10 text-status-error" />
            <SummaryCard label={t("alertmanager.activeSilences")} value={activeSilenceCount} icon={BellOff} />
          </div>

          <section aria-labelledby="firing-heading" className="flex flex-col gap-2">
            <h2 id="firing-heading" className="text-sm font-semibold text-content">{t("alertmanager.firingAlerts")}</h2>
            {alerts.error ? (
              <InlineError message={t("alertmanager.failedToLoadAlerts")} detail={String(alerts.error)} onRetry={() => void alerts.refetch()} />
            ) : (
              <DataTable<FiringAlert>
                columns={alertColumns}
                data={firing}
                rowKey={(a) => a.fingerprint ?? `${a.name}/${a.namespace}/${a.firingSince}`}
                isLoading={alerts.isLoading}
                filterPlaceholder={t("search.alerts")}
                filter={alertFilter}
                onFilterChange={setAlertFilter}
                emptyMessage={t("alertmanager.nothingIsFiringSilenced")}
              />
            )}
          </section>

          <section aria-labelledby="silences-heading" className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <h2 id="silences-heading" className="text-sm font-semibold text-content">{t("alertmanager.silences")}</h2>
              <Select
                value={stateFilter}
                onChange={setStateFilter}
                className="text-xs"
                aria-label={t("alertmanager.filterSilencesByState")}
                options={[
                  { value: "active", label: t("alertmanager.active") },
                  { value: "pending", label: t("common.pending") },
                  { value: "expired", label: t("alertmanager.expired") },
                  { value: "all", label: t("common.all") },
                ]}
              />
            </div>
            {silences.error ? (
              <InlineError message={t("alertmanager.failedToLoadSilences")} detail={String(silences.error)} onRetry={() => void silences.refetch()} />
            ) : (
              <DataTable<Silence>
                columns={silenceColumns}
                data={shownSilences}
                filterKey={stateFilter}
                rowKey={(s) => s.id}
                isLoading={silences.isLoading}
                filterPlaceholder={t("search.silences")}
                filter={silenceFilter}
                onFilterChange={setSilenceFilter}
                emptyMessage={stateFilter === "active" ? t("alertmanager.noActiveSilences") : stateFilter === "expired" ? t("alertmanager.noExpiredSilences") : t("alertmanager.noSilences2")}
              />
            )}
          </section>
        </div>
      )}

      {silenceFor && <CreateSilenceDialog initialMatchers={silenceFor} onClose={() => setSilenceFor(null)} />}
    </PageScaffold>
  );
}

export default AlertManagerPage;
