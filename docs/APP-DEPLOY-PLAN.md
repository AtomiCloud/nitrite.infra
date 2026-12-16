# App deploy plan — SnatcherSeal on `raichu-emerald`

## 1. What runs where

All in namespace `nitrite`. Every pod carries
`durian.cloud/landscape=raichu`, `durian.cloud/platform=nitrite`,
`durian.cloud/service=<svc>`, `durian.cloud/module=<module>` (lithium: see G4).

| Argo CD Application (wave) | Source | Values | Workloads |
|---|---|---|---|
| `nitrite-data` (0) | this repo `gitops/nitrite/data` | — | CNPG `zinc-maindb`, `lithium-maindb` (+ daily backups to S3); Dragonfly `zinc-maincache`, `zinc-streamcache`, `tin-livecache`; ExternalSecrets `zinc`, `tin`, `helium`, `argon`, `lithium`, `nitrite-cache-passwords` |
| `nitrite-lithium` (1) | OCI `ghcr.io/atomicloud/aldehyde.lithium/aldehyde-lithium` v1.4.0 (Logto 1.46.0 fork) | `values/lithium.yaml` | `lithium` + migrate/setup Jobs + bundled Dragonfly; public `auth.snatcherseal.com` |
| `nitrite-zinc` (2) | `AtomiCloud/nitrite.zinc` `infra/root_chart` | `values/zinc.yaml` | `zinc-api` (1 replica), `zinc-migration` Job (Sync hook); public `api.snatcherseal.com` |
| `nitrite-helium` (3) | `AtomiCloud/nitrite.helium` `infra/root_chart` | `values/helium.yaml` | CronJob `helium-scheduler`; ConfigMap `helium-pollee-config` |
| `nitrite-tin` (3, **manual sync**) | `AtomiCloud/nitrite.tin` `infra/root_chart` | `values/tin.yaml` | `tin-cdc`, `tin-poller`, `tin-enricher`, `tin-loginer`, StatefulSet `tin-reserver` |
| `nitrite-argon` (3) | this repo `gitops/charts/argon` (stop-gap, G3) | `values/argon.yaml` | `nitrite-argon`; public `snatcherseal.com` (+ `www` 301) |

The repos' own `values.raichu.yaml` files are **not used**. They are the
BunnyBooker-era production overlay, with Infisical, nginx, HPA 3–30 and every
effect worker on. Our values sit directly on each chart's `values.yaml`.

Per-landscape layout: one values file per service per landscape. A second
landscape (e.g. a pikachu staging cluster) adds `gitops/clusters/<landscape>-<mark>/`
and `values/<landscape>/…`; the services' chart sources stay the same.

## 2. Config each service needs (non-secret, already in the values)

| Service | Key settings set here |
|---|---|
| zinc | DB `zinc-maindb-rw:5432/nitrite-zinc` user `zinc`; caches `zinc-maincache:6379` / `zinc-streamcache:6379` (no TLS); S3 ticket bucket via `s3.ap-southeast-1.amazonaws.com`; Logto issuer `https://auth.snatcherseal.com/oidc`, audience `https://api.snatcherseal.com`; CORS origins `https://snatcherseal.com`, `https://www.snatcherseal.com`; `Brand.Domain/SiteUrl` = snatcherseal.com; Airwallex demo; Notification off; OTLP off; Swagger off |
| tin | caches MAIN/STREAM/LIVE as above + `tin-livecache:6379`; zinc at `zinc-api:80`; Logto token endpoint `https://auth.snatcherseal.com/oidc/token` + resource `https://api.snatcherseal.com` + scope `tin`; pollee image `nitrite-helium:<helium tag>`, secret `helium`, config `helium-pollee-config`; reserver `warmPoolSize: 10`; OTLP off |
| helium | KV live `tin-livecache:6379`; Logto token endpoint/resource as tin; OTLP off; jobs get `envFrom: helium` |
| argon | `APP_BASE_URL=https://snatcherseal.com` (Logto callback `/callback`, Secure host-only cookie), `LOGTO_ENDPOINT=https://auth.snatcherseal.com`, `LOGTO_API_RESOURCE=https://api.snatcherseal.com`, `ZINC_API_URL=http://zinc-api.nitrite.svc.cluster.local`, `ERROR_PORTAL_URL`, `AIRWALLEX_ENV=demo`, `LANDSCAPE=raichu` |
| lithium | `app.endpoint=https://auth.snatcherseal.com` (issuer `…/oidc`), admin via port-forward only, `DB_URL` from CNPG |

