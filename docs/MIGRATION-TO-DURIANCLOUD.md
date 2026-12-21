# Moving SnatcherSeal into DurianCloud

Goal: SnatcherSeal becomes ordinary DurianCloud infrastructure:
- platform `nitrite` rows in the fleet registry,
- served by DurianCloud's registered `raichu` cluster(s),
- secrets in Infisical,
- data on the platform's external vendors.

This starter cluster was built so the move is mostly a re-point, not a rewrite.
Some AWS services must be rebuilt or kept as external dependencies. The recent
additions and the remaining portability gaps are listed below.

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

  Copy and re-key both files; handle Logto app/bootstrap/generated credentials
  and SES credentials separately (below).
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
  - **zinc blocks a simple landscape rename.** Before moving staging to pikachu,
    define its approved effect policy and update zinc's landscape/SMTP validation,
    preserving recipient/notification and money fences. Until then, pikachu must
    use permitted loopback SMTP; a real relay or SES fails startup even with
    `Notification.Enabled: false` (sources under "zinc" below).
  - **Airwallex binding follows the landscape too.** zinc's
    `AirwallexEndpointPolicy.cs` requires `Payment.Airwallex.TargetLandscape` to
    equal `App.Landscape` (today `raichu`, `gitops/nitrite/values/zinc.yaml`;
    staging inherits it). Wherever `App.Landscape` changes, set `TargetLandscape`
    to the same value. Keep `Binding: sandbox`, the demo endpoint and
    `AllowLive: false`. Loopback SMTP alone does not get pikachu past startup.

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
- Both `*.sops.yaml` files: encrypted user and persisted machine values. Separately
  handle Logto app/bootstrap/generated credentials and SES credentials (step 2).
- The non-sensitive outputs, **by name**, one at a time:
  ```bash
  for o in cluster_name region vpc_id nat_public_ip store_bucket backup_bucket ssm_prefix brand_hostnames; do
    echo "$o = $(scripts/tf cluster output -json "$o")"
  done > cluster-outputs.txt     # keep it private anyway (internal infra details)
  ```
- The pg dumps and barman backups (RUNBOOK 9), kept **private**. Logto dumps
  include connector credentials, including the old SES key.
- The three state files (`state pull`), kept **private** for the fallback window.
  Terraform state holds SSM values in plaintext; it does not hold every
  in-cluster or DB credential.

## Cutover (the DurianCloud "gem" model, ARCHITECTURE §2/§4)

1. DurianCloud brings up its raichu serving cluster, or adds nitrite to an existing one. Its
   cluster controller owns VPC/EKS. Rebuild provider infrastructure; explicitly
   hand off retained S3, SES/IAM and email DNS dependencies before teardown
   (steps 7–8).
