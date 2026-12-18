// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The namespaces an application is in: one, or several for one from Argo
 * CD, Flux or a Helm chart that reaches past its release's namespace.
 */
import { Fragment, memo } from "react";
import { Link } from "react-router";

import { t } from "@/i18n";
import { objectHref } from "@/kinds/paths";
import type { KindDef } from "@/kinds/types";
import type { Application } from "@/lib/applications";

/** "Namespace shop" or "Namespaces shop-api, shop-db", each a link to the namespace. */
export const AppNamespaces = memo(function AppNamespaces({ namespaces, namespaceKind }: { namespaces: readonly string[]; namespaceKind?: KindDef }) {
  return (
    <span>
      {namespaces.length > 1 ? t("appPage.namespaces") : t("common.namespace")}{" "}
      {namespaces.map((ns, i) => (
        <Fragment key={ns}>
          {i > 0 && ", "}
          {namespaceKind
            ? <Link to={objectHref(namespaceKind, undefined, ns)} className="font-mono text-content-secondary hover:underline">{ns}</Link>
            : <span className="font-mono text-content-secondary">{ns}</span>}
        </Fragment>
      ))}
    </span>
  );
});

/** In a list of every namespace: the application's namespace, and how many more it is in. */
export const AppNamespaceBadge = memo(function AppNamespaceBadge({ app }: { app: Pick<Application, "namespace" | "namespaces"> }) {
  const more = (app.namespaces?.length ?? 1) - 1;
  return (
    <span className="kg-badge min-w-0 bg-surface-inset font-mono text-[0.625rem] text-content-tertiary" title={(app.namespaces ?? [app.namespace]).join(", ")}>
      <span className="truncate">{app.namespace}</span>
      {more > 0 && <span className="shrink-0 font-sans">{t("applications.moreNamespaces", { more })}</span>}
    </span>
  );
});
