// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * Names of the distributions the server detects (detectProviderFromVersion
 * and detectProviderFromContext in internal/api/fleet_handlers.go).
 */
const PROVIDER_LABELS: Record<string, string> = {
  /* i18n-ignore */ eks: "EKS",
  /* i18n-ignore */ gke: "GKE",
  /* i18n-ignore */ aks: "AKS",
  /* i18n-ignore */ rosa: "ROSA",
  /* i18n-ignore */ k3s: "k3s",
  /* i18n-ignore */ kind: "kind",
  /* i18n-ignore */ minikube: "minikube",
  /* i18n-ignore */ rke2: "RKE2",
  /* i18n-ignore */ openshift: "OpenShift",
};

/** The provider's name as plain text, or undefined when the server couldn't tell. */
export function providerLabel(provider: string | undefined): string | undefined {
  const id = provider?.toLowerCase();
  if (!id || id === "unknown") return undefined;
  return PROVIDER_LABELS[id] ?? provider;
}
