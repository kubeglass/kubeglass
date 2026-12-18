// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Certificate dashboard - visual overview of all TLS certificates in the
 * cluster, sourced from kubernetes.io/tls Secrets and cert-manager CRDs.
 */
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  FileKey2,
  Hourglass,
  Lock,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useMemo, useRef } from "react";
import { Link } from "react-router";

import { DataTable, type TableColumn } from "@/components/data-list/DataTable";
import { EmptyState } from "@/components/shared/EmptyState";
import { NamespaceEmptyState } from "@/components/shared/NamespaceEmptyState";
import { PageScaffold } from "@/components/shared/PageScaffold";
import { QueryError } from "@/components/shared/QueryError";
import { FilteredCounts, SummaryCard, SummaryCards } from "@/components/shared/SummaryCard";
import { Select } from "@/components/ui";
import { useAllowedNamespaces } from "@/hooks/kube-query/resource-hooks";
import type { CertFilters, CertInfo } from "@/hooks/resources/useCertificates";
import { useCertificates } from "@/hooks/resources/useCertificates";
import { useSearchParam } from "@/hooks/useSearchParam";
import { t } from "@/i18n";
import { hrefFor } from "@/kinds/paths";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { cn, namesWithMore } from "@/lib/utils";
import { useAppStore } from "@/stores/appStore";
// Status badge config

const statusConfig = {
  valid: {
    icon: CheckCircle2,
    get label() { return t("certificates.valid"); },
    className: "bg-status-success-muted text-status-success",
    dot: "bg-status-success",
  },
  "expiring-soon": {
    icon: AlertTriangle,
    get label() { return t("certificates.expiringSoon"); },
    className: "bg-status-warning-muted text-status-warning",
    dot: "bg-status-warning",
  },
  expired: {
    icon: XCircle,
    get label() { return t("certificates.expired"); },
    className: "bg-status-error-muted text-status-error",
    dot: "bg-status-error",
  },
  "not-yet-valid": {
    icon: Clock,
    get label() { return t("certificates.notYetValid"); },
    className: "bg-accent-muted text-accent",
    dot: "bg-accent",
  },
  "parse-error": {
    icon: ShieldAlert,
    get label() { return t("certificates.parseError"); },
    className: "bg-surface-inset text-content-tertiary",
    dot: "bg-content-tertiary",
  },
  // cert-manager Certificates that have no certificate yet.
  issuing: {
    icon: RefreshCw,
    get label() { return t("certificates.issuing"); },
    className: "bg-accent-muted text-accent",
    dot: "bg-accent",
  },
  "issue-failed": {
    icon: XCircle,
    get label() { return t("certificates.issueFailed"); },
    className: "bg-status-error-muted text-status-error",
    dot: "bg-status-error",
  },
  pending: {
    icon: Hourglass,
    get label() { return t("certificates.pending"); },
    className: "bg-surface-inset text-content-secondary",
    dot: "bg-content-tertiary",
  },
} as const;

function DetailItem({ label, value, href }: { label: string; value: string; href?: string }) {
  return (
    <div>
      <p className="text-xs text-content-tertiary">{label}</p>
      <p className="text-xs text-content mt-0.5 break-all">
        {href ? <Link to={href} className="text-content-link hover:underline">{value}</Link> : value}
      </p>
    </div>
  );
}

/**
 * The pages of a certificate's objects, where the registry knows their
 * kinds: the Secret that holds it (a Certificate's Secret not read yet is
 * the one it writes) and the cert-manager Certificate that manages it.
 */
function certLinks(c: CertInfo): { secret?: string; certificate?: string } {
  return {
    secret: hrefFor({ apiVersion: "v1", kind: "Secret", namespace: c.namespace, name: c.secretName || c.name }),
    certificate: c.certificateName ? hrefFor({ apiVersion: "cert-manager.io/v1", kind: "Certificate", namespace: c.namespace, name: c.certificateName }) : undefined,
  };
}

/** A link in a row, which leaves the row's own click alone. */
function RowLink({ href, children, className }: { href?: string; children: ReactNode; className?: string }) {
  if (!href) return <>{children}</>;
  return <Link to={href} onClick={(e) => e.stopPropagation()} className={cn("hover:text-accent hover:underline", className)}>{children}</Link>;
}

/** How a status looks; one this build doesn't know looks like a parse error. */
function statusStyle(status: string): (typeof statusConfig)[keyof typeof statusConfig] {
  return (statusConfig as Record<string, (typeof statusConfig)[keyof typeof statusConfig] | undefined>)[status] ?? statusConfig["parse-error"];
}

