# Secrets — names only, never values

Flow: `fy secret` (owner) → `scripts/sync-secrets` → **SSM Parameter Store**
`/nitrite/raichu/<service>/<KEY>` → External Secrets → k8s Secret `<service>`
in namespace `nitrite` → `envFrom` in the pods.

ExternalSecrets: `gitops/nitrite/data/secrets.yaml`.
Mapping: `scripts/secrets.map`.

## 1. Owner, before anything (Terraform + kubectl)

The infra repo is public; Argo CD needs no credentials for it (D7).

| fy secret NAME | Used for |
|---|---|
| `SNATCHERSEAL_AWS_ACCESS_KEY_ID` | IAM user in the owner's credits account (via `scripts/ss`) |
| `SNATCHERSEAL_AWS_SECRET_ACCESS_KEY` | same |
| `SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` | Cloudflare API token, **Zone → DNS → Edit on snatcherseal.com only**; Terraform manages the brand records + ACM validation (D5). Mapped to `CLOUDFLARE_API_TOKEN` by `scripts/aws-env` |

## 2. Owner, before the first app sync (`scripts/sync-secrets pre`)

| fy secret NAME | → SSM path (`/nitrite/raichu/…`) | Env var in the pod |
|---|---|---|
| `SNATCHERSEAL_KTMB_EMAIL` | `tin/KTMB_EMAIL` | tin `ATOMI_ENRICHER__EMAIL` + `ATOMI_POOL__LOGINS[0].email` |
| `SNATCHERSEAL_KTMB_PASSWORD` | `tin/KTMB_PASSWORD` | tin `ATOMI_ENRICHER__PASSWORD` + `ATOMI_POOL__LOGINS[0].password` |
| `SNATCHERSEAL_KTMB_REQUEST_SIGNATURE` | `tin/ATOMI_KTMB__REQUESTSIGNATURE` | tin. KTMB web-app constant; helium already ships one in its public config, so the lead can supply it |
| `SNATCHERSEAL_KTMB_CONTACT_NUMBER` | `tin/ATOMI_BUYER__CONTACTNUMBER` | tin buyer: the contact phone KTMB puts on each booking. tin requires it only when the buyer runs, but it must exist before the first sync (ESO fails the whole `tin` Secret on a missing key). Never committed (tin PR 22) |
| `SNATCHERSEAL_AIRWALLEX_DEMO_CLIENT_ID` | `zinc/ATOMI_Payment__Airwallex__ClientId` | zinc (demo account only) |
| `SNATCHERSEAL_AIRWALLEX_DEMO_API_KEY` | `zinc/ATOMI_Payment__Airwallex__ApiKey` | zinc |
| `SNATCHERSEAL_AIRWALLEX_DEMO_WEBHOOK_KEY` | `zinc/ATOMI_Payment__Airwallex__WebhookKey` | zinc (≥ 16 chars) |

The KTMB account is the **new SnatcherSeal robot account**, never BunnyBooker's.

## 3. After Logto is up (`scripts/sync-secrets logto`) — RUNBOOK step 8

Created in the Logto admin console by whoever sets Logto up, then stored with `fy secret set`.

| fy secret NAME | → SSM path | Env var |
|---|---|---|
| `SNATCHERSEAL_LOGTO_SITE_APP_ID` | `argon/LOGTO_APP_ID` **and** `zinc/ATOMI_Auth__Settings__UserAudience` | argon `LOGTO_APP_ID`; zinc user-token audience |
| `SNATCHERSEAL_LOGTO_SITE_APP_SECRET` | `argon/LOGTO_APP_SECRET` | argon |
| `SNATCHERSEAL_LOGTO_TIN_CLIENT_ID` | `tin/NITRITE_AUTH__CLIENT_ID` | tin |
| `SNATCHERSEAL_LOGTO_TIN_CLIENT_SECRET` | `tin/NITRITE_AUTH__CLIENT_SECRET` | tin |
| `SNATCHERSEAL_LOGTO_HELIUM_CLIENT_ID` | `helium/NITRITE_AUTH__CLIENT_ID` | helium CronJobs (`HELIUM_NITRITE_AUTH__*`) and pollee Jobs (`NITRITE_AUTH__*`) |
| `SNATCHERSEAL_LOGTO_HELIUM_CLIENT_SECRET` | `helium/NITRITE_AUTH__CLIENT_SECRET` | same |

