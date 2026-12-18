// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// RBAC resource types
//
// Roles, ClusterRoles, RoleBindings, ClusterRoleBindings,
// and the access matrix used for permission visualization.

import type { ObjectMeta } from './core';

// Access matrix (GET /api/v1/rbac/matrix/{subject}, internal/rbac.AccessMatrix)

export type SubjectKind = "User" | "Group" | "ServiceAccount";

/** A role bound to the subject, and the binding that binds it. */
export interface AccessGrant {
  readonly roleKind: "Role" | "ClusterRole";
  readonly role: string;
  readonly bindingKind: "RoleBinding" | "ClusterRoleBinding";
  readonly binding: string;
  /** The RoleBinding's namespace, and so a Role's; absent for a ClusterRoleBinding. */
  readonly namespace?: string;
}

/** The verbs a subject has on one resource in one place. */
export interface AccessRule {
  readonly apiGroup: string;
  /** A resource, a subresource such as pods/log, or "*". */
  readonly resource: string;
  /** The objects the verbs are limited to; absent means every one. */
  readonly resourceNames?: string[];
  /** Where the verbs apply; "" is every namespace (and cluster-scoped resources). */
  readonly namespace: string;
  /** The verbs granted, "*" for all of them. */
  readonly verbs: string[];
  readonly grants: AccessGrant[];
}

/** A list of roles or bindings the API server didn't let you read. */
export interface RefusedList {
  readonly kind: "RoleBindings" | "ClusterRoleBindings" | "Roles" | "ClusterRoles";
  /** The API server's words. */
  readonly reason: string;
}

/** What a user, group or service account may do, from the cluster's bindings. */
export interface AccessMatrixResponse {
  readonly subject: { readonly kind: SubjectKind; readonly name: string; readonly namespace?: string };
  /** Groups whose bindings count as the subject's too. */
  readonly groups: string[];
  /** The namespace the rules are for; absent for every namespace. */
  readonly namespace?: string;
  readonly rules: AccessRule[];
  /** The lists you may not read, so the rules may leave out access; absent when you read them all. */
  readonly refused?: RefusedList[];
  /** The subject's bindings to roles you may not read, whose rules are left out. */
  readonly unread?: AccessGrant[];
}

/** The verbs you have on one resource (internal/rbac.OwnRule). */
export interface OwnRule {
  readonly apiGroup: string;
  readonly resource: string;
  readonly resourceNames?: string[];
  readonly verbs: string[];
}

/** What you may do in one namespace, as the API server's rules review says (GET /api/v1/authz/rules). */
export interface OwnAccessResponse {
  readonly namespace: string;
  readonly rules: OwnRule[];
  /** The API server says you may do more than the rules list (another authorizer, such as a webhook). */
  readonly incomplete: boolean;
  /** What kept the API server from reading some of the rules, such as a binding to a role that doesn't exist. */
  readonly evaluationError?: string;
}

/** A subject a binding gives the access asked about (GET /api/v1/rbac/who-can-access). */
export interface WhoCanEntry {
  readonly subject: string;
  readonly subjectKind: SubjectKind;
  /** A service account's namespace. */
  readonly namespace?: string;
  readonly roleName: string;
  readonly roleKind: "Role" | "ClusterRole";
  readonly binding: string;
  readonly bindingKind: "RoleBinding" | "ClusterRoleBinding";
  /** A RoleBinding's namespace, where the access applies. */
  readonly bindingNamespace?: string;
  /** The objects the role's rules name, when they give the access on those only. */
  readonly limitedTo?: readonly string[];
}

/**
 * GET /api/v1/rbac/who-can-access: the subjects in data and, as for the
 * matrix, the lists you may not read and the bindings to roles you may not
 * read, whose subjects may have the access too.
 */
export interface WhoCanResponse {
  readonly data: WhoCanEntry[];
  readonly refused?: RefusedList[];
  readonly unread?: AccessGrant[];
  /**
   * The API group the resource was matched in: the one asked for, or the
   * one kubectl resolves it to ("" for pods, "apps" for deployments).
   * Absent when the cluster doesn't serve the resource.
   */
  readonly group?: string;
  /** The cluster serves no resource by the name asked (in the group asked): nobody can do anything to it. */
  readonly notServed?: boolean;
  /** The resource the name stands for, when it is one's short name or kind: "deployments.apps" for deploy. */
  readonly servedAs?: string;
  /** The cluster's discovery couldn't be read, so whether it serves the resource isn't known: the list is what the rules say. */
  readonly discoveryUnavailable?: boolean;
  /** A role bound to someone is limited to named objects, which RBAC can't limit this verb to (create, deletecollection). */
  readonly namedRulesIgnored?: boolean;
}

/** Who can's answer as the page uses it. */
export interface WhoCanAnswer {
  readonly entries: WhoCanEntry[];
  readonly refused?: RefusedList[];
  readonly unread?: AccessGrant[];
  readonly group?: string;
  readonly notServed?: boolean;
  readonly servedAs?: string;
  readonly discoveryUnavailable?: boolean;
  readonly namedRulesIgnored?: boolean;
}

/** Who the cluster takes the signed-in user for (GET /api/v1/authz/identity). */
export interface ClusterIdentity {
  readonly user: string;
  readonly groups: string[];
}

// Role / ClusterRole

export interface Role {
  readonly metadata: ObjectMeta;
  readonly rules: Array<{
    readonly apiGroups?: string[];
    readonly resources?: string[];
    readonly verbs: string[];
    readonly resourceNames?: string[];
  }>;
}

export type ClusterRole = Role;

// RoleBinding / ClusterRoleBinding

export interface RoleBinding {
  readonly metadata: ObjectMeta;
  readonly roleRef: { readonly apiGroup: string; readonly kind: string; readonly name: string };
  readonly subjects?: Array<{ readonly kind: string; readonly name: string; readonly namespace?: string; readonly apiGroup?: string }>;
}

export type ClusterRoleBinding = RoleBinding;