2. **Secrets (SOPS → DurianCloud).** User and persisted machine keys are in the two
   SOPS files. In-cluster Logto app credentials are delivered by the provisioner;
   the newer Logto SES key is outside SOPS and must be replaced or handed over
   separately ("Recent additions" below).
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
         the new cluster needs it. For each rotated SOPS-managed value: update its
         entry in the appropriate SOPS file (`bun scripts/secrets/import.ts <ns>`
         in the DurianCloud copy, encrypted for DurianCloud's recipients only) AND into Infisical
         `nitrite/raichu/<service>` (step 2.3 names). Timing per value:
         - **Logto M2M secrets** (tin, helium, zinc where enabled) and the site app secret: rotate them
           INSIDE the data move, at step 4.1b: AFTER step 4.1 has stopped tin and
           helium and quiesced zinc/Logto writers, BEFORE the step 4.2 dump. Never
           earlier: a running tin or helium still holds the old secret and would
           lose Logto access mid-operation. Rotating there adds no downtime (4.1
           already stopped them); old argon sign-in stops working at that moment,
           which is fine inside the write freeze. Rotate IN LOGTO (RUNBOOK 6
           "Rotations": add a new secret to each enabled app, delete the old
           one). Nothing to write to SOPS or Infisical: the dump carries the new
           secrets, and the new cluster's `lithium-provisioner` delivers them (step 5).
         - **Airwallex demo keys**: rotate any time before the new cluster starts zinc.
         - **Logto SES key** (outside SOPS): issue a separate replacement send-only
           credential pair while the old key still works. Deliver both values
           through Infisical to `nitrite/pikachu/lithium` → `lithium-email` before
           the new provisioner runs; use a separate `nitrite/raichu/lithium` pair
           only when prod opts in. Update `SES_REGION` for a regional move.
           Reconcile and verify real code/reset delivery, then revoke the old key
           only after old Logto email flows stop. RUNBOOK Day-2's Terraform
           `-replace` destroys the old key first and causes email failures; do not
           use that rotation for overlap. Follow RUNBOOK "Email (SES)" delivery checks.
         - **Cloudflare token**: make a NEW token for DurianCloud before its cluster
           starts (its own DNS controller and cert-manager DNS-01 need it). Revoke OUR
           old token only after step 7, once our external-dns is stopped and deleted.
3. **Dependencies** become `PlatformDependency` CRs (`delivery: external`):
   - Postgres → **Neon** (zinc `maindb`, lithium `maindb`).
   - Redis-likes → **Upstash** (zinc streamcache/KV, tin livecache; the maincache starts empty).
   - Ticket PDFs → **Tigris** (or keep S3 if the platform allows).
4. **Data move** (short write freeze; the buyer is off anyway):
   1. Scale tin and helium to 0. Put zinc in maintenance (or scale it to 0).
      Where Logto deletion is enabled, stop zinc API/background workers and drain
      in-flight deletions before rotation or either dump: ingress maintenance
      does not stop the five-minute deletion worker. Quiesce old public Logto
      writes too; keep admin access only for rotation.
      **4.1b:** only now rotate the Logto M2M secrets (tin, helium, zinc where enabled) and the site app
      secret, in Logto (step 2.5.4). Logto stays running for admin rotation;
      public writers and deletion workers stay stopped **until the traffic flip**
      (through target verification), not just through the snapshots. This applies
      to a data-preserving (prod) move; fresh staging stays disposable.
   2. `pg_dump -Fc` zinc (`nitrite-zinc`) and Logto (`logto`) from CNPG, from the
      live, quiesced DBs, then `pg_restore` into the Neon branches. Or, from barman
      (`s3://<backup bucket>/cnpg/…`): replay BOTH DBs to a confirmed recovery point
      taken after the rotation and while quiesced (not just "the latest" backup),
      then dump from there. Both DBs must come from the same quiesced point.
      Preserve zinc's `LogtoUserDeletionJobs`, including unfinished leases and
      retry state, with the matching Logto snapshot. Restore both DBs; resume the
      worker only against restored Logto. Copying just Logto's app/role is not
      enough. Resume writes and deletion jobs only on the target, after both
      restores and the provisioner have run. If zinc PR 39 is deployed, preserve
      its email snapshot columns and apply matching migrations before startup ("zinc" below).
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
        owns ACM validation **and SES email DNS**, not the brand traffic CNAMEs.
        Verify handoff of all retained email DNS before the phase A gate below.
   - LPSM aliases: the DurianCloud traffic controller takes over the
     `*.nitrite.raichu` gray-zone records (sole writer). Remove any hand-made alias
     CNAMEs at the same moment.
   - The new cluster needs a certificate for the brand names: ACM, or cert-manager
     DNS-01 with a Cloudflare token (a new one; see 2.5).
8. **Before phase A:** verify transfer of required SES/IAM and all retained email
   DNS resources, or working target replacements and a coordinated DNS cutover.
   Remove handed-over resources from the old configuration/state in the same
   reviewed handoff. Do not destroy a stack that still owns dependencies in use.
   Then drain and tear this cluster down (RUNBOOK step 10 phase A, with DNS gate
   4b(ii): the brand records stay). Keep the S3 buckets ~30 days as a fallback,
   then phase B.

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

- Old `terraform/` resources after retained S3, SES/IAM and email DNS dependencies
  are handed off (cutover step 8): VPC, EKS Auto Mode, pod-identity bindings, NAT,
  unused IAM, ACM, SSM, Argo CD. DurianCloud's cluster controller provisions through provider APIs.
- The bootstrap state bucket and lock table (after phase B).
- Argo CD on this cluster (DurianCloud's Argo CD + Kargo live on Primordial).
- `gitops/platform/*`: the NodePool, StorageClass, ALB IngressClass, external-dns and
  ACM TLS. DurianCloud uses kgateway + cert-manager DNS-01 + an NLB with fixed IPs.
- CNPG clusters, Dragonfly instances and barman backups (after the fallback window).
- `scripts/ss`, `scripts/tf`, `scripts/up`, `scripts/kubeconfig`, `scripts/set-image-tags`.
- The ACM certificates (after the brand records point elsewhere).
- Ingress objects in our values. The charts will need Gateway-API routes for kgateway; that work belongs to the charts, not here.

## Recent additions: how each moves

Checked against `origin/main` of infra, zinc, argon, tin and helium on 2026-12-19.
Pending work below is not a claim about what is deployed.

### Email: SES identity, credentials and DNS

Staging SES and the Logto connector are merged
([SES change](https://github.com/AtomiCloud/nitrite.infra/pull/64)); the merged
staging configuration requires verified email (`EMAIL=ses`,
[enforcement change](https://github.com/AtomiCloud/nitrite.infra/pull/76)).
**Live, verified 2026-12-19:** the staging provisioner applied `signUp` email
verification; existing users without a verified email are asked to add and verify
one (`user.missing_profile [email]`). The staging tester address is verified in
the SES sandbox, and SES is still in the sandbox. Production email remains
off ([draft](https://github.com/AtomiCloud/nitrite.infra/pull/67)).
Sources: `terraform/cluster/ses.tf`,
`gitops/nitrite-staging/lithium/email-externalsecret.yaml`,
`gitops/nitrite/lithium/provisioner/provision.ts`, RUNBOOK "Email (SES)" and
`docs/SECRETS.md` §4.

**A cluster move does not move an SES identity.** The identity, Easy DKIM tokens,
custom MAIL FROM setting, sandbox/production access and suppression list belong
to an AWS account **and region** (today `ap-southeast-1`). Choose one route:

| Route | What moves / stays | Before traffic moves |
|---|---|---|
| New AWS account or region | Create and verify a new `snatcherseal.com` identity; generate new Easy DKIM CNAMEs; configure MAIL FROM again; mint new send credentials | Publish the new DKIM records, check the returned `SigningHostedZone` and verify real delivery. Production access is needed before mailing unverified recipients (any real users); verified sandbox recipients are enough for a staging check. Privately export/import suppressed recipients and preserve `BOUNCE` / `COMPLAINT` suppression; they do not follow the domain |
| Keep SES in this account and region | Keep identity, DNS, sandbox/production status and suppression list. DurianCloud can send from another cluster/cloud using an IAM user key from the identity-owning account | Deliver a send-only key through Infisical, update the connector/app, verify delivery from the target, then revoke the old key only once the old cluster has stopped sending. Keep these SES/IAM resources out of the old stack's teardown |
| Delegate to DurianCloud's AWS identity | Keep the old SES identity; attach a sending authorization policy for the new account/role and grant the caller permission to send | Use the identity owner's regional endpoint; both accounts need production access there for unverified recipients. Establish the delegate's sending quota, bounce/complaint monitoring and account suppression policy/list. Preserve the sender restriction. Logto's SES connector accepts the identity ARN (provisioner `SES_IDENTITY_ARN`, below); zinc's SES transport still needs it ("Not portable today") |

SES regional rules: [AWS regions and SES](https://docs.aws.amazon.com/ses/latest/dg/regions.html).
Delegation: [regional endpoint and sandbox rules](https://docs.aws.amazon.com/ses/latest/dg/sending-authorization-delegate-sender-tasks-email.html),
[delegate quotas and metrics](https://docs.aws.amazon.com/ses/latest/dg/sending-authorization-delegate-sender-tasks.html),
[account suppression](https://docs.aws.amazon.com/ses/latest/dg/sending-email-suppression-list.html)
and [SendEmail identity ARN](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html).
Suppression exports contain personal addresses: keep them private, never in git.

The email DNS is **Terraform-owned**, unlike the external-dns brand CNAMEs:

| Record | Handoff |
|---|---|
| Three Easy DKIM `*._domainkey.snatcherseal.com` CNAMEs | Keep old tokens while old SES sends; add the new identity's tokens before switching. Transfer Terraform ownership of retained records before teardown |
| `mail.snatcherseal.com` MX | SES requires exactly one MX at each custom MAIL FROM hostname, pointing to `feedback-smtp.<region>.amazonses.com`. For regional overlap, use a separate target MAIL FROM subdomain, or switch this MX only after old-region sends stop |
| `mail.snatcherseal.com` SPF TXT | Keep `include:amazonses.com` for SES; replace it with the chosen provider's requirement when leaving SES |
| `_dmarc.snatcherseal.com` TXT | Carry the domain policy (`p=none`, relaxed alignment) and any report destination into the new DNS owner; verify SPF/DKIM alignment after the move |

Verify target MAIL FROM status `SUCCESS` and SPF/DKIM/DMARC before cutover; keep
both DKIM sets until old sends cease. Current `USE_DEFAULT_VALUE` falls back to
an SES envelope domain if the custom MX fails; a successful send alone does not
prove custom MAIL FROM works ([SES MAIL FROM rules](https://docs.aws.amazon.com/ses/latest/dg/mail-from.html)).

Keep Lark's apex MX and SPF unchanged. Import retained email records/resources
into DurianCloud's stack and remove them from this stack's configuration/state
in a reviewed handoff before destroying it. Keeping SES means `terraform/cluster`
cannot simply be destroyed wholesale as the earlier teardown outline assumes.

**Logto:** its SES connector takes a static IAM user key, so it can run anywhere.
The chain is `aws_iam_access_key.logto_ses` → SSM
`<prefix>/lithium/SES_ACCESS_KEY_ID` + `SES_SECRET_ACCESS_KEY` → ExternalSecret
`lithium-email` → provisioner → Logto connector (also stored in the Logto DB).
The key is **not** in either SOPS file. At the move, replace it or deliver it
privately through Infisical using the same Secret keys. Today only staging has
a real key and the ExternalSecret; target `nitrite/pikachu/lithium` first, with
separate `nitrite/raichu/lithium` credentials only when prod opts in. Update
`SES_REGION` for a regional move. Use a separately issued replacement pair for
overlap (cutover step 2.5.4); retire the old key only after old email flows stop
and real delivery from the target works. Keep keys out of logs and git.

Logto's connector accepts only static credentials: an assumed-role/default-chain
binding needs connector changes. Use a scoped IAM user key or extend the connector.

The provisioner uses `EMAIL_FROM` / `EMAIL_FROM_NAME` (and `SES_REGION` for SES), with modes:

- `EMAIL=off`: leaves the existing connector and sign-up methods untouched;
  it does **not** disable email already required in a restored Logto DB.
- `EMAIL=connector`: reconciles only the connector (SES by default; SMTP with
  `EMAIL_PROVIDER=smtp`). No sign-up change.
- `EMAIL=ses`: the SES connector, plus verified email and email sign-in/reset.
- `EMAIL=smtp`: the same, through Logto's SMTP connector. Inputs: `SMTP_HOST`,
  `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` (a Secret ref, `optional: true` like
  the SES key), `SMTP_SECURE` (`true` = TLS from the start; default `true` only on port
  465, otherwise STARTTLS, which is then required: credentials never go in plaintext),
  `EMAIL_FROM`, optional `EMAIL_FROM_NAME` and **`EMAIL_TEST_TO` (required: SMTP has no
  simulator)**. The same branded templates are used. A missing, placeholder or half
  credential, or no `EMAIL_TEST_TO`, fails the run before Logto is called.
- `EMAIL_REPLACE_CONNECTOR=true`: opt-in to replace an email connector of the other
  provider (default: refuse). `EMAIL=ses` / `EMAIL_PROVIDER` unset behave exactly as before.

The connector test runs only when its config changes or email method enforcement
changes, not on every reconcile. Its default SES simulator works in the sandbox;
it does not prove delivery to a person. Verify real code/reset delivery before
opening traffic. For a new account/region still in the sandbox, re-verify every
staging recipient there, or obtain production access before email is required
for unverified recipients.

Logto has an [SMTP connector](https://docs.logto.io/connectors/email-connectors)
(`simple-mail-transfer-protocol`, v1.5.6 in the Logto 1.46.0 image), and the
provisioner now drives it (`EMAIL=smtp`, above): the same templates, one test
send through the connector before anything is written, `EMAIL_TEST_TO` required,
idempotent. A restored DB may already require email. Logto allows one email
connector (a new one **replaces** the old one in a single call), and the provisioner
refuses a different one unless `EMAIL_REPLACE_CONNECTOR=true`. Follow RUNBOOK
"Email (SES)" → "Switching the email provider": short write/sign-in freeze, test
send first, rollback path, real delivery before opening traffic or retiring SES
(check the real sign-in/reset settings first: exercise a code/reset flow only if they enable it, else use
the console connector "Send test"; connector-only keeps whatever methods a restored DB had). `EMAIL=off` leaves the current connector and methods intact.

**Delegated SES for Logto (checked against the Logto 1.46.0 image):** the `aws-ses-mail`
connector has an optional `emailAddressIdentityArn` (it becomes SESv2
`FromEmailAddressIdentityArn`), so delegation **is** supported. Set `SES_IDENTITY_ARN`
(`arn:<partition>:ses:<region>:<12 digits>:identity/<id>`; the region must equal
`SES_REGION`, and the From address must belong to that identity); unset, the connector
config is byte-for-byte what it was. The connector still builds its client from a
**static IAM user key** (`accessKeyId`/`accessKeySecret`; no assumed role, no default
chain), so the key must belong to the **delegate** account, with a sending authorization
policy from the identity owner. It cannot use an assumed role until Logto's connector
changes. Over SMTP, SES's `X-SES-SOURCE-ARN` header could carry the same delegation (the
SMTP connector has `customHeaders`), but the provisioner does not set it today.

**zinc:** `origin/main` has SMTP. Its
[SES transport PR](https://github.com/AtomiCloud/nitrite.zinc/pull/39)
(`feat/ses-transport`, pending) adds the following switch. These are zinc config
keys; env overrides use `ATOMI_` and `__` (for example
`ATOMI_Smtp__TRANSACTIONAL__Transport`).

| Transport | Exact config under `Smtp.TRANSACTIONAL` | Credentials |
|---|---|---|
| SES API (pending) | `Transport: Ses`, `Region: ap-southeast-1`, optional `ConfigurationSetName` | `App/StartUp/Smtp/SesEmailClient.cs` uses the AWS SDK default chain: Pod Identity on EKS, IRSA where supported, or `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (+ `AWS_SESSION_TOKEN` for temporary credentials) outside EKS. This still calls AWS |
| SMTP | `Transport: Smtp` on the pending version (SMTP is already the only transport on main); set `Host`, `Port`, `Username`, `Password`, `EnableSsl`, `UseDefaultCredentials: false`; retain `FromEmail` / `FromName` | SES **SMTP** credentials for the chosen region, or any other SMTP provider's credentials; ordinary SES API key values are not SMTP credentials |

**pikachu needs an approved effect policy first.** zinc's
`App/StartUp/Options/LandscapePolicy.cs` lists only `raichu` as serving.
`SmtpTransportPolicy.cs` rejects real SMTP outside serving on main, and SES too
on the pending branch. `OptionsExtensions.cs` validates this at startup even
with notifications disabled. Update landscape/SMTP validation before using a
real relay in pikachu, or use permitted loopback SMTP. Preserve recipient,
notification and money fences; renaming the current raichu coordinate is insufficient.
Also set `Payment.Airwallex.TargetLandscape` to the new landscape
(`AirwallexEndpointPolicy.cs` requires it to equal `App.Landscape`), keeping the
sandbox binding, demo endpoint and `AllowLive: false`.

Keep `Brand.SenderEmail: noreply@snatcherseal.com` in
`gitops/nitrite/values/zinc.yaml` aligned with provisioner `EMAIL_FROM` and
`terraform/cluster/ses.tf`'s IAM `ses:FromAddress` condition. zinc overrides the
per-message sender with that Brand value. Also set `Smtp.TRANSACTIONAL.FromEmail`
to the actual verified sender: main's `App/Config/settings.raichu.yaml` still
has a `.example` placeholder fallback. Preserve notification fences; changing
transport is not permission to turn `Notification.Enabled` on.

PR 39 also adds `Users.EmailSnapshotAt`
(`App/Migrations/20261218194429_AddUserEmailSnapshotAt.cs`) and verified-recipient
checks in `Domain/Booking/BookingEmailPolicy.cs` and
`App/Modules/Announcements/AnnouncementService.cs`. If deployed before the move,
preserve `Users.Email`, `EmailVerified` and `EmailSnapshotAt` in the zinc restore;
apply matching migrations before startup. If first deployed on the target,
apply the migration there. Test token-driven email verification/snapshot updates
(`App/Modules/Users/Data/UserRepository.cs`, `ApplyEmailSnapshot`) and booking/
announcement delivery to verified recipients, including always-sent transactional
emails. Unverified recipients must remain blocked under the existing fences.

### Logto M2M: zinc account deletion

Merged for staging:
[provisioner](https://github.com/AtomiCloud/nitrite.infra/pull/66) and
[consumer wiring](https://github.com/AtomiCloud/nitrite.infra/pull/70).
The [first prod draft](https://github.com/AtomiCloud/nitrite.infra/pull/72) and
[second prod draft](https://github.com/AtomiCloud/nitrite.infra/pull/73) were closed;
prod does not enable this today.

With `ZINC_APP=on`, `gitops/nitrite/lithium/provisioner/provision.ts` creates/adopts
the `nitrite-zinc` M2M app and `zinc-user-delete` role. The role grants Logto's
Management API scope `all` (Logto OSS has no narrower scope); zinc only calls
`DELETE /api/users/{id}`. These are Logto identities, not AWS IAM identities.

| State | How it moves |
|---|---|
| App, role, users and app secrets in Logto's Postgres DB | Quiesce public Logto writers and enabled zinc deletion workers before rotation/dumps (cutover step 4). Restore both DBs, then run the provisioner: name-based adoption keeps ids and current secrets |
| zinc `LogtoUserDeletionJobs` | Preserve unfinished leases/retries in the zinc dump with its matching Logto snapshot; resume the worker only against restored Logto, with the rotated M2M credentials. App/role-only copies lose durable erasure state |
| `nitrite-logto-apps` Secret keys `ZINC_CLIENT_ID`, `ZINC_CLIENT_SECRET` | Provisioner writes them in the new namespace; no SSM or SOPS entry. Keep the in-cluster `local` SecretStore alongside Infisical |
| zinc consumer | `gitops/nitrite-staging/secrets/zinc/kustomization.yaml` reads those keys into `ATOMI_LogtoUserDeletion__ClientId` / `ClientSecret`, sets `Endpoint` to `http://lithium.nitrite-staging.svc`, and enables deletion only when both credentials are real. Repoint the internal endpoint if the namespace/service changes |
| Empty Logto DB | Provisioner recreates app/role with new ids/secrets and delivers them automatically. It does not recreate users: this is suitable for disposable staging, not a production data move |

Keep `ZINC_APP=on` only in the environments that currently enable it. Regenerate
the chart's bootstrap M2M Secret on the new cluster, then run bootstrap and
provisioner after DB restore, as in cutover step 5.
Sources: zinc `App/Modules/Users/LogtoUserDeletionWorker.cs` (five-minute background
loop, independent of ingress) and `App/Modules/Users/Data/LogtoUserDeletionJobs.cs`
(durable claims, leases and retries).

### CNPG standby and single AZ (pending)

These are **open PRs**, read from their branch diffs:

| Change | Source | DurianCloud mapping |
|---|---|---|
| [Single AZ](https://github.com/AtomiCloud/nitrite.infra/pull/65), `chore/single-az` | `gitops/platform/nodes/nodepool.yaml`, `gitops/platform/config/storage-ingress.yaml`, `gitops/bootstrap/argocd-values.yaml`, `terraform/cluster/{variables,locals,vpc}.tf` | Pins workload nodes, new `gp3` volumes and Argo CD to `ap-southeast-1b`; moves NAT to `primary_az`, keeps its EIP and two subnet AZs for EKS/ALB. Replace the AWS node pool/CSI class and zone labels with DurianCloud's storage/scheduling policy; never carry the literal AWS AZ to another provider |
| [CNPG standby](https://github.com/AtomiCloud/nitrite.infra/pull/69), `chore/cnpg-standby` | `gitops/nitrite/data/postgres.yaml`, `gitops/nitrite-staging/data/kustomization.yaml` | Prod zinc and lithium become two instances, asynchronous primary + standby, unsupervised switchover, **preferred** hostname anti-affinity. Different nodes are preferred, not guaranteed. Staging stays one instance, restart updates, PDB disabled. This follows the single-AZ rollout; it does not survive an AZ outage |
| Storage/data | CNPG `storage.storageClass: gp3`; pending `scripts/move-pv-az`, `scripts/move-dragonfly-az`, `scripts/check-single-az` | EBS snapshots/PV handles and EC2 migration scripts work only inside AWS. For DurianCloud, dump/restore Postgres to Neon (or a new CNPG cluster with its storage class). Drain/copy Redis state as in cutover; these scripts do not move data to another cloud |
| Backups | `gitops/nitrite/data/postgres.yaml`: barman ObjectStores `zinc-maindb`, `lithium-maindb`, literal `destinationPath: s3://<backup bucket>/cnpg`, `s3Credentials.inheritFromIAMRole: true`. Barman adds the cluster/server directory, yielding effective prefixes `cnpg/zinc-maindb` and `cnpg/lithium-maindb` | Main already has S3 base backups/WAL and 30-day retention. Standby PR pins base backups to the primary on both Cluster and ScheduledBackup; WAL stays on primary. Keep old backups accessible for recovery, or configure a new barman endpoint and Secret credentials. Neon needs its own backup policy; physical barman backups must first be restored into compatible CNPG/Postgres before a logical Neon import. Staging has no barman backups |

### Pod Identity: replace every binding

All six roles are in `terraform/cluster/pod_identity.tf`. EKS Pod Identity
associations cannot move to a different cluster. On AWS, recreate bindings or
use IRSA where supported; a default AWS credential chain is not an AWS-free
identity system. Outside AWS, choose the alternatives below.

| Role / ServiceAccount | What it accesses today | DurianCloud equivalent |
|---|---|---|
| `eso` / `external-secrets/external-secrets` | SSM app trees `/nitrite/raichu` and `/nitrite-staging/raichu`, plus SSM KMS decrypt | Infisical-backed ESO store, preserving env isolation and key names. If retaining SSM: IRSA or scoped AWS credentials in a Secret |
| `eso_external_dns` / `external-dns/external-secrets-dns` | SSM `/platform/<cluster>/external-dns` only | Deliver the Cloudflare token through Infisical or an in-cluster secret store with the same narrow scope; DNS still uses Cloudflare credentials |
| `zinc_maindb` / `nitrite/zinc-maindb` | S3 backup prefix `cnpg/zinc-maindb` | With CNPG: IRSA for retained AWS backups, or barman endpoint + Secret access keys for the chosen store. With Neon: its backup service replaces the role |
| `lithium_maindb` / `nitrite/lithium-maindb` | S3 backup prefix `cnpg/lithium-maindb` | Same as zinc, with a separate prefix/credential scope |
| `zinc_api` / `nitrite/zinc-api` | Store bucket; `ses:SendEmail` only when `prod` enters `email_envs` (not today) | IRSA/static AWS credentials if retaining AWS, or S3-compatible static keys + SMTP. Repoint both read/write object endpoints and bucket |
| `zinc_api_staging` / `nitrite-staging/zinc-api` | Separate staging store bucket and From-pinned `ses:SendEmail` (`staging` is in `email_envs`) | Same choices, with separate staging keys/bucket. No staging CNPG backup roles exist |

### Not portable today

| Gap | File and needed change |
|---|---|
| Logto SMTP / delegated-SES inputs are not wired in gitops | Config, not code (the provisioner supports `EMAIL=smtp`, `EMAIL_PROVIDER`, `EMAIL_REPLACE_CONNECTOR` and `SES_IDENTITY_ARN`): add the `SMTP_*` env, the `SMTP_PASSWORD` Secret ref (`optional: true`) and `EMAIL_TEST_TO` to the overlay Job, and the matching key to the `lithium-email` ExternalSecret. Rehearse the switch for a restored required-email DB per RUNBOOK "Switching the email provider". `EMAIL=off` leaves connector/methods intact |
| pikachu fails zinc's real-relay validation | `App/StartUp/Options/{LandscapePolicy,SmtpTransportPolicy,OptionsExtensions}.cs`: approve pikachu's effect policy and update validation, keeping recipient/notification and money fences; otherwise use permitted loopback SMTP |
| zinc's Airwallex binding is tied to the landscape | Config, not code: `gitops/nitrite/values/zinc.yaml` `Payment.Airwallex.TargetLandscape` must equal `App.Landscape` (`AirwallexEndpointPolicy.cs`). Set it per env when the landscape changes; keep sandbox binding, demo endpoint, `AllowLive: false` |
| Delegated SES sending is not exposed in zinc | zinc `App/StartUp/Options/SmtpOption.cs` and `App/StartUp/Smtp/SesEmailClient.cs` on pending SES branch: add identity ARN config and populate `FromEmailAddressIdentityArn`. **Logto side: done** (`SES_IDENTITY_ARN` -> connector `emailAddressIdentityArn`), but Logto still needs a scoped static IAM user key from the delegate account: assumed roles/default chain need a Logto connector change. Use the owner's regional endpoint; check both accounts' production access, delegate quota/metrics and suppression state |
| Non-AWS storage/SMTP secret delivery is not wired | `gitops/nitrite/secrets/zinc/externalsecret.yaml` forces `ATOMI_BlockStorage__MAIN__AccessKey` / `SecretKey` empty and has no SMTP credentials. Replace these with Infisical/Secret references and add `ATOMI_Smtp__TRANSACTIONAL__Username` / `Password`; update both envs' endpoints/transport. The app already supports static S3-compatible keys and SMTP |
| EKS/EBS/ALB configuration and pending EC2 volume tools | `terraform/cluster/`, `gitops/platform/config/storage-ingress.yaml`, `gitops/platform/nodes/nodepool.yaml`, pending `scripts/move-pv-az`: replace provider infrastructure, storage class and AZ pins. Service charts need Gateway API routes for DurianCloud's kgateway (as above); no app AWS rewrite follows from this |

App audit: searched `origin/main` of zinc, argon, tin and helium for AWS SDK use,
`amazonaws.com` / `amazonses.com` hosts and region constants; also read zinc's
pending `feat/ses-transport` branch. Findings:

- zinc `App/StartUp/Services/BlockStorageService.cs` selects
  `AwsDefaultChainProvider` only when **both** `AccessKey` and `SecretKey` are
  empty. `App/StartUp/BlockStorage/AwsDefaultChainProvider.cs` uses `AWSSDK.Core`;
  setting both static keys already selects the provider-neutral MinIO client.
- zinc `App/Config/settings.raichu.yaml` and its copies in
  `infra/api_chart/app/` and `infra/migration_chart/app/` pin SMTP to
  `email-smtp.ap-southeast-1.amazonaws.com:2587`. Override host/port/credentials;
  current infra values also pin S3 to `s3.ap-southeast-1.amazonaws.com:443`.
- Pending zinc `SesEmailClient.cs` uses `AWSSDK.SimpleEmailV2` and the default
  chain; the region comes from `Smtp.TRANSACTIONAL.Region`, not a code constant.
- No AWS runtime SDK/host/region dependency found in argon, tin or helium.
  zinc/tin workflow leak guards mention AWS key names to reject them; zinc tests
  use AWS endpoints as fixtures. Those are not runtime dependencies.

### Final migration checklist

| Component | AWS-specific today? | How to move | Blocking code change (if any) |
|---|---|---|---|
| Logto DB, users, zinc M2M app + deletion jobs | No | Stop/drain deletion workers and quiesce public Logto writes before rotation; keep the source frozen until the traffic flip; dump (or barman-replay) both DBs at the same post-rotation quiesced point; resume writes and jobs only on the target | None; repoint internal endpoint if renamed |
| Logto email | SES connector today | Separately issue and deliver the credential the TARGET connector uses, per enabled env: identity-owner SES = a replacement owning-account key pair; delegated SES = the delegate account's static key pair plus `SES_IDENTITY_ARN`; SMTP = the relay's `SMTP_*` credentials (not an SES API key). Update region (SES); verify real delivery before old-key retirement. Provider swap needs a frozen single-connector switch and rollback (RUNBOOK "Switching the email provider") | None for SMTP or delegated SES (provisioner supports both); overlay env/secret wiring only; Logto connector changes for assumed roles/default chain |
| SES delivery state and email DNS | Yes | Gate teardown on retained SES/IAM/email DNS handoff or working replacements. Separate MAIL FROM subdomains during regional overlap, or coordinate one MX switch; verify production access and suppression state | None for new identity or owning-account key; Logto delegation: set `SES_IDENTITY_ARN` with a delegate-account key; both accounts' access/quota checks |
| zinc email + PR 39 email snapshot | Main: SMTP; pending: optional SES API | Configure transport/secrets and verified From fallback; preserve email snapshot columns, apply matching migrations and test token verification + verified-recipient delivery under existing fences | pikachu effect policy/validation before real relay; `Payment.Airwallex.TargetLandscape` = new landscape; secret wiring; delegated SES ARN support if needed |
| Ticket objects | Current endpoint/identity: yes; app: S3-compatible | Copy objects; change bucket, read/write endpoints, TLS and static keys, or retain S3 with AWS credentials | Secret delivery wiring; no app rewrite |
| CNPG databases + pending standby | Current EBS/backups: yes; Postgres: no | Logical restore to Neon, or new CNPG storage class/placement; replace backup policy | None in app; replace cluster manifests |
| barman backup/WAL history | Current S3 IAM: yes | Keep readable through fallback; IRSA or new endpoint + Secret keys; rehearse restore | None in app; replace ObjectStore auth/config |
| ESO app/DNS roles | Yes | Infisical stores; retain `local` for provisioner Secrets; same env key contract | None in app; replace stores/bindings |
| Single-AZ nodes, NAT, EBS, ALB | Yes; single-AZ PR pending | DurianCloud node/storage/traffic policy; data copy instead of cross-cloud EBS attach | Gateway API chart work; replace provider manifests |
| SOPS user/persisted machine keys | No | Copy and re-key; preserve data keys exactly; SES key has a separate lifecycle | None |
| argon, tin, helium | No AWS runtime dependency found | Same charts/config; repoint DB/cache/Logto dependencies and deliver secrets | None found in AWS audit |
