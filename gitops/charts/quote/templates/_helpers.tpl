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

{{/* The init container that clones the pinned commit (shared by the Deployment and the retrain CronJobs). */}}
{{- define "quote.cloneInit" -}}
# Clone ONE pinned commit of the private repo with the read-only deploy key.
# Host keys: GitHub's published ones only (StrictHostKeyChecking=yes). The key is
# copied to a 0600 file (ssh refuses group-readable keys) and deleted afterwards;
# .git is removed, so the app container sees only the source tree.
- name: clone
  image: {{ .Values.git.image | quote }}
  imagePullPolicy: IfNotPresent
  securityContext:
    # nobody (65534): alpine/git has no uid 1000 in /etc/passwd, and ssh refuses
    # to run for a uid without one. Group 1000 = the pod's fsGroup.
    runAsUser: 65534
    runAsGroup: 1000
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    capabilities: { drop: [ALL] }
  env:
    - { name: REPO, value: {{ required "source.repo is required" .Values.source.repo | quote }} }
    - { name: COMMIT, value: {{ include "quote.commit" . | quote }} }
    - { name: HOME, value: /tmp }
    # /app is an emptyDir owned by root (group = fsGroup), not by this uid: without this
    # git refuses it ("dubious ownership"). Only /app, through env (no config file to write).
    - { name: GIT_CONFIG_COUNT, value: "1" }
    - { name: GIT_CONFIG_KEY_0, value: safe.directory }
    - { name: GIT_CONFIG_VALUE_0, value: /app }
    - name: GIT_SSH_COMMAND
      value: >-
        ssh -F /dev/null -i /tmp/deploy_key -o IdentitiesOnly=yes -o BatchMode=yes
        -o StrictHostKeyChecking=yes -o UserKnownHostsFile=/known-hosts/known_hosts
        -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no
  command: [sh, -ec]
  args:
    - |
      # Idempotent: a retry of this init container (same pod, emptyDirs kept) starts
      # from an empty /app, and the key copy is removed however the script ends.
      trap 'rm -f /tmp/deploy_key' EXIT
      find /app -mindepth 1 -delete
      rm -f /tmp/deploy_key
      umask 077
      cp /deploy-key/DEPLOY_KEY /tmp/deploy_key
      umask 022
      git init -q /app
      git -C /app remote add origin "$REPO"
      git -C /app fetch -q --depth 1 origin "$COMMIT"
      git -C /app -c advice.detachedHead=false checkout -q FETCH_HEAD
      test "$(git -C /app rev-parse HEAD)" = "$COMMIT"
      rm -f /tmp/deploy_key
      rm -rf /app/.git
      echo "cloned $COMMIT"
  resources: {{- toYaml .Values.initResources | nindent 4 }}
  volumeMounts:
    - { name: app, mountPath: /app }
    - { name: clone-tmp, mountPath: /tmp }
    - { name: deploy-key, mountPath: /deploy-key, readOnly: true }
    - { name: known-hosts, mountPath: /known-hosts, readOnly: true }
{{- end }}

{{/* The volumes the clone needs (app tree, its tmp, the deploy key, GitHub host keys). */}}
{{- define "quote.cloneVolumes" -}}
- { name: app, emptyDir: { sizeLimit: 64Mi } }
- { name: clone-tmp, emptyDir: { sizeLimit: 16Mi } }
- name: deploy-key
  secret:
    secretName: {{ .Values.deployKeySecret }}
    defaultMode: 288 # = 0440 octal (written in decimal: YAML 1.1 and 1.2 read a leading 0 differently)
    items: [{ key: DEPLOY_KEY, path: DEPLOY_KEY }]
- name: known-hosts
  configMap: { name: {{ include "quote.name" . }}-known-hosts }
{{- end }}

{{/* Labels for the store and the retrain Jobs: the LPSM labels with their own name, and NEVER the Service's
     selector labels (a pod carrying app.kubernetes.io/name=quote + instance would receive the Service's traffic). */}}
{{- define "quote.partLabels" -}}
{{- $root := index . 0 -}}{{- $part := index . 1 -}}
app.kubernetes.io/name: {{ printf "%s-%s" (include "quote.name" $root) $part }}
app.kubernetes.io/part-of: {{ include "quote.name" $root }}
{{- range $k := list "landscape" "platform" "service" }}
durian.cloud/{{ $k }}: {{ required (printf "serviceTree.%s is required" $k) (get $root.Values.serviceTree $k) | quote }}
{{- end }}
durian.cloud/module: {{ $part | quote }}
app.kubernetes.io/managed-by: {{ $root.Release.Service }}
{{- end }}
