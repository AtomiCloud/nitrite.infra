| the same 5 under `/nitrite-staging/raichu/` || `staging_zinc.encryption_secret`, `staging_zinc.email_token_key`, `staging_zinc.pii_reference_key`, `staging_tin| `zinc.pii_reference_key` | `zinc/ATOMI_Pii__ReferenceKey` | PII reveal audit subject-reference HMAC (zinc PR 36, 64 chars). Must stay the same across replicas and restarts; rotating it only breaks correlation with older audit rows |
# Secrets — names only, never values

SOPS, DurianCloud convention: the same layout as primordial `secrets/`
(`docs/developer/standard/secrets.md` there). Moving to DurianCloud means copying the files, not rewriting them.

```
owner: fy secret set SNATCHERSEAL_<NS>_<KEY>
   │  bun scripts/secrets/import.ts   (fy -> env -> sops stdin; no value on argv/screen/disk)
   v
secrets/secrets.sops.yaml   USER secrets, <ns>.<key>, encrypted to age (only), committed
   │  scripts/tf cluster apply        (tfenv.ts: <ns>.<key> -> TF_VAR_<ns>_<key>)
   v
SSM SecureString /nitrite/raichu/<service>/<KEY>          (terraform/cluster/secrets.tf + ssm.tf)
             /platform/raichu-emerald/external-dns/CF_API_TOKEN
   │  External Secrets, ONE controller + ONE IAM role per tree:
   │    main ESO (role: /nitrite/raichu/* only)  -> ClusterSecretStore aws-ssm (ns nitrite only)
   │    scoped ESO "external-secrets-dns" (role: /platform/raichu-emerald/external-dns/* only)
   │                                            -> SecretStore aws-ssm in ns external-dns
   v
k8s Secret <service> in namespace nitrite (external-dns: cloudflare-dns) -> envFrom
(each service's ExternalSecret lives in its own Argo CD app: gitops/nitrite/secrets/<svc>)

STAGING (D19) is the same chain with its own tree, same ESO controller:
SSM /nitrite-staging/raichu/<service>/<KEY> -> ClusterSecretStore aws-ssm-staging (ns
nitrite-staging only) -> k8s Secret <service> in nitrite-staging (gitops/nitrite-staging/secrets/<svc>).
Each store is limited to its own namespace AND prefix, so neither env can read the other's
tree. The main ESO role may read both prefixes (terraform/cluster/pod_identity.tf).

terraform/cluster random keys --writeback.ts--> secrets/derived.sops.yaml   MACHINE secrets, committed
                              <--tfenv.ts------ (TF_VAR_derived_secrets: a rebuild reuses the SAME keys)
```

| File | What | Who writes it |
|---|---|---|
| `secrets/.sops.yaml` | recipients: age key(s) only (D-SOPS-KMS) | `scripts/secrets/recipients.ts` |
| `secrets/age.pub` | age PUBLIC keys, one per line | humans |
| `secrets/secrets.sops.yaml` | USER secrets, encrypted | `import.ts` / `seal.ts` |
| `secrets/derived.sops.yaml` | MACHINE secrets, encrypted | `writeback.ts` after each cluster apply |
| `secrets/*.dec.yaml.example` | the schemas (key names + notes, no values) | humans |
| `secrets/*.dec.yaml` | decrypted working copies: **gitignored, never committed** | you, briefly |

Guards: `bun scripts/secrets/check.ts`. It runs on the working tree by default,
`--staged` (git pre-commit), `--rev <sha>` (git pre-push and CI, on EVERY pushed
commit) and `--preflight` (`scripts/up`). Enable the hooks once per clone with
`git config core.hooksPath .githooks`. Each guard fails the run:
- Any `*.sops.yaml` value or comment is not SOPS ciphertext, the file has no MAC,
  or its `sops:` metadata is not the plain age shape (a KMS recipient is rejected).
- A `*.dec.yaml`/`*.dec.yml`/`*.dec.json` file is tracked, staged or not ignored.
- A file holds an age or PEM private key, a terraform state, or a saved plan
  (also gitignored: `*.tfplan`, `tfplan*`, `*.plan`, `*plan*.json`).
- git cannot list the files (it never passes silently).
- `.sops.yaml` sets `encrypted_regex`/`unencrypted_*`. SOPS uses RE2, which has no
  lookahead, so `^(?!sops).*` silently leaves values in plaintext. We encrypt every value.
- The user schema and the `terraform/cluster` variables drift apart.

`bun test scripts/secrets` runs the encrypt round trip with a throwaway age key in a temp dir.

## Keys: which can decrypt

| Recipient | Who holds it | Notes |
|---|---|---|
| age key(s) in `secrets/age.pub` | the lead's machine: `~/.config/sops/age/keys.txt` (0600). The **owner keeps TWO offline copies** (RUNBOOK 3) | made by `bun scripts/secrets/keygen.ts`, which prints only the public key |
**Age only (D-SOPS-KMS, decided by the owner).** No KMS recipient: its ARN holds the AWS
account id, which SOPS would copy into `.sops.yaml` and every encrypted file of this
public repo. `check.ts` rejects one, `recipients.ts` writes age only, and the bootstrap
KMS key is off (`sops_kms_key = false`, so no unused ~$1/month key). **The age key is
the only way in**: two offline copies, each tested with `scripts/secrets/prove-decrypt`
(RUNBOOK 3). More people or machines = more age recipients in `secrets/age.pub`.

## 1. USER secrets (`secrets/secrets.sops.yaml`)

The fy secret name is `SNATCHERSEAL_<NAMESPACE>_<KEY>`, except `primordial_obs.*`, whose names are the
unprefixed `PRIMORDIAL_OBS_<KEY>`. The terraform variable is `<namespace>_<key>`.

| SOPS key | fy secret NAME | → SSM (`/nitrite/raichu/…`) | Env var in the pod | Needed |
|---|---|---|---|---|
| `aws.access_key_id` | `SNATCHERSEAL_AWS_ACCESS_KEY_ID` | — (not a TF var; `AWS_*` only if no creds are set) | — | optional (fy path is normal) |
| `aws.secret_access_key` | `SNATCHERSEAL_AWS_SECRET_ACCESS_KEY` | — | — | optional |
| `cloudflare.dns_token` | `SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` | `/platform/raichu-emerald/external-dns/CF_API_TOKEN` (outside the app tree) | external-dns `CF_API_TOKEN`; also the terraform Cloudflare provider | **REQUIRED**: terraform fails at once without it |
| `ktmb.email` | `SNATCHERSEAL_KTMB_EMAIL` | PROD `tin/KTMB_EMAIL` until launch (falls back while `ktmb_prod.*` is unset); STAGING `tin/KTMB_EMAIL` (used only after the launch swap) | tin `ATOMI_ENRICHER__EMAIL` + `ATOMI_POOL__LOGINS[0].email` | **REQUIRED** (strict) |
| `ktmb.password` | `SNATCHERSEAL_KTMB_PASSWORD` | same as `ktmb.email` | tin `ATOMI_ENRICHER__PASSWORD` + `ATOMI_POOL__LOGINS[0].password` | **REQUIRED** (strict) |
| `ktmb_prod.email` | `SNATCHERSEAL_KTMB_PROD_EMAIL` | PROD `tin/KTMB_EMAIL` once BOTH `ktmb_prod.*` are sealed | prod tin from launch (a DIFFERENT account from `ktmb.*`) | optional: unset = prod uses `ktmb.*` (test bed until launch) |
| `ktmb_prod.password` | `SNATCHERSEAL_KTMB_PROD_PASSWORD` | PROD `tin/KTMB_PASSWORD` (same rule) | prod tin | optional (with the email) |
| `ktmb.request_signature` | `SNATCHERSEAL_KTMB_REQUEST_SIGNATURE` | `tin/ATOMI_KTMB__REQUESTSIGNATURE` | tin. KTMB web-app constant; helium already ships one in its public config | **REQUIRED** (strict) |
| `ktmb.contact_number` | `SNATCHERSEAL_KTMB_CONTACT_NUMBER` | `tin/ATOMI_BUYER__CONTACTNUMBER` | tin `ATOMI_BUYER__CONTACTNUMBER`. Only the buyer (OFF) uses it, but ESO needs the key or tin's Secret is not built | **REQUIRED** (strict) |
| `ktmb.proxy` | `SNATCHERSEAL_KTMB_PROXY` | `tin/ATOMI_KTMB__PROXY` | not wired into the ExternalSecret until needed (RUNBOOK 9, D9) | optional |
| `google.client_id` | `SNATCHERSEAL_GOOGLE_CLIENT_ID` | `lithium/GOOGLE_CLIENT_ID` (prod AND staging tree) | → ExternalSecret `lithium-google` (staging; prod by its own PR) → env of the `lithium-provisioner` Job only → Logto's Google connector | optional (`__UNSET__`; `GOOGLE=on` fails closed without it) |
| `google.client_secret` | `SNATCHERSEAL_GOOGLE_CLIENT_SECRET` | `lithium/GOOGLE_CLIENT_SECRET` | same | same |
| `primordial_obs.cf_access_client_id` | `PRIMORDIAL_OBS_CF_ACCESS_CLIENT_ID` | `/nitrite-staging/raichu/telemetry/CF_ACCESS_CLIENT_ID` (**STAGING tree only**; prod has none) | → ExternalSecret `telemetry-primordial-access` (ns `nitrite-staging-telemetry`) → the staging telemetry collector's `CF-Access-Client-Id` header. Value: charlotte's Primordial tofu, service token `snatcherseal-staging` | optional (`__UNSET__`) |
| `primordial_obs.cf_access_client_secret` | `PRIMORDIAL_OBS_CF_ACCESS_CLIENT_SECRET` | `/nitrite-staging/raichu/telemetry/CF_ACCESS_CLIENT_SECRET` (staging only) | same (`CF-Access-Client-Secret`) | same |
| `airwallex.demo_client_id` | `SNATCHERSEAL_AIRWALLEX_DEMO_CLIENT_ID` | `zinc/ATOMI_Payment__Airwallex__ClientId` | zinc (demo account only) | optional (placeholder) |
| `airwallex.demo_api_key` | `SNATCHERSEAL_AIRWALLEX_DEMO_API_KEY` | `zinc/ATOMI_Payment__Airwallex__ApiKey` | zinc | optional (placeholder) |
| `airwallex.demo_webhook_key` | `SNATCHERSEAL_AIRWALLEX_DEMO_WEBHOOK_KEY` | `zinc/ATOMI_Payment__Airwallex__WebhookKey` | zinc (≥ 16 chars) | optional (placeholder) |

- The Cloudflare token needs **Zone → Zone → Read** and **Zone → DNS → Edit**, on the
  snatcherseal.com zone only. Terraform uses it for the ACM validation records and
  external-dns for the brand CNAMEs.
- Rotating it: RUNBOOK "Rotate the Cloudflare token". Reloader restarts external-dns when its
  Secret changes (`scripts/refresh-secrets external-dns` waits for that); revoke the old token last.
- The KTMB accounts are **SnatcherSeal robot accounts**, never BunnyBooker's.
- **Single-session rule: ONE KTMB account per env, never shared.** KTMB allows one session per
  account ("Not allow multiple login"), and scaling to 0 never logs out. Until launch prod is
  the test bed on `ktmb.*` and staging's KTMB modules are off (`ktmbLoginReplicas: 0`). At
  launch prod moves to `ktmb_prod.*` (its loginer logs the old account out), and only then does
  staging take `ktmb.*` (RUNBOOK "Launch swap"). Output `prod_ktmb_account` says which.
  `request_signature`, `contact_number` and `proxy` are shared (no login).
- **Every user value also goes to the STAGING tree** (`/nitrite-staging/raichu/…`, same keys),
  except the KTMB login above. Airwallex: the DEMO keys for both envs; prod moves to live keys
  only at launch (separate `airwallex.live_*` keys, a launch PR, owner only). Staging stays DEMO.
- `SNATCHERSEAL_GHCR_PUSH_TOKEN` (laptop image pushes only, D8 option a) stays in fy. It is not an infra secret.

**What the first apply + boot needs: AWS + Cloudflare + KTMB only.**

- **REQUIRED**: `cloudflare.dns_token`. The terraform variable has no default and is
  validated, and `scripts/up` (`check.ts --preflight`) stops before any apply if it is not sealed.
- **REQUIRED (strict)**: `ktmb.*`. An unset key gets **no** SSM parameter, so only
  the `tin` Secret waits. tin is manual-sync anyway. These are never faked, because a
  fake login would still be sent to KTMB. `--preflight` asks for them too.
- **optional (placeholder)**: `airwallex.*` is always created. An unset key holds the
  literal `__UNSET__`, so no ExternalSecret ever fails on it: the zinc template sets
  `ATOMI_Payment__Airwallex__Enabled=false` unless all three demo values are real (zinc
  then skips its Airwallex checks).
- **Logto app creds are not user secrets** (no `logto.*` in SOPS, no SSM): the in-cluster
  `lithium-provisioner` Job creates the apps and writes Secret `nitrite-logto-apps` (§4,
  RUNBOOK 6). Until it has run, that Secret holds `__UNSET__` too and the templates turn it
  into EMPTY: zinc has no user audience (user-token sync is rejected with a warning), argon
  serves with sign-in off, tin's token client and each helium job fail closed with a clear
  error (`docs/APP-DEPLOY-PLAN.md` G13).
- **optional**: `ktmb.proxy` is not wired into any ExternalSecret yet (D9).

Setting an optional key later: run `bun scripts/secrets/import.ts <ns>`, then
`scripts/tf cluster apply`. The parameter is updated in place. Then `scripts/refresh-secrets`
waits for fresh data and for the Reloader rollouts of zinc and argon (tin: by hand, RUNBOOK 7).
(Logto values need none of this: RUNBOOK 6.)

## 2. MACHINE secrets (`secrets/derived.sops.yaml`)

Generated by terraform (`random_password`, `ssm.tf`), copied into SOPS by
`writeback.ts`, and fed back on every later run, so the value never changes by accident.
**A run without them FAILS** (precondition on `aws_ssm_parameter.generated`), unless
`allow_new_generated_secrets=true`. `scripts/up` sets that only when
`derived.sops.yaml` does not exist AND you type `first-build`. So a restore can never
silently mint a new zinc data key. Two more hard stops (`ssm.tf` preconditions):
- `derived.sops.yaml` must be empty (first build) or COMPLETE. A partial file never gets
  its gap filled from state; only keys named in `rotate_generated_secrets` may differ.
- If SSM already holds a generated key but `derived.sops.yaml` is missing or empty, the
  apply stops, even with `allow_new_generated_secrets`. An interrupted first build: run
  `bun scripts/secrets/writeback.ts` (it reads the keys terraform already made), commit,
  then apply again.

| SOPS key | → SSM | Notes |
|---|---|---|
| `zinc.encryption_secret` | `zinc/ATOMI_Encryption__Secret` | zinc data-at-rest key (exactly 32 chars). **Losing it loses data.** `prevent_destroy` |
| `zinc.email_token_key` | `zinc/ATOMI_Payment__Card__EmailTokenKey` | card email-link HMAC |
| `tin.encryptor_key` | `tin/ATOMI_ENCRYPTOR__KEY` | encrypts FindStore/ReserveDto in KV |
| `argon.logto_cookie_secret` | `argon/LOGTO_COOKIE_SECRET` | site session cookie |
| `staging_zinc.encryption_secret`, `staging_zinc.email_token_key`, `staging_tin.encryptor_key`, `staging_argon.logto_cookie_secret` | the same 4 under `/nitrite-staging/raichu/` | STAGING's OWN keys (D19), never prod's. Terraform keys `staging:<svc>/<KEY>` |
| `staging_quote.quote_token`, `staging_quote.db_password`, `staging_quote.deploy_key` | `/nitrite-staging/raichu/quote/{QUOTE_TOKEN,DB_PASSWORD,DEPLOY_KEY}` | STAGING ONLY: the internal quote service (RUNBOOK "Quote service"). The token is ALSO zinc's `Guarantee:QuoteToken` (the staging zinc ExternalSecret reads the same parameter). `DB_PASSWORD`: its read-only Postgres role `quote_ro`. `DEPLOY_KEY`: an ed25519 OpenSSH private key (`tls_private_key`, not `random_password`); its public half is the output `generated_ssh_public_keys` |

Adding staging to a running prod: its 4 keys are not in `derived.sops.yaml` and not in SSM
yet, so the apply needs `-var allow_new_generated_secrets=true` once (RUNBOOK "Environments").
That flag only mints keys that are NOT live in SSM; a gap for a live key still fails.

## 3. Rotate a generated key

The cookie secret, the email token key and the tin encryptor key are safe to rotate.
**Never rotate the zinc encryption secret**: that would need a data re-encryption.

1. Make a reviewed commit that sets `prevent_destroy = false` on `random_password.generated` in `ssm.tf`.
2. Name the key, and replace its random value, in ONE run (derived.sops.yaml stays as is):
   `TF_VAR_rotate_generated_secrets='["argon/LOGTO_COOKIE_SECRET"]' scripts/tf cluster apply -replace='random_password.generated["argon/LOGTO_COOKIE_SECRET"]'`.
   Terraform refuses `zinc/ATOMI_Encryption__Secret` here.
3. Run `bun scripts/secrets/writeback.ts`. derived.sops.yaml now holds the new value.
4. Restore `prevent_destroy`, commit `secrets/`, then `scripts/refresh-secrets <service>`
   (tin: restart by hand, RUNBOOK 7).

## 4. Not in SOPS (made in-cluster, never need to leave it)

| Where | Name | Made by |
|---|---|---|
| ExternalSecret `zinc` template (no SSM) | non-secret env pins: `ATOMI_Cache__MAIN__SSL=false`, OTLP off, Swagger off, money/email fences `false` (gap G12) | git (`gitops/nitrite/data/secrets.yaml`) |
| k8s `zinc-maindb-app`, `lithium-maindb-app` | Postgres users `zinc`, `logto` (+ `uri`) | CNPG |
| k8s `nitrite-cache-passwords` (`MAINCACHE`, `STREAMCACHE`, `LIVECACHE`), `nitrite-statecache-password` (`STATECACHE`) | Dragonfly passwords | ESO Password generator, created once |
| k8s `lithium-bootstrap-m2m` (`LOGTO_M2M_APP_ID` fixed `nitriteprovisionerm2m`, `LOGTO_M2M_APP_SECRET`) | Logto bootstrap master M2M (Management API access) | ESO Password generator, created once; seeded into Logto by the chart Job `lithium-bootstrap-m2m` |
| k8s `nitrite-logto-apps` (`SITE_APP_ID/SECRET`, `TIN_CLIENT_ID/SECRET`, `HELIUM_CLIENT_ID/SECRET`, `ZINC_CLIENT_ID/SECRET` only where the provisioner runs with `ZINC_APP=on`: staging now) | Logto app creds for argon + zinc audience, tin, helium, and zinc's Logto user deletion (`nitrite-zinc`, Management API) | the `lithium-logto-apps-seed` hook creates it with `__UNSET__` if missing (Argo never renders it); the `lithium-provisioner` Job writes the real values (RUNBOOK 6). Read via the `local` store |
| k8s `lithium-redis` | Logto's own cache URL | lithium chart |
| SSM `<prefix>/lithium/SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY` → k8s `lithium-email` | Logto's SES send key (send-only IAM user per env, From pinned to `noreply@snatcherseal.com`). `__UNSET__` for an env not in `email_envs` | terraform `terraform/cluster/ses.tf` (`aws_iam_access_key.logto_ses`). **Not in SOPS** and not in `derived.sops.yaml`: it is not data, a rebuild mints a new key and the provisioner hands it to Logto. Rotate: RUNBOOK Day-2. Read only by the `lithium-provisioner` Job |
| k8s `argocd-initial-admin-secret` | Argo CD admin | Argo CD |

Terraform state also holds every SSM value: an encrypted, private, versioned S3 bucket.

## 5. Not wired yet (add when needed)

To add a secret, make a data change in three places:
1. Add the key to `secrets/secrets.dec.yaml.example`.
2. Add `variable "<ns>_<key>"` and an SSM path in `terraform/cluster/secrets.tf`.
3. Add the ExternalSecret line.

`check.ts` fails if 1 and 2 disagree.

| Need | Add |
|---|---|
| Email (zinc `Notification.Enabled: true`) | **No secret**: zinc sends through SES with EKS Pod Identity (role `zinc_api[_staging]`, `ses:SendEmail`, terraform `ses.tf`; the domain is verified there). Needs the zinc SES transport release and `Smtp.TRANSACTIONAL.Transport: Ses` in the zinc values (RUNBOOK "Email (SES)") |

## 6. Env names per service (complete)

- **zinc** (Secret `zinc`): `ATOMI_Database__MAIN__Password`, `ATOMI_Cache__MAIN__Password`,
  `ATOMI_CACHE__STREAM__PASSWORD`, `ATOMI_Encryption__Secret`,
  `ATOMI_Payment__Card__EmailTokenKey`, `ATOMI_Pii__ReferenceKey`,
  `ATOMI_Payment__Airwallex__ClientId`,
  `ATOMI_Payment__Airwallex__ApiKey`, `ATOMI_Payment__Airwallex__WebhookKey`,
  `ATOMI_Auth__Settings__UserAudience`.
- **tin** (Secret `tin`): `ATOMI_CACHE__MAIN__PASSWORD`, `ATOMI_CACHE__STREAM__PASSWORD`,
  `ATOMI_CACHE__LIVE__PASSWORD`, `ATOMI_ENCRYPTOR__KEY`, `ATOMI_ENRICHER__EMAIL`,
  `ATOMI_ENRICHER__PASSWORD`, `ATOMI_POOL__LOGINS`, `ATOMI_KTMB__REQUESTSIGNATURE`,
  `ATOMI_BUYER__CONTACTNUMBER`,
  `NITRITE_AUTH__{TOKEN_ENDPOINT,CLIENT_ID,CLIENT_SECRET,RESOURCE,SCOPES,TIMEOUT_SECONDS}`.
- **helium** (Secret `helium`): `ATOMI_KV__LIVE__PASSWORD`, `HELIUM_NITRITE_AUTH__*` (6).
- **argon** (Secret `argon`): `LOGTO_APP_ID`, `LOGTO_APP_SECRET`, `LOGTO_COOKIE_SECRET`.
- **lithium** (Secret `lithium`): `DB_URL`. Secret `lithium-email` (`SES_ACCESS_KEY_ID`, `SES_SECRET_ACCESS_KEY`): env of the `lithium-provisioner` Job only.
  Secret `lithium-google` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, staging): env of the `lithium-provisioner` Job only.
- **telemetry** (staging only; namespace `nitrite-staging-telemetry`, Secret `telemetry-primordial-access`): `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` (Cloudflare Access service token for pushing to Primordial).
- **external-dns** (Secret `cloudflare-dns`, namespace `external-dns`): `CF_API_TOKEN`.
- **quote** (staging only; Secret `quote`): `QUOTE_TOKEN`, `ZINC_DB_URL`. Secret `quote-deploy-key` (`DEPLOY_KEY`): the clone init container only.
  Secret `quote-maindb-role` (basic-auth `quote_ro`): CNPG's managed role password. zinc (staging): `ATOMI_Guarantee__QuoteToken`.
