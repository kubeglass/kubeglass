// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * The cloud CLIs' commands that add a cluster to the kubeconfig, which
 * KubeGlass reads: Clusters › Add cluster and the setup screen offer them.
 */
export const CLOUD_COMMANDS = [
  // i18n-ignore
  { name: "Amazon EKS", command: "aws eks update-kubeconfig --name <cluster> --region <region>" },
  // i18n-ignore
  { name: "Google GKE", command: "gcloud container clusters get-credentials <cluster> --region <region>" },
  // i18n-ignore
  { name: "Azure AKS", command: "az aks get-credentials --name <cluster> --resource-group <group>" },
] as const;
