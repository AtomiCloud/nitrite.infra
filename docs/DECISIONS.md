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

## D2 Cluster mark = `emerald` → cluster `raichu-emerald` — OWNER

- A physical cluster is landscape × mark; the mark names the provider family.
  `opal` is the DOKS mark (`design/lens-t3-crs.md`); `ruby` is BunnyBooker's
  production. Terraform refuses both.
- `emerald` is a proposal. The corpus has no AWS mark registry. Owner: confirm or
  give the AWS mark (`mark` variable).

## D3 EKS Auto Mode, 1.37, standard support only — DECIDED (owner chose Auto Mode)

- Auto Mode is DurianCloud's locked EKS direction (ARCHITECTURE §3, S11). It
  brings Karpenter, the LB controller, EBS CSI, VPC CNI, CoreDNS and Pod Identity.
  So there are no node groups, add-ons, IRSA/OIDC or LB-controller chart.
- 1.37 is the newest EKS standard-support version (AWS docs, 2026-12-15).
  `upgrade_policy = STANDARD`, so the cluster never slides into extended support,
  which costs 6× more.
- Only the built-in `system` pool is on. All workloads land on one custom
  NodePool `nitrite`: amd64 on-demand t/m/c, 2–4 vCPU, hard cap 12 vCPU / 48 GiB.
- S11 caveat: fixed-IP NLB with EIP allocations under Auto Mode is still
  unproven. We do not need it: an ALB with a DNS name (D6) is enough here.

## D4 Network: 2 AZs, public + private, ONE NAT — DECIDED (owner chose)

- `10.80.0.0/16`; public /24 ×2 (ALB, NAT), private /20 ×2 (nodes + pods take
  VPC IPs). Free S3 gateway endpoint, so backups and tickets skip NAT charges.
- If the NAT's AZ fails, the other AZ has no egress. That is the accepted cost cut.
- All egress (KTMB, Airwallex) leaves from one EIP (`terraform output nat_public_ip`).

## D5 Hostnames / domain — OWNER (recommendation below)

Recommendation: use the DurianCloud names **now**:
`api.zinc.nitrite.raichu.cluster.durian.cloud`, `web.argon.…`, `auth.lithium.…`.
Then nothing user-facing changes at migration (Logto issuer, redirect URIs,
Airwallex webhook URL).

- Cost: the owner adds CNAMEs by hand at both Cloudflare and Route 53 (owner
  ruling 17 Nov 2026), until DurianCloud's traffic controller takes those names over.
- A SnatcherSeal brand domain can later CNAME to the same ALB. Add its names to
  `public_hostnames` and the Logto redirect URIs.

## D6 TLS + ingress: ALB (Auto Mode) + ACM, no cert-manager issuer, no Cloudflare tunnel — DECIDED

| Option | Verdict |
|---|---|
| **ALB via Auto Mode + ACM cert** | **chosen.** No extra pods, free auto-renewing certs, works with the charts' plain `Ingress` (only `className` changes). One shared ALB (IngressClassParams group `nitrite`). |
| NLB + in-cluster gateway + cert-manager DNS-01 | This is the DurianCloud end-state (kgateway at "platinum"). It needs a gateway, DNS API tokens and Gateway-API routes the charts don't have yet. Revisit at migration. |
| Cloudflare tunnel | Rejected: DurianCloud rule "tunnels are private/admin only; every serving cluster sits behind a provider cloud LB" (ARCHITECTURE §3). |

- cert-manager IS installed, but only because the CNPG barman-cloud backup
  plugin needs it for internal mTLS.
- ingress-nginx is avoided (retired upstream in 2026). The charts' `nginx` class is replaced by `alb`.

## D7 Where this repo lives — OWNER

Argo CD must read this repo over the network. Recommendation: **private**
`AtomiCloud/nitrite.infra`, with a read-only deploy key held as
`fy secret SNATCHERSEAL_ARGOCD_DEPLOY_KEY`. Keep it private, not public like the
service repos: after `scripts/fill-gitops` it holds the AWS account id (in bucket names) and the ACM ARN.

## D8 Images: GHCR, not ECR — DECIDED; how to publish — OWNER

- **GHCR**: the charts already point at `ghcr.io/atomicloud/nitrite.<svc>/…`,
  public packages pull for free, there is no push pipeline to build and no ECR
  storage bill. ECR would also need VPC interface endpoints (~$29/mo for 2
  endpoints × 2 AZs) to avoid NAT charges.
- Pulls go through the NAT ($0.059/GB; a few GB/month).
- **Nothing is published today** (GitHub Actions are disabled). Owner picks one:
  (a) the lead builds and pushes locally with a `write:packages` token
  (`fy secret SNATCHERSEAL_GHCR_PUSH_TOKEN`), or (b) enable a publish-only
  workflow per repo. If the packages are private, add an image pull secret.

## D9 KTMB egress from AWS — OWNER

The robot account calls KTMB from the NAT EIP (an AWS Singapore IP). If KTMB
blocks or rate-limits cloud IPs, tin needs `ATOMI_KTMB__PROXY` (left unwired;
see `docs/SECRETS.md` §5). Owner: was BunnyBooker using a proxy?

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

- Three kinds of secret are kept apart (`docs/SECRETS.md`): generated by Terraform,
  owner-supplied via `fy secret` → `scripts/sync-secrets`, and in-cluster generated
  (CNPG users, cache passwords; these never leave the cluster).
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
