# aldehyde-lithium

![Version: 0.1.3](https://img.shields.io/badge/Version-0.1.3-informational?style=flat-square) ![Type: application](https://img.shields.io/badge/Type-application-informational?style=flat-square) ![AppVersion: 1.46.0](https://img.shields.io/badge/AppVersion-1.46.0-informational?style=flat-square)

Helm Chart to deploy Logto as Auth System

## Requirements

| Repository | Name | Version |
|------------|------|---------|
| oci://ghcr.io/atomicloud/sulfoxide.bromine | bromine(sulfoxide-bromine) | 1.8.0 |
| oci://ghcr.io/dragonflydb/dragonfly/helm | maincache(dragonfly) | v1.34.1 |
| oci://registry-1.docker.io/bitnamicharts | maindb(postgresql) | 15.5.16 |

## Values

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| adminIngress.className | string | `"traefik"` |  |
| adminIngress.enabled | bool | `false` |  |
| adminIngress.hosts[0].host | string | `nil` |  |
| adminIngress.hosts[0].paths[0].path | string | `"/"` |  |
| adminIngress.hosts[0].paths[0].pathType | string | `"ImplementationSpecific"` |  |
| adminIngress.tls | list | `[]` |  |
| affinity | object | `{}` |  |
| app.adminEndpoint | string | `""` |  |
| app.databasePoolSize | string | `nil` | Size of each Postgres pool of one pod (env DATABASE_POOL_SIZE). Empty = Logto's default (20 per pool). |
| app.endpoint | string | `""` |  |
| app.experienceApps | object | `{}` |  |
| app.experienceBrand | string | `""` |  |
| app.experienceLoaders | object | `{}` |  |
| app.testAccount.domain | string | `""` |  |
| app.testAccount.email | string | `""` |  |
| app.trustProxyHeader | int | `1` |  |
| autoscaling.enabled | bool | `false` |  |
| autoscaling.maxReplicas | int | `100` |  |
| autoscaling.minReplicas | int | `1` |  |
| autoscaling.targetCPUUtilizationPercentage | int | `80` |  |
| bootstrap.appName | string | `"Bootstrap M2M"` |  |
| bootstrap.backoffLimit | int | `30` |  |
| bootstrap.enable | bool | `false` |  |
| bootstrap.image | string | `"postgres:16-alpine"` |  |
| bootstrap.managementRole | string | `"Logto Management API access"` |  |
| bootstrap.masterKeySecret | string | `""` |  |
| bootstrap.syncWave | string | `"5"` |  |
| bootstrap.tenantId | string | `"default"` |  |
| bromine.annotations."argocd.argoproj.io/sync-wave" | string | `"1"` |  |
| bromine.rootSecret | object | `{"name":"lithium","ref":{"clientId":"ALDEHYDE_LITHIUM_CLIENT_ID","clientSecret":"ALDEHYDE_LITHIUM_CLIENT_SECRET"}}` | Secret of Secrets reference |
| bromine.rootSecret.ref | object | `{"clientId":"ALDEHYDE_LITHIUM_CLIENT_ID","clientSecret":"ALDEHYDE_LITHIUM_CLIENT_SECRET"}` | Infisical Token Reference |
| bromine.rootSecret.ref.clientId | string | `"ALDEHYDE_LITHIUM_CLIENT_ID"` | Client ID |
| bromine.rootSecret.ref.clientSecret | string | `"ALDEHYDE_LITHIUM_CLIENT_SECRET"` | Client Secret |
| bromine.serviceTree.<<.layer | string | `"2"` |  |
| bromine.serviceTree.<<.platform | string | `"aldehyde"` |  |
| bromine.serviceTree.<<.service | string | `"lithium"` |  |
| bromine.storeName | string | `"lithium"` | Store name to create |
| bromine.target | string | `"lithium"` |  |
| fullnameOverride | string | `""` |  |
| image.alterationTarget | string | `""` | Bare Logto version (X.Y.Z) for database alterations; empty uses image.tag. Set explicitly when image.tag is a commit-specific fork build (e.g. sha-<commit>). |
| image.pullPolicy | string | `"IfNotPresent"` |  |
| image.repository | string | `"ghcr.io/atomicloud/aldehyde.logto"` |  |
| image.tag | string | `"1.46.0"` |  |
| imagePullSecrets | list | `[]` |  |
| ingress.className | string | `"traefik"` |  |
| ingress.enabled | bool | `true` |  |
| ingress.hosts[0].host | string | `nil` |  |
| ingress.hosts[0].paths[0].path | string | `"/"` |  |
| ingress.hosts[0].paths[0].pathType | string | `"ImplementationSpecific"` |  |
| ingress.tls | list | `[]` |  |
| livenessProbe.httpGet.path | string | `"/api/status"` |  |
| livenessProbe.httpGet.port | string | `"http"` |  |
| maincache.podSecurityContext.fsGroup | int | `1000` |  |
| maincache.podSecurityContext.runAsGroup | int | `1000` |  |
| maincache.podSecurityContext.runAsNonRoot | bool | `true` |  |
| maincache.podSecurityContext.runAsUser | int | `1000` |  |
| maincache.resources.limits.cpu | string | `"250m"` |  |
| maincache.resources.limits.memory | string | `"512Mi"` |  |
| maincache.resources.requests.cpu | string | `"100m"` |  |
| maincache.resources.requests.memory | string | `"256Mi"` |  |
| maincache.securityContext.allowPrivilegeEscalation | bool | `false` |  |
| maincache.securityContext.capabilities.drop[0] | string | `"ALL"` |  |
| maincache.securityContext.readOnlyRootFilesystem | bool | `true` |  |
| maincache.securityContext.runAsGroup | int | `3000` |  |
| maincache.securityContext.runAsNonRoot | bool | `true` |  |
| maincache.securityContext.runAsUser | int | `1000` |  |
| maincache.storage.enabled | bool | `false` |  |
| maindb.auth.database | string | `"logto"` |  |
| maindb.auth.password | string | `"supersecret"` |  |
| maindb.auth.username | string | `"logto"` |  |
| maindb.enable | bool | `false` | Deploy the bundled Postgres. Off by default; Helm treats a missing condition as on. |
| maindb.image.repository | string | `"bitnamilegacy/postgresql"` |  |
| maindb.primary.persistence.enabled | bool | `false` |  |
| maindb.resources.limits.cpu | string | `"1"` |  |
| maindb.resources.limits.memory | string | `"512Mi"` |  |
| maindb.resources.requests.cpu | string | `"100m"` |  |
| maindb.resources.requests.memory | string | `"128Mi"` |  |
| migrations.backoffLimit | int | `3` |  |
| migrations.enabled | bool | `true` |  |
| minReadySeconds | int | `0` | Seconds a new pod must be ready before it counts as available (0 = off). |
| nameOverride | string | `""` |  |
| nodeSelector | object | `{}` |  |
| oidc.rotate.backoffLimit | int | `0` |  |
| oidc.rotate.cookieKeys | bool | `false` |  |
| oidc.rotate.enabled | bool | `false` |  |
| oidc.rotate.schedule | string | `"0 0 * * *"` |  |
| oidc.rotate.type | string | `"ec"` |  |
| podDisruptionBudget.enabled | bool | `false` |  |
| podDisruptionBudget.maxUnavailable | int | `1` |  |
| podSecurityContext | object | `{"fsGroup":1000,"runAsGroup":1000,"runAsNonRoot":true,"runAsUser":1000}` | YAML Anchor for PodSecurityContext |
| preSetup | object | `{"backoffLimit":3,"enabled":true}` | - Pre-setup and migration Jobs (run before Deployment) |
| preStopSleepSeconds | int | `0` | Seconds a stopping pod stays in service doing nothing, before SIGTERM (native preStop sleep, Kubernetes 1.30+). 0 = off. |
| readinessProbe.httpGet.path | string | `"/api/status"` |  |
| readinessProbe.httpGet.port | string | `"http"` |  |
| replicaCount | int | `1` |  |
| resources.limits.cpu | int | `1` |  |
| resources.limits.memory | string | `"1Gi"` |  |
| resources.requests.cpu | string | `"100m"` |  |
| resources.requests.memory | string | `"64Mi"` |  |
| rollingUpdate | object | `{}` | {maxSurge: 2, maxUnavailable: 0}, rendered as the Deployment's RollingUpdate strategy. |
| secrets.create | bool | `false` |  |
| secrets.data.DB_URL | string | `""` |  |
| secrets.nameOverride | string | `"lithium"` |  |
| securityContext | object | `{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]},"readOnlyRootFilesystem":true,"runAsGroup":3000,"runAsNonRoot":true,"runAsUser":1000}` | YAML Anchor for SecurityContext |
| service.containerPorts.admin | int | `3002` |  |
| service.containerPorts.http | int | `3001` |  |
| service.ports.admin | int | `3002` |  |
| service.ports.http | int | `80` |  |
| service.type | string | `"ClusterIP"` |  |
| serviceAccount.automount | bool | `true` |  |
| serviceAccount.create | bool | `true` |  |
| serviceTree.layer | string | `"2"` |  |
| serviceTree.platform | string | `"aldehyde"` |  |
| serviceTree.service | string | `"lithium"` |  |
| syncWaves | object | `{"configmap":"3","deployment":"6","ingress":"6","migrationJob":"5","service":"6","setupJob":"4"}` | - Argo CD Sync Waves to orchestrate ordering |
| tags."atomi.cloud/layer" | string | `"2"` |  |
| tags."atomi.cloud/platform" | string | `"aldehyde"` |  |
| tags."atomi.cloud/service" | string | `"lithium"` |  |
| terminationGracePeriodSeconds | string | `nil` | Must be longer than preStopSleepSeconds plus the time to finish requests. Empty = the cluster default (30). |
| tolerations | list | `[]` |  |
| topologySpreadConstraints | list | `[]` | Spread rules, as Kubernetes topologySpreadConstraints. A rule with no labelSelector counts this Deployment's own pods. e.g. [{maxSkew: 1, topologyKey: kubernetes.io/hostname, whenUnsatisfiable: DoNotSchedule, matchLabelKeys: [pod-template-hash]}] |

----------------------------------------------
Autogenerated from chart metadata using [helm-docs v1.14.2](https://github.com/norwoodj/helm-docs/releases/v1.14.2)
