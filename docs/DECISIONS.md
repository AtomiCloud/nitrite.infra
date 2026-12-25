# Decisions

Status key: **DECIDED** (made here, reversible by the owner) · **OWNER** (needs the owner).

Inputs: owner ruling 2026-12-15 (one EKS Auto Mode cluster, ap-southeast-1,
credits account, keys via `fy secret`, built to move into DurianCloud) and the
approved DurianCloud design (`ProtoDurian/diene-corpus` origin/main:
`concepts/ARCHITECTURE.md` §2–3, §7, §12; `concepts/observability.md` §2;
`concepts/environments.md` §1; `concepts/secrets-chain.md`;
`concepts/seed-cluster.md`; `concepts/cache-and-drain.md`;
`design/spikes-ur-t3/cluster-vpc.md`).

## D1 Landscape = `raichu` — DECIDED

- DurianCloud host landscapes: pichu = dev, pikachu = staging, **raichu = prod-sg**,
  ampharos = prod-us (ARCHITECTURE §2). This cluster serves real users in
  Singapore/JB, so it is raichu.
- The service repos already carry `values.raichu.yaml` with
  `*.nitrite.raichu.cluster.durian.cloud` hostnames, so names line up.
- Moving later = adding a second raichu cluster (a "gem") and cutting over
  (ARCHITECTURE §2/§4: dark-verify → traffic flip → drain → destroy). The
  landscape, hostnames, Logto issuer URL and LPSM labels do not change.
- No clash with BunnyBooker: it is raichu × **nitroso**; this is raichu × **nitrite**.

## D2 Cluster mark = `emerald` → cluster `raichu-emerald` — DECIDED (owner 2026-12-16)

- A physical cluster is landscape × mark; the mark names the provider family.
  `opal` is the DOKS mark (`design/lens-t3-crs.md`); `ruby` is BunnyBooker's
  production. Terraform refuses both.
- `emerald` confirmed by the owner (the corpus has no AWS mark registry).

## D3 EKS Auto Mode, 1.37, standard support only — DECIDED (owner chose Auto Mode)

- Auto Mode is DurianCloud's locked EKS direction (ARCHITECTURE §3, S11). It
  brings Karpenter, the LB controller, EBS CSI, VPC CNI, CoreDNS and Pod Identity.
  So there are no node groups, add-ons, IRSA/OIDC or LB-controller chart.
- 1.37 is the newest EKS standard-support version (AWS docs, 2026-12-15).
  `upgrade_policy = STANDARD`, so the cluster never slides into extended support,
  which costs 6× more.
- Only the built-in `system` pool is on. Prod and the platform land on the custom
  NodePool `nitrite`: amd64 on-demand t/m/c, 2–4 vCPU, capped at 32 vCPU / 128 GiB
  (was 12 / 48; sized for peak in COST.md "Peak size and the node cap"). Staging runs on a
  second, tainted spot pool `nitrite-spot` (capped at 12 vCPU, COST.md "Spot nodes"); prod's
  KTMB watchers prefer it.
- S11 caveat: fixed-IP NLB with EIP allocations under Auto Mode is still
  unproven. We do not need it: an ALB with a DNS name (D6) is enough here.

## D4 Network: 2 AZs, public + private, ONE NAT — DECIDED (owner chose)

- `10.80.0.0/16`; public /24 ×2 (ALB, NAT), private /20 ×2 (nodes + pods take
  VPC IPs). Free S3 gateway endpoint, so backups and tickets skip NAT charges.
- If the NAT's AZ fails, the other AZ has no egress. That is the accepted cost cut.
- All egress (KTMB, Airwallex) leaves from one EIP (`terraform output nat_public_ip`).

## D5 Hostnames: brand domain `snatcherseal.com` — DECIDED (owner 2026-12-15)

