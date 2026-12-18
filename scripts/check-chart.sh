#!/usr/bin/env bash
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.
#
# Lints the Helm chart and checks what it renders against the oldest and
# newest Kubernetes versions it supports. Needs helm, and Go to run
# kubeconform. Run from the repository root: make chart.
set -euo pipefail

chart=deploy/helm/kubeglass
# Impersonation mode, the default, needs the sign-in proxy's addresses and,
# on install, who may reach KubeGlass.
proxy=(--set config.trustedProxies=10.244.0.0/16
  --set-json 'networkPolicy.ingressFrom=[{"namespaceSelector":{"matchLabels":{"kubernetes.io/metadata.name":"ingress-nginx"}}}]')
# Every optional resource on.
all=(--set ingress.enabled=true --set podDisruptionBudget.enabled=true
  --set serviceMonitor.enabled=true --set prometheusRule.enabled=true --set persistence.existingClaim=kubeglass-data)
kubeconform=(go run github.com/yannh/kubeconform/cmd/kubeconform@v0.8.0 -strict -summary
  -schema-location default
  -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json')

out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

for values in values.yaml values-production.yaml; do
  helm lint --strict "$chart" -f "$chart/$values" "${proxy[@]}"
done
helm template kubeglass "$chart" "${proxy[@]}" > "$out/default.yaml"
helm template kubeglass "$chart" "${proxy[@]}" "${all[@]}" > "$out/everything.yaml"
helm template kubeglass "$chart" -f "$chart/values-production.yaml" "${proxy[@]}" > "$out/production.yaml"
helm template kubeglass "$chart" --set config.authMode=local "${all[@]}" > "$out/local.yaml"
helm template kubeglass "$chart" "${proxy[@]}" --set service.type=NodePort --set service.externalTrafficPolicy=Local > "$out/nodeport.yaml"

# Chart.yaml's kubeVersion is the oldest; the newest is the k8s.io/api
# module's (see go.mod).
for version in 1.25.0 1.29.0 1.33.0 1.37.0; do
  echo "Kubernetes $version:"
  "${kubeconform[@]}" -kubernetes-version "$version" "$out"/*.yaml
done

if helm template kubeglass "$chart" > /dev/null 2>&1; then
  echo "rendering without config.trustedProxies should fail in impersonation mode" >&2
  exit 1
fi
if helm template kubeglass "$chart" --set config.trustedProxies=10.244.0.0/16 > /dev/null 2>&1; then
  echo "installing without networkPolicy.ingressFrom should fail in impersonation mode" >&2
  exit 1
fi
