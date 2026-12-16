# Moving SnatcherSeal into DurianCloud

Goal: SnatcherSeal becomes ordinary DurianCloud infrastructure:
- platform `nitrite` rows in the fleet registry,
- served by DurianCloud's registered `raichu` cluster(s),
- secrets in Infisical,
- data on the platform's external vendors.

This starter cluster was built so the move is mostly a re-point, not a rewrite.
Everything here is code with state in one place, so "where are we" is always readable from the repo plus two state objects.

## What already lines up (no change at the move)

- **LPSM coordinate**: landscape `raichu`, platform `nitrite`, services
  `zinc|argon|tin|helium|lithium`, modules as in the pod labels.
- **Brand hostnames**: `snatcherseal.com`, `www.`, `auth.` and `api.` (Cloudflare) are
  the only names that users, the Logto issuer (`https://auth.snatcherseal.com/oidc`),
  OIDC redirect URIs, M2M clients and the Airwallex webhook know. None of those
  change; only four CNAMEs move.
- **LPSM alias hostnames** `<module>.<service>.nitrite.raichu.cluster.durian.cloud`
  (ARCHITECTURE §2) are DurianCloud's own names. On DurianCloud the traffic
  controller derives them, with no change on our side.
- **Pod labels** `durian.cloud/*`: Alloy picks them up as-is (observability.md §2).
- **Secret source**: already SOPS in the DurianCloud/primordial layout:
  - `secrets/secrets.sops.yaml`: user secrets, `<ns>.<key>`.
  - `secrets/derived.sops.yaml`: machine secrets, from terraform outputs.
  - `*.dec.yaml` working copies are gitignored.
  - Same `<ns>.<key>` → `TF_VAR_<ns>_<key>` contract, and the same "no lookahead `encrypted_regex`" rule.

  Moving means copying the two files and re-keying them (below).
- **Secret shape in the cluster**: ESO + one env Secret per service, with the same keys. SSM
  `/nitrite/raichu/<service>/<KEY>` maps 1:1 to Infisical project `nitrite`,
  env `raichu`, folder `/<service>`.
- **Service charts and values**: same charts. Our values files become the
  platform's raichu rows (Kargo pins replace `scripts/set-image-tags`).

## What state exists, and how to read or move it