| Name | Serves | Notes |
|---|---|---|
| `snatcherseal.com` | argon (site) | Cloudflare CNAME flattening at the apex |
| `www.snatcherseal.com` | 301 → `https://snatcherseal.com` | redirect done by the ALB (argon chart `ingress.redirect`) |
| `auth.snatcherseal.com` | lithium / Logto | Logto issuer `https://auth.snatcherseal.com/oidc` |
| `api.snatcherseal.com` | zinc | also the Logto API resource / JWT audience |

- **DNS**: the zone is on Cloudflare (AtomiCloud account). Terraform manages it
  with the `cloudflare/cloudflare` provider (v5.30). The token is
  SOPS `cloudflare.dns_token` (fy `SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN`), with Zone:Read +
  DNS:Edit on snatcherseal.com only.
  - Terraform makes the ACM validation CNAMEs.
  - **external-dns** (D15) makes the four traffic CNAMEs (TTL 60) from the Ingress hosts, once the ALB exists.
- **DNS-only (grey cloud) by default** (external-dns default; no `proxied` annotation).
  - This matches DurianCloud's "gray by default" posture (ARCHITECTURE §4).
  - It keeps TLS simple, ending at the ALB with ACM.
  - Orange-cloud later is one annotation (`external-dns.alpha.kubernetes.io/cloudflare-proxied`). Set SSL mode Full (strict) when you do.
- **App wiring**:
  - Logto `app.endpoint`; zinc issuer and audience.
  - zinc CORS origins `https://snatcherseal.com` + `https://www.snatcherseal.com`.
  - zinc `Brand.Domain`/`SiteUrl`.
  - argon `APP_BASE_URL=https://snatcherseal.com`, so the Logto callback is `/callback` and the session cookie is `Secure`, host-only on the apex.
  - argon has no cookie-domain setting. The host-only cookie is right because `www` always redirects.
  - tin and helium use M2M token endpoint `https://auth.snatcherseal.com/oidc/token`, resource `https://api.snatcherseal.com`.
- **DurianCloud LPSM names kept as aliases**: `<module>.<service>.nitrite.raichu.cluster.durian.cloud`.
  - Optional ACM cert via `alias_domain`. Validation is by hand in the durian.cloud zone, because the token is brand-only.
  - The alias host lines in the values are commented until that cert is ISSUED (RUNBOOK 8b). Otherwise the ALB would have a host with no certificate.
  - Logto serves ONE issuer (the brand name). The alias is for ops/dark-verify, not login.
- **Why the move stays unchanged**:
  - Users, Logto clients, the Airwallex webhook and the M2M apps only know the brand names.
  - At cutover the four Cloudflare CNAMEs are handed to DurianCloud's DNS controller (MIGRATION step 7).
  - The LPSM names are DurianCloud's own and need no change.

## D6 TLS + ingress: ALB (Auto Mode) + ACM, cert found by hostname — DECIDED

| Option | Verdict |
|---|---|
| **ALB via Auto Mode + ACM cert** | **chosen.** No extra pods, free auto-renewing certs, works with the charts' plain `Ingress` (only `className` changes). One shared ALB (IngressClassParams group `nitrite`). |
| NLB + in-cluster gateway + cert-manager DNS-01 | DurianCloud end-state (kgateway at "platinum"); needs a gateway, DNS API tokens and Gateway-API routes the charts don't have yet. Revisit at migration. |
| Cloudflare tunnel | Rejected: DurianCloud rule "tunnels are private/admin only; every serving cluster sits behind a provider cloud LB" (ARCHITECTURE §3). |

- The certificate ARN contains the account id, so it is **not in git**. The ALB
  finds the ACM cert by the Ingress hostnames (certificate discovery).
- AWS documents discovery for the AWS Load Balancer Controller. The Auto Mode
  docs list `certificateARNs` on IngressClassParams but say nothing about
  discovery. **Verify on first sync.**
- Fallback (RUNBOOK step 8): patch `certificateARNs` in-cluster from the
  Terraform output. Argo CD has `ignoreDifferences` on that one field.