Brand: `Brand.Domain`/`SiteUrl` are set to snatcherseal.com. Support/sender emails,
logo URL and legal entity are still `snatcherseal.example` placeholders (owner to supply; email is off).

Secrets: `docs/SECRETS.md`.

## 3. Effect fences (owner ruling 2026-12-15)

The code-level fences in tin, helium and zinc treat raichu as a "deployed" or
"live" landscape and let everything through (tin `system/fence/fence.go:54`,
helium `src/lib/effect_policy.ts`, zinc `LandscapePolicy.cs:10`). **The flags
below are the only fence.** They live in reviewed git, and tin never auto-syncs.

| Effect | Where | Value | Why |
|---|---|---|---|
| KTMB availability reads | tin `poller` → helium pollee Jobs | **ON** | ruling: real reads allowed |
| KTMB schedule reads | helium `scheduler` | **ON** | ruling |
| KTMB login (robot account) | tin `loginer`, `enricher` | **ON** | needed for holds; SnatcherSeal account only |
| KTMB seat holds | tin `reserver` | **ON** | ruling: holds allowed. Unbought holds expire on KTMB's side |
| **KTMB final buy** | tin `buyer.enabled` | **OFF** | **Owner flips this, nobody else** |
| KTMB refunds | tin `terminator` | OFF | refund side of a buy |
| Force-complete / Duplicate refund | tin `recoverer` (+ `recoverer.repairEnable: false`) | OFF | buy side |
| Payout approvals | tin `withdrawer` (+ `withdrawer.approveEnable: false`) | OFF | money path |
| Cost backfill, spawner | tin | OFF | not needed |
| Prober | tin `prober.dryRun: true` | dry-run | unchanged |
| Booking refunds/reverts in zinc | helium `refunder`, `reverter` | OFF at first sync | demo money only; turn on after the first smoke test |
| Airwallex | zinc `Payment.Airwallex.Enabled: true`, `Binding: sandbox`, `BaseAddress: https://api-demo.airwallex.com`, **`AllowLive: false`**; argon `AIRWALLEX_ENV=demo` | demo | ruling: demo only |
| Card payments | zinc `Payment.Card.Enabled/BookingsEnabled: false` | OFF | not launched |
| Email | zinc `Notification.Enabled: false`, `AllowAnyRecipient: false` | OFF | no SMTP yet |

With buyer OFF and reserver ON, the reserver keeps pushing holds onto the
`Reserver` queue and nobody consumes them. The holds lapse at KTMB and the
queue grows slowly. This is expected and harmless while the buy is off.

## 4. Gaps found (must be fixed in the service repos)