/** A status as a badge. In a column too narrow for it, its words wrap inside it. */
function StatusBadge({ status }: { status: string }) {
  const cfg = statusStyle(status);
  const Icon = cfg.icon;
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-xl px-2.5 py-0.5 text-xs font-medium",
        cfg.className,
      )}
    >
      <Icon className="w-3 h-3 shrink-0" aria-hidden />
      <span className="min-w-0 break-words">{cfg.label}</span>
    </span>
  );
}

/** Statuses of a cert-manager Certificate that has no certificate yet. */
const NOT_ISSUED = new Set<string>(["issuing", "issue-failed", "pending"]);

// Expiry progress bar

function ExpiryBar({ cert }: { cert: CertInfo }) {
  // Also what a phone, which shows this column and not Status, says about it.
  if (NOT_ISSUED.has(cert.status)) {
    return <span className={cn("block hyphens-auto break-words text-xs", cert.status === "issue-failed" ? "text-status-error" : "text-content-tertiary")}>{t("certificates.notIssued")}</span>;
  }
  if (cert.status === "parse-error" || !cert.notAfter) {
    return <span className="text-xs text-content-tertiary">-</span>;
  }

  const days = cert.daysRemaining;
  // Expired is said so in red whatever the days: one that expired an hour
  // ago has none left, which read as an amber 0d.
  const expired = cert.status === "expired" || days < 0;
  let color = "bg-status-success";
  if (expired || days <= 7) color = "bg-status-error";
  else if (days <= 30) color = "bg-status-warning";
  // Whole days left, rounded down: -1 is within a day of expiring, -2 a day before.
  const text = expired
    ? (days <= -2 ? t("certificates.expiredDaysAgo", { count: -days - 1 }) : t("certificates.expired"))
    : days === 0 ? t("certificates.today") : `${days}d`;

  // An expired certificate's bar would be empty: the words take the cell, and wrap.
  if (expired) return <span className="block break-words text-xs font-medium text-status-error">{text}</span>;

  // Clamp to a visual range [0, 365]
  const pct = Math.max(0, Math.min(100, (Math.max(0, days) / 365) * 100));

  // The bar goes when the cell is too narrow for both, as on a phone; the days stay.
  return (
    <div className="@container w-full min-w-0">
      <div className="flex min-w-0 items-center gap-2">
        <div data-expiry-bar="" className="hidden h-1.5 min-w-6 flex-1 overflow-hidden rounded-full bg-surface-inset @min-[8rem]:block">
          <div className={cn("h-full rounded-full transition-all", color)} style={{ width: `${pct}%` }} />
        </div>
        <span
          className={cn(
            "text-xs font-medium tabular-nums whitespace-nowrap",
            expired ? "text-status-error" : days <= 30 ? "text-status-warning" : "text-content-secondary",
          )}
        >
          {text}
        </span>
      </div>
    </div>
  );
}

/** A certificate further up the chain that expires before this one. */
function ChainNote({ chain }: { chain: NonNullable<CertInfo["chainExpiresFirst"]> }) {
  const note = t(chain.expired ? "certificates.chainExpired" : "certificates.chainExpiresFirst", { name: chain.commonName, date: fmtDate(chain.notAfter) });
  return (
    <p className="flex min-w-0 items-start gap-1 text-xs text-status-warning">
      <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
      {/* It wraps, so a phone shows the date. */}
      <span className="min-w-0 whitespace-normal break-words">{note}</span>
    </p>
  );
}

// Empty state

/**
 * Nothing to list: in the namespace picked (with All namespaces), with the
 * status picked (with All statuses), or in the cluster. unread: some
 * namespaces were left out, which the notes above name.
 */
function CertEmptyState({ namespace, status, secretsRefused, unread, onClearStatus }: { namespace?: string; status: string; secretsRefused: boolean; unread: boolean; onClearStatus: () => void }) {
  if (status) {
    return <EmptyState icon={<FileKey2 className="w-7 h-7 text-content-tertiary" />} title={t("certificates.noneWithStatus")} action={{ label: t("certificates.allStatuses"), onClick: onClearStatus }} />;
  }
  // Only cert-manager's Certificates were read; the notice above says why.
  if (secretsRefused) return <EmptyState icon={<FileKey2 className="w-7 h-7 text-content-tertiary" />} title={t(unread ? "certificates.noneFromCertManagerRead" : "certificates.noneFromCertManager")} />;
  if (unread) return <EmptyState icon={<FileKey2 className="w-7 h-7 text-content-tertiary" />} title={t("certificates.noneInWhatWasRead")} />;
  if (namespace) return <NamespaceEmptyState title={t("certificates.noneInNamespace", { namespace })} body={t("certificates.noneInNamespaceBody")} />;
  return (
    <EmptyState
      icon={<FileKey2 className="w-7 h-7 text-content-tertiary" />}
      title={t("certificates.noCertificatesFound")}
      description={t("certificates.noTlsSecretsOr")}
    />
  );
}

