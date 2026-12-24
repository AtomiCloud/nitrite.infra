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
| `nitrite-helium` (3) | OCI `ghcr.io/atomicloud/nitrite.helium/root-chart` 1.22.0 (image `v1.22.0`) | `values/helium.yaml` | CronJob `helium-scheduler`; ConfigMap `helium-pollee-config` |
| `nitrite-tin` (3, **manual sync**) | OCI `ghcr.io/atomicloud/nitrite.tin/root-chart` 1.60.0 (image `1.60.0`, no "v"; pre-G13) | `values/tin.yaml` | `tin-cdc`, `tin-poller`, `tin-enricher`, `tin-loginer`, StatefulSet `tin-reserver` |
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
| **KTMB final buy** | tin `buyer.enabled` (no pod) **and** `appSettings.buyer.payEnabled` + env `ATOMI_BUYER__PAYENABLED` (Pay refused in code) | **OFF** (both) | **Owner flips this, nobody else** |
| KTMB refunds | tin `terminator` | OFF | refund side of a buy. **Launch condition: a tin release that contains the `reserved` status word (tin#53) must be deployed BEFORE terminator or buyer are switched on, else every cancel of a bought ticket is refused as unknown.** |
| Force-complete / Duplicate refund | tin `recoverer` (+ `recoverer.repairEnable: false`) | OFF | buy side |
| Payout approvals | tin `withdrawer` (+ `withdrawer.approveEnable: false`) | OFF | money path |
| Cost backfill, spawner | tin | OFF | not needed |
| Prober | tin `prober.dryRun: true` | dry-run | unchanged |
| Booking refunds in zinc | helium `refunder` | OFF at first sync | demo money only; turn on after the first smoke test |
| Booking reverts in zinc | helium `reverter` | STAYS OFF | it can buy the same seat twice; see RUNBOOK.md, step 7 |
| Airwallex | zinc `Payment.Airwallex.Enabled: true`, `Binding: sandbox`, `BaseAddress: https://api-demo.airwallex.com`, **`AllowLive: false`**; argon `AIRWALLEX_ENV=demo` | demo | ruling: demo only |
| Card payments | zinc `Payment.Card.Enabled/BookingsEnabled: false` | OFF | not launched |
| Wallet (card-only fork) | zinc `Payment.Wallet.{TopUp,Withdrawal,Purchase}Enabled: false` in values **and** pinned as env in the `zinc` ExternalSecret (zinc defaults them to true) | OFF | owner 2026-12-16: "we dont need wallet anymore". Flags only, no code deleted; admin wallet tools stay. Check: `GET /api/v1/Payment/features` shows every wallet flag false |
| Email | zinc `Notification.Enabled: false`, `AllowAnyRecipient: false` | OFF | no SMTP yet |

With buyer OFF and reserver ON, the reserver keeps pushing holds onto the
`Reserver` queue and nobody consumes them. The holds lapse at KTMB and the
queue grows slowly. This is expected and harmless while the buy is off.

## 4. Gaps found in the service repos

| # | Gap | Status (2026-12-16) | What this repo does |
|---|---|---|---|
| G1 | tin/helium deploy charts depended on unpublished `oci://ghcr.io/atomicloud/nitrite.*/root-chart` | **FIXED**: tin PR 21 (dev deps moved to `infra/dev_chart`), helium PR 16 | Charts render straight from `main`; strip workaround removed |
| **G2** | No images on GHCR | **OPEN, blocker**: CI migration PRs in progress (D8) | Tags pinned with `scripts/set-image-tags` once published |
| G3 | argon has no deploy chart | open | Stop-gap `gitops/charts/argon` here; move into `nitrite.argon` later |
| G4 | lithium chart emits only `atomi.cloud/*` labels, platform `aldehyde` | open | No workaround; Logto pods lack `durian.cloud/*` labels |
| G5 | Code fences exempt raichu; one flag = real buy | **FIXED**: tin PR 21 `buyer.payEnabled` (default false, KTMB Pay refused in code) | `appSettings.buyer.payEnabled: false` + env `ATOMI_BUYER__PAYENABLED=false` |
| G6 | zinc BlockStorage needed a static S3 key | **FIXED**: zinc PR 21 (both keys empty = default AWS chain) | IAM user + SSM keys removed; Pod Identity role `zinc_api` on SA `zinc-api`; env keys set to `""` |
| G7 | tin chart duplicate label/annotation keys | **FIXED**: tin PR 21 | `kubeconform -strict` now passes on all 5 charts |
| G8 | tin committed a real KTMB email | **FIXED**: tin PR 21 | Secret `tin` sets `ATOMI_ENRICHER__EMAIL` anyway |
| G9 | zinc chart settings copy lagged `App/Config` | **FIXED**: zinc PR 21 (+ drift check) | — |
| G10 | pollee Jobs vs helium Secret key spelling | **FIXED**: helium PR 16 (canonical `HELIUM_NITRITE_AUTH__*`), tin PR 21 (`pollee.authKeyPrefix: HELIUM_`) | Dual-spelling workaround removed; Secret `helium` has only `HELIUM_` keys |
| G11 | zinc `Encryption:Secret` required, in no settings file | **FIXED**: zinc PR 21 (clear startup error; must be **16/24/32 chars**) | Terraform generates 32 chars (was 48, would have failed startup) |
| **G12** | zinc chart ConfigMap merge: an `appSettings` `false` loses to a chart-file `true` (`Cache.MAIN.SSL`, OTLP, Swagger) | **OPEN**: routed to the zinc fixer | Env pins in the `zinc` ExternalSecret template; keep until the fix merges |
| **G13** | No Logto apps yet (the window between the first lithium sync and its `lithium-provisioner` PostSync Job, or that Job failing): the ExternalSecrets turn the `__UNSET__` placeholder in `nitrite-logto-apps` into EMPTY Logto creds (infra side, done) | argon (pinned v1.0.1+) **serves the public site with sign-in hidden** (`src/lib/auth/sign-in-disabled`); older argon images failed the env schema at startup. tin's token client refuses to start, and each helium job fails, all with a clear error | App changes below ("G13 app changes"), routed by the lead |

### G13 app changes (infra side is done; these are for the service repos)

- **argon**: DONE in v1.0.1 (infra PR 19 pins it): with `LOGTO_APP_ID` or `LOGTO_APP_SECRET` empty it starts with sign-in DISABLED (public pages served) instead of failing the env schema.
- **tin**: when `NITRITE_AUTH__CLIENT_ID/SECRET` is empty, start with M2M auth disabled: log it once, skip or hold the zinc calls, and never call Logto. Today it refuses to start, which is acceptable because tin is synced only after RUNBOOK 6.
- **helium**: when `HELIUM_NITRITE_AUTH__CLIENT_ID/SECRET` is empty, exit 0 with one clear "auth not configured, skipping" log instead of failing the job.
- **zinc**: none (it already gates Airwallex; an empty user audience logs a warning).

## 5. Validation done (local, no cloud calls), 2026-12-16

Service charts from latest `main`: zinc a73f8a5, tin e8fe101, helium aaf40b3
(argon 945d133 is not deployed from its repo). Logto is aldehyde-lithium v1.4.0.

- `terraform fmt -check`, `init -backend=false` and `validate` pass for both stacks.
- `tflint` 0.66.0 (aws ruleset 0.50.0) is clean for both stacks.
- `helm dependency build` + `helm template` pass for all 5 charts with **no workarounds**.
- Render checks:
  - tin runs cdc, poller, enricher, loginer and reserver only. `buyer.payEnabled: false`, `pollee.authKeyPrefix: HELIUM_`.
  - helium runs the scheduler only, reading `HELIUM_NITRITE_AUTH__*`.
  - zinc runs with SA `zinc-api`.
  - argon has 2 Ingresses (apex + `www` 301). `helm lint` is OK.
- `kubeconform -strict` passes:
  - rendered charts: **38/38**;
  - gitops manifests with the CRD catalog: **40/40**.
- Scan: no secret values and no 12-digit account ids in git.