- cert-manager IS installed, but only because the CNPG barman-cloud plugin needs it for internal mTLS.
- ingress-nginx is avoided (retired upstream in 2026). The charts' `nginx` class is replaced by `alb`.

## D7 This repo is PUBLIC `AtomiCloud/nitrite.infra` — DECIDED (owner 2026-12-15)

- The lead creates the repo and pushes. Argo CD reads it anonymously: no deploy key, no repo secret.
  **Changed (the repo is going private): Argo CD reads `git@github.com:AtomiCloud/nitrite.infra.git` with a read-only deploy key**
  (RUNBOOK "Argo CD reads this repo with a read-only key").
- **Zero secrets and zero account ids in git.**
  - Bucket names are fixed strings (`bucket_prefix`), not `…-<account id>`.
  - The ACM ARN stays out (D6).
  - `backend.hcl` (state bucket name with account id), `terraform.tfvars`, state and kubeconfig are gitignored.
  - Terraform gets the account id from `data.aws_caller_identity` only.
- What IS public (accepted): the infrastructure shape, hostnames, SSM parameter
  *paths* (names, never values) and the effect-fence settings.

## D8 Images: GHCR via standard AtomiCloud GitHub Actions — DECIDED (owner 2026-12-16)

- **GHCR**: the charts already point at `ghcr.io/atomicloud/nitrite.<svc>/…`,
  public packages pull for free, there is no push pipeline to build and no ECR
  storage bill. ECR would also need VPC interface endpoints (~$29/mo for 2
  endpoints × 2 AZs) to avoid NAT charges.
- Pulls go through the NAT ($0.059/GB; a few GB/month).
- Publishing: the standard AtomiCloud GitHub Actions on each nitrite repo push to
  `ghcr.io/atomicloud/nitrite.<svc>/*` (CI migration PRs in progress, gap G2).
  Then `scripts/set-image-tags` pins the tags here. If a package ends up private,
  add an image pull secret.

## D9 KTMB egress: no proxy — DECIDED (owner 2026-12-16)

The robot account calls KTMB directly from the NAT EIP (an AWS Singapore IP).
No proxy for now. Contingency only if KTMB blocks or rate-limits AWS IPs:
RUNBOOK §9 "KTMB blocks AWS IPs".

## D10 Postgres: in-cluster CNPG (recommended) vs RDS — DECIDED, owner may override

DurianCloud production uses **Neon** for Postgres (ARCHITECTURE §7, §12). So
whatever runs here is thrown away at migration, and the data moves by
`pg_dump` → Neon either way. That makes cheap-and-simple the right choice.

| | CNPG in-cluster (chosen) | RDS (db.t4g.small, single-AZ, both DBs on one instance) |
|---|---|---|
| Monthly cost | ~$12 (share of nodes + 15 GiB gp3 + S3 WAL/backups) | ~$35–40 (instance + 20 GiB gp3; Multi-AZ doubles it) |
| Paid by credits | yes | yes |
| Backups / PITR | barman-cloud plugin → S3: daily base backup + continuous WAL (RPO ≈ 5 min), 30-day retention | automated snapshots + PITR, 7–35 days |
| HA | 1 instance; node loss = reschedule + EBS reattach in the same AZ (minutes); AZ loss = restore from S3. Set `instances: 2` for HA (+~$5) | Multi-AZ option (+100%) |
| Ops burden | operator upgrades, PG minor images | AWS patches |
| Migration to DurianCloud | `pg_dump`/`pg_restore` to Neon (or barman restore) | same `pg_dump`/`pg_restore` |
| DurianCloud parity | CNPG is the Garden local realization (same operator the platform already runs locally) | none |

Recommendation: **CNPG**. It is about $25/month cheaper, has no extra AWS
networking or IAM, and both options are thrown away anyway. Pick RDS only if
the owner wants AWS-managed patching for real-money data before Neon.
Alternative worth one line: go straight to **Neon** now. That avoids a second
data move, but it is not on AWS credits.

