{{/* labels of every object and pod: (list "<module>") */}}
{{- define "monitoring.labels" -}}
durian.cloud/landscape: raichu
durian.cloud/platform: nitrite
durian.cloud/service: monitoring
durian.cloud/module: {{ . }}
{{- end }}

{{- define "monitoring.place" -}}
nodeSelector: {{- toYaml .Values.nodeSelector | nindent 2 }}
tolerations: {{- toYaml .Values.tolerations | nindent 2 }}
{{- end }}

{{- define "monitoring.locked" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
capabilities: { drop: [ALL] }
{{- end }}

{{/* the namespaces that are collected, as a list */}}
{{- define "monitoring.namespaces" -}}
{{- $on := list }}
{{- range $ns, $c := .Values.collect }}{{ if $c.enabled }}{{ $on = append $on $ns }}{{ end }}{{ end }}
{{- toJson $on }}
{{- end }}

{{/* a disk that Argo CD never deletes: (list $ "<name>" "<size>"), and its wave when it is not 0: a disk waits for its pod,
so the two must be in the same wave */}}
{{- define "monitoring.disk" -}}
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: {{ index . 1 }}
  namespace: {{ (index . 0).Release.Namespace }}
  labels: {{- include "monitoring.labels" (index . 1) | nindent 4 }}
  annotations:
    # gp3 deletes the disk together with the claim
    argocd.argoproj.io/sync-options: Prune=false,Delete=false
    {{- if gt (len .) 3 }}
    argocd.argoproj.io/sync-wave: {{ index . 3 | quote }}
    {{- end }}
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: {{ (index . 0).Values.storageClass }}
  resources:
    requests:
      storage: {{ index . 2 }}
{{- end }}
