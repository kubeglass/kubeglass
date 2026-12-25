#!/usr/bin/env bash
# Copyright 2026 The KubeGlass Authors
# Use of this source code is governed by the license in the LICENSE file.
#
# Lints the Helm chart and checks what it renders against the oldest and
# newest Kubernetes versions it supports. Needs helm, curl, and Go to run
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

# The schemas come from two GitHub repositories: those of Kubernetes' own
# kinds from yannh/kubernetes-json-schema, kubeconform's default, and the
# Prometheus Operator's from datreeio/CRDs-catalog. This script downloads
# each one the rendered files use, once, and kubeconform reads them from
# $schemas, laid out as the two repositories are. kubeconform names the file
# it wants from its templates, so one put anywhere else isn't found and the
# check fails.
#
# kubeconform could download them itself, but without a token, and GitHub
# allows fewer requests without one from raw.githubusercontent.com (its
# changelog, 2025-05-08): on 2026-12-25 two CI runs in a row didn't get all
# of Kubernetes 1.25's schemas, the second in four tries. CI passes its token
# in GITHUB_TOKEN, and a download GitHub refuses is tried again a while later.
raw=https://raw.githubusercontent.com
schemas=$out/schemas
auth=()
if [[ -n ${GITHUB_TOKEN:-} ]]; then
  auth=(-H "Authorization: Bearer $GITHUB_TOKEN")
fi
kubeconform=(go run github.com/yannh/kubeconform/cmd/kubeconform@v0.8.0 -strict -summary
  -schema-location "$schemas/yannh/kubernetes-json-schema/master/{{ .NormalizedKubernetesVersion }}-standalone{{ .StrictSuffix }}/{{ .ResourceKind }}{{ .KindSuffix }}.json"
  -schema-location "$schemas/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json")

# fetch downloads $raw/$1 to $schemas/$1, unless it's there, and returns 1
# if GitHub has no such file.
fetch() {
  local path=$1 file=$schemas/$1 code attempt
  if [[ -s $file ]]; then
    return 0
  fi
  mkdir -p "${file%/*}"
  for attempt in 1 2 3 4 5 6; do
    # 000 when curl got no answer.
    code=$(curl -sS ${auth[@]+"${auth[@]}"} -o "$file.part" -w '%{http_code}' "$raw/$path") || true
    case $code in
      200) mv "$file.part" "$file" && return 0 ;;
      404) rm -f "$file.part" && return 1 ;;
    esac
    if ((attempt == 6)); then
      break
    fi
    echo "check-chart: $raw/$path: HTTP $code; trying again in $((attempt * 10))s" >&2
    sleep $((attempt * 10))
  done
  rm -f "$file.part"
  echo "check-chart: couldn't download $raw/$path: HTTP $code" >&2
  exit 1
}

lower() { tr '[:upper:]' '[:lower:]' <<< "$1"; }

# The apiVersion and kind of each document helm rendered.
kinds=$(awk '/^---/ { a = k = "" } /^apiVersion: / { a = $2 } /^kind: / { k = $2 }
  a != "" && k != "" { print a, k; a = k = "" }' "$out"/*.yaml | sort -u)

# fetch_schemas downloads the schemas of one Kubernetes version that the
# rendered files use, at the paths kubeconform's templates give them
# (schemaPath in kubeconform's pkg/registry): v1 Service is service-v1.json,
# networking.k8s.io/v1 NetworkPolicy networkpolicy-networking-v1.json. A
# kind yannh/kubernetes-json-schema doesn't have is looked for in the
# CRDs catalog; one neither has fails kubeconform's check.
fetch_schemas() {
  local version=$1 api kind group name suffix
  while read -r api kind; do
    group=${api%/*} name=$(lower "$kind")
    suffix=-$(lower "${group%%.*}")
    if [[ $api == */* ]]; then
      suffix=$suffix-$(lower "${api##*/}")
    fi
    fetch "yannh/kubernetes-json-schema/master/v$version-standalone-strict/$name$suffix.json" ||
      fetch "datreeio/CRDs-catalog/main/$group/${name}_${api##*/}.json" || true
  done <<< "$kinds"
}

# Chart.yaml's kubeVersion is the oldest; the newest is the k8s.io/api
# module's (see go.mod).
for version in 1.25.0 1.29.0 1.33.0 1.37.0; do
  echo "Kubernetes $version:"
  fetch_schemas "$version"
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