## D11 Redis-compatible stores: Dragonfly (operator) — DECIDED

Three small instances replace the charts' bundled bitnami redis
(`bitnamilegacy` images no longer get fixes):

- `zinc-maincache`: cache mode, no persistence. It is an accelerator only (cache-and-drain.md).
- `zinc-streamcache`: snapshot every 5 min to 1 GiB EBS. Durable signals/queues.
- `tin-livecache`: snapshot every 5 min. Live availability + pub/sub.

Logto keeps its chart-bundled Dragonfly. DurianCloud production uses Upstash:
the streams/KV move there, and the cache starts empty.

## D12 App secrets: External Secrets + AWS SSM Parameter Store — DECIDED

| Option | Verdict |
|---|---|
| **ESO + SSM Parameter Store** | **chosen.** Free (standard tier, aws/ssm key). ESO reads it with Pod Identity (no static key in the cluster). DurianCloud also uses ESO (with Infisical), so migration = swap the store. Paths `/nitrite/raichu/<service>/<KEY>` mirror Infisical folders. |
| Sealed Secrets | Rejected: encrypted values in git, and a cluster-bound key that must be re-sealed on every new cluster. That fights the move. |
| AWS Secrets Manager | Works, but $0.40/secret/month (~$8) for no gain here. |

- Three kinds of secret are kept apart (`docs/SECRETS.md`): user secrets (SOPS
  `secrets.sops.yaml`, D16), generated by Terraform (written back to SOPS
  `derived.sops.yaml`), and in-cluster generated (CNPG users, cache passwords;
  these never leave the cluster). Terraform owns every SSM parameter.
- No secret value is in git.

## D13 Observability — DECIDED (deferred)

There is no collector on this cluster. Apps log to stdout; OTLP exporters are
off. The `durian.cloud/landscape|platform|service|module` pod labels ARE set
(observability.md §2), so Alloy picks them up unchanged after the move.
CloudWatch control-plane logs are off (cost); turn them on with
`control_plane_log_types`.

## D14 Effect fences — per owner ruling 2026-12-15

See `docs/APP-DEPLOY-PLAN.md` §3. Summary:
- KTMB reads and seat holds are ON, using the SnatcherSeal robot account.
- The final buy (`tin buyer`) is OFF and owner-only.
- Airwallex is demo only (`AllowLive: false`, `AIRWALLEX_ENV=demo`).
- Email is off.
- tin is never auto-synced.

## D15 Everything IaC; brand DNS by external-dns — DECIDED (owner order !A75, 2026-12-16)

Target: clean checkout + sops key + AWS creds → `scripts/up` → the whole platform.

- **Stacks**:
  1. `terraform/bootstrap`: state bucket + lock (the SOPS KMS key is off: age only). Its own state moves into the bucket.
  2. `terraform/cluster`.
  3. `terraform/platform`: Argo CD + the root Application, by helm release, with values from `gitops/bootstrap/`.
  4. GitOps.
- **Generated, not hand-wired**:
  - `backend.hcl` (`scripts/tf`, from `aws sts`);
  - kubeconfig (`scripts/kubeconfig`, from the cluster output);
  - every SSM parameter (terraform, from SOPS).
- **Brand DNS**: external-dns in the cluster (Cloudflare, `domainFilters: [snatcherseal.com]`,
  TXT registry owner `raichu-emerald`, `policy: sync`). It replaces the old
  "copy the ALB name into `terraform.tfvars`" step. The token reaches it via SOPS → SSM → ESO.
- **Bug fixed on the way**: the only node pool at bootstrap is Auto Mode's
  `system` pool (tainted `CriticalAddonsOnly`). Before this change, Argo CD and the
  wave −20 operators had nowhere to run, because the workload NodePool only came at wave −10.
  - Argo CD now tolerates the taint.
  - The NodePool is its own Application at wave −30.
- What stays manual, and why: RUNBOOK "Still manual, and why".

