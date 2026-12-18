{{/*
============================================================================
KubeGlass - Helm Template Helpers
============================================================================
*/}}

{{/*
Expand the name of the chart.
Truncated to 63 chars because Kubernetes name fields are limited.
*/}}
{{- define "kubeglass.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited
to this length (by the DNS naming spec). If the release name contains the
chart name it will be used as the full name.
*/}}
{{- define "kubeglass.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "kubeglass.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels applied to every resource.
*/}}
{{- define "kubeglass.labels" -}}
helm.sh/chart: {{ include "kubeglass.chart" . }}
{{ include "kubeglass.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: kubeglass
{{- end }}

{{/*
Selector labels used in both the Deployment and the Service.
*/}}
{{- define "kubeglass.selectorLabels" -}}
app.kubernetes.io/name: {{ include "kubeglass.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Labels of helm test's pod, which the NetworkPolicy admits by. They aren't
the selector labels: the Deployment, the Service and the NetworkPolicy
must not select that pod.
*/}}
{{- define "kubeglass.testSelectorLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: test-connection
{{- end }}

{{/*
Resolve the ServiceAccount name.
If serviceAccount.create is true, use the provided name or fall back to fullname.
*/}}
{{- define "kubeglass.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "kubeglass.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Resolve the container image tag.
Defaults to the appVersion from Chart.yaml if image.tag is empty.
*/}}
{{- define "kubeglass.imageTag" -}}
{{- .Values.image.tag | default .Chart.AppVersion }}
{{- end }}

{{/*
Build the full container image reference (repository:tag).
*/}}
{{- define "kubeglass.image" -}}
{{- printf "%s:%s" .Values.image.repository (include "kubeglass.imageTag" .) }}
{{- end }}

{{/*
The OIDC redirect URI: oidc.redirectURL, or, with an oidc.clientID, the
first Ingress host followed by /auth/callback (https when the Ingress has
TLS). Empty otherwise: KubeGlass then accepts bearer tokens only, so a
bearer-only setup (oidc.audience alone) with an Ingress stays one.
*/}}
{{- define "kubeglass.oidcRedirectURL" -}}
{{- if .Values.oidc.redirectURL -}}
{{- .Values.oidc.redirectURL -}}
{{- else if and .Values.oidc.clientID .Values.ingress.enabled .Values.ingress.hosts -}}
{{- $host := (first .Values.ingress.hosts).host -}}
{{- printf "%s://%s%s/auth/callback" (ternary "https" "http" (not (empty .Values.ingress.tls))) $host (include "kubeglass.basePath" .) -}}
{{- end -}}
{{- end }}

{{/*
config.basePath without its trailing slash: "" for the root, or a path
such as "/kubeglass".
*/}}
{{- define "kubeglass.basePath" -}}
{{- trimSuffix "/" (.Values.config.basePath | default "") -}}
{{- end }}

{{/*
"true" when the OIDC settings come from extraEnv, as before the chart had
oidc values: then the chart renders none of its own.
*/}}
{{- define "kubeglass.oidcFromExtraEnv" -}}
{{- $found := false -}}
{{- range .Values.extraEnv -}}
{{- if eq (.name | default "") "KUBEGLASS_OIDC_ISSUER_URL" -}}{{- $found = true -}}{{- end -}}
{{- end -}}
{{- if and (not .Values.oidc.issuerURL) $found -}}true{{- end -}}
{{- end }}

{{/*
"true" when KubeGlass signs people in from the browser and keeps sessions:
token mode, and oidc mode with a redirect URI from the chart's values.
*/}}
{{- define "kubeglass.browserSignIn" -}}
{{- if eq .Values.config.authMode "token" -}}true
{{- else if and (eq .Values.config.authMode "oidc") .Values.oidc.issuerURL (include "kubeglass.oidcRedirectURL" .) -}}true
{{- end -}}
{{- end }}

{{/*
"true" when the chart exposes KubeGlass beyond its ClusterIP Service: with
its Ingress, or with a LoadBalancer or NodePort Service. In local mode an
empty networkPolicy.ingressFrom then lets every source in, as the chart
did before it let in only what ingressFrom names there, so such an
install goes on answering after an upgrade.
*/}}
{{- define "kubeglass.exposed" -}}
{{- if or .Values.ingress.enabled (has .Values.service.type (list "LoadBalancer" "NodePort")) -}}true{{- end -}}
{{- end }}
