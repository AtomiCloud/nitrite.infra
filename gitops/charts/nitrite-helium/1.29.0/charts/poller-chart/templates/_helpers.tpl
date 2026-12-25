{{/*
Expand the name of the chart.
*/}}
{{- define "poller-chart.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
We truncate at 63 chars because some Kubernetes name fields are limited to this (by the DNS naming spec).
If release name contains chart name it will be used as a full name.
*/}}
{{- define "poller-chart.fullname" -}}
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
{{- define "poller-chart.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "poller-chart.labels" -}}
{{ include "poller-chart.selectorLabels" . }}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Origin (where-from) labels: Alloy copies durian.cloud/<key> from the pod labels
(diene-corpus concepts/observability.md section 2).
*/}}
{{- define "poller-chart.originLabels" -}}
durian.cloud/landscape: {{ .Values.serviceTree.landscape | quote }}
durian.cloud/platform: {{ .Values.serviceTree.platform | quote }}
durian.cloud/service: {{ .Values.serviceTree.service | quote }}
durian.cloud/module: {{ .Values.serviceTree.module | quote }}
{{- end }}

{{/*
Common annotations
*/}}
{{- define "poller-chart.annotations" -}}
helm.sh/chart: {{ include "poller-chart.chart" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
atomi.cloud/chart: {{ include "poller-chart.chart" . }}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "poller-chart.selectorLabels" -}}
app.kubernetes.io/name: {{ include "poller-chart.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- range $k, $v := .Values.atomiLabels }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}