## D16 Secrets in SOPS (DurianCloud/primordial convention) — DECIDED (owner order !A75)

- `secrets/secrets.sops.yaml` (user, `<ns>.<key>`) + `secrets/derived.sops.yaml`
  (machine, written back from the sensitive output `derived_secrets`). Committed
  encrypted only; `*.dec.yaml` gitignored.
- `<ns>.<key>` → `TF_VAR_<ns>_<key>` (`scripts/secrets/tfenv.ts`, primordial `sopsEnv`).
  `scripts/secrets/check.ts` lints the schema against the terraform variables, and also
  catches plaintext, tracked `.dec` files and private keys (CI: `.github/workflows/secrets.yaml`).
- Every value is encrypted (no `encrypted_regex`: RE2 has no lookahead).
- Import from fy by NAME: `bun scripts/secrets/import.ts`. No value is ever on argv, stdout or disk.
- Recipients: age key(s) only (D-SOPS-KMS). The lead's machine holds one; the owner keeps
  two offline copies (the only way in).
- **What the first apply + boot needs**: AWS + `cloudflare.dns_token` (required,
  validated, preflight) + `ktmb.*` (strict: no fake logins). `airwallex.*` is optional:
  unset = SSM placeholder `__UNSET__`, and zinc switches Airwallex off. Logto needs no user
  secret at all (D18).
- **Restores never mint keys**: generated keys come from `derived.sops.yaml`; without them
  the cluster apply fails, unless `allow_new_generated_secrets` (first build only,
  confirmed by typing `first-build` in `scripts/up`).
- **One ESO controller + one IAM role per secret tree** (the IAM role is the boundary,
  not the store prefix): the main ESO's role reads only `/nitrite/raichu/*` (ClusterSecretStore
  `aws-ssm`, namespace nitrite). A second, namespace-scoped ESO (`external-secrets-dns`,
  controller class `external-dns`) with its own role reads only
  `/platform/raichu-emerald/external-dns/*`. No `ssm:DescribeParameters` (it cannot be
  path-scoped; `find` is unused).
- **Activation without hand restarts**: Reloader rolls zinc/argon (and external-dns, for a
  Cloudflare token rotation) when their (labelled) Secrets change; `scripts/refresh-secrets` waits for fresh data and the rollouts. tin is
  never auto-rolled (fence). Until Logto is provisioned, argon/tin/helium get EMPTY Logto
  creds for the placeholder and fail closed (G13).
  Each service's ExternalSecret lives in its consumer app (wave −1 there), never in
  nitrite-data, so a post-Logto key cannot block an earlier wave.
- **Guards**: `check.ts` runs on the worktree, the staged index (pre-commit) and every
  pushed commit (pre-push, CI). It covers values, comments, the sops metadata shape,
  `.dec` files, private keys, and terraform state/plan files.
- **D-SOPS-KMS — DECIDED (owner, 2026-12-16): AGE KEY ONLY.** No KMS recipient: the KMS
  ARN holds the account id, and SOPS would copy it into `.sops.yaml` and every encrypted
  file's metadata, against D7 ("no account ids in git"). Enforced in code: `check.ts`
  rejects a KMS recipient, `recipients.ts` writes age only, and the bootstrap KMS key is
  off by default (`sops_kms_key = false`), so we do not pay for an unused key.
  Consequence: **the age key is the only way in.** The owner keeps two offline copies and
  tests them (RUNBOOK 3). Extra people or machines get their own age recipients.

## D17 Accepted risks — DECIDED (lead, PR 3 review, 2026-12-16)

Known, written down on purpose, no code change for now:

