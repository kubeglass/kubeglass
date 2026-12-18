// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { isNamespaceName } from "./namespace-name";

/** A ServiceAccount's user name: system:serviceaccount:<namespace>:<name>. */
export const SA_PREFIX = "system:serviceaccount:";

/** A ServiceAccount's name: a DNS subdomain. */
const NAME = /^(?=.{1,253}$)[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;

/** A ServiceAccount as typed, or which part of it can't be one. */
export type ServiceAccountInput =
  | { namespace: string; name: string }
  | { error: "name" | "namespace"; value: string };

/**
 * A ServiceAccount as a person types it: its name, in namespace (the
 * namespace field's); namespace/name, as Who can and kubectl write it; or
 * its user name, system:serviceaccount:namespace:name. Anything else, such
 * as a second slash, isn't one, which the error names.
 */
export function parseServiceAccount(input: string, namespace: string): ServiceAccountInput {
  const typed = input.trim();
  let ns = namespace.trim();
  let name = typed;
  if (typed.startsWith(SA_PREFIX)) {
    const rest = typed.slice(SA_PREFIX.length);
    const at = rest.indexOf(":");
    if (at < 0) return { error: "name", value: typed };
    [ns, name] = [rest.slice(0, at), rest.slice(at + 1)];
  } else if (typed.includes("/")) {
    const at = typed.indexOf("/");
    [ns, name] = [typed.slice(0, at), typed.slice(at + 1)];
  }
  if (!isNamespaceName(ns)) return { error: "namespace", value: ns };
  if (!NAME.test(name)) return { error: "name", value: name };
  return { namespace: ns, name };
}
