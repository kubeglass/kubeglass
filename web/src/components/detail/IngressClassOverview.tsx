// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * An IngressClass: the controller that serves its Ingresses, the object
 * that configures it (spec.parameters), and whether it is the cluster's
 * default class, which Ingresses without ingressClassName get.
 */
import { memo, useId } from "react";

import { t } from "@/i18n";
import type { KubeObject } from "@/kinds/types";

import { ObjectRefLink } from "./ObjectRefLink";
import { MetaRow } from "./shared";

interface IngressClassSpec {
  controller?: string;
  parameters?: { apiGroup?: string; kind?: string; name?: string; scope?: string; namespace?: string };
}

const DEFAULT_CLASS = "ingressclass.kubernetes.io/is-default-class";

export const IngressClassOverview = memo(function IngressClassOverview({ data }: { data: KubeObject }) {
  const id = useId();
  const spec = (data.spec ?? {}) as IngressClassSpec;
  const params = spec.parameters;
  const isDefault = data.metadata.annotations?.[DEFAULT_CLASS] === "true";
  // The registry finds a kind by its group and kind (forObject reads only the group of apiVersion).
  const paramsVersion = params?.apiGroup ? `${params.apiGroup}/v1` : "v1";
  const paramsNamespace = params?.scope === "Namespace" ? params.namespace : undefined;
  return (
    <section className="kg-card-flat space-y-3 p-4" aria-labelledby={id}>
      <h2 id={id} className="kg-section-title">{t("ingressClassOverview.title")}</h2>
      <dl className="text-sm">
        <MetaRow label={t("ingressClassOverview.controller")} value={spec.controller || "-"} mono />
        <MetaRow label={t("ingressClassOverview.parameters")}>
          {params?.kind && params.name ? (
            <span className="flex flex-col items-end gap-0.5">
              <ObjectRefLink kind={params.kind} apiVersion={paramsVersion} namespace={paramsNamespace} name={params.name} />
              {params?.scope === "Namespace" && params.namespace && <span className="text-xs text-content-tertiary">{t("ingressClassOverview.inNamespace", { namespace: params.namespace })}</span>}
            </span>
          ) : <span className="text-content-tertiary">{t("ingressClassOverview.noParameters")}</span>}
        </MetaRow>
        <MetaRow label={t("ingressClassOverview.defaultClass")}>
          <span title={DEFAULT_CLASS}>{isDefault ? t("common.yes") : t("common.no")}</span>
        </MetaRow>
      </dl>
    </section>
  );
});