| Risk | Why it is accepted | What would close it |
|---|---|---|
| **S3 backup listing**: each database role (`zinc-maindb`, `lithium-maindb`) can list the OTHER database's object NAMES in the shared backup bucket. `s3:ListBucket` uses `StringLikeIfExists` on `s3:prefix` because barman's HeadBucket check sends no prefix, and a strict condition would 403 it and break WAL archiving | Object reads/writes ARE scoped to `cnpg/<db>/*`; names leak no data; this is a starter cluster and both databases are ours | One backup bucket per database |
| **EKS API endpoint is public by default** (`public_access_cidrs = ["0.0.0.0/0"]`) | Every call still needs IAM auth (API-only access entries); the operator IPs are not fixed yet | Set `public_access_cidrs` in the gitignored `terraform.tfvars` (RUNBOOK 2 notes) |

## D18 Logto provisioned as code — DECIDED (lead, owner ask, 2026-12-16)

No console step. The lithium chart's `bootstrap.enable` DB-seeds a master M2M (fixed id
`nitriteprovisionerm2m`, secret generated in-cluster once by ESO) with the "Logto Management
API access" role. A PostSync Job (`lithium-provisioner`, bun, pinned) uses it to upsert, by
name, the API resource + `tin` scope, roles `tin`/`admin`/`owner`, apps `nitrite-site`,
`nitrite-tin`, `nitrite-helium` and the custom JWT `roles` claim (RUNBOOK 6).

**Delivery: an in-cluster Secret, not SSM.** The app creds are MADE in the cluster, so they
stay there, like the CNPG users and cache passwords: the Job writes `nitrite-logto-apps`,
and the consumer ExternalSecrets read it through the `local` store. Rejected: the Job
writing SSM through a Pod Identity role. That needs a new IAM role with `ssm:PutParameter`
(cloud change), terraform and the Job would both own the same parameters, and the values
would make a round trip out of the cluster and back for nothing. The `logto.*` SOPS keys,
terraform variables and their 7 SSM parameters are removed.

- **Argo never renders `nitrite-logto-apps`.** (First try: Argo rendered it with
  `__UNSET__` and ignored its data via `ignoreDifferences` + `RespectIgnoreDifferences`.
  On the live cluster a second sync still re-applied the placeholders, which the
  provisioner then had to rewrite, rolling zinc/argon. In kind it held, so it depends on
  timing/cache: not a safe base.) Now a Sync hook Job at wave −1 (`lithium-logto-apps-seed`,
  same script, `seed` mode) creates it with `__UNSET__` ONLY IF MISSING, so nothing waits on
  Logto, and never touches existing data. It also dropped Argo's tracking annotation from the
  old Argo-rendered Secret (one-time; its live `Prune=false` stopped the prune). Every sync is
  a pure read of that Secret (proved in kind with Argo CD v3.6.6, see PR).
- The Job may get/patch that one Secret by name, patch the consumer ExternalSecrets, and
  create Secrets. RBAC cannot pin a name on create, and a free create could mint a
  service-account token, so a ValidatingAdmissionPolicy lets this SA create ONLY an Opaque
  Secret named `nitrite-logto-apps` in `nitrite`. A second policy limits its ExternalSecret
  patches to the `force-sync` annotation.
- On a change it force-syncs the consumer ExternalSecrets; Reloader rolls zinc/argon. tin is
  never rolled (fence). A rerun with nothing to change writes nothing.
- Admin/owner role assignment to real people stays a human act.
- Sign-in experience as code too: `signInMode` from ONE env value per env (`SIGN_IN_MODE` in the
  provisioner Job). **Owner decision 2026-12-17: sign-up OPEN on prod** (`SignInAndRegister`;
  username + password, Terms ticked in Logto, first sign-in auto-creates the zinc profile via argon
  `AUTO_ONBOARDING`); **staging opened too on 2026-12-19** (closed, it sent no code to a new email and refused new Google accounts). Brand colour
  from argon's palette; "SnatcherSeal" as `nitrite-site`'s display name. No users are created.

## D19 Staging + prod on raichu-emerald — DECIDED (owner ruling + lead, 2026-12-16)

Two environments on one cluster: namespace `nitrite` = **prod** (unchanged, live) and
`nitrite-staging` = **staging**, a full independent stack. Every change goes to staging,
is verified there, then prod. Table and procedures: RUNBOOK "Environments".

