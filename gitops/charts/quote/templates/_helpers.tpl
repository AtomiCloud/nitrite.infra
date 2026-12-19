{{- define "quote.name" -}}quote{{- end }}

{{- define "quote.selectorLabels" -}}
app.kubernetes.io/name: {{ include "quote.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* LPSM where-from labels (diene-corpus concepts/observability.md §2). */}}
{{- define "quote.labels" -}}
{{ include "quote.selectorLabels" . }}
{{- range $k := list "landscape" "platform" "service" "module" }}
durian.cloud/{{ $k }}: {{ required (printf "serviceTree.%s is required" $k) (get $.Values.serviceTree $k) | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* The pinned commit: a full 40-hex SHA, nothing else. */}}
{{- define "quote.commit" -}}
{{- $c := required "source.commit is required" .Values.source.commit -}}
{{- if not (regexMatch "^[0-9a-f]{40}$" $c) -}}{{- fail "source.commit must be a full 40-hex commit SHA" -}}{{- end -}}
{{- $c -}}
{{- end }}
