// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { t } from "@/i18n";

/** RFC 1123 label, the format Kubernetes requires for namespace names. */
const NAMESPACE_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Whether name can be a namespace's: "shop" can, "/web", "app=web" and "kg-apps web" can't. */
export function isNamespaceName(name: string): boolean {
  return NAMESPACE_NAME.test(name);
}

/** Why name can't be a namespace's, in the words every form uses, or undefined when it can. */
export function namespaceNameProblem(name: string): string | undefined {
  return isNamespaceName(name) ? undefined : t("common.namespaceNameInvalid");
}

/** Whether the app can show ns: a namespace's name, or "all" for every namespace. */
export function isNamespaceChoice(ns: string): boolean {
  return ns === "all" || isNamespaceName(ns);
}