- **Layout: base + overlay.** `gitops/nitrite/**` stays as it is and IS prod; staging is
  kustomize overlays and Helm value files layered on top (`gitops/nitrite-staging/**`).
  Rejected: copying the tree (drift) and moving prod into an overlay too (renames live
  objects, big diff for no gain). Shared files reach both envs on merge, so a config change
  is staged in the staging override first and moved into the base after it is verified.
- **Argo: per-env Application files, not an ApplicationSet.** An ApplicationSet cannot keep
  the data → lithium → zinc → rest waves between its generated apps. Staging hangs under one
  parent app at root wave 10, after every prod wave, so it can never block prod. Staging
  auto-syncs except tin.
- **TLS: a second ACM certificate**, not more SANs on prod's. Changing SANs replaces the cert
  the ALB is serving; a separate cert means the prod cert gets no diff at all. Same ALB
  (ingress group `nitrite`), picked by SNI.
- **Secrets:** own SSM tree `/nitrite-staging/raichu` + store `aws-ssm-staging`, own generated
  keys; the same ESO controller (both stores are namespace- and prefix-bound). The two
  lithium-provisioner admission policies cover both SAs, each held to its own namespace.
- **KTMB (owner, 2026-12-16):** KTMB allows ONE session per account, so never two envs on one.
  Until launch PROD is the test bed (Airwallex sandbox + the current account `ktmb.*`) and
  staging's KTMB modules are off. At launch prod moves to a new account (`ktmb_prod.*`, its
  loginer logs the old one out) and staging takes `ktmb.*`. (Earlier drafts gave staging the
  current account at once; prod then held the session and staging was rejected.)
- **Airwallex:** staging uses the sandbox keys permanently; prod uses them until launch (live
  keys: launch PR). The webhook stays on prod's `api.` host.
- **Staging Postgres = prod setup** (owner 2026-12-25: "production the exact same setup as staging, just larger"): 2 copies, WAL archive + daily backup in its OWN bucket, kept 3 days (was: no backups, 1 copy). Cost: +$1.55 a month for the second copies' disks, plus their CPU/memory asks (COST.md).
- Same landscape (`raichu`) for both: the env is the namespace. DurianCloud maps staging to
  its own landscape at the move (MIGRATION).

## D20 Single AZ: nodes, volumes and NAT in ap-southeast-1b — DECIDED (owner order, 2026-12-18)

Owner: "make sure it is single AZ. i dont want to pay for multi-az cost". Every worker
node (NodePool zone requirement), every new volume (StorageClass `allowedTopologies`)
and the NAT gateway (`var.primary_az`) live in **ap-southeast-1b**, where the prod
databases were. 1a keeps only the subnets EKS and the ALB require (free). The built-in
`system` pool cannot be edited (AWS), so our pool has weight 100 and Argo CD (the only
pods that tolerate `system`) is pinned to 1b. Saves cross-AZ transfer (≈$1–2/month
today). Trade-off: an outage of 1b takes the whole app down (already true for the
single-instance databases). Details, the volume-move procedure and the rollout:
docs/plans/single-az.md.

## D21 Prod Postgres: primary + 1 standby, same AZ — DECIDED (owner !A155, 2026-12-18)

Prod `zinc-maindb` and `lithium-maindb` run `instances: 2` (streaming standby,
`primaryUpdateMethod: switchover`, preferred anti-affinity on hostname), both in
ap-southeast-1b (D20). A Karpenter drain (CNPG watches `karpenter.sh/disrupted`) or a
rolling update switches over in ≈5 s instead of a minutes-long restart; base backups
stay on the primary (`target: primary`). Staging stays at 1 instance, without a PDB. Cost ≈ +$1.44/month
(15 GiB gp3), nodes usually unchanged. Details and rehearsal: docs/plans/cnpg-standby.md.
