# root-chart

![Version: 0.1.0](https://img.shields.io/badge/Version-0.1.0-informational?style=flat-square) ![Type: application](https://img.shields.io/badge/Type-application-informational?style=flat-square) ![AppVersion: 1.16.0](https://img.shields.io/badge/AppVersion-1.16.0-informational?style=flat-square)

Root Chart to a single Service

## Requirements

| Repository | Name | Version |
|------------|------|---------|
| file://../cron_chart | scheduler(bun-cron-chart) | 0.1.0 |
| file://../cron_chart | refunder(bun-cron-chart) | 0.1.0 |
| file://../cron_chart | reverter(bun-cron-chart) | 0.1.0 |

## Values

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| appSettings | object | `{}` |  |
| logtoAuth | object | `{"enabled":true,"keys":{"CLIENT_ID":"HELIUM_NITRITE_AUTH__CLIENT_ID","CLIENT_SECRET":"HELIUM_NITRITE_AUTH__CLIENT_SECRET","RESOURCE":"HELIUM_NITRITE_AUTH__RESOURCE","SCOPES":"HELIUM_NITRITE_AUTH__SCOPES","TIMEOUT_SECONDS":"HELIUM_NITRITE_AUTH__TIMEOUT_SECONDS","TOKEN_ENDPOINT":"HELIUM_NITRITE_AUTH__TOKEN_ENDPOINT"},"secretName":"helium"}` | Logto M2M wiring shared by every job. Reads the service-folder Secret, whose keys are folder-prefixed (HELIUM_<KEY>); the pod env keeps the NITRITE_AUTH__* names the app reads. |
| refunder.command[0] | string | `"bun"` |  |
| refunder.command[1] | string | `"run"` |  |
| refunder.command[2] | string | `"index.js"` |  |
| refunder.command[3] | string | `"refunder"` |  |
| refunder.enabled | bool | `false` | Mutating job (posts refunds to zinc). Fail closed: off unless a landscape overlay opts in. |
| refunder.envFromSecret | string | `""` |  |
| refunder.logtoAuth.enabled | bool | `true` |  |
| refunder.logtoAuth.keys.CLIENT_ID | string | `"HELIUM_NITRITE_AUTH__CLIENT_ID"` |  |
| refunder.logtoAuth.keys.CLIENT_SECRET | string | `"HELIUM_NITRITE_AUTH__CLIENT_SECRET"` |  |
| refunder.logtoAuth.keys.RESOURCE | string | `"HELIUM_NITRITE_AUTH__RESOURCE"` |  |
| refunder.logtoAuth.keys.SCOPES | string | `"HELIUM_NITRITE_AUTH__SCOPES"` |  |
| refunder.logtoAuth.keys.TIMEOUT_SECONDS | string | `"HELIUM_NITRITE_AUTH__TIMEOUT_SECONDS"` |  |
| refunder.logtoAuth.keys.TOKEN_ENDPOINT | string | `"HELIUM_NITRITE_AUTH__TOKEN_ENDPOINT"` |  |
| refunder.logtoAuth.secretName | string | `"helium"` |  |
| refunder.restartPolicy | string | `"Never"` |  |
| refunder.schedule | string | `"30 5-23 * * *"` |  |
| refunder.serviceTree.<<.landscape | string | `"lapras"` |  |
| refunder.serviceTree.<<.layer | string | `"2"` |  |
| refunder.serviceTree.<<.module | string | `"pollee"` |  |
| refunder.serviceTree.<<.platform | string | `"nitrite"` |  |
| refunder.serviceTree.<<.service | string | `"helium"` |  |
| refunder.serviceTree.module | string | `"refunder"` |  |
| refunder.timeZone | string | `"Asia/Singapore"` |  |
| reverter.command[0] | string | `"bun"` |  |
| reverter.command[1] | string | `"run"` |  |
| reverter.command[2] | string | `"index.js"` |  |
| reverter.command[3] | string | `"reverter"` |  |
| reverter.enabled | bool | `false` | Mutating job (reverts bookings in zinc). Fail closed: off unless a landscape overlay opts in. |
| reverter.envFromSecret | string | `""` |  |
| reverter.logtoAuth.enabled | bool | `true` |  |
| reverter.logtoAuth.keys.CLIENT_ID | string | `"HELIUM_NITRITE_AUTH__CLIENT_ID"` |  |
| reverter.logtoAuth.keys.CLIENT_SECRET | string | `"HELIUM_NITRITE_AUTH__CLIENT_SECRET"` |  |
| reverter.logtoAuth.keys.RESOURCE | string | `"HELIUM_NITRITE_AUTH__RESOURCE"` |  |
| reverter.logtoAuth.keys.SCOPES | string | `"HELIUM_NITRITE_AUTH__SCOPES"` |  |
| reverter.logtoAuth.keys.TIMEOUT_SECONDS | string | `"HELIUM_NITRITE_AUTH__TIMEOUT_SECONDS"` |  |
| reverter.logtoAuth.keys.TOKEN_ENDPOINT | string | `"HELIUM_NITRITE_AUTH__TOKEN_ENDPOINT"` |  |
| reverter.logtoAuth.secretName | string | `"helium"` |  |
| reverter.restartPolicy | string | `"Never"` |  |
| reverter.schedule | string | `"*/5 * * * *"` |  |
| reverter.serviceTree.<<.landscape | string | `"lapras"` |  |
| reverter.serviceTree.<<.layer | string | `"2"` |  |
| reverter.serviceTree.<<.module | string | `"pollee"` |  |
| reverter.serviceTree.<<.platform | string | `"nitrite"` |  |
| reverter.serviceTree.<<.service | string | `"helium"` |  |
| reverter.serviceTree.module | string | `"reverter"` |  |
| reverter.timeZone | string | `"Asia/Singapore"` |  |
| scheduler.activeDeadlineSeconds | int | `900` |  |
| scheduler.command[0] | string | `"bun"` |  |
| scheduler.command[1] | string | `"run"` |  |
| scheduler.command[2] | string | `"index.js"` |  |
| scheduler.command[3] | string | `"schedule"` |  |
| scheduler.concurrencyPolicy | string | `"Forbid"` |  |
| scheduler.enabled | bool | `true` | Explicit flag read by Chart.yaml `condition: scheduler.enabled`. Read-only against zinc and KTMB schedule pages. |
| scheduler.envFromSecret | string | `""` |  |
| scheduler.logtoAuth.enabled | bool | `true` |  |
| scheduler.logtoAuth.keys.CLIENT_ID | string | `"HELIUM_NITRITE_AUTH__CLIENT_ID"` |  |
| scheduler.logtoAuth.keys.CLIENT_SECRET | string | `"HELIUM_NITRITE_AUTH__CLIENT_SECRET"` |  |
| scheduler.logtoAuth.keys.RESOURCE | string | `"HELIUM_NITRITE_AUTH__RESOURCE"` |  |
| scheduler.logtoAuth.keys.SCOPES | string | `"HELIUM_NITRITE_AUTH__SCOPES"` |  |
| scheduler.logtoAuth.keys.TIMEOUT_SECONDS | string | `"HELIUM_NITRITE_AUTH__TIMEOUT_SECONDS"` |  |
| scheduler.logtoAuth.keys.TOKEN_ENDPOINT | string | `"HELIUM_NITRITE_AUTH__TOKEN_ENDPOINT"` |  |
| scheduler.logtoAuth.secretName | string | `"helium"` |  |
| scheduler.restartPolicy | string | `"Never"` |  |
| scheduler.schedule | string | `"*/10 * * * *"` |  |
| scheduler.serviceTree.<<.landscape | string | `"lapras"` |  |
| scheduler.serviceTree.<<.layer | string | `"2"` |  |
| scheduler.serviceTree.<<.module | string | `"pollee"` |  |
| scheduler.serviceTree.<<.platform | string | `"nitrite"` |  |
| scheduler.serviceTree.<<.service | string | `"helium"` |  |
| scheduler.serviceTree.module | string | `"scheduler"` |  |
| secrets | object | `{"enabled":true,"modules":["scheduler","refunder","reverter"],"service":"helium","store":{"kind":"SecretStore","name":"nitrite"}}` | Folder-scoped secrets (diene-corpus concepts/secrets-chain.md). The platform SecretStore is rendered by Carbon in the platform namespace; this chart does not provision any store. |
| secrets.enabled | bool | `true` | Render ExternalSecrets. false = local fixture injection (Secrets created out of band) |
| secrets.modules | list | `["scheduler","refunder","reverter"]` | Job modules that get their own folder-scoped Secret (when not disabled) |
| secrets.service | string | `"helium"` | Infisical folder of this service; each job adds /<service>/<module> |
| secrets.store | object | `{"kind":"SecretStore","name":"nitrite"}` | Platform SecretStore (assumed to exist; the name is Carbon's and is a setting here) |
| serviceTree.landscape | string | `"lapras"` |  |
| serviceTree.layer | string | `"2"` |  |
| serviceTree.module | string | `"pollee"` |  |
| serviceTree.platform | string | `"nitrite"` |  |
| serviceTree.service | string | `"helium"` |  |

----------------------------------------------
Autogenerated from chart metadata using [helm-docs v1.14.2](https://github.com/norwoodj/helm-docs/releases/v1.14.2)
