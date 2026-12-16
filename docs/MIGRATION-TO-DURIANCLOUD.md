# Moving SnatcherSeal into DurianCloud

Goal: SnatcherSeal becomes ordinary DurianCloud infrastructure. That means
platform `nitrite` rows in the fleet registry, served by DurianCloud's
registered `raichu` cluster(s), with secrets in Infisical and data on the
platform's external vendors. This starter cluster was built so that move is
mostly a re-point, not a rewrite.

## What already lines up (no change at the move)

- **LPSM coordinate**: landscape `raichu`, platform `nitrite`, services
  `zinc|argon|tin|helium|lithium`, modules as in the pod labels.
- **Brand hostnames** `snatcherseal.com`, `www.`, `auth.`, `api.` (Cloudflare) are
  the only names users, the Logto issuer (`https://auth.snatcherseal.com/oidc`),
  OIDC redirect URIs, M2M clients and the Airwallex webhook know. They move by
  re-pointing four CNAMEs, so none of those change.
- **LPSM alias hostnames** `<module>.<service>.nitrite.raichu.cluster.durian.cloud`
  (ARCHITECTURE §2) are DurianCloud's own names; on DurianCloud they are
  derived by the traffic controller with no change on our side.
- **Pod labels** `durian.cloud/*` → Alloy picks them up as-is (observability.md §2).
- **Secret shape**: ESO + one env Secret per service with the same keys. SSM
  `/nitrite/raichu/<service>/<KEY>` maps 1:1 to Infisical project `nitrite`,
  env `raichu`, folder `/<service>`.
- **Service charts and values**: same charts. Our values files become the
  platform's raichu rows (Kargo pins replace `scripts/set-image-tags`).

## Cutover (the DurianCloud "gem" model, ARCHITECTURE §2/§4)

1. DurianCloud brings up its raichu serving cluster (or adds nitrite to it). Its
   cluster controller owns VPC/EKS. Nothing from `terraform/cluster` is reused.
2. **Secrets**: copy every SSM parameter into Infisical `nitrite/raichu/<service>`.
   Swap `ClusterSecretStore aws-ssm` for the cobalt Infisical store; the
   ExternalSecret keys stay. In-cluster generated ones (cache passwords) are
   regenerated. **Copy `zinc/ATOMI_Encryption__Secret` and
   `tin/ATOMI_ENCRYPTOR__KEY` exactly**, or encrypted data becomes unreadable.
3. **Dependencies** become `PlatformDependency` CRs (`delivery: external`):
   - Postgres → **Neon** (zinc `maindb`, lithium `maindb`).
   - Redis-likes → **Upstash** (zinc streamcache/KV, tin livecache; the maincache starts empty).
   - Ticket PDFs → **Tigris** (or keep S3 if the platform allows).
4. **Data move** (short write freeze; buyer is off anyway):
   1. Scale tin + helium to 0. Put zinc in maintenance (or scale to 0).
   2. `pg_dump -Fc` zinc (`nitrite-zinc`) and Logto (`logto`) from CNPG →
      `pg_restore` into the Neon branches. Or restore the latest barman base
      backup + WAL from `s3://<backup bucket>/cnpg/…` into a CNPG cluster and dump from there.
   3. Copy ticket PDFs: `aws s3 sync s3://<store bucket> <tigris bucket>`. Object keys are unchanged.
   4. Streams/KV: drain the queues first (cdc/poller idle). The Dragonfly
      snapshots are disposable. Queued `Reserver` items are just expired holds.
5. **Logto**: same DB contents → same users, app ids and secrets, and the same
   issuer URL (hostname unchanged), so no client re-config.
6. **Dark-verify** the new cluster on its per-cluster ops name
   (`*.<mark>.raichu.cluster.durian.cloud`).
7. **Traffic flip**:
   - brand: re-point the four `snatcherseal.com` CNAMEs (Cloudflare, TTL 60) to the
     DurianCloud raichu LB. Either set `alb_dns_name` to that LB here or move the
     records into DurianCloud's DNS management, and remove them from this Terraform
     with `terraform state rm` so a destroy here cannot delete them.
   - LPSM aliases: the DurianCloud traffic controller takes over the
     `*.nitrite.raichu` gray-zone records (sole writer). Remove any hand-made alias CNAMEs at the same moment.
   - The new cluster needs a certificate for the brand names: ACM, or cert-manager
     DNS-01 with the same Cloudflare token.
8. Drain, then tear this cluster down (RUNBOOK step 12 phase A). Keep the S3
   buckets ~30 days as a fallback, then phase B.

## What moves

| Item | To |
|---|---|
| Service charts (`nitrite.*` repos) | unchanged |
| `gitops/nitrite/values/*.yaml` | platform raichu rows (minus AWS-specific bits) |
| `gitops/charts/argon` | `nitrite.argon` repo (G3) |
| SSM parameters | Infisical `nitrite`/`raichu` |
| Postgres data (zinc, Logto) | Neon via `pg_dump`/`pg_restore` |
| Ticket PDFs | Tigris (or S3) via sync |
| DNS names | brand CNAMEs (Cloudflare) re-pointed to the new LB; LPSM aliases → DurianCloud traffic controller |
| The SnatcherSeal KTMB robot account + Airwallex demo keys | Infisical (same `fy secret` values) |

## What gets thrown away

- `terraform/` entirely (VPC, EKS Auto Mode, IAM roles, pod-identity bindings,
  NAT, ACM, IAM user for zinc S3). DurianCloud's cluster controller provisions via provider APIs.
- The bootstrap state bucket + lock table (after phase B).
- Argo CD on this cluster (DurianCloud's Argo CD + Kargo live on Primordial).
- `gitops/platform/*`: the NodePool, StorageClass, ALB IngressClass and ACM
  TLS. DurianCloud uses kgateway + cert-manager DNS-01 + an NLB with fixed IPs.
- CNPG clusters, Dragonfly instances, barman backups (after the fallback window).
- `scripts/ss`, `scripts/sync-secrets`, `scripts/set-image-tags`.
- The ACM certificates (after the brand records point elsewhere).
- Ingress objects in our values (the charts will need Gateway-API routes for kgateway; that work belongs to the charts, not here).
