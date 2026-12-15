{{- define "argon.name" -}}nitrite-argon{{- end }}

{{- define "argon.selectorLabels" -}}
app.kubernetes.io/name: {{ include "argon.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* LPSM where-from labels (diene-corpus concepts/observability.md §2). */}}
{{- define "argon.labels" -}}
{{ include "argon.selectorLabels" . }}
{{- range $k := list "landscape" "platform" "service" "module" }}
durian.cloud/{{ $k }}: {{ required (printf "serviceTree.%s is required" $k) (get $.Values.serviceTree $k) | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
