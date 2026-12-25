{{/*
Expand the name of the chart.
*/}}
{{- define "aldehyde-lithium.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
allows triming of names
*/}}
{{- define "aldehyde-lithium.fullname-with-suffix" -}}
{{ $fname := (include "aldehyde-lithium.fullname" .root) }}
{{- printf "%s-%s" $fname .arg | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{/*
Jobs have immutable pod templates. Preserve the current source/deployed chart's
1.46.0 names; other inputs or chart versions get new names. Chart version is part
of the pod annotations. Preserve the hash when truncating long release names.
*/}}
{{- define "aldehyde-lithium.jobname" -}}
{{- $root := .root -}}
{{- $image := printf "%s:%s" $root.Values.image.repository (toString ($root.Values.image.tag | default $root.Chart.AppVersion)) -}}
{{- $target := toString ($root.Values.image.alterationTarget | default $root.Values.image.tag) -}}
{{- $legacyChart := has $root.Chart.Version (list "0.1.3" "1.4.0") -}}
{{- if and $legacyChart (eq $image "ghcr.io/atomicloud/aldehyde.logto:1.46.0") (eq $target "1.46.0") -}}
{{- include "aldehyde-lithium.fullname-with-suffix" . -}}
{{- else -}}
{{- $hash := dict "image" $image "target" $target "chartVersion" $root.Chart.Version "release" $root.Release.Name "fullname" (include "aldehyde-lithium.fullname-untruncated" $root) | toJson | sha256sum | trunc 12 -}}
{{- $suffix := printf "%s-%s" .arg $hash -}}
{{- $maxBase := int (sub 62 (len $suffix)) -}}
{{- printf "%s-%s" (include "aldehyde-lithium.fullname" $root | trunc $maxBase | trimSuffix "-") $suffix -}}
{{- end -}}
{{- end -}}

{{/*
The full release identity, before the Kubernetes name length limit is applied.
*/}}
{{- define "aldehyde-lithium.fullname-untruncated" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create a default fully qualified app name within the Kubernetes DNS name limit.
*/}}
{{- define "aldehyde-lithium.fullname" -}}
{{- include "aldehyde-lithium.fullname-untruncated" . | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "aldehyde-lithium.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "aldehyde-lithium.labels" -}}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{ include "aldehyde-lithium.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Common annotations
*/}}
{{- define "aldehyde-lithium.annotations" -}}
helm.sh/chart: {{ include "aldehyde-lithium.chart" . }}
{{- range $k, $v := .Values.serviceTree }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "aldehyde-lithium.selectorLabels" -}}
app.kubernetes.io/name: {{ include "aldehyde-lithium.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- range $k, $v := .Values.atomiLabels }}
"atomi.cloud/{{ $k }}": "{{ $v }}"
{{- end }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "aldehyde-lithium.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "aldehyde-lithium.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}