// Main page component

const STATUS_ORDER: Record<string, number> = {
  expired: 0, "issue-failed": 1, "expiring-soon": 2, issuing: 3, pending: 4, "not-yet-valid": 5, valid: 6, "parse-error": 7,
};

function fmtDate(iso?: string, time = false) {
  if (!iso) return "-";
  return (time ? formatDateTime(iso) : formatDate(iso)) || "-";
}

const CertificateDashboardPage = memo(function CertificateDashboardPage() {
  const [statusFilter, setStatusFilter] = useSearchParam("status", "");
  const currentNamespace = useAppStore((s) => s.currentNamespace);
  const allowed = useAllowedNamespaces();

  const apiFilters = useMemo<CertFilters>(() => {
    const f: CertFilters = {};
    if (statusFilter) f.status = statusFilter;
    if (currentNamespace && currentNamespace !== "all") f.namespace = currentNamespace;
    else if (allowed.length > 0) f.namespaces = allowed;
    return f;
  }, [statusFilter, currentNamespace, allowed]);

  const { data, isLoading, isError, error, refetch } = useCertificates(apiFilters);

  const certs = data?.certificates ?? [];
  const summary = data?.summary;
  const notIssued = (summary?.issueFailed ?? 0) + (summary?.issuing ?? 0) + (summary?.pending ?? 0);
  const skipped = data?.skippedNamespaces ?? [];
  const secretsRefused = !!data?.secretsRefused;
  const fromCertManager = data?.certManager === "ok";
  // Where Secrets were refused, cert-manager's Certificates stand in for
  // them, unless those were refused too: then nothing there was read.
  const certManagerSkipped = fromCertManager ? data?.certManagerSkippedNamespaces ?? [] : [];
  const neither = secretsRefused ? certManagerSkipped : skipped.filter((ns) => certManagerSkipped.includes(ns));
  const secretsSkipped = skipped.filter((ns) => !neither.includes(ns));

  const handleStatusFilter = useCallback((v: string) => setStatusFilter(v), [setStatusFilter]);
  const statusRef = useRef<HTMLSelectElement>(null);
  // The button goes with the empty state: focus moves to the filter.
  const clearStatus = useCallback(() => {
    setStatusFilter("");
    statusRef.current?.focus();
  }, [setStatusFilter]);

  const certColumns = useMemo<TableColumn<CertInfo>[]>(() => [
    {
      key: "cert", width: "minmax(14rem, 2fr)", label: t("certificates.certificate"),
      render: (c) => {
        const displayName = c.commonName || c.dnsNames?.[0] || c.name;
        const links = certLinks(c);
        // The row is the Secret it was read from, or a Certificate whose Secret wasn't (secretName then).
        const own = c.secretName ? links.certificate : links.secret;
        return (
          <div className="flex items-center gap-2">
            <Lock className="w-3.5 h-3.5 text-content-tertiary shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-content truncate" title={displayName}>{displayName}</p>
              <p className="text-xs text-content-tertiary truncate" title={`${c.namespace}/${c.name}`}><RowLink href={own}>{c.namespace}/{c.name}</RowLink></p>
              {c.certificateName && c.certificateName !== c.name && (
                <p className="text-xs text-content-tertiary truncate" title={c.certificateName}><RowLink href={links.certificate}>{t("certificates.managedBy", { name: c.certificateName })}</RowLink></p>
              )}
              {c.chainExpiresFirst && <ChainNote chain={c.chainExpiresFirst} />}
            </div>
          </div>
        );
      },
      sortValue: (c) => c.commonName || c.dnsNames?.[0] || c.name,
      searchValue: (c) => `${c.name} ${c.namespace} ${c.commonName ?? ""} ${c.issuer ?? ""} ${c.dnsNames?.join(" ") ?? ""}`,
    },
    {
      key: "status", width: "minmax(7rem, 0.8fr)", wrap: true, label: t("common.status"),
      render: (c) => (
        <div className="min-w-0">
          <StatusBadge status={c.status} />
          {NOT_ISSUED.has(c.status) && c.statusReason && (
            <p className="mt-0.5 text-xs text-content-tertiary truncate" title={c.statusReason}>{c.statusReason}</p>
          )}
        </div>
      ),
      sortValue: (c) => STATUS_ORDER[c.status] ?? 7,
      searchValue: (c) => `${statusStyle(c.status).label} ${c.statusReason ?? ""}`,
    },
    {
      key: "expires", width: "8rem", label: t("certificates.expires"),
      render: (c) => <span className="text-xs text-content-secondary whitespace-nowrap">{fmtDate(c.notAfter)}</span>,
      sortValue: (c) => c.notAfter ?? "",
    },
    {
      key: "remaining", width: "9rem", mobile: true, wrap: true, label: t("certificates.remaining"),
      render: (c) => <ExpiryBar cert={c} />,
      sortValue: (c) => c.daysRemaining,
    },
    {
      key: "issuer", width: "minmax(9rem, 1.2fr)", label: t("certificates.issuer"),
      render: (c) => <span className="text-xs text-content-secondary truncate max-w-[200px] block" title={c.issuer || undefined}>{c.issuer || "-"}</span>,
      sortValue: (c) => c.issuer ?? "",
    },
    {
      key: "source", width: "minmax(7rem, 0.8fr)", label: t("common.source"),
      render: (c) => (
        <span className={cn("inline-block rounded px-1.5 py-0.5 text-xs font-medium", c.source === "cert-manager" ? "bg-accent-muted text-accent" : "bg-surface-inset text-content-tertiary")}>
          {c.source}
        </span>
      ),
      sortValue: (c) => c.source,
    },
  ], []);

  return (
    <PageScaffold destinationId="security.certificates">
    <div className="flex flex-col gap-3">

      {/* Summary cards */}
      {summary && statusFilter && <FilteredCounts>{t("certificates.countsFiltered")}</FilteredCounts>}
      {summary && (
        <SummaryCards>
          <SummaryCard
            label={t("certificates.totalCertificates")}
            value={summary.total}
            icon={Lock}
            color="text-accent"
            bgColor="bg-accent-muted"
          />
          <SummaryCard
            label={t("certificates.valid")}
            value={summary.valid}
            icon={ShieldCheck}
            color="text-status-success"
            bgColor="bg-status-success-muted"
          />
          <SummaryCard
            label={t("certificates.expiringSoon30d")}
            value={summary.expiringSoon}
            icon={AlertTriangle}
            color="text-status-warning"
            bgColor="bg-status-warning-muted"
          />
          <SummaryCard
            label={t("certificates.expired")}
            value={summary.expired}
            icon={XCircle}
            color="text-status-error"
            bgColor="bg-status-error-muted"
          />
          {notIssued > 0 && (
            <SummaryCard
              label={t("certificates.notIssued")}
              value={notIssued}
              detail={[
                summary.issueFailed && t("certificates.countFailed", { count: summary.issueFailed }),
                summary.issuing && t("certificates.countIssuing", { count: summary.issuing }),
                summary.pending && t("certificates.countPending", { count: summary.pending }),
              ].filter(Boolean).join(" · ")}
              icon={summary.issueFailed ? XCircle : Hourglass}
              color={summary.issueFailed ? "text-status-error" : "text-status-info"}
              bgColor={summary.issueFailed ? "bg-status-error-muted" : "bg-status-info-muted"}
            />
          )}
          {(summary.notYetValid ?? 0) > 0 && (
            <SummaryCard label={t("certificates.notYetValid")} value={summary.notYetValid ?? 0} icon={Clock} color="text-status-warning" bgColor="bg-status-warning-muted" />
          )}
          {summary.parseErrors > 0 && (
            <SummaryCard label={t("certificates.unreadable")} value={summary.parseErrors} icon={AlertTriangle} color="text-content-secondary" bgColor="bg-surface-inset" />
          )}
        </SummaryCards>
      )}

      {/* Status pre-filter */}
      <div className="flex flex-wrap items-center gap-3">
        <Select
          ref={statusRef}
          value={statusFilter}
          onChange={handleStatusFilter}
          aria-label={t("certificates.filterByStatus")}
          options={[
            { value: "", label: t("certificates.allStatuses") },
            { value: "valid", label: t("certificates.valid") },
            { value: "expiring-soon", label: t("certificates.expiringSoon") },
            { value: "expired", label: t("certificates.expired") },
            { value: "not-yet-valid", label: t("certificates.notYetValid") },
            { value: "issuing", label: t("certificates.issuing") },
            { value: "issue-failed", label: t("certificates.issueFailed") },
            { value: "pending", label: t("certificates.pending") },
            { value: "parse-error", label: t("certificates.parseError") },
          ]}
        />
      </div>

      {secretsRefused && <p className="text-xs text-content-tertiary">{t("certificates.secretsRefused")}</p>}
      {secretsSkipped.length > 0 && (
        <p className="text-xs text-content-tertiary">
          {t(fromCertManager ? "certificates.skippedSecrets" : "certificates.skippedNamespaces", { count: secretsSkipped.length, namespaces: namesWithMore(secretsSkipped) })}
        </p>
      )}
      {neither.length > 0 && (
        <p className="text-xs text-content-tertiary">
          {t("certificates.skippedBoth", { count: neither.length, namespaces: namesWithMore(neither) })}
        </p>
      )}

      {/* Table / content area. The empty states are status regions; the
          table isn't one, so a refresh that changes a row isn't read out. */}
      <div>
        {isLoading && (
          <div className="kg-card flex flex-col gap-3 p-4">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="flex items-center gap-4 animate-pulse" style={{ animationDelay: `${i * 80}ms` }}>
                <div className="h-4 w-40 rounded bg-surface-inset" />
                <div className="h-4 w-20 rounded bg-surface-inset" />
                <div className="h-4 w-24 rounded bg-surface-inset" />
                <div className="h-4 w-32 rounded bg-surface-inset" />
                <div className="h-4 w-20 rounded bg-surface-inset" />
              </div>
            ))}
          </div>
        )}

        {isError && <QueryError error={error} onRetry={() => void refetch()} headings={{ failed: t("certificates.errorLoad") }} />}

        {!isLoading && !isError && certs.length === 0 && (
          <CertEmptyState namespace={currentNamespace && currentNamespace !== "all" ? currentNamespace : undefined} status={statusFilter} secretsRefused={secretsRefused} unread={skipped.length > 0 || neither.length > 0} onClearStatus={clearStatus} />
        )}

        {!isLoading && !isError && certs.length > 0 && (
          <DataTable<CertInfo>
            columns={certColumns}
            data={certs}
            filterKey={statusFilter}
            rowKey={(c) => `${c.namespace}/${c.name}/${c.certificateName ?? ""}`}
            emptyMessage={t("certificates.noCertificatesMatchThe")}
            filterPlaceholder={t("search.certificates")}
            renderExpandedRow={(cert) => {
              const formattedExpiry = fmtDate(cert.notAfter);
              const links = certLinks(cert);
              return (
                <div className="px-6 py-4">
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
                    <DetailItem label={t("certificates.serialNumber")} value={cert.serialNumber || "-"} />
                    <DetailItem label={t("certificates.algorithm")} value={cert.keyAlgorithm || "-"} />
                    <DetailItem label={t("certificates.keySize")} value={cert.keySize ? t("certificates.bits", { bits: String(cert.keySize) }) : "-"} />
                    <DetailItem /* i18n-ignore */ label="CA" value={cert.isCA ? t("certificates.yes") : t("certificates.no")} />
                    <DetailItem label={t("certificates.validFrom")} value={fmtDate(cert.notBefore, true)} />
                    <DetailItem label={t("certificates.validUntil")} value={formattedExpiry} />
                    {cert.certManagerIssuerRef && <DetailItem label={t("certificates.issuerRef")} value={cert.certManagerIssuerRef} />}
                    {cert.certManagerReady !== undefined && <DetailItem label={t("common.ready")} value={cert.certManagerReady ? t("certificates.yes") : t("certificates.no")} />}
                    {cert.certificateName && <DetailItem label={t("certificates.certificateResource")} value={cert.certificateName} href={links.certificate} />}
                    {cert.secretName && cert.secretName !== cert.name && <DetailItem label={t("certificates.secret")} value={cert.secretName} href={links.secret} />}
                  </div>
                  {cert.statusReason && (
                    <p className="mt-3 text-xs text-content-secondary">
                      <span className="font-medium">{t("certificates.reason")} </span>
                      {cert.statusReason}
                    </p>
                  )}
                  {cert.dnsNames && cert.dnsNames.length > 0 && (
                    <div className="mt-3">
                      <span className="text-xs font-medium text-content-secondary">{t("certificates.sans")} </span>
                      <span className="text-xs text-content-tertiary">{cert.dnsNames.join(", ")}</span>
                    </div>
                  )}
                </div>
              );
            }}
            statusAccessor={(c) => statusStyle(c.status).label}
          />
        )}
      </div>

    </div>
    </PageScaffold>
  );
});

export default CertificateDashboardPage;