## 4. Generated — nobody types or sees these

| Where | Name | Made by |
|---|---|---|
| SSM `zinc/ATOMI_Encryption__Secret` | zinc data-at-rest key (required at startup). **Losing it loses data**: `prevent_destroy` | Terraform `random_password` (`ssm.tf`) |
| SSM `zinc/ATOMI_Payment__Card__EmailTokenKey` | card email-link HMAC | Terraform |
| SSM `tin/ATOMI_ENCRYPTOR__KEY` | encrypts FindStore/ReserveDto in KV | Terraform |
| SSM `argon/LOGTO_COOKIE_SECRET` | site session cookie | Terraform |
| ExternalSecret `zinc` template (no SSM) | non-secret env pins: `ATOMI_Cache__MAIN__SSL=false`, OTLP off, Swagger off, money/email fences `false`, empty `ATOMI_BlockStorage__MAIN__{AccessKey,SecretKey}` (= Pod Identity) (gap G12) | git (`gitops/nitrite/data/secrets.yaml`) |
| k8s `zinc-maindb-app`, `lithium-maindb-app` | Postgres users `zinc`, `logto` (+ `uri`) | CNPG |
| k8s `nitrite-cache-passwords` (`MAINCACHE`, `STREAMCACHE`, `LIVECACHE`) | Dragonfly passwords | ESO Password generator, created once |
| k8s `lithium-redis` | Logto's own cache URL | lithium chart |
| k8s `argocd-initial-admin-secret` | Argo CD admin | Argo CD |

Terraform-generated values sit in the Terraform state (an encrypted, private,
versioned S3 bucket). That is the accepted trade-off for not handling them by hand.

## 5. Not wired yet (add when needed)

| Need | Add |
|---|---|
| Email (zinc `Notification.Enabled: true`) | `SNATCHERSEAL_SMTP_USERNAME`, `SNATCHERSEAL_SMTP_PASSWORD` → `zinc/ATOMI_Smtp__TRANSACTIONAL__Username/Password`, plus a verified sender domain (D-SMTP) |
| KTMB proxy (D9: none for now) | `SNATCHERSEAL_KTMB_PROXY` → `tin/ATOMI_KTMB__PROXY` (+ helium `ATOMI_APP__SEARCHER__PROXY`); steps in RUNBOOK §11 contingency |
| Logto bootstrap M2M (automation) | `LOGTO_M2M_APP_ID`/`LOGTO_M2M_APP_SECRET` + `bootstrap.enable: true` |

## 6. Env names per service (complete)

- **zinc** (Secret `zinc`): `ATOMI_Database__MAIN__Password`, `ATOMI_Cache__MAIN__Password`,
  `ATOMI_CACHE__STREAM__PASSWORD`, `ATOMI_Encryption__Secret`,
  `ATOMI_Payment__Card__EmailTokenKey`, `ATOMI_Payment__Airwallex__ClientId`,
  `ATOMI_Payment__Airwallex__ApiKey`, `ATOMI_Payment__Airwallex__WebhookKey`,
  `ATOMI_Auth__Settings__UserAudience`.
- **tin** (Secret `tin`): `ATOMI_CACHE__MAIN__PASSWORD`, `ATOMI_CACHE__STREAM__PASSWORD`,
  `ATOMI_CACHE__LIVE__PASSWORD`, `ATOMI_ENCRYPTOR__KEY`, `ATOMI_ENRICHER__EMAIL`,
  `ATOMI_ENRICHER__PASSWORD`, `ATOMI_POOL__LOGINS`, `ATOMI_KTMB__REQUESTSIGNATURE`,
  `ATOMI_BUYER__CONTACTNUMBER`,
  `NITRITE_AUTH__{TOKEN_ENDPOINT,CLIENT_ID,CLIENT_SECRET,RESOURCE,SCOPES,TIMEOUT_SECONDS}`,
  `ATOMI_BUYER__PAYENABLED=false` (pinned fence).
- **helium** (Secret `helium`): `ATOMI_KV__LIVE__PASSWORD`, `HELIUM_NITRITE_AUTH__*` (6;
  read by the CronJobs and by tin-launched pollee Jobs).
- **argon** (Secret `argon`): `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, `LOGTO_COOKIE_SECRET`.
- **lithium** (Secret `lithium`): `DB_URL`.
