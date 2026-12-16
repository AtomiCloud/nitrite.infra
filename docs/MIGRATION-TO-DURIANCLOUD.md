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
- **Staging (D19)**: our `nitrite-staging` namespace is DurianCloud's **pikachu** (staging)
  landscape (concepts/environments.md: pikachu = staging, raichu = production). So:
  - `gitops/nitrite-staging/values/*.yaml` (the overrides on top of prod's) become the
    platform's pikachu rows; the staging image pins become Kargo's first stage (staging →
    verify → production is already the order we use).
  - SSM `/nitrite-staging/raichu/<service>/<KEY>` maps to Infisical project `nitrite`, env
    `pikachu`, folder `/<service>`; `derived.sops.yaml` `staging_<svc>.*` are its machine keys.
  - Staging hostnames `staging.`, `api.staging.`, `auth.staging.snatcherseal.com` move the
    same way as the prod ones (CNAME handoff). Staging data is disposable: no Neon import is
    needed, a fresh pikachu stack is fine.
  - KTMB: staging keeps `ktmb.*`, prod `ktmb_prod.*` (owner !A98), the same split in Infisical.

## What state exists, and how to read or move it

| State | Where | Read it with | At the move |
|---|---|---|---|
| bootstrap (bucket, lock) | `s3://nitrite-raichu-tfstate-<acct>/nitrite/raichu/bootstrap.tfstate` | `scripts/tf bootstrap state list` / `output` | stays until phase B |
| cluster (VPC, EKS, IAM, S3, ACM, SSM) | `…/nitrite/raichu/cluster.tfstate` | `scripts/tf cluster state list` | not reused (DurianCloud's cluster controller owns its clusters). Export below |
| platform (Argo CD, root app) | `…/nitrite/raichu/platform.tfstate` | `scripts/tf platform state list` | thrown away |
| user + machine secrets | `secrets/*.sops.yaml` (git) | `sops --config secrets/.sops.yaml decrypt …` (own terminal) | copied + re-keyed |
| app data | CNPG (zinc, Logto), S3 ticket PDFs, barman backups | RUNBOOK 9 | dumped + restored |
| desired cluster state | `gitops/` (git) | — | becomes platform rows |

**Preferred: do not move terraform state at all.** If DurianCloud wants to keep
something during the fallback window (the S3 buckets), it `import`s just those
resources into its own stack (`terraform import aws_s3_bucket.x snatcherseal-nitrite-raichu-store`).
Then, here, in ONE reviewed commit + apply (otherwise our next plan would try to
re-create the bucket it no longer has in state):
1. Set `default = ["store"]` for `handed_over_buckets` (`terraform/cluster/s3.tf`).
   The bucket and its sub-resources leave this configuration. IAM grants and the
   `store_bucket` output keep working: they are built from the name.
2. Remove it and its sub-resources from our state (each is `…this["store"]`):
   ```bash
   for r in aws_s3_bucket aws_s3_bucket_versioning aws_s3_bucket_server_side_encryption_configuration \
            aws_s3_bucket_public_access_block aws_s3_bucket_ownership_controls \
            aws_s3_bucket_lifecycle_configuration aws_s3_bucket_policy; do
     scripts/tf cluster state rm "$r.this[\"store\"]"
   done
   scripts/tf cluster plan     # must show NO S3 changes
   ```
Then neither side can destroy what the other owns, and Phase B's
`-target=aws_s3_bucket.this` no longer reaches the handed-over bucket.

**If a whole stack must move to a DurianCloud backend anyway.** After the move,
`scripts/tf` must no longer be used for that stack: it writes our `backend.hcl` and
passes `-reconfigure`, which would point it back at our bucket. Run Terraform
through `tfenv` instead, so the SOPS variables still reach it. `tfenv` DECRYPTS
`secrets/*.sops.yaml`, so whoever runs these must hold a key that is still a
recipient. Order:
- **Before cutover step 2.5** (our recipients still present): run it with OUR age key.
- **After step 2.5** (only DurianCloud's recipients left): run it with DURIANCLOUD's
  age key. Ours no longer decrypts, so `tfenv` stops before Terraform starts.

All of these run inside `scripts/ss` for the AWS credentials:

```bash
scripts/ss bash -c 'cd terraform/<stack> && terraform state pull > /secure/place/<stack>.tfstate'   # private; holds secrets
# replace terraform/<stack>/backend.hcl with DurianCloud's backend config (R2/S3, its own key)
scripts/ss bun scripts/secrets/tfenv.ts -- terraform -chdir=terraform/<stack> init -migrate-state -backend-config=<durian backend.hcl>
scripts/ss bun scripts/secrets/tfenv.ts -- terraform -chdir=terraform/<stack> plan   # must show NO changes
```

**What to export before teardown.** Never export `terraform output -json` as a
whole: it prints the sensitive `derived_secrets` (the zinc and tin keys) in
plaintext.
- Both `*.sops.yaml` files. They are already in git and hold every secret, encrypted.
- The non-sensitive outputs, **by name**, one at a time:
  ```bash
  for o in cluster_name region vpc_id nat_public_ip store_bucket backup_bucket ssm_prefix brand_hostnames; do
    echo "$o = $(scripts/tf cluster output -json "$o")"
  done > cluster-outputs.txt     # keep it private anyway (internal infra details)
  ```
- The pg dumps and barman backups (RUNBOOK 9).
- The three state files (`state pull`), kept **private** for the fallback window. They hold every secret in plaintext.

## Cutover (the DurianCloud "gem" model, ARCHITECTURE §2/§4)

1. DurianCloud brings up its raichu serving cluster, or adds nitrite to an existing one. Its
   cluster controller owns VPC/EKS. Nothing from `terraform/cluster` is reused.
2. **Secrets (SOPS → DurianCloud).** Every value is in the two SOPS files, so nothing has to be read out of AWS by hand.
   1. **Re-key** to DurianCloud's recipients, using a key that can decrypt today
      (our age key: SOPS is age only, D-SOPS-KMS):
      ```bash
      # add DurianCloud's age public key(s) to secrets/age.pub (keep ours until the move is done)
      bun scripts/secrets/recipients.ts          # rewrites .sops.yaml + sops updatekeys on both files
      ```
      Or copy both files into the DurianCloud repo and run `sops updatekeys -y <file>`
      against its `.sops.yaml`.
   2. Copy `secrets/secrets.sops.yaml` and `secrets/derived.sops.yaml` into the DurianCloud
      secrets dir. The namespaces stay the same: `cloudflare.*`, `ktmb.*` and `airwallex.*`,
      plus the derived `zinc.*`, `tin.*` and `argon.*`. There is no `logto.*`: the Logto
      app creds are never in SOPS (see step 5).
   3. Push the runtime values into Infisical `nitrite/raichu/<service>`, under the
      SSM-style names (the "SSM" column in `docs/SECRETS.md` is the map). Swap
      `ClusterSecretStore aws-ssm` for the cobalt Infisical store; the ExternalSecret
      keys stay. In-cluster generated ones (cache passwords, the Logto bootstrap master
      key `lithium-bootstrap-m2m`) are regenerated. The Logto APP creds are not pushed
      anywhere: the new cluster runs the same `nitrite-lithium` app (chart with
      `bootstrap.enable` + `gitops/nitrite/lithium`), whose `lithium-provisioner` Job
      reads them back out of the restored Logto DB and writes Secret
      `nitrite-logto-apps`, which the consumers read through the in-cluster `local`
      store (keep that store next to the Infisical one).
   4. **Copy the derived values EXACTLY** (`zinc.encryption_secret`,
      `tin.encryptor_key`), or encrypted data becomes unreadable. Take them from
      `derived.sops.yaml`; never generate new ones.
   5. Afterwards, drop our recipients. **First prove that BOTH files decrypt with
      ONLY DurianCloud's key.** The helper runs sops with nothing but that key (no other
      key file, no AWS credentials):
      `scripts/secrets/prove-decrypt <durian age key file>`. It must print `ok` for
      both files. Then:
      1. Delete our line from `secrets/age.pub`.
      2. Run `bun scripts/secrets/recipients.ts` (age only; re-keys both files).
      3. Commit.
      4. Rotate what the old cluster could read, and DELIVER each new value before
         the new cluster needs it. For every rotated value: write it into both SOPS
         files (`bun scripts/secrets/import.ts <ns>` in the DurianCloud copy, so it is
         encrypted for DurianCloud's recipients only) AND into Infisical
         `nitrite/raichu/<service>` (step 2.3 names). Timing per value:
         - **Logto M2M secrets** (tin, helium) and the site app secret: rotate them
           INSIDE the data move, at step 4.1b: AFTER step 4.1 has stopped tin and
           helium (and put zinc in maintenance), BEFORE the step 4.2 dump. Never
           earlier: a running tin or helium still holds the old secret and would
           lose Logto access mid-operation. Rotating there adds no downtime (4.1
           already stopped them); old argon sign-in stops working at that moment,
           which is fine inside the write freeze. Rotate IN LOGTO (RUNBOOK 6
           "Rotations": add a new secret to each of the three apps, delete the old
           one). Nothing to write to SOPS or Infisical: the dump carries the new
           secrets, and the new cluster's `lithium-provisioner` delivers them (step 5).
         - **Airwallex demo keys**: rotate any time before the new cluster starts zinc.
         - **Cloudflare token**: make a NEW token for DurianCloud before its cluster
           starts (its own DNS controller and cert-manager DNS-01 need it). Revoke OUR
           old token only after step 7, once our external-dns is stopped and deleted.
3. **Dependencies** become `PlatformDependency` CRs (`delivery: external`):
   - Postgres → **Neon** (zinc `maindb`, lithium `maindb`).
   - Redis-likes → **Upstash** (zinc streamcache/KV, tin livecache; the maincache starts empty).
   - Ticket PDFs → **Tigris** (or keep S3 if the platform allows).
4. **Data move** (short write freeze; the buyer is off anyway):
   1. Scale tin and helium to 0. Put zinc in maintenance (or scale it to 0).
      **4.1b:** only now rotate the Logto M2M secrets (tin, helium) and the site app
      secret, in Logto (step 2.5.4). Logto itself keeps running; only its clients
      are stopped.
   2. `pg_dump -Fc` zinc (`nitrite-zinc`) and Logto (`logto`) from CNPG, then
      `pg_restore` into the Neon branches. Or restore the latest barman base
      backup + WAL from `s3://<backup bucket>/cnpg/…` into a CNPG cluster and dump from there.
   3. Copy the ticket PDFs: `aws s3 sync s3://<store bucket> <tigris bucket>`. Object keys are unchanged.
   4. Streams/KV: drain the queues first (cdc/poller idle). The Dragonfly
      snapshots are disposable. Queued `Reserver` items are just expired holds.
5. **Logto**: the same DB contents give the same users, app ids and the same issuer URL
   (hostname unchanged). The M2M and site app secrets are the ROTATED ones (step 2.5.4,
   rotated at step 4.1b, before the dump). On the new cluster the chart's bootstrap Job
   seeds a NEW master M2M (its key is regenerated there), and `lithium-provisioner`
   adopts the restored apps and roles BY NAME (no duplicates), reads their current
   secrets and writes `nitrite-logto-apps`. So consumers get the rotated values with no
   hand step; Reloader rolls zinc/argon, tin starts with them when it is synced.
   Without a Logto DB restore (an empty Logto) the provisioner creates fresh apps with
   new ids instead; that works the same for the services, but users and their roles
   would be lost, so always restore the Logto DB in a move.
6. **Dark-verify** the new cluster on its per-cluster ops name
   (`*.<mark>.raichu.cluster.durian.cloud`).
7. **Traffic flip**:
   - Brand: **our external-dns** writes the four `snatcherseal.com` CNAMEs (Cloudflare, TTL 60;
     TXT owner `raichu-emerald`, records `_extdns.cname.<name>`). Hand over the
     records AND their ownership in one step:
     1. **Stop ours through Git, in two commits, and verify in between.** The root
        Application self-heals, so a live `kubectl` change would be reverted, and ours
        would write DNS again.
        1. Commit 1: set `replicaCount: 0` in the `external-dns` Application
           (`gitops/clusters/raichu-emerald/platform.yaml`) and push. Then verify it is
           really stopped:
           `scripts/ss kubectl -n external-dns get deploy external-dns -o jsonpath='{.spec.replicas} {.status.replicas}'`
           must print `0` (and no pods: `scripts/ss kubectl -n external-dns get pods -l app.kubernetes.io/name=external-dns`).
        2. Only then (after step 2 below) do commit 2: delete the Application from
           `platform.yaml`. It carries `resources-finalizer.argocd.argoproj.io`, so Argo CD
           deletes the (already stopped) Deployment with it instead of orphaning a running one.
        With `policy: sync`, a stopped or removed controller never deletes records;
        only a deleted Ingress seen by a RUNNING controller would.
     2. **Hand over ownership with the records.** A TXT-registry controller only
        touches names whose TXT owner matches its own id. If you only delete our TXTs,
        the CNAMEs are left unowned and the new controller may skip them forever.
        Do one of:
        - **Same tool (external-dns)**: start DurianCloud's controller ONCE with
          `--txt-owner-id=raichu-emerald` and `--txt-prefix=_extdns.%{record_type}.` (our values).
          It then owns and repoints the names. Switch it to its own id afterwards with its
          owner-migration flag, or by rewriting the TXT values.
        - **Any other controller**: in Cloudflare, in one sitting, point the four
          CNAMEs at the new LB and delete our four `_extdns.cname.*` TXT records.
          Then register the names in the new controller.
     3. Check: `dig +short CNAME api.snatcherseal.com` shows the new LB. Terraform here
        owns only the ACM validation records, so a later destroy here cannot touch the brand names.
   - LPSM aliases: the DurianCloud traffic controller takes over the
     `*.nitrite.raichu` gray-zone records (sole writer). Remove any hand-made alias
     CNAMEs at the same moment.
   - The new cluster needs a certificate for the brand names: ACM, or cert-manager
     DNS-01 with a Cloudflare token (a new one; see 2.5).
8. Drain, then tear this cluster down (RUNBOOK step 10 phase A, with DNS gate 4b(ii):
   the brand records stay). Keep the S3
   buckets ~30 days as a fallback, then phase B.

## What moves

| Item | To |
|---|---|
| Service charts (`nitrite.*` repos) | unchanged |
| `gitops/nitrite/values/*.yaml` | platform raichu rows (minus AWS-specific bits) |
| `gitops/nitrite-staging/values/*.yaml` | platform pikachu (staging) rows, layered the same way |
| `gitops/charts/argon` | `nitrite.argon` repo (G3) |
| `secrets/secrets.sops.yaml`, `secrets/derived.sops.yaml` | DurianCloud secrets dir, re-keyed; runtime values → Infisical `nitrite`/`raichu` |
| Postgres data (zinc, Logto) | Neon via `pg_dump`/`pg_restore` |
| Ticket PDFs | Tigris (or S3) via sync |
| DNS names | brand CNAMEs (Cloudflare) handed from our external-dns to DurianCloud's; LPSM aliases → DurianCloud traffic controller |
| `scripts/secrets/*` | nothing to move: primordial's `cli/lib/sops.ts` + `secrets-contract.ts` do the same job |

## What gets thrown away

- `terraform/` entirely: VPC, EKS Auto Mode, IAM roles, pod-identity bindings, NAT,
  ACM, SSM, Argo CD. DurianCloud's cluster controller provisions through provider APIs.
- The bootstrap state bucket and lock table (after phase B).
- Argo CD on this cluster (DurianCloud's Argo CD + Kargo live on Primordial).
- `gitops/platform/*`: the NodePool, StorageClass, ALB IngressClass, external-dns and
  ACM TLS. DurianCloud uses kgateway + cert-manager DNS-01 + an NLB with fixed IPs.
- CNPG clusters, Dragonfly instances and barman backups (after the fallback window).
- `scripts/ss`, `scripts/tf`, `scripts/up`, `scripts/kubeconfig`, `scripts/set-image-tags`.
- The ACM certificates (after the brand records point elsewhere).
- Ingress objects in our values. The charts will need Gateway-API routes for kgateway; that work belongs to the charts, not here.