| State | Where | Read it with | At the move |
|---|---|---|---|
| bootstrap (bucket, lock, SOPS KMS key) | `s3://nitrite-raichu-tfstate-<acct>/nitrite/raichu/bootstrap.tfstate` | `scripts/tf bootstrap state list` / `output` | stays until phase B |
| cluster (VPC, EKS, IAM, S3, ACM, SSM) | `…/nitrite/raichu/cluster.tfstate` | `scripts/tf cluster state list` | not reused (DurianCloud's cluster controller owns its clusters). Export below |
| platform (Argo CD, root app) | `…/nitrite/raichu/platform.tfstate` | `scripts/tf platform state list` | thrown away |
| user + machine secrets | `secrets/*.sops.yaml` (git) | `sops --config secrets/.sops.yaml decrypt …` (own terminal) | copied + re-keyed |
| app data | CNPG (zinc, Logto), S3 ticket PDFs, barman backups | RUNBOOK 9 | dumped + restored |
| desired cluster state | `gitops/` (git) | — | becomes platform rows |

**Moving the terraform state to a DurianCloud backend.** Only do this if some stack
is kept for a while, e.g. the S3 buckets during the fallback window. For each kept stack:

```bash
scripts/tf <stack> state pull > <stack>.tfstate        # private; holds secrets, never commit
# write the DurianCloud backend block (R2/S3, its own key) into terraform/<stack>/backend_override.tf
terraform -chdir=terraform/<stack> init -migrate-state -backend-config=<durian backend.hcl>
terraform -chdir=terraform/<stack> plan                 # must show no changes
```

Rather than keep `cluster` alive, DurianCloud can `import` just the buckets into its own
stack (`terraform import aws_s3_bucket.x snatcherseal-nitrite-raichu-store`) and we
`terraform state rm` them here. Then neither side can destroy what the other owns.

**What to export before teardown.**
- Both `*.sops.yaml` files. They are already in git.
- `scripts/tf cluster output -json` (non-sensitive: bucket names, NAT IP, cert ARNs).
- The pg dumps and barman backups (RUNBOOK 9).
- The three state files (`state pull`), kept private for the fallback window.

## Cutover (the DurianCloud "gem" model, ARCHITECTURE §2/§4)

1. DurianCloud brings up its raichu serving cluster, or adds nitrite to an existing one. Its
   cluster controller owns VPC/EKS. Nothing from `terraform/cluster` is reused.
2. **Secrets (SOPS → DurianCloud).** Every value is in the two SOPS files, so nothing has to be read out of AWS by hand.
   1. **Re-key** to DurianCloud's recipients, using a key that can decrypt today
      (our age key, or KMS):
      ```bash
      # add DurianCloud's age public key(s) to secrets/age.pub (keep ours until the move is done)
      bun scripts/secrets/recipients.ts          # rewrites .sops.yaml + sops updatekeys on both files
      ```
      Or copy both files into the DurianCloud repo and run `sops updatekeys -y <file>`
      against its `.sops.yaml`.
   2. Copy `secrets/secrets.sops.yaml` and `secrets/derived.sops.yaml` into the DurianCloud
      secrets dir. The namespaces stay the same: `cloudflare.*`, `ktmb.*`, `airwallex.*` and
      `logto.*`, plus the derived `zinc.*`, `tin.*` and `argon.*`.
   3. Push the runtime values into Infisical `nitrite/raichu/<service>`, under the
      SSM-style names (the "SSM" column in `docs/SECRETS.md` is the map). Swap
      `ClusterSecretStore aws-ssm` for the cobalt Infisical store; the ExternalSecret
      keys stay. In-cluster generated ones (cache passwords) are regenerated.
   4. **Copy the derived values EXACTLY** (`zinc.encryption_secret`,
      `tin.encryptor_key`), or encrypted data becomes unreadable. Take them from
      `derived.sops.yaml`; never generate new ones.
   5. Afterwards, drop our age key and the KMS key from the recipients (`updatekeys`
      again). Then rotate what the old cluster could read: the Cloudflare token, the
      Logto M2M secrets and the Airwallex demo keys.
3. **Dependencies** become `PlatformDependency` CRs (`delivery: external`):
   - Postgres → **Neon** (zinc `maindb`, lithium `maindb`).
   - Redis-likes → **Upstash** (zinc streamcache/KV, tin livecache; the maincache starts empty).
   - Ticket PDFs → **Tigris** (or keep S3 if the platform allows).
4. **Data move** (short write freeze; the buyer is off anyway):
   1. Scale tin and helium to 0. Put zinc in maintenance (or scale it to 0).
   2. `pg_dump -Fc` zinc (`nitrite-zinc`) and Logto (`logto`) from CNPG, then
      `pg_restore` into the Neon branches. Or restore the latest barman base
      backup + WAL from `s3://<backup bucket>/cnpg/…` into a CNPG cluster and dump from there.
   3. Copy the ticket PDFs: `aws s3 sync s3://<store bucket> <tigris bucket>`. Object keys are unchanged.
   4. Streams/KV: drain the queues first (cdc/poller idle). The Dragonfly
      snapshots are disposable. Queued `Reserver` items are just expired holds.
5. **Logto**: the same DB contents give the same users, app ids and secrets, and the same
   issuer URL (hostname unchanged), so no client needs re-config.
6. **Dark-verify** the new cluster on its per-cluster ops name
   (`*.<mark>.raichu.cluster.durian.cloud`).
7. **Traffic flip**:
   - Brand: **our external-dns** writes the four `snatcherseal.com` CNAMEs (Cloudflare, TTL 60;
     TXT owner `raichu-emerald`). To hand them over:
     1. Stop ours so it neither fights nor deletes. Turn off auto-sync on the Argo CD
        Application `external-dns`, then scale `deploy/external-dns` in namespace
        `external-dns` to 0.
     2. Let DurianCloud's DNS controller point the names at its LB. If that is also
        external-dns, delete our `_extdns.*` TXT records so its owner id can claim them.
     3. Terraform here owns only the ACM validation records, so a later destroy
        here cannot delete the brand names.
   - LPSM aliases: the DurianCloud traffic controller takes over the
     `*.nitrite.raichu` gray-zone records (sole writer). Remove any hand-made alias
     CNAMEs at the same moment.
   - The new cluster needs a certificate for the brand names: ACM, or cert-manager
     DNS-01 with a Cloudflare token (a new one; see 2.5).
8. Drain, then tear this cluster down (RUNBOOK step 10 phase A). Keep the S3
   buckets ~30 days as a fallback, then phase B.

## What moves

| Item | To |
|---|---|
| Service charts (`nitrite.*` repos) | unchanged |
| `gitops/nitrite/values/*.yaml` | platform raichu rows (minus AWS-specific bits) |
| `gitops/charts/argon` | `nitrite.argon` repo (G3) |
| `secrets/secrets.sops.yaml`, `secrets/derived.sops.yaml` | DurianCloud secrets dir, re-keyed; runtime values → Infisical `nitrite`/`raichu` |
| Postgres data (zinc, Logto) | Neon via `pg_dump`/`pg_restore` |
| Ticket PDFs | Tigris (or S3) via sync |
| DNS names | brand CNAMEs (Cloudflare) handed from our external-dns to DurianCloud's; LPSM aliases → DurianCloud traffic controller |
| `scripts/secrets/*` | nothing to move: primordial's `cli/lib/sops.ts` + `secrets-contract.ts` do the same job |

## What gets thrown away

- `terraform/` entirely: VPC, EKS Auto Mode, IAM roles, pod-identity bindings, NAT,
  ACM, SSM, Argo CD. DurianCloud's cluster controller provisions through provider APIs.
- The bootstrap state bucket, lock table and SOPS KMS key (after phase B, once no file is encrypted to it).
- Argo CD on this cluster (DurianCloud's Argo CD + Kargo live on Primordial).
- `gitops/platform/*`: the NodePool, StorageClass, ALB IngressClass, external-dns and
  ACM TLS. DurianCloud uses kgateway + cert-manager DNS-01 + an NLB with fixed IPs.
- CNPG clusters, Dragonfly instances and barman backups (after the fallback window).
- `scripts/ss`, `scripts/tf`, `scripts/up`, `scripts/kubeconfig`, `scripts/set-image-tags`.
- The ACM certificates (after the brand records point elsewhere).
- Ingress objects in our values. The charts will need Gateway-API routes for kgateway; that work belongs to the charts, not here.
