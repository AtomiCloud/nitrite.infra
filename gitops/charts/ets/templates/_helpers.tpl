{{- define "ets.labels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
durian.cloud/landscape: raichu
durian.cloud/platform: nitrite
durian.cloud/service: {{ .service }}
durian.cloud/module: {{ .name }}
durian.cloud/line: ets
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end }}

{{- /* what every pod here has: ONE pod, the old one ends before the new one starts, no right on Kubernetes, no root */}}
{{- define "ets.deployment" -}}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .name }}
  labels: {{- include "ets.labels" . | nindent 4 }}
  annotations: { argocd.argoproj.io/sync-wave: {{ .wave | quote }} }
spec:
  replicas: {{ ternary 1 0 .root.Values.enabled }}
  strategy: { type: Recreate }
  progressDeadlineSeconds: 900 # above the longest time to end
  selector:
    matchLabels: { app.kubernetes.io/name: {{ .name }}, app.kubernetes.io/instance: {{ .root.Release.Name }} }
  template:
    metadata:
      labels: {{- include "ets.labels" . | nindent 8 }}
    spec:
      automountServiceAccountToken: false
      enableServiceLinks: false
      terminationGracePeriodSeconds: {{ .grace }}
      securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: RuntimeDefault } }
      containers:
{{- end }}

{{- define "ets.security" -}}
{ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: [ALL] } }
{{- end }}

{{- define "ets.secret" -}}
- name: {{ .env }}
  valueFrom: { secretKeyRef: { name: {{ .secret }}, key: {{ .key }} } }
{{- end }}
