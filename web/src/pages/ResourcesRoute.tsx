// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * /resources/... : a kind's list, or one object. Short
 * names, kind names and "_" for no namespace are accepted and redirect to
 * the canonical address, so /resources/po/shop/web-1 works too.
 */
import { useEffect } from "react";
import { Navigate, useLocation, useNavigate } from "react-router";

import { UnknownKind } from "@/components/resource-list/UnknownKind";
import { detailRoute, objectHref, parseResourcePath } from "@/kinds/paths";
import { useKindRegistry } from "@/kinds/useKindRegistry";

import { resourceDetailPage, resourceListPage } from "./routes";

// A list doesn't load the detail page's code, nor a detail page the list's.
const ResourceListPage = resourceListPage.Page;
const ResourceDetailPage = resourceDetailPage.Page;

export default function ResourcesRoute() {
  const location = useLocation();
  const registry = useKindRegistry();
  const navigate = useNavigate();
  const addr = parseResourcePath(location.pathname.slice("/resources/".length));
  const kind = addr ? registry.resolve(addr.kindName) : undefined;

  // Canonical address for objects reached by an alias.
  const namespace = addr?.namespace === "_" || addr?.namespace === "-" ? undefined : addr?.namespace;
  const canonical = kind && addr?.name ? objectHref(kind, namespace, addr.name) : undefined;
  useEffect(() => {
    if (canonical && canonical !== location.pathname) void navigate({ pathname: canonical, search: location.search }, { replace: true });
  }, [canonical, location.pathname, location.search, navigate]);

  if (!addr) return <Navigate to="/resources" replace />;
  if (!addr.name) return <ResourceListPage kindName={addr.kindName} />;
  if (!kind) return <UnknownKind kindName={addr.kindName} />;
  if (kind.namespaced && !namespace) {
    // /resources/pods/web-1: a namespaced kind needs its namespace.
    return <Navigate to={{ pathname: `/resources/${kind.id}`, search: `?q=${encodeURIComponent(addr.name)}` }} replace />;
  }
  if (canonical !== location.pathname) return null;
  return <ResourceDetailPage key={canonical} route={detailRoute(kind, namespace, addr.name)} />;
}
