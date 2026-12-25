{{/*
Expand the name of the chart.
*/}}
{{- define "bun-cron-chart.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
allows triming of names
*/}}
{{- define "bun-cron-chart.fullname-with-suffix" -}}
{{ $fname := (include "bun-cron-chart.fullname" .root) }}
{{- printf "%s-%s" $fname .arg | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "bun-cron-chart.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else if .Values.serviceTree.cluster }}
{{- /* LPSM resource name: {l}-{c}-{p}-{s}-{m} */ -}}
{{- $t := .Values.serviceTree }}
{{- printf "%s-%s-%s-%s-%s" $t.landscape $t.cluster $t.platform $t.service $t.module | trunc 63 | trimSuffix "-" }}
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
{{- define "bun-cron-chart.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "bun-cron-chart.labels" -}}
{{ include "bun-cron-chart.selectorLabels" . }}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Origin (where-from) labels: Alloy copies durian.cloud/<key> from the pod labels
(diene-corpus concepts/observability.md section 2).
*/}}
{{- define "bun-cron-chart.originLabels" -}}
durian.cloud/landscape: {{ .Values.serviceTree.landscape | quote }}
durian.cloud/platform: {{ .Values.serviceTree.platform | quote }}
durian.cloud/service: {{ .Values.serviceTree.service | quote }}
durian.cloud/module: {{ .Values.serviceTree.module | quote }}
{{- end }}

{{/*
Pod identity from the downward API; the otel library only reads OTEL_RESOURCE_ATTRIBUTES
(k8s.pod.uid, k8s.pod.name, k8s.container.name). POD_NAME also feeds the profile `pod` label.
*/}}
{{- define "bun-cron-chart.originEnv" -}}
- name: POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: POD_UID
  valueFrom:
    fieldRef:
      fieldPath: metadata.uid
- name: OTEL_RESOURCE_ATTRIBUTES
  value: "k8s.pod.uid=$(POD_UID),k8s.pod.name=$(POD_NAME),k8s.container.name={{ .Chart.Name }}"
{{- end }}

{{/*
Common annotations
*/}}
{{- define "bun-cron-chart.annotations" -}}
helm.sh/chart: {{ include "bun-cron-chart.chart" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
atomi.cloud/chart: {{ include "bun-cron-chart.chart" . }}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "bun-cron-chart.selectorLabels" -}}
app.kubernetes.io/name: {{ include "bun-cron-chart.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- range $k, $v := .Values.atomiLabels }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "bun-cron-chart.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "bun-cron-chart.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* Optional secretKeyRef env for the shared Logto M2M variables */}}
{{- define "bun-cron-chart.logtoEnv" -}}
{{- $secret := default .Values.envFromSecret .Values.logtoAuth.secretName -}}
{{- if and .Values.logtoAuth.enabled $secret }}
{{- range $name, $key := .Values.logtoAuth.keys }}
- name: NITRITE_AUTH__{{ $name }}
  valueFrom:
    secretKeyRef:
      name: {{ $secret | quote }}
      key: {{ $key | quote }}
      optional: true
{{- end }}
{{- end }}
{{- end }}