| # | Gap | Effect | Fix / owner |
|---|---|---|---|
| **G1** | tin, helium (and argon `infra/chart`) list `oci://ghcr.io/atomicloud/nitrite.{zinc,helium,tin}/root-chart` as dependencies. Those charts were **never published**, and their `Chart.lock` is out of sync | `helm dependency build` fails, so **Argo CD cannot render tin or helium**. Verified locally: removing those dev-only deps renders cleanly | tin/helium workers: move the dev-only sub-chart deps out of the deploy chart (or publish the charts) and refresh `Chart.lock`. **Blocker** |
| **G2** | No images on GHCR (`nitrite.zinc/api`, `nitrite.zinc/migrate`, `nitrite.tin/nitrite-tin`, `nitrite.helium/nitrite-helium`, `nitrite.argon/nitrite-argon`: all `NAME_UNKNOWN`) | Nothing can start | Decision D8. **Blocker** |
| G3 | argon has no deploy chart | — | Stop-gap `gitops/charts/argon` here; move it into `nitrite.argon` later |
| G4 | lithium chart emits only `atomi.cloud/*` labels and hard-codes platform `aldehyde` | Logto pods lack `durian.cloud/*` labels | aldehyde.lithium: add the `durian.cloud/*` helper the other charts use |
| G5 | Code fences exempt raichu | One wrong flag = real buy | Add a second buy fence in tin (e.g. `buyer.payEnabled`, default false, checked before KTMB `Pay`) **before** the owner flips the buyer |
| G6 | zinc BlockStorage needs a static S3 key | IAM user key lives in SSM | zinc: support the default AWS credential chain, then drop the IAM user |
| G7 | tin `consumer_chart` puts `selectorLabels` twice in the pod template (duplicate `app.kubernetes.io/name`/`instance` keys), and the poller ServiceAccount/Role/RoleBinding carry `argocd.argoproj.io/sync-wave` twice | Lenient parsers (Helm, Argo) accept it; `kubeconform -strict` rejects it | tin: drop the second `include` in deployment/statefulset templates |
| G8 | tin `settings.yaml` commits a real KTMB email for the enricher (public repo) | If `ATOMI_ENRICHER__EMAIL` were ever missing, the enricher would try that account | The `tin` Secret always sets it here. tin worker: remove the committed email |
| G9 | zinc `infra/api_chart/app/` settings copy lags `App/Config` (missing `Payment.Card.BookingsEnabled` etc.) | The chart ships stale defaults | Run `scripts/local/config-sync.sh` before tagging (our values set the money flags explicitly anyway) |
| G10 | helium pollee Jobs (started by tin) read unprefixed `NITRITE_AUTH__*`; helium's chart only writes `HELIUM_`-prefixed keys | Pollee Jobs would get no M2M creds | Worked around: Secret `helium` carries both spellings. Fix properly in tin/helium |
| G11 | zinc `Encryption:Secret` is required but in no settings file | zinc refuses to start | Generated into SSM here |
| **G12** | zinc chart ConfigMap merges `appSettings` with sprig `merge` (appSettings is the destination): strings/lists/`true` win, but a `false` loses to a `true` in the chart's `app/settings.raichu.yaml` (e.g. `Cache.MAIN.SSL`, OTLP exporters, Swagger) | zinc would try TLS to Dragonfly and export to a missing collector | Worked around: the `zinc` ExternalSecret pins those as env vars (`ATOMI_Cache__MAIN__SSL=false`, …) plus the money/email fences. zinc worker: use `mergeOverwrite` like tin, or an `env` list in the chart |

## 5. Validation done (local, no cloud calls), 2026-12-16

- `terraform fmt`, `terraform init -backend=false` and `terraform validate` pass for both stacks
  (providers aws 6.75.0, random 3.9.1, cloudflare 5.30.0).
- `tflint` 0.66.0 (aws ruleset 0.50.0, recommended preset) is clean for both stacks.
- `helm template` with our values renders:
  - zinc: CORS, Brand, issuer and audience all show the snatcherseal.com values.
  - lithium v1.4.0.
  - argon: 2 Ingresses, `snatcherseal.com` and the `www` 301 redirect. `helm lint` is OK.
  - tin and helium: only with the G1 deps stripped. tin has no buyer, terminator, recoverer or withdrawer; helium has the scheduler only.
- Ingress hosts: `snatcherseal.com`, `www.snatcherseal.com` (redirect), `auth.snatcherseal.com`, `api.snatcherseal.com`.
- `kubeconform -strict` with the CRD catalog passes on all gitops manifests: 40/40.
- Rendered charts: non-strict 37/37 valid. Strict fails only on tin (8 resources, G7).
- Scan: no secret values and no 12-digit account ids anywhere in git.
