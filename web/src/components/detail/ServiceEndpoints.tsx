// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A Service's endpoints, from its EndpointSlices (those labeled
 * kubernetes.io/service-name with its name), as Lens and Headlamp show
 * them on the Service: each address with its ports, whether it is ready,
 * and the pod and node behind it; and links to the slices.
 */
import { memo, useId } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";
import { useObjects } from "@/kinds/useObjects";
import { ApiError } from "@/lib/api";
import type { Service } from "@/types/kubernetes";

import { endpointReady, EndpointsTable, type SliceEndpoint, type SlicePort } from "./EndpointSliceOverview";

interface Slice {
  metadata: { name: string };
  ports?: SlicePort[];
  endpoints?: SliceEndpoint[];
}

export const ServiceEndpoints = memo(function ServiceEndpoints({ service, namespace }: { service: Service; namespace: string }) {
  const id = useId();
  const kind = useKindRegistry().resolve("endpointslices");
  const name = service.metadata?.name ?? "";
  const { data, error } = useObjects(name ? kind : undefined, { namespace, labelSelector: `kubernetes.io/service-name=${name}` });
  const slices = (data?.rows ?? []).map((r) => r.obj as unknown as Slice).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
  const endpoints = slices.flatMap((s) => (s.endpoints ?? []).map((ep) => ({ ...ep, ports: s.ports })));
  const ready = endpoints.filter((ep) => endpointReady(ep.conditions)).length;
  const selects = Object.keys(service.spec?.selector ?? {}).length > 0;

  let body;
  if (!data && error) {
    body = (
      <p className="text-xs text-content-tertiary">
        {error instanceof ApiError && error.status === 403 ? t("serviceEndpoints.forbidden", { namespace }) : t("serviceEndpoints.failed")}
      </p>
    );
  } else if (!data) {
    body = <div className="kg-skeleton h-8 w-full" aria-hidden />;
  } else if (endpoints.length === 0) {
    body = <p className="text-xs text-content-tertiary">{selects ? t("serviceEndpoints.noneSelected", { name }) : t("serviceEndpoints.noneNoSelector")}</p>;
  } else {
    body = <EndpointsTable endpoints={endpoints} namespace={namespace} ports />;
  }

  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id} aria-busy={!data && !error}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={id} className="kg-section-title">{t("endpointSliceOverview.title")}</h2>
        {endpoints.length > 0 && (
          <span className={ready === endpoints.length ? "text-xs text-content-secondary" : "text-xs text-status-warning"}>
            {t("endpointsOverview.readyTotal", { readyCount: ready, totalAddresses: endpoints.length })}
          </span>
        )}
      </div>
      {body}
      {slices.length > 0 && kind && (
        <p className="text-xs text-content-tertiary">
          {t("serviceEndpoints.from", { count: slices.length })}{" "}
          {slices.map((s, i) => (
            <span key={s.metadata.name}>
              {i > 0 && ", "}
              <Link to={objectHref(kind, namespace, s.metadata.name)} className="inline-flex min-h-6 items-center font-mono text-content-link hover:underline">{s.metadata.name}</Link>
            </span>
          ))}
        </p>
      )}
    </section>
  );
});
