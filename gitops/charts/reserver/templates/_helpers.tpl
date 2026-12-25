{{- define "reserver.selectorLabels" -}}
app.kubernetes.io/name: {{ .Values.fullname }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "reserver.labels" -}}
{{ include "reserver.selectorLabels" . }}
{{- range $k := list "landscape" "platform" "service" "module" }}
durian.cloud/{{ $k }}: {{ required (printf "serviceTree.%s is required" $k) (get $.Values.serviceTree $k) | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}
