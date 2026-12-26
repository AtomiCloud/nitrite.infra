| Read-only DB role `quote_ro` | CNPG managed role on staging `zinc-maindb` (`gitops/nitrite-staging/data`): `pg_read_all_data`, LOGIN, connection limit 5, nothing else. Password Secret `quote-maindb-role` (ESO). PUBLIC has no CONNECT on `nitrite-zinc`, so the Sync hook Job `quote-db-grant` (wave -1 of the quote app, as the DB owner) grants CONNECT only.| Add a generated key to the running envs | "Add a generated key" below |
# RUNBOOK — SnatcherSeal starter cluster `raichu-emerald`

Everything is code. The target is: **clean checkout + sops key + AWS creds →
`scripts/up` → the whole platform is up**. The few steps that stay manual are
listed at the end, each with the reason.

> **Fresh start only.** Nothing from an earlier version of this repo was ever
> applied: no state, no SSM parameters, no buckets. So there are no
> adoption/upgrade paths (no `terraform import` of old SSM paths, no adopting a
> bootstrap state from another machine). If `scripts/tf` ever finds resources
> without state, it **stops** instead of guessing.

Run everything from the repo root. Rules:

- **Only the lead applies cloud changes.** Steps that create, change or delete
  AWS resources (cost money) are marked 💸.
- AWS access goes through `scripts/ss`. It takes the owner's IAM key from `fy secret` by NAME
  (`SNATCHERSEAL_AWS_ACCESS_KEY_ID`, `SNATCHERSEAL_AWS_SECRET_ACCESS_KEY`).
  It fails closed: no fy, a failed listing or a missing name STOPS it. Without fy
  you must opt in: `scripts/ss --ambient ...` or `SS_AMBIENT=1` (also reaches `scripts/tf`,
  `scripts/kubeconfig` and `scripts/up`). Ambient mode uses the shell's `AWS_ACCESS_KEY_ID` /
  `AWS_PROFILE`, else the SOPS `aws.*` deploy key, never blindly the machine's instance role
  (on the devbox that is ANOTHER AWS account). Then `sts get-caller-identity` must match the
  nitrite account, taken from the gitignored state-bucket name (`terraform/*/backend.hcl`,
  local bootstrap state), else from the SOPS key itself, else `SS_EXPECT_ACCOUNT=<12 digits>`.
  Any mismatch STOPS. The account id never goes into git (public repo). The key is never on
  disk, in argv or in git.
- Terraform always goes through `scripts/tf <stack>`. It adds the SOPS secrets as
  `TF_VAR_*` and writes the gitignored `backend.hcl` itself. The cluster stack
  refuses to run without `secrets/secrets.sops.yaml`.
- `KUBECONFIG` is the repo's gitignored `.kube/config`. It never touches another
  cluster's kubeconfig, so BunnyBooker's `raichu-ruby` etc. are unreachable from here.
- Turn on the leak-guard hooks once per clone: `git config core.hooksPath .githooks`.
  pre-commit checks the staged files and pre-push checks every pushed commit.
  CI runs the same checks.
- **`main` changes only through a PR** (a GitHub rule, also for admins): the checks `check`, `gitops` and
  `terraform` must be green, no approval needed. `git push` to `main` is refused, also in an emergency. Wherever this
  file says "by PR": `git switch -c <branch>`, commit, `git push -u origin HEAD`, `gh pr create --fill`, merge when green
  (about a minute). A merge is live at once. The rule itself: "The rule on `main`" in step 9.
  This holds for dev too: everything under `gitops/clusters/raichu-emerald/dev*` and the `dev.yaml` platform files is on main (dev's Ingress files were removed when dev was closed, docs/DEV.md), by PR only;
  the branch `ets` carries only `gitops/nitrite-dev/` and `terraform/dev/`, and a push to `ets` never merges into main (docs/DEV.md).

Time budget, first build: ~60–90 min. EKS takes ~15 min; the rest is waiting on syncs.

## Stack order

| # | What | Holds |
|---|---|---|
| 0 | `secrets/secrets.sops.yaml` | user secrets, encrypted (age only, D-SOPS-KMS) |
| 1 | `terraform/bootstrap` | state bucket, lock table (no KMS key: age only). State starts local; `scripts/tf bootstrap migrate` moves it into the bucket (verified) |
| 2 | `terraform/cluster` | VPC, EKS Auto Mode, IAM, pod identity, S3, ACM + its Cloudflare validation, **all SSM secrets** |
| 2b | `secrets/derived.sops.yaml` | the generated keys, written back from the cluster outputs |
| 3 | `terraform/platform` | Argo CD + the root Application |
| 4 | GitOps (Argo CD) | NodePool → operators → config → external-dns → data → lithium → zinc → helium/argon (tin: manual) |

---

## 0. Prerequisites (once)

| What | Who | How |
|---|---|---|
| IAM user key for the credits account | owner | `fy secret set SNATCHERSEAL_AWS_ACCESS_KEY_ID`, `fy secret set SNATCHERSEAL_AWS_SECRET_ACCESS_KEY` |
| **Required** secrets | owner | `fy secret set` `SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` and the four `SNATCHERSEAL_KTMB_*` (`docs/SECRETS.md` §1) |
| Optional secrets | owner | Airwallex demo (any time; until then zinc runs with Airwallex OFF). Logto needs NOTHING from the owner (step 6 is code) |
| Images on GHCR (gap G2, D8 CI) | repo workers | `docs/APP-DEPLOY-PLAN.md` §4 |
| Tools | — | terraform ≥ 1.11, aws CLI v2, kubectl, helm 3, bun ≥ 1.3, sops ≥ 3.9, age, jq |

```bash
scripts/ss aws sts get-caller-identity     # right account?
```

## 1. Secrets into SOPS

1. **Age key** (lead, on this machine). The private key is appended to
   `~/.config/sops/age/keys.txt` (0600) and never printed. Only the public
   recipient is shown.

   ```bash
   bun scripts/secrets/keygen.ts
   echo '<the printed age1… public key>' >> secrets/age.pub
   bun scripts/secrets/recipients.ts          # writes secrets/.sops.yaml
   ```

   **The age key is the ONLY way in** (no KMS recipient, D-SOPS-KMS). The owner makes
   **two offline copies** of `~/.config/sops/age/keys.txt` right now and tests them
   (step 3). Lose every copy and the secrets can never be read again.

2. **Import** every fy secret the schema knows. Values flow fy → env → sops stdin:

   ```bash
   bun scripts/secrets/import.ts               # lists (by NAME) any fy secret not set yet
   bun scripts/secrets/check.ts --preflight    # + cloudflare.dns_token and ktmb.* are sealed
   git add secrets/ && git commit -m "secrets: seal"    # on a branch, then by PR
   ```

   The first apply and boot need only **AWS + Cloudflare + KTMB**:
   - Cloudflare is required: Terraform fails at once without it.
   - Unset Airwallex demo values become the placeholder `__UNSET__`. zinc then turns
     Airwallex off; nothing waits on them.
   - Logto needs no secret from you: its apps are created in-cluster (step 6).

## 2. 💸 Stand it all up

```bash
scripts/up
```

Terraform shows each plan and asks before applying. On the very first build,
`scripts/up` also asks you to type `first-build` before Terraform may mint the
generated keys. Without `secrets/derived.sops.yaml`, every other run **fails**
instead of minting new ones (a new zinc key would make restored data unreadable).

`scripts/up` runs these, which you can also run one by one:

```bash
scripts/tf bootstrap init && scripts/tf bootstrap apply
scripts/tf bootstrap migrate              # local state -> s3://nitrite-raichu-tfstate-<acct>/nitrite/raichu/bootstrap.tfstate, verified
scripts/tf cluster init
TF_VAR_allow_new_generated_secrets=true scripts/tf cluster apply   # FIRST build only; later runs: scripts/tf cluster apply
#   review: NO aws_eks_node_group, ONE aws_nat_gateway, 4 cloudflare_dns_record.acm_validation
#   (prod cert) + 3 acm_validation_staging (staging cert), 0 brand records (external-dns makes
#   those), 2 x (3 optional + the set strict) aws_ssm_parameter.user (prod + staging),
#   8 aws_ssm_parameter.generated (4 prod + 4 staging), 1 aws_ssm_parameter.external_dns_token
bun scripts/secrets/writeback.ts          # generated keys -> secrets/derived.sops.yaml
scripts/kubeconfig                        # .kube/config, from the cluster output
scripts/tf platform init && scripts/tf platform apply   # Argo CD + root Application
```

Then commit `secrets/derived.sops.yaml` **right away**. It holds the zinc data key:
lose it and the state, and the encrypted data is gone.

```bash
git add secrets/derived.sops.yaml && git commit -m "secrets: derived keys" && git push -u origin HEAD   # on a branch, then by PR
```

Notes:
- The cluster apply waits until the ACM certificate is ISSUED (a few minutes, timeout 30 min).
- Bucket names are fixed (`snatcherseal-nitrite-raichu-{store,backup}`). If AWS
  says a name is taken, set `bucket_prefix` in a gitignored `terraform/cluster/terraform.tfvars`
  and update `values/zinc.yaml` + `data/postgres.yaml`.
- Someone other than the cluster creator must run `platform` or kubectl? Add their ARN to
  `cluster_admin_arns` in the gitignored `terraform/cluster/terraform.tfvars` and apply the cluster.
- **EKS API endpoint**: it is public by default (`public_access_cidrs = ["0.0.0.0/0"]`); auth is
  still IAM-only. To restrict it, set `public_access_cidrs = ["<your IP>/32", …]` in the
  gitignored `terraform/cluster/terraform.tfvars` and apply. Remember every machine that runs
  `scripts/tf platform` or kubectl must be in the list.

## 3. Back up the age key: it is the ONLY way in

SOPS is **age only** (D-SOPS-KMS, decided by the owner): there is no KMS recipient, so
no AWS account id lands in this public repo, and no AWS permission can read the
secrets. The flip side: **if every copy of the age key is lost, `secrets/*.sops.yaml`
can never be decrypted again.**

1. The owner keeps **two offline copies** of `~/.config/sops/age/keys.txt`, in two
   different places (for example an encrypted USB stick in one place, a printed copy
   in a safe in another). Never in git, chat, email or a synced cloud folder.
2. Prove each copy works, once when it is made and once a year. Point the check at
   the copy, not at the live file:
   ```bash
   scripts/secrets/prove-decrypt <path to the backup copy>   # must print ok for BOTH files
   ```
3. A new machine or person gets the key FROM a backup, or (better) its own age key:
   add its public key to `secrets/age.pub` and run `bun scripts/secrets/recipients.ts`.
   Each extra recipient is one more way in.

If the key is lost anyway: the owner re-enters the USER secrets from fy (step 2). The
MACHINE keys (`derived.sops.yaml`, above all the zinc data key) can only be read back
from SSM while the cluster stack still exists: never destroy it before re-sealing them.

## 4. Watch GitOps come up

```bash
scripts/ss kubectl -n argocd get applications
scripts/ss kubectl -n argocd port-forward svc/argocd-server 8080:80   # UI, user admin
#   password, in your own terminal only:
#   scripts/ss kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d
```

Order:
1. `platform-nodes` (−30): the workload NodePool. Argo CD itself runs on the built-in system pool.
2. Operators (−20): cert-manager, CNPG, ESO, Dragonfly, metrics-server.
3. barman (−15), and `external-secrets-dns` (−15): a second, namespace-scoped ESO
   controller with its own IAM role, used only for the external-dns token.
4. `platform-config` (−10): ClusterSecretStore `aws-ssm` (namespace `nitrite` only,
   main ESO role = app tree only), and in `external-dns.yaml` the namespaced store
   for the token (scoped controller, platform tree only).
5. `external-dns` (−5): it writes the four brand CNAMEs once the ALB exists. `reloader`
   (−5) rolls zinc/argon when their Secrets change.
6. `nitrite-data` (0): CNPG, Dragonfly, cache passwords, lithium's `DB_URL`.
7. The apps. Each service's env Secret is an ExternalSecret inside its own app
   (`gitops/nitrite/secrets/<svc>`, wave −1 of that app). So nothing in an earlier wave waits on Logto.
   In `nitrite-lithium`, the Sync hook Job `lithium-connect-grant` (wave 5, `gitops/nitrite/lithium`)
   runs after `lithium-setup` seeds the Logto tenant roles and grants `CONNECT ON DATABASE logto`
   to `logto_tenant_logto` (no hand step). If Logto logs "User does not have CONNECT privilege",
   check that Job: `scripts/ss kubectl -n nitrite logs job/lithium-connect-grant`.
   The same app then seeds the bootstrap master M2M (chart Job `lithium-bootstrap-m2m`, wave 5) and,
   once Logto is healthy, runs the PostSync Job `lithium-provisioner` (step 6).

## 5. Image tags

Images must already be on GHCR (gap G2). Pins are **per environment**, staging first
("Environments" below):

```bash
scripts/set-image-tags zinc=<tag> tin=<tag> helium=<tag> argon=<tag>              # staging (default)
git commit -am "staging: pin image tags"    # by PR; verify staging, then on a new branch:
scripts/set-image-tags --env prod zinc=<tag> tin=<tag> helium=<tag> argon=<tag>
git commit -am "prod: pin image tags"       # by PR
```

Pinning `tin`, `helium` or `lithium=<vX.Y.Z>` also **vendors that chart version** into `gitops/charts/` and points the Application at it, and removes unused copies
(RUNBOOK "Make the repos private"; commit the new directory with the pin). A build that was never published: `VENDOR_TIN_CHECKOUT=<checkout> scripts/set-image-tags tin=<sha6-branch>`.
In prod, `zinc=<X.Y.Z>` moves the image **and** zinc's chart with its settings (git tag `vX.Y.Z` of nitrite.zinc).
Staging reads the chart from nitrite.zinc's `main`, so a zinc settings change shows up there first.
**Undo a prod zinc update with `git revert`** of the pin commit, not by setting an old version: that would also take
the old chart (before v1.115.0: no `startupProbe`, no `minReadySeconds`).

### After a zinc deploy: look once at the termination fee

Our Terms promise a termination fee of 50% of the ticket, at most S$5.00. zinc refuses a new fee above
that, but it does not check the stored one when it starts. So a person looks once after each zinc
deploy to prod: on the admin fee page (`/fees`) the termination fee reads 50%, at most S$5.00, with
no red line.

A red line: an admin queues a termination fee of 50%, at most S$5.00, on `/fees` (it works at once),
then look at the page again. Tickets ended in the meantime keep their old refund: list them and tell
the owner. The FIRST prod deploy with nitrite.zinc PR 116 sets the maximum by itself.

### Once, after the first zinc deploy with nitrite.zinc PR 119: save open invoice drafts again

From that release on, an invoice counts what we really kept on each ended ticket. A draft saved
BEFORE it still holds the old fixed 50%, and it would be issued exactly like that.

1. Admin invoice page, as an owner: look for months with status "Draft" in the list.
2. For each: choose that month, press "Reload", look at the new preview, press "Save draft". This
   REPLACES the old draft of the month (a draft can't be edited). Check the numbers typed
   by hand before you save.
3. No draft in the list = nothing to do. Issued invoices never change.

### STOP: before SnatcherSeal's first partner invoice

Do not issue one before a zinc release has both of these (lead's decision 2026-12-23; one zinc PR,
copied from what proved right in BunnyBooker):

1. **Month take-back:** a ticket counted in one month and ended in a later month takes the booked
   profit back on the later month's invoice (the cut is month end, Singapore time).
2. **KTMB's real refund** per ended ticket, not an assumed half of the fare.

Already covered by nitrite.zinc PR 119 (must be live too): what we really kept on each ended ticket.
Until then a draft invoice is only a preview. Remove this section when the release is in prod.

## 6. Logto: apps, roles and secrets (automatic, no console step)

`nitrite-lithium` (wave 1) provisions Logto as code. Nothing to type, nothing to copy.

| Order | What | Where |
|---|---|---|
| nitrite-data, wave −5 | Secret `lithium-bootstrap-m2m`: fixed app id `nitriteprovisionerm2m` + a secret **generated in-cluster once** (ESO Password, `CreatedOnce`) | `gitops/nitrite/data/secrets.yaml` |
| lithium, wave −1 | Sync hook Job `lithium-logto-apps-seed` creates Secret `nitrite-logto-apps` with every key `__UNSET__` **only if it is missing**; on an existing Secret it only adds a key a newer release introduced (as `__UNSET__`), never changing a value. Argo never renders that Secret, so no sync can reset it | `gitops/nitrite/lithium/provisioner/seed-job.yaml` |
| lithium, wave 5 | chart Job `lithium-bootstrap-m2m` DB-seeds that M2M app with Logto's **"Logto Management API access"** role | `values/lithium.yaml` `bootstrap` |
| lithium, PostSync | Job `lithium-provisioner` (bun, pinned) upserts the objects below **by name**, then writes the ids/secrets into `nitrite-logto-apps` | `gitops/nitrite/lithium/provisioner/` |

What the provisioner makes (same names and shapes as zinc `infra/local/logto/seed.ts`):

| Logto object | Type | Notes |
|---|---|---|
| API resource `https://api.snatcherseal.com` | API (default resource) | permission/scope `tin` (the audience zinc checks) |
| Role `tin` | Machine-to-machine | grants the `tin` scope |
| Roles `admin`, `owner` | User | zinc policies: `admin` (OnlyAdmin/AdminOrTin), `owner` (full P&L history) |
| `nitrite-site` | Traditional web | redirect URI `https://snatcherseal.com/callback`; post sign-out `https://snatcherseal.com`; CORS allowed origin `https://snatcherseal.com` |
| `nitrite-tin`, `nitrite-helium` | Machine-to-machine | role `tin` |
| Role `zinc-user-delete` (only with `ZINC_APP=on`: staging now, prod after the owner approves the staging batch) | Machine-to-machine | grants the **Logto Management API** scope `all` (Logto OSS has no narrower scope, so this is NOT least privilege; zinc only calls `DELETE /api/users/{id}`) |
| `nitrite-zinc` (only with `ZINC_APP=on`) | Machine-to-machine | role `zinc-user-delete`: zinc deletes the Logto user when an account is erased (flag below) |
| Custom JWT claim `roles` | access token + client credentials | users: their role names; machines: `["tin"]` when the `tin` scope is granted |
| Sign-in experience | tenant-wide | **PROD: `signInMode: SignIn`, sign-up CLOSED since 25 Dec 2026** until the real tickets are tested there (before: open, owner decision 2026-12-17; username + password, new users must tick the Terms/Privacy). **STAGING: `SignInAndRegister`, sign-up OPEN too** (2026-12-19: closed, Logto sent no code to a new email and refused new Google accounts). Brand colour `#15295A` (argon palette "seal"). `nitrite-site` shows the name "SnatcherSeal" |
| Email connector + sign-up methods | tenant-wide | `EMAIL=ses` (**STAGING now**; prod by its own PR; `EMAIL=smtp` = the same through the SMTP connector): the Amazon SES connector (`aws-ses-mail`, branded code emails) and sign-up = username + password + a **verified email** (code); sign-in by username or email; "forgot password" by email code. Section "Email (SES)" |

| Google connector + social sign-in | tenant-wide | `GOOGLE=on` (**STAGING now**; prod by its own draft PR, the owner's batch): the Logto Google connector with the FIXED id `google` (redirect URI `<auth host>/callback/google`), scope `openid email profile`, listed on the sign-in page, with automatic account linking by verified email. Section "Google sign-in" |
| Sign-in policy | tenant-wide | `SIGN_IN_POLICY=code` (**STAGING now**; prod unset = `password`, today's methods, until the owner's batch): every sign-in is an **email code** (or Google); no password sign-in at all; sign-up = email + code (+ Terms). Owner ask: no email + password sign-in unless a code is used. Logto 1.46 refuses an email-code MFA step while code sign-in is on, so passwords are off rather than doubled. Needs `EMAIL=ses` or `smtp`. Existing users sign in with the code sent to their verified email |
| Test account (audit / app-store review) | one user | `TEST_ACCOUNT_EMAIL` + `TEST_ACCOUNT_DOMAIN` (**STAGING now**: `audit@snatcherseal.com`; prod unset = none until the owner says yes): the provisioner makes or adopts that user, sets `customData.testAccount=true` and FAILS if it holds any role (never admin or staff), a password or a linked social identity. Needs `SIGN_IN_POLICY=code` (the run fails otherwise: under the password policy Logto would ask the code-only user for a username and the fork refuses it). Never enable the Logto account center while it is on. Users with no verified email cannot sign in under `SIGN_IN_POLICY=code`. The fixed code 123456 is the Logto fork's (chart `app.testAccount`, same two values; sign-in codes only, flagged user only, rate-limited, logged `[test-account]`). Turn off: unset the chart values (the user stays; delete it in the console if wanted) |
| Languages + email theme | tenant-wide | `LOGTO_I18N=on` (**STAGING now**; prod unset = off): Malay sign-in pages (Logto has no Malay: custom phrases for `ms-MY`, `provisioner/phrases-ms.ts`; a browser or `ui_locales` asking `ms` gets it) and every Logto email in en / ms-MY / zh-CN in the SnatcherSeal email theme (Logto per-language email templates, `provisioner/email-templates.ts`; the connector fallback is the same English). Phrases are deep-merged (ours win; keys set in the console stay); only changed templates are written |

**Sign-up switch (OWNER ONLY):** `SIGN_IN_MODE` in `gitops/nitrite/lithium/provisioner/job.yaml`
(prod; `SignInAndRegister` = open, `SignIn` = closed) and in `gitops/nitrite-staging/lithium/kustomization.yaml`
(staging, `SignInAndRegister` since 2026-12-19). Reviewed commit, push; the next `nitrite-lithium` / `nitrite-staging-lithium`
sync applies it (one write). Sign-up is username + password, plus a verified email where
`EMAIL=ses` (staging, then prod, each by its own PR: "Email (SES)" below). Google sign-in: `GOOGLE=on` (staging now; prod by its own PR). A new user's first sign-in creates their zinc profile (argon
`AUTO_ONBOARDING: "true"` in prod; Terms acceptance is Logto's checkbox, `ManualRegistrationOnly`). **Staging since 2026-12-24:
`AUTO_ONBOARDING: "false"`**: a new customer lands on argon's /register page and must tick "I accept the terms" and "I accept the
privacy policy" (owner: "show them please"); prod follows by its own PR. CI (`gitops/environments.test.ts`) checks prod and staging open.

**Logto user deletion on account erasure (STAGING ONLY for now):** zinc `LogtoUserDeletion`
(env `ATOMI_LogtoUserDeletion__*`) uses the `nitrite-zinc` M2M app (`ZINC_CLIENT_ID/SECRET` in
`nitrite-logto-apps`, made by the provisioner with `ZINC_APP=on`). Staging: ON once both creds
are real (template guard in `gitops/nitrite-staging/secrets/zinc/kustomization.yaml`). Prod renders
none of it until the owner approves the staging batch; the prod PR then sets `ZINC_APP=on` for
prod lithium first, and only after that sync wires zinc (ESO fails on a key that does not exist).
Erasures done while it is off are queued in zinc and run once it is on. CI checks both.

Delivery (no SSM, no SOPS, no human): the creds never leave the cluster.

1. `nitrite-logto-apps` keys `SITE_APP_ID/SECRET`, `TIN_CLIENT_ID/SECRET`, `HELIUM_CLIENT_ID/SECRET` (and, with `ZINC_APP=on` (staging for now), `ZINC_CLIENT_ID/SECRET`,
   read by zinc only once the step-2 wiring PR is merged)
   are read by the zinc, argon, tin and helium ExternalSecrets through the `local` store.
   Their templates still turn `__UNSET__` into EMPTY, so before the first provisioning argon
   serves with sign-in off and zinc has no user audience. Nothing waits on Logto.
2. When a value changed, the provisioner force-syncs those ExternalSecrets. Reloader then rolls
   **zinc and argon** (their Secrets carry `durian.cloud/reload=true`). helium's CronJobs read the
   Secret on their next run. **tin is never rolled automatically** (step 7).
3. A rerun with nothing to change writes nothing and rolls nothing. Objects that already exist
   (for example made by hand earlier) are adopted by name and only corrected where they differ.
   Two objects with the same name, or a name with the wrong type, stop the Job with a clear error.

Check it:

```bash
scripts/ss kubectl -n nitrite logs job/lithium-provisioner        # names and counts only, never a value
scripts/ss kubectl -n nitrite get externalsecret zinc argon helium  # Ready
```

The Job is a PostSync hook: it runs on every sync of `nitrite-lithium`. To rerun it, sync that app.
If it fails, `nitrite-lithium` shows the sync as failed and the Job log says why.

Rotations (all in-cluster, no repo change):
- **An app secret** (site, tin, helium): in the Logto console (port-forward below) add a new secret
  to the app and delete the old one, then sync `nitrite-lithium`. The provisioner hands out the
  oldest unexpired secret, so delete the old one first or it keeps winning.
- **The bootstrap master key:** `scripts/ss kubectl -n nitrite delete secret/lithium-bootstrap-m2m job/lithium-bootstrap-m2m`,
  then sync `nitrite-data` (new secret) and `nitrite-lithium` (re-seed + provision).

**Rebuild from scratch** (new cluster, same repo): the same chain runs by itself. A new
master key is generated, Logto is seeded, the provisioner creates the objects and the consumers
pick up the new ids/secrets. With an EMPTY Logto DB the app ids are new (fine for the services;
users must sign up again). With the Logto DB restored (CNPG backup), the existing apps are
adopted by name and keep their ids and secrets. Nothing goes through SOPS or SSM. (Restoring the
Logto DB IN PLACE on a running cluster: also delete `job/lithium-bootstrap-m2m` so the master M2M
is re-seeded into the restored DB; it is a plain chart Job and runs only when created.)

The admin console is optional now (no admin account is needed for any of the above). To look:

```bash
scripts/ss kubectl -n nitrite port-forward svc/lithium 3002:3002   # http://localhost:3002
```

Assigning `admin`/`owner` to a real person stays a deliberate human act (console, or the
Management API), after that person has signed up on the site.

The Airwallex demo keys still come from SOPS: `import.ts airwallex` → `scripts/tf cluster apply` →
`scripts/refresh-secrets zinc` (zinc switches Airwallex on once all three are real).

## 7. tin sync (manual on purpose: it holds real KTMB seats)

```bash
# In the Argo CD UI: nitrite-tin -> App Diff. Confirm in the diff:
#   - Deployments: tin-cdc, tin-poller, tin-enricher, tin-loginer; StatefulSet tin-reserver
#     (BOTH environments until launch: loginer/enricher/poller/reserver at replicas 0, only tin-cdc
#     runs: ktmbLoginReplicas, "Environments")
#   - NO tin-buyer, tin-terminator, tin-recoverer, tin-withdrawer
#   - ConfigMap tin-*-config: buyer.payEnabled: false
# then press Sync.
```

### Never turn on helium's `reverter` (staging and prod, also after launch)

It puts every booking that sits in "Buying" for 5 minutes back on sale. A simple PayNow booking has
no attempt number, so zinc can't refuse that. If the robot was cut off while paying KTMB, tin's
recoverer takes over after about 5 minutes and waits up to an hour until it is sure. Put back on sale
in between, **the same seat may be bought twice**. (Card and "together" / several-times bookings are refused by
zinc.)

- Nothing is lost while it is off: tin's recoverer finds stuck bookings by itself and only puts one
  back when KTMB's ticket list shows no ticket.
- Check: `scripts/ss kubectl -n nitrite get cronjobs` lists no `helium-reverter` (the same with
  `-n nitrite-staging`).
- Whoever wants it back: zinc must first refuse it for PayNow bookings (lead's decision 2026-12-23).

### First poller pods after a helium or tin update

Pollers run only where the KTMB login is on (`ktmbLoginReplicas: 1`) and a booking waits for a ticket, so
staging cannot show this until the launch swap. Do these checks on the first real pods, within the first
5 minutes. Helium from 1.22.3 on runs on Bun 1.5, which was never tried against the real KTMB.

```bash
NS=nitrite # or nitrite-staging after the launch swap
scripts/ss kubectl -n $NS get pods | grep helium-pollee          # up to 5 new pods every minute, each runs 2 minutes
P=$(scripts/ss kubectl -n $NS get pods -o name | grep helium-pollee | head -1)
scripts/ss kubectl -n $NS logs $P | grep "total summary"         # after the 2 minutes: totalPolls > 0, totalFails 0
scripts/ss kubectl -n $NS logs $P | grep -i "certificate\|failed to poll\|failed to publish" | head   # must print nothing
scripts/ss kubectl -n $NS get jobs | grep helium-pollee | head   # finished ones say Complete, not Failed
scripts/ss kubectl -n $NS top pods | grep helium-pollee          # about 50m CPU and 80Mi for a full pod
```

- **Certificate or connection errors, or totalPolls 0:** Bun 1.5 does not accept what KTMB sends. Pin helium
  back to v1.22.1 (step 5; the same tag goes to helium.yaml and to the pollee version in tin.yaml) and sync.
- **totalFails above 0, polls fine:** read the "Failed to poll schedule" lines first. KTMB errors at night
  (23:00-00:15 Singapore time) are its daily maintenance.

## 8. TLS check + smoke test

1. DNS is automatic. external-dns writes DNS-only CNAMEs (TTL 60) for `snatcherseal.com`
   (flattened apex), `www`, `auth` and `api` → the ALB, plus `_extdns.cname.*` TXT ownership records:

   ```bash
   scripts/ss kubectl -n external-dns logs deploy/external-dns | tail
   ```

2. Check that the ALB found the ACM certificate by hostname (certificate discovery):

   ```bash
   curl -fsS https://api.snatcherseal.com/health/ready
   ```

   **If TLS fails** (no HTTPS listener or wrong certificate), discovery does not work
   under Auto Mode. Fallback, in-cluster only: the ARN holds the account id, so it never
   goes in git, and Argo CD ignores this field.

   ```bash
   ARN=$(scripts/tf cluster output -raw brand_certificate_arn)
   scripts/ss kubectl patch ingressclassparams alb --type merge -p "{\"spec\":{\"certificateARNs\":[\"$ARN\"]}}"
   ```

3. Smoke test:

   ```bash
   curl -fsS  https://api.snatcherseal.com/health/ready
   curl -fsS  https://auth.snatcherseal.com/api/status
   curl -fsS  https://auth.snatcherseal.com/oidc/.well-known/openid-configuration | jq -r .issuer   # https://auth.snatcherseal.com/oidc
   curl -fsSI https://snatcherseal.com/api/health
   curl -sSI  https://www.snatcherseal.com/x | grep -i -E '^(HTTP|location)'                     # 301 -> https://snatcherseal.com/x
   scripts/ss kubectl -n nitrite get cluster,scheduledbackup,dragonfly,externalsecret,pods
   ```

4. The owner registers the Airwallex **demo** webhook in the Airwallex demo dashboard:
   `https://api.snatcherseal.com/<zinc webhook path>`.

### 8b. Optional: DurianCloud LPSM alias names

Not needed to launch. It makes `api.zinc.nitrite.raichu.cluster.durian.cloud` and the
other alias names work on this cluster too.

1. Set `alias_domain = "raichu.cluster.durian.cloud"` in `terraform/cluster/terraform.tfvars`, then `scripts/tf cluster apply`.
2. `scripts/tf cluster output -json alias_acm_validation_records`. Add each
   validation CNAME by hand in the `durian.cloud` zone at **both** Cloudflare and
   Route 53 (owner ruling 17 Nov 2026). The DNS token cannot do this, because it is scoped to snatcherseal.com only.
3. Wait for `ISSUED`, then uncomment the alias host lines in
   `gitops/nitrite/values/{zinc,lithium,argon}.yaml`, commit and push. Add the alias CNAMEs → the ALB
   in the `durian.cloud` zone by hand: external-dns only manages snatcherseal.com.

## Environments: staging + prod (D19)

Two full stacks on `raichu-emerald`. **Every change goes to staging first, is verified
there, then prod.**

| | prod | staging |
|---|---|---|
| Namespace | `nitrite` | `nitrite-staging` |
| Site / API / Logto | `snatcherseal.com`, `api.`, `auth.` | `staging.snatcherseal.com`, `api.staging.`, `auth.staging.` |
| TLS | ACM cert `brand` | its OWN ACM cert `staging` (prod's never changes) |
| Argo apps | `nitrite-*` (`clusters/raichu-emerald/nitrite.yaml`) | parent `nitrite-staging` (root wave 10) → `nitrite-staging-*` (`clusters/raichu-emerald/staging/apps.yaml`), same waves |
| Manifests | `gitops/nitrite/**` (the base) | `gitops/nitrite-staging/**` overlays + value overrides on top of the base |
| Image + chart pins | `gitops/nitrite/values`, `nitrite.yaml` | `gitops/nitrite-staging/values`, `staging/apps.yaml` |
| SSM tree / store | `/nitrite/raichu/`, `aws-ssm` | `/nitrite-staging/raichu/`, `aws-ssm-staging` |
| Generated keys | own (`derived.sops.yaml` `zinc/tin/argon`) | own (`staging_zinc/tin/argon`) |
| Postgres / Dragonfly | own; 2 copies, daily backups kept 30 days (`…-raichu-backup`) | own; the SAME setup: 2 copies, daily backups kept 3 days (`…-raichu-staging-backup`). Practise restores here |
| Logto | own, provisioner run, sign-up OPEN (2026-12-17) | own, own provisioner run, sign-up OPEN (2026-12-19) |
| Email (SES, one `snatcherseal.com` identity) | OFF: `EMAIL=off`, not in terraform `email_envs` (its own PR) | ON: `EMAIL=ses`, sign-up asks for a verified email (SES production access granted 2026-12-19: any address receives) |
| Google sign-in | OFF: `GOOGLE` unset (own draft PR) | ON: `GOOGLE=on`, client from the staging SSM tree |
| Logto fork image | chart v1.4.0, image tag `1.46.0` (CI never moves this tag) | chart v1.6.0 (v1.5.0+ needed), image `sha-<aldehyde.logto commit>` with `image.alterationTarget: 1.46.0` (migrations stay on the upstream version; the migrate/setup Jobs get a hash suffix); `app.testAccount` (audit@snatcherseal.com, code 123456) ON. Promote image + chart to prod in the owner batch; the test account stays OFF in prod until the owner says yes |
| Ticket bucket | `…-raichu-store` | `…-raichu-staging-store` |
| Backup bucket | `…-raichu-backup` | `…-raichu-staging-backup` (own, so a staging role never reaches prod's backups) |
| Airwallex | sandbox (DEMO) until launch, then live (launch PR, `airwallex.live_*`, owner only). The webhook stays on prod's `api.` host | the same sandbox keys, permanently |
| KTMB login (ONE session per account: never shared) | OFF until launch (`ktmbLoginReplicas: 0` since 25 Dec 2026). At launch: `ktmb_prod.*` and 1 | OFF until launch (`ktmbLoginReplicas: 0`); after the launch swap: `ktmb.*` |
| tin | manual sync, buyer + pay OFF | manual sync, buyer + pay OFF |

**Promotion.** Files under `gitops/nitrite/**` are the base of BOTH envs, so a change there
reaches both on merge. To stage a config change: put it in the staging override first
(`gitops/nitrite-staging/values/<svc>.yaml` or the overlay), merge, verify staging, then move
it into the base (and drop the override) in a second PR. Image tags: `scripts/set-image-tags`
(staging by default, then `--env prod`). `gitops/environments.test.ts` (CI) renders both envs
and fails if staging points at anything of prod's or the other way round.

**Title rule (lead, 24 Dec 2026): a PR that reaches prod on merge says so in its title: `(reaches prod: yes)`.**
That is every change to `gitops/nitrite/**` (also `data`, `lithium`, `secrets`), `gitops/charts/argon`,
`gitops/platform/**` and `gitops/clusters/raichu-emerald/{nitrite,platform}.yaml`, even when it is meant for staging.
Two exceptions reach prod later: `values/tin.yaml` and `secrets/tin` wait for a Sync by hand (section 7).

**Verify staging** (read-only):

```bash
scripts/ss kubectl -n argocd get applications -l durian.cloud/environment=staging
scripts/ss kubectl -n nitrite-staging get pods,externalsecrets,clusters.postgresql.cnpg.io,dragonflies
curl -fsS https://api.staging.snatcherseal.com/health/ready
curl -fsS https://auth.staging.snatcherseal.com/oidc/.well-known/openid-configuration | jq -r .issuer   # https://auth.staging.snatcherseal.com/oidc
curl -fsSI https://staging.snatcherseal.com | head -1
```

**Staging tin.** Manual sync, like prod (`nitrite-staging-tin`; same App Diff check as step 7).
Until launch its KTMB-login modules (loginer, enricher, poller, reserver) are OFF: one switch,
`ktmbLoginReplicas: 0` in `gitops/nitrite-staging/values/tin.yaml`; `tin-cdc` runs. CI refuses
1 while `ktmb_prod.*` is not sealed (both envs would be on the current account).

**KTMB accounts. Rule: ONE KTMB account per env, never shared.** KTMB allows ONE session per
account: a second login is rejected ("Not allow multiple login") while the first session is
live. Scaling a pod to 0 does NOT log it out; only an explicit logout frees the account.

**Until launch: NEITHER environment logs in to KTMB by itself.**
- Prod: Airwallex sandbox, KTMB-login modules OFF (`ktmbLoginReplicas: 0` in `gitops/nitrite/values/tin.yaml`, since 25 Dec 2026;
  `tin-cdc` stays). `ktmb_prod.*` is not sealed, so its SSM login is still `ktmb.*` (output `prod_ktmb_account` =
  `ktmb (the current account…)`): never switch prod on before step 1 of the launch swap. KTMB refused that login since 23 Dec.
- Staging: its KTMB-login modules are OFF (`ktmbLoginReplicas: 0` in
  `gitops/nitrite-staging/values/tin.yaml`; `tin-cdc` stays). Its SSM login is `ktmb.*`, unused.
- Airwallex: both envs use the same sandbox keys; the webhook stays on prod's `api.` host.

### Launch swap (owner + lead, in this order)

Prerequisite: tin is pinned at or above the release whose loginer LOGS OUT the accounts it
drops (tin PR 29; `TIN_DRAIN_RELEASE` in `gitops/environments.test.ts` makes CI refuse older
pins). Older tin never logs out, and staging would then be locked out.

Prerequisite for customers on prod (lead, 2026-12-24): the pollers get their KTMB sessions encrypted.
EITHER the Rust poller does the polling (tin `poller.engine: service`, helium chart `poller.enabled`),
OR the Bun pollee Jobs have been changed to encrypted sessions first (not built). Do not serve
customers with the Bun Jobs as they are.

Prerequisite for telemetry of helium, in any env: a helium release with
https://github.com/AtomiCloud/nitrite.helium/pull/30. Until then its traces and metrics stay
`use: none`. If the Bun pollee Jobs are still in use then, tin must first give them
`OTEL_RESOURCE_ATTRIBUTES` with the pod name (nitrite.tin `lib/poller/job.go`, not built because
the Rust poller replaces them); without it all Jobs send the same metric series.

1. Owner seals the launch secrets:
   - `fy secret set SNATCHERSEAL_KTMB_PROD_EMAIL` and `SNATCHERSEAL_KTMB_PROD_PASSWORD` (a NEW,
     DIFFERENT KTMB account), then `bun scripts/secrets/import.ts ktmb_prod`;
   - Airwallex live keys: the launch PR (`airwallex.live_*`, `AllowLive` + `AIRWALLEX_ENV`,
     owner only; not built yet).
   - PR: set zinc `Payment:Card:Require3ds` back to `true` in PROD: delete `Require3ds: false`
     in `gitops/nitrite/values/zinc.yaml` and set `ATOMI_Payment__Card__Require3ds: "true"` in
     `gitops/nitrite/secrets/zinc/externalsecret.yaml` (false was only for the sandbox, which
     risk-blocks server-side 3DS). CI refuses false once `airwallex.live_*` is sealed or
     `AllowLive` is true. Then `scripts/refresh-secrets zinc` and restart `deploy/zinc-api`.
2. `scripts/tf cluster plan`: prod `aws_ssm_parameter.user["tin/KTMB_EMAIL"]` and
   `["tin/KTMB_PASSWORD"]` change in place; output `prod_ktmb_account` =
   `ktmb_prod (prod's own account)`. The plan FAILS on a half pair, or if `ktmb_prod.email`
   equals `ktmb.email`. Apply, then commit `secrets/`.
3. `scripts/refresh-secrets tin` (prod). Then a PR: `ktmbLoginReplicas: 1` in `gitops/nitrite/values/tin.yaml` (CI allows 1 only once
   `ktmb_prod.*` is sealed). Merge, then Sync `nitrite-tin` by hand (step 7 checks): the loginer starts and logs in with the NEW account.
4. Confirm: `scripts/ss kubectl -n nitrite logs deploy/tin-loginer | grep 'Pool reconcile complete'` says `"added":1`, and no
   `Login rejected`. Refused = stop, do not try again and again.
5. PR: `ktmbLoginReplicas: 1` in `gitops/nitrite-staging/values/tin.yaml` (CI allows 1 only once
   `ktmb_prod.*` is in `secrets/secrets.sops.yaml`). Merge.
6. Sync `nitrite-staging-tin` by hand (step 7 checks). Staging now logs in with `ktmb.*`.

**On the first day, too many Reserve bursts:** the reserver writes `ALERT many Reserve bursts` (over 10 bursts for one
train in a minute: two pollers probably disagree about its seats). Look by hand until prod has log alerts, then make a rule:
`scripts/ss kubectl -n nitrite logs tin-reserver-0 | grep 'ALERT many Reserve bursts'`.

**Freeing an account a pod still holds:** the holder must LOG OUT. Point its loginer at a
config without that account (or an empty pool: exactly `[]`) and restart it (tin release
above); scale its enricher to 0 FIRST (it keeps its own cached session). Then restart the other
env's `tin-loginer` and `tin-enricher`.

Bookings never mix between envs either: each env has its own DBs and caches, so a seat hold
belongs to exactly one env.

**First rollout of staging** (once, by the lead; prod keeps running throughout):

```bash
# 1. 💸 terraform: staging cert + validation records, staging SSM tree (user values +
#    4 NEW generated keys), staging ticket bucket, zinc Pod Identity in nitrite-staging,
#    ESO read policy += /nitrite-staging/raichu. Prod resources: no change.
scripts/tf cluster plan -var allow_new_generated_secrets=true
#   expect: 30 to add, 1 to change (aws_iam_role_policy.pod["eso"]), 0 to destroy
scripts/tf cluster apply -var allow_new_generated_secrets=true   # waits for the staging cert: ISSUED
bun scripts/secrets/writeback.ts          # staging_* keys -> secrets/derived.sops.yaml
git add secrets/derived.sops.yaml && git commit -m "secrets: staging derived keys" && git push -u origin HEAD   # on a branch, then by PR
# 2. merge the staging PR: the root app (auto-sync) creates namespace nitrite-staging,
#    store aws-ssm-staging, the VAP/Reloader updates, and the parent app nitrite-staging,
#    which brings up data -> lithium (+ provisioner) -> zinc -> helium, argon.
# 3. verify (above), then sync nitrite-staging-tin by hand (step 7 checks).
```

Without `allow_new_generated_secrets=true` the plan stops: staging's 4 keys are new. The flag
only lets keys that are NOT yet in SSM be minted; every prod key still must come from
`derived.sops.yaml` (plan test `adding_staging_with_the_flag_mints_only_staging_keys`).

## 9. Day-2

| Task | Command |
|---|---|
| Upgrade an app | `scripts/set-image-tags zinc=<tag>` (staging) → by PR → verify staging → `scripts/set-image-tags --env prod zinc=<tag>` → by PR |
| Change / add a secret | owner `fy secret set <NAME>` → `bun scripts/secrets/import.ts` → `scripts/tf cluster apply` → `scripts/refresh-secrets [svc…]` → commit `secrets/` |
| Rotate the Cloudflare token | owner creates the new token (same scope), `fy secret set SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` → `bun scripts/secrets/import.ts cloudflare` → `scripts/tf cluster apply` → `scripts/refresh-secrets external-dns` (Reloader restarts external-dns; the script waits for it) → only THEN revoke the old token in Cloudflare → commit `secrets/` |
| Edit secrets by hand | `sops --config secrets/.sops.yaml secrets/secrets.sops.yaml` (in your own terminal), or decrypt to the gitignored `secrets/secrets.dec.yaml`, edit, `bun scripts/secrets/seal.ts --dec`, delete the .dec file |
| Add a teammate / CI key | their age public key → `secrets/age.pub` → `bun scripts/secrets/recipients.ts` → commit |
| Rotate a generated key | `docs/SECRETS.md` §3 |
| Rotate Logto's SES send key | 1. `scripts/tf cluster apply -replace='aws_iam_access_key.logto_ses["staging"]'` (or `["prod"]`) and let it FINISH (both SSM values written; email codes fail from here until step 4). 2. Only then `T=$(date +%s); scripts/ss kubectl -n <ns> annotate externalsecret lithium-email force-sync=$T --overwrite` (a refresh started DURING the apply may hold a new id with the old secret; this one reads both new values). 3. Wait until `scripts/ss kubectl -n <ns> get externalsecret lithium-email -o jsonpath='{.status.refreshTime}'` is later than `$T` and Ready is True. 4. Sync `<app>-lithium`; its log must say `SES test send ok` and `updated email connector` (the test send uses the pair from the Secret, so a mixed pair fails here instead of reaching Logto). No repo change |
| Rotate a Logto app secret / the bootstrap master key, rerun the Logto provisioner | step 6 "Rotations" (in-cluster only; sync `nitrite-lithium`) |
| Flip another fence (OWNER ONLY) | edit the flag in `gitops/nitrite/values/<svc>.yaml` (BOTH envs: staging inherits it unless `gitops/nitrite-staging/values/<svc>.yaml` overrides it), reviewed, by PR, manual Sync for tin |
| On-demand DB backup | `scripts/ss kubectl cnpg backup zinc-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io` |
| Logical dump (for moves) | `scripts/ss kubectl -n nitrite exec zinc-maindb-1 -c postgres -- pg_dump -Fc -d nitrite-zinc > zinc.dump` (keep it private, never commit) |
| Node cap, AWS vCPU quota | Cap: `limits` in `gitops/platform/nodes/nodepool.yaml` (GitOps). The cluster plan warns while the live AWS quota is below the cap (`terraform/cluster/quota.tf`). Live quota: `scripts/ss aws service-quotas get-service-quota --region ap-southeast-1 --service-code ec2 --quota-code L-1216C47A --query Quota.Value`. Request state: `scripts/ss aws service-quotas list-requested-service-quota-change-history-by-quota --region ap-southeast-1 --service-code ec2 --quota-code L-1216C47A --query 'RequestedQuotas[].[DesiredValue,Status]'`. Ask for more (OWNER OK first, never while one is open): `scripts/ss aws service-quotas request-service-quota-increase --region ap-southeast-1 --service-code ec2 --quota-code L-1216C47A --desired-value 40`. Only the LIVE quota counts: AWS can refuse, or approve less than asked. Then nothing running breaks: on-demand capacity stops at the live quota (40 vCPU since 24 Dec 2026, 16 before) and extra pods wait |
| Spot pool | `gitops/platform/nodes/spot.yaml`. Pods get it only when CREATED, so after the first rollout recreate staging's pods: `scripts/ss kubectl -n nitrite-staging delete pod --all` (staging is down for some minutes; `rollout restart` does not work for the caches and databases, their operators undo it). Who is where: `scripts/ss kubectl get pods -A -o wide` + `get nodes -L karpenter.sh/capacity-type`. Off switch (also if AWS has no spot capacity and staging pods stay Pending): one commit that deletes the binding `staging-on-spot` in `spot.yaml` and its test in `gitops/spot.test.ts`; once Argo CD has synced `platform-nodes`, recreate staging's pods the same way |
| Pinned CPUs (staging) | `gitops/platform/nodes/pinned.yaml`; its header says what a pod needs. Proof for a pod: `scripts/ss kubectl -n nitrite-staging exec <pod> -- cat /sys/fs/cgroup/cpuset.cpus.effective` shows ONE CPU, and `nr_throttled` in `/sys/fs/cgroup/cpu.stat` stays 0. Way back: remove the pod's `durian.cloud/pinned` nodeSelector AND toleration (with the toleration left, the pod can land there again); the server goes by itself |
| EKS upgrade | bump `kubernetes_version` one minor at a time, `scripts/tf cluster apply` |
| Argo CD upgrade | bump `argocd_chart_version` in `terraform/platform/variables.tf`, `scripts/tf platform apply` |
| Flip the buy (OWNER ONLY) | in ONE reviewed commit, set BOTH `buyer.enabled: true` and `appSettings.buyer.payEnabled: true` in `values/tin.yaml`, AND remove `ATOMI_BUYER__PAYENABLED` from the `tin` ExternalSecret; by PR; manual Sync |

### The rule on `main`

The rule is `.github/main-rule.json`. It lives in GitHub's settings, so a change to that file does nothing by itself.

```bash
# is it on? Expect: deletion, non_fast_forward, pull_request, required_status_checks
gh api repos/AtomiCloud/nitrite.infra/rules/branches/main --jq '[.[].type]'
# OFF (only if GitHub's checks are broken and prod cannot wait), then ON again right after:
gh api -X DELETE "repos/AtomiCloud/nitrite.infra/rulesets/$(gh api repos/AtomiCloud/nitrite.infra/rulesets --jq '.[] | select(.name == "main: PR + green checks").id')"
gh api -X POST repos/AtomiCloud/nitrite.infra/rulesets --input .github/main-rule.json
```

A renamed CI job (`check`, `gitops`, `terraform`) blocks every merge until the rule has the new name too.

### Emergency: stop selling

> **Rule: stop SELLING, never switch PayNow OFF.**
> To stop selling PayNow, use the staff stop button or `Payment:PayNow:BookingsEnabled=false`, changed in the zinc ExternalSecret as
> described below (in `values/zinc.yaml` that line does nothing: the Secret pins it and env vars win).
> `Payment:PayNow:Enabled` stays `true` for good once PayNow was sold: `false` stops ALL of PayNow: no new refunds are sent and paid
> orders are no longer checked. `AutoRefundEnabled` is not a sales switch either. A test (`gitops/environments.test.ts`) is red when
> `Enabled` is not true in prod or in staging (the Secret value, else the values file, else zinc's default false).

Two switches in zinc stop NEW orders: `Payment:Card:BookingsEnabled` (card) and `Payment:PayNow:BookingsEnabled`
(PayNow). Everything already ordered goes on: tickets, card charges, refunds, "pay again". A PayNow QR that a customer
already has can still be paid. Admins can still buy for a customer from the wallet.

**Where:** the ExternalSecret, NOT `values/zinc.yaml`. Both switches are pinned to `"true"` there as environment
variables, and those beat the settings file: a change in `values/zinc.yaml` alone does NOTHING.
`gitops/nitrite/secrets/zinc/externalsecret.yaml` is the base of BOTH environments:

```yaml
ATOMI_Payment__Card__BookingsEnabled: "false"   # stops card sales
ATOMI_Payment__PayNow__BookingsEnabled: "false" # stops PayNow sales
```

| Stop sales in | Change (one commit) |
|---|---|
| staging + prod | these two lines in the base file |
| prod only | the two lines in the base file, AND the patch below with `value: "true"` (else staging stops too) |
| staging only | only the patch below, with `value: "false"` |

The patch: add under the existing `patch: |-` in `gitops/nitrite-staging/secrets/zinc/kustomization.yaml`:

```yaml
      - op: replace
        path: /spec/target/template/data/ATOMI_Payment__Card__BookingsEnabled
        value: "false"
      - op: replace
        path: /spec/target/template/data/ATOMI_Payment__PayNow__BookingsEnabled
        value: "false"
```

Merge (prod title: `(reaches prod: yes)`). Argo CD syncs, the Secret changes, Reloader starts a new zinc-api pod.
**Sales are fully stopped about 5 minutes after the merge** (drill in staging, 24 Dec 2026: first refused order after 3:23,
the old pod could still sell until it left, after 4:20-4:43). **Then check both** (staging: `-n nitrite-staging`):

```bash
# 1. the switch arrived: prints false (never print the whole Secret)
scripts/ss kubectl -n nitrite get secret zinc -o go-template='{{index .data "ATOMI_Payment__Card__BookingsEnabled" | base64decode}}{{"\n"}}'
scripts/ss kubectl -n nitrite get secret zinc -o go-template='{{index .data "ATOMI_Payment__PayNow__BookingsEnabled" | base64decode}}{{"\n"}}'
# 2. only NEW pods are left: AGE a few minutes, READY 1/1. While an old pod is in the list, it can still sell.
scripts/ss kubectl -n nitrite get pods -l app.kubernetes.io/name=zinc-api
```

**Urgent? Two steps by hand** bring it from about 5 minutes to 1-2 (staging: new pod ready 34 s after the
merge; prod has the same checks):

```bash
# a. right after the merge: do not wait for Argo CD's next look (up to 3 minutes)
scripts/ss kubectl -n argocd annotate app nitrite-zinc argocd.argoproj.io/refresh=normal --overwrite    # staging: nitrite-staging-zinc
# b. list the pods until the NEWEST one is READY 1/1, THEN delete each older one by its name
scripts/ss kubectl -n nitrite get pods -l app.kubernetes.io/name=zinc-api --sort-by=.metadata.creationTimestamp
scripts/ss kubectl -n nitrite delete pod <old pod>
```

Never delete an old pod before the newest one is READY: the site is then down for some seconds (it happened in the drill).
There can be more than one old pod, when another change was rolling out at the same time.

**Two or more pods (both environments).** Sales are fully stopped only when the
LAST old pod is gone, not when the first new one is ready: the list in check 2 must show NO old pod (AGE of every pod is
minutes). A rollout starts two new pods at once (maxSurge 2) and takes the old ones away after the new ones passed 60 s of
readiness. With 3 to 4 pods the rollout goes in two waves (about a minute more). `kubectl delete pod` IGNORES the PDB: in step b delete
ONE old pod, wait until the newest pod is READY 1/1, then the next. A pod that is leaving can still sell for up to 35 s after it shows
`Terminating`: sales are stopped only when NO old pod is listed any more, `Terminating` ones included (`kubectl rollout status deploy/zinc-api`
waits for all pods, use it as the sure sign).

What a customer sees: a fresh checkout page says "Booking is switched off right now" and the pay button is off. Refunds,
"pay again", Trips and saving a card go on.

**Never use `Payment:Airwallex:Enabled` for this**, nor `Card:Enabled` or `PayNow:Enabled`: they stop money that is
already moving (payment messages from Airwallex, paying again, PayNow orders and refunds). Selling again: `git revert`.

### Back to one pod (zinc, argon, Logto)

Both environments run 2 to 4 pods of zinc-api and argon, and 2 to 3 of Logto. The rules are in the SHARED files. To go back to one: in
ONE commit set `autoscaling.enabled: false` (`replicaCount` is 1 already; zinc: under `api:`) in `gitops/nitrite/values/{zinc,argon,lithium}.yaml`
for both environments, or the same line in `gitops/nitrite-staging/values/` for staging only. If you like, remove `topologySpreadConstraints`
and the PDB too (`podDisruptionBudget` for argon and Logto, `gitops/nitrite/data/zinc-api-pdb.yaml` for zinc: the data app does not prune,
delete the PDB by hand). A PDB with ONE pod and maxUnavailable 1 still lets a server drain pass.
Nothing else depends on the count.

### Emergency: switch several-times booking off

Stops NEW bookings with several times or several people "together". Bookings already made keep their rules and finish.

1. In ONE commit, set all FOUR to `false` under `Booking:` in `gitops/nitrite/values/zinc.yaml` (prod) and/or
   `gitops/nitrite-staging/values/zinc.yaml` (staging has its own values):

   ```yaml
   MultiSlotEnabled: false
   MultiSlotPriorityEnabled: false
   MultiSlotPayNowEnabled: false # prod may not have this line yet: add it
   PartyTogetherEnabled: false
   ```

   `SlotAwareBuyerConfirmed` **stays `true`**. Do not touch the database passport guard.
2. Merge. Argo CD syncs zinc by itself (prod title: `(reaches prod: yes)`).
3. **Check that a NEW zinc-api pod is Ready** (use `nitrite-staging` for staging):

   ```bash
   scripts/ss kubectl -n nitrite rollout status deploy/zinc-api --timeout=10m
   scripts/ss kubectl -n nitrite get pods -l app.kubernetes.io/name=zinc-api   # AGE: minutes, READY 1/1
   ```

Why all four: zinc refuses to start when the priority or the PayNow switch is on without `MultiSlotEnabled`. The old pod
then keeps running, so the feature silently **stays ON**. CI (`gitops/environments.test.ts`) is red if one is forgotten.
A newer zinc (being written, Dec 2026) starts anyway and only logs a warning; all four together is right for every version.
Back on: `git revert` that commit. Rolling zinc or tin back to an older version needs more steps: "Rollback" in
`docs/contributor/booking/features/multi-slot-runbook.mdx` of nitrite.zinc.

### A card hold needs a developer: a refund made by hand

Staff get the mail "card hold ... needs a look", and the staff page says "A refund of S$ ... is not in our system": somebody
gave money back on the bank's page. zinc then refunds NOTHING more of that payment by itself, until a developer has opened it.
A wrong step here pays a customer twice, so do them in this order. Staging: `-n nitrite-staging`.

```bash
scripts/ss kubectl -n nitrite exec -it zinc-maindb-1 -c postgres -- psql -d nitrite-zinc
```

**1. Look, change nothing.** The hold id is in the mail; the bank's page shows the same refund id.

```sql
\set hold '<hold id>'
BEGIN READ ONLY;
-- the payment: taken in all, the guarantee fee in it, where the refund of that fee stands
SELECT "State", "CaptureAmount", "FeeCapturedSgd", "FeeRefundState", "FallbackState" FROM "CardHolds" WHERE "Id" = :'hold';
-- the refunds that are not ours; "SettledAt" empty = nobody has opened the payment yet
SELECT f."ProviderRefundId", f."Amount", f."FirstSeenAt", f."SettledAt", f."BookingId" FROM "HoldForeignRefunds" f
  JOIN "CardHolds" h ON f."IntentId" IN (h."IntentId", h."FallbackIntentId") WHERE h."Id" = :'hold';
-- the seats and OUR refund of each: 0 due, 1 asked for, 2 at the bank, 3 paid, 4 failed
SELECT c."BookingId", c."CapturedAmount", r."Id" AS refund_row, r."Amount" AS refund, r."Status", r."DispatchToken" IS NOT NULL AS sending
  FROM "CardCharges" c LEFT JOIN "CardRefunds" r ON r."CardChargeId" = c."Id" WHERE c."HoldId" = :'hold' ORDER BY 1;
COMMIT;
```

**Now the bank's page: is this refund FINISHED (settled)?** zinc does not store that, only the bank knows.

| The bank says | Do |
|---|---|
| finished | go on below |
| still on its way | stop here, look again tomorrow. Nothing is sent meanwhile. The bank can still fail it days later, and what step 2 closed would then never be paid, with no mail and no list entry |
| failed | nothing was paid, and zinc already goes on by itself. Skip steps 2 and 3; step 4 with `NULL` only takes the entry off the list |

Ask the person who made the refund whose money it was. **Do not guess from the sum.** Then:

| The money was for | Step 2 | `"BookingId"` in step 4 |
|---|---|---|
| exactly one seat | nothing | that seat |
| several seats | B, once for every seat except the one you name in step 4 | the one seat left |
| the guarantee fee | A | `NULL` |
| seats and the fee | A and B | the one seat left |
| a present, or what the bank took too much (its own entry, "the bank FAILED the refund ...", stays in the list for ever: only OUR refund ends it) | nothing | `NULL` |

**2. Close what this refund already paid.** Without this, zinc pays that part a second time. A line closes the WHOLE debt (the whole
fee, a seat's whole refund), so only when all of it was paid. Only a part was paid: refund the rest on the bank's page too, wait until
that one is finished as well, then do step 2 ONCE and step 4 once for each of the two refunds.

```sql
BEGIN;
-- A: the guarantee fee
UPDATE "CardHolds" SET "FeeRefundState" = 'done', "UpdatedAt" = now()
 WHERE "Id" = :'hold' AND ("FeeRefundState" IS NULL OR "FeeRefundState" IN ('due', 'foreign', 'alert'));
-- B: one seat, by its refund_row from step 1
UPDATE "CardRefunds" SET "Status" = 3, "UpdatedAt" = now()
 WHERE "Id" = '<refund_row>' AND ("Status" = 4 OR ("Status" IN (0, 1) AND "DispatchToken" IS NULL));
```

Leave out the line you do not need. **Every line you ran said `UPDATE 1`? `COMMIT;` Anything else: `ROLLBACK;` and stop**: zinc
already sent that money itself, or the seat has no refund yet. Then the hand-made refund needs a person, not SQL.

**3. Wait 2 minutes, then do step 1 again.** A job that was already running can put the old value back. Still `done` / `3`:
go on. Not: step 2 again.

**4. Open the payment.**

```sql
BEGIN;
UPDATE "HoldForeignRefunds" SET "SettledAt" = now(), "SettledBy" = '<your name>', "BookingId" = NULL, "Reason" = '<why>'
 WHERE "ProviderRefundId" = '<refund id>' AND "SettledAt" IS NULL;
```

`UPDATE 1`: `COMMIT;` Anything else: `ROLLBACK;`. Within about 10 minutes zinc sends what is still owed: the named seat counts as paid
back for that sum, everybody else gets theirs. Look at step 1 and the bank's page once more.

- **A failed refund that staff paid by hand** (the retry button says no, on purpose): the same steps, line B with that seat's row, and
  `NULL` in step 4. Here too: only when the hand-made refund is finished at the bank and paid the whole sum.
  Did the hand-made one fail as well: the retry button works again.
- **"Refund it whole"** (the bank took the normal charge after the tickets were handed back): give the whole payment back on the
  bank's page. The entry stays in the list and the customer's account can't be deleted; nothing closes it.

### Make the repos private: Argo CD reads them with read-only keys (ONE order for the day)
**What changes.** Argo CD reads TWO repos by ssh, each with its own read-only deploy key (a GitHub deploy key belongs to one repo): this infra repo
(`argocd/REPO_KEY`) and zinc (`argocd/REPO_KEY_ZINC`, for its chart at the prod release tag). Nothing else is read from a service repo: the deploy
charts of **tin, helium and the sign-in chart (lithium) are copies inside this repo** (`gitops/charts/nitrite-tin|nitrite-helium|aldehyde-lithium/<version>`),
built with their dependencies CLEAN and listed in `CHECKSUMS` (`scripts/vendor-chart`). Why copies, not git paths: Argo CD (v3.6) runs `helm template` and builds a
dependency only when it is MISSING, so a `charts/*.tgz` committed in the service repo is used as it is; tin commits stale ones (26 lines of settings behind at v1.66.0 and
v1.76.0, e.g. `featureQueueName`, `slotAware`, `walletCheck*`) and could not be changed. Argon is not read by Argo CD. Argo CD starts BEFORE the secrets operator, so the keys do not
come through ExternalSecrets: `terraform/cluster` makes the 2 ed25519 keys (SSM `/nitrite/raichu/argocd/REPO_KEY*`, SOPS `argocd.repo_key*`), `terraform/platform` reads them and creates
the Secrets `argocd-key-infra` and `argocd-key-zinc` (label `argocd.argoproj.io/secret-type=repository`). GitHub's host keys are Argo CD's own. (The names are NOT `argocd-repo-*`: Argo CD's own helm install owns Secrets with names like that, and a clash would appear on the way back.)

**Pinning a version moves its chart by itself.** `scripts/set-image-tags [--env ...] tin=<tag> helium=<tag> lithium=<vX.Y.Z>` vendors that chart version (the published package;
for a build that was never published `VENDOR_TIN_CHECKOUT=<checkout of nitrite.tin>` builds it from the commit), points the env's Application at the new directory and removes every
copy no Application names (`scripts/vendor-chart --prune`). A release X.Y.Z gives chart X.Y.Z; any other tag <t> gives `0.0.0-<t>`. Once the packages are deleted use the checkout form
for every pin: `scripts/vendor-chart <tin|helium|lithium> <version> --from-git <checkout> <tag-or-commit>` (git object, committed charts/ thrown away, dependencies built clean, packaged with
the publish step's appVersion rewrite; proven to render identical to the published chart for all 6 pinned versions: tin 1.66.0/1.76.0, helium 1.22.1/1.29.0, lithium v1.6.0/v1.9.0).
`scripts/vendor-chart --check` (offline) re-checks every checksum; CI runs the same test.

**The order** (every step is checked before the next; nothing changes the cluster before step 4). The owner decided: **no Team plan, no own server; no tests at GitHub** (a repo is marked "tested here", `private/tested-here`, instead of the green-checks rule); two waves.
0. **The organisation's switch for deploy keys must be ON** (GitHub: organisation Settings > Member privileges > Deploy keys; `gh api orgs/AtomiCloud` says `deploy_keys_enabled_for_repositories`; today it says **false**).
   With it off GitHub may refuse NEW deploy keys (and may stop old ones). It is the owner's setting: look first, ask for it before step 3. https://docs.github.com/en/organizations/managing-organization-settings/restricting-deploy-keys-in-your-organization
1. *(Images are not part of this order: they stay on ghcr.io for now; the pull key for private images has its own section "Private images".)*
2. `scripts/tf cluster apply -var allow_new_generated_secrets=true`: first plan **4 to add** (2 `tls_private_key`, 2 SSM parameters), 0 change, 0 destroy. Then
   `bun scripts/secrets/writeback.ts` and commit `secrets/derived.sops.yaml` (the 2 new keys).
2b. **Merge soon after step 2.** Until the branch is merged, a cluster apply from main stops with an error (it would have to delete the 2 protected keys). Nothing breaks meanwhile.
3. `scripts/tf cluster output -json generated_ssh_public_keys`: register each PUBLIC half as a **READ-ONLY deploy key** (never "allow write") on its own repo:
   `argocd/REPO_KEY` → AtomiCloud/nitrite.infra, `argocd/REPO_KEY_ZINC` → AtomiCloud/nitrite.zinc. (A repo admin does this; the repos are still public.)
   **Then compare, do not trust "Successful" alone** (while a repo is public, a key put on the wrong repo may pass too and fail only after the switch): `gh api repos/AtomiCloud/nitrite.infra/keys` and
   `gh api repos/AtomiCloud/nitrite.zinc/keys` must list: **infra 1 key** (Argo's `argocd/REPO_KEY`), **zinc 2 keys** (Argo's `argocd/REPO_KEY_ZINC` and the CI key titled "infra CI read (gitops check)", see "CI key for zinc"; before that key exists, 1). ALL `read_only: true`, and each Argo key's `key` text equals terraform's public half of its own repo (`generated_ssh_public_keys`),
   and neither Argo key may appear on the other repo. Stop on any difference.
4. Two halves. **(a)** `scripts/tf platform apply -target='kubernetes_secret_v1.argocd_repo'`: **2 to add, 1 to change** (the 2 Secrets `argocd-key-infra`, `argocd-key-zinc` are added; `-target` also takes what the Secret depends on, so Argo CD's own
   install (`helm_release.argocd`) changes already here: the 4 old repository Secrets of its values go; I rendered the chart both ways: nothing else differs, Argo CD does not restart). Anything else: stop.
   Check in Argo CD, Settings > Repositories: both ssh addresses appear as **Successful**, and the comparison of step 3 holds. Stop until both are.
   **(b)** then the full `scripts/tf platform apply`: **0 to add, 1 to change**, 0 destroy: only the ROOT Application (`helm_release.root`) moves to the ssh address (so it must come AFTER the check that both keys work). Anything else in that plan: stop.
5. **First write down `argocd app list`** (name, sync, health). **`nitrite-tin` AND `nitrite-staging-tin` are OutOfSync TODAY** (tin-reserver and its config) and stay so: do NOT press Sync on either (a sync starts tin-loginer = a KTMB login, and could restart the ticket buyer). "Same as the list" below means exactly this list.
   **Before the merge, dev:** copy `gitops/charts/aldehyde-lithium` from this branch onto `ets` and push (see step 8). Then merge the branch (every address ssh; tin, helium and lithium from the copies). Argo CD re-reads everything: **expected: every Application as in the list written down before (Synced + Healthy, except `nitrite-tin`, OutOfSync as before), no pod restarts, and no
   rendered difference at all** (0 lines for prod, staging, monitoring; helium's labels too: the copies are the published charts). Check: `argocd app list`.
6. Only now, **after step 5 is stable**, make repos private on GitHub, in TWO WAVES (owner: no Team plan, no server, no tests at GitHub): **first zinc**, then, later, **second infra**, tin, helium, lithium (aldehyde.lithium) and argon (if it is still public). A read key also works on a public repo, so the whole branch (infra AND zinc by ssh) is merged ONCE, before either wave.
   **Order (owner/gasper): 1 the owner's click (step 0) > 2 the keys (step 3, and the CI key "CI key for zinc" below) > 3 a pull request of THIS repo is green WITH the CI key (its log shows "authenticated by ssh as the deploy key of AtomiCloud/nitrite.zinc"; the key itself is never printed) > 4 zinc private > 5 run the check `gitops` again on main (re-run, or the next PR).** The check `gitops` STAYS required on infra main; it reads zinc by its own key, so zinc private does not block any infra merge, production's included.
   Argo CD reads only infra and zinc; the others are not read by the cluster. **aldehyde.logto is a FORK**: GitHub does not let a fork change its visibility by itself ("You cannot change the visibility of a fork by itself"), so it is NOT in this list;
   it is its own task (a new private repo). Hard-refresh every Application after each wave: same list as written down in step 5 (they now work only through the keys). Repositories: two Successful.
7. **CI at GitHub while infra is public:** the 3 checks (`check`, `terraform`, `gitops`) stay and stay required (they cost no minutes on a public repo). Only `gitops` needs zinc: it gets its OWN read-only deploy key (**not Argo's**), see "CI key for zinc" below. No secret in a run (a fork's pull request has none) = the render reads zinc without a login: green while zinc is public, red after it is private (a fork cannot read it, as it should).
   **Only when infra itself turns private (wave 2)** does the branch `chore/no-checks-at-github` come in: it switches every job off (`workflow_dispatch` only: the free private minutes are 2,000 a month for ALL our repos). Its trap: it can only be merged when the repo is private (the free plan drops the rule then) or after the 3 checks are taken out of the rule on main first (a PR that switches them off can never turn them green). Never merge it before.
   The same checks run here: `direnv exec . bun scripts/render-envs.ts .render` then `RENDER_DIR=.render bun test gitops scripts` (a laptop without read access to zinc can use `RENDER_GITHUB_TOKEN` / `GH_TOKEN`). **After infra is private nothing at GitHub guards infra main: a direct push goes live.** Merge only after the local run (`private/tested-here`) and a review.

### CI key for zinc (the GitHub check `gitops`)

A THIRD key pair: read-only, registered on **nitrite.zinc only**, used by one step ("Render both environments" of the job `gitops` in `.github/workflows/secrets.yaml`) through the Actions secret `ZINC_READ_KEY` of THIS repo. It is not in terraform or SSM and not Argo's keys. The step: the secret is that step's `env` only (never the job, never an action),
a file of mode 600 under `RUNNER_TEMP`, `GIT_SSH_COMMAND` with `IdentitiesOnly=yes` and the pinned github.com host key, removed when the step ends, never printed; before the render it asks GitHub who the key is ("Hi AtomiCloud/nitrite.zinc!") and fails on any other answer, and the render has no https way back (`RENDER_SSH_ONLY=1`).
The tests step after it downloads nothing (it reads the clone the render made, `.render/.charts`). When the render step ends (also when it fails) everything of zinc's clone except its chart (`infra/root_chart`) is deleted, because infra is PUBLIC and the clone holds zinc's whole source; the workflow has no upload-artifact and no cache (tested). Never `pull_request_target`. (`gitops/ci-zinc-key.test.ts` checks all of it.)

**Make it** (a repo admin; on this machine, nothing is typed into chat). **Order inside: the deploy key on zinc FIRST, check the list, THEN the secret.** Deploy keys may still be off for the organisation (step 0): a refused key must stop here, because a secret without a working key makes `gitops` red on every PR once this branch is on main, production's too.
```
umask 077; d="$(mktemp -d)"; chmod 700 "$d"
ssh-keygen -t ed25519 -N "" -C "nitrite.infra CI: read nitrite.zinc" -f "$d/k"
gh repo deploy-key add "$d/k.pub" -R AtomiCloud/nitrite.zinc -t "infra CI read (gitops check)"   # NO --allow-write; stop here if refused
gh repo deploy-key list -R AtomiCloud/nitrite.zinc     # the new key is there, read-only (zinc: Argo's key + this one)
gh secret set ZINC_READ_KEY -R AtomiCloud/nitrite.infra < "$d/k"                      # only now; from the file, by stdin
shred -u "$d/k" "$d/k.pub"; rmdir "$d"
```
Check: `gh secret list -R AtomiCloud/nitrite.infra` shows `ZINC_READ_KEY`. The deploy-keys switch of the organisation must be ON (step 0).
**Renew:** make a new pair as above (deploy key first, list, then the secret), THEN `gh repo deploy-key delete <old id> -R AtomiCloud/nitrite.zinc` (the id is in the list), then re-run the check. **Take away:** `gh secret delete ZINC_READ_KEY -R AtomiCloud/nitrite.infra` and `gh repo deploy-key delete <id> -R AtomiCloud/nitrite.zinc`; the check then reads zinc without a login again (works only while zinc is public).
**Proof before zinc goes private:** open a pull request of this repo (same repo, so it has the secret); in the log of "Render both environments" the line `zinc read key: authenticated by ssh as the deploy key of AtomiCloud/nitrite.zinc` must show and the render must be green; a missing or wrong key makes the step fail, it never falls back to the public address.
8. Dev (branch `ets`) **cannot be rebased first**: main has `gitops/charts/aldehyde-lithium` only AFTER this branch is merged, and `ets` has no such directory today. So, BEFORE the merge (step 5):
   put `gitops/charts/aldehyde-lithium` from this branch on `ets` and push; rebase `ets` on main later (the copy itself merges without a conflict, but **once this branch is on main, `ets` with main CONFLICTS in `gitops/clusters/raichu-emerald/dev/apps.yaml` and `gitops/dev-rendered.test.ts`: take main's `dev/apps.yaml`, and resolve the test by hand. Do that BEFORE zinc goes private: until then `ets` still reads zinc by https in its own render**). Without it, after the merge dev's sign-in Application shows an
   error and dev's zinc and argon may wait behind it; running pods stay, and prod and staging never wait for dev. Dev's Applications use git@ addresses that differ from the old https ones, so they can show red for some minutes until their own addresses change. Dev uses the same two keys.
9. New cluster (`scripts/up`): after step 2 (cluster) register the 2 public halves (step 3), THEN step 4 (platform). Before the keys are on GitHub the root Application shows a ComparisonError and retries by itself.

**The way back (each step undoes alone):**
- Repos made private by mistake / anything fails after step 6: make the repo **public again**; Argo CD keeps working (ssh with a key also works on a public repo).
- Address change (step 5) wrong: revert the merge commit(s). **A revert does not move the ROOT Application back**: only terraform does (root is set by terraform). Harmless while the key works; do it when the key is wrong, and write it **`scripts/tf platform apply -target='helm_release.root'`**. A plain `platform apply` after a full revert FAILS in the plan ("dial tcp 127.0.0.1:80: connection refused"): the reverted code has no kubernetes provider, but the state still holds the 2 Secrets (tried in a toy copy; the plan with `-target` passes). Or keep `terraform/platform` out of the revert. That brings back OCI charts for tin, helium and lithium, so the published packages must still exist: do NOT delete them before step 5 has been stable for a week.
- A key is wrong: rotate it (`TF_VAR_rotate_generated_secrets='["argocd/REPO_KEY_ZINC"]'` as in "Add a generated key"; the keys have `prevent_destroy`), swap the deploy key on GitHub, `scripts/tf platform apply`.
- Nothing in steps 2-4 is destructive: the Secrets and SSM keys can stay unused.

**What still reads anonymously after this** (public on purpose; if one goes private it needs its own key or a copy): Argo CD's third-party charts (cloudnative-pg, external-secrets, jetstack, stakater,
metrics-server, external-dns, grafana, dragonfly-operator); `ghcr.io/atomicloud/sulfoxide.bromine` (an AtomiCloud package: a dependency of the zinc chart; zinc's prod chart is read by git path and Argo builds it,
so this package must stay public; the copies of tin and lithium already contain it); `ghcr.io/dragonflydb/dragonfly/helm` (zinc's dependency); the **images** the pods pull (`ghcr.io/atomicloud/nitrite.*`):
until the images move (not decided here) they stay public; the `nix-registry` flake input of the service repos. The packages `ghcr.io/atomicloud/nitrite.tin/root-chart`, `nitrite.helium/root-chart`
and `aldehyde.lithium` are NOT read by anything here any more and may be deleted after step 5 has been stable (they remain the first source of `scripts/vendor-chart`; after that use `--from-git`).
**Not proven:** (a) that a deploy key clones a private repo's chart from Argo's repo-server (standard; the first sync after step 6 is the proof); (b) the first real zinc pin after the packages are gone, built with `--from-git` (tested only against the published copies).

### Add a generated key (e.g. zinc `Pii:ReferenceKey`, zinc PR 36)

A new entry in `local.generated` (`terraform/cluster/ssm.tf`) is in neither
`derived.sops.yaml` nor SSM yet, so the apply needs the flag ONCE. Lead only, in this order:

1. `scripts/tf cluster plan -var allow_new_generated_secrets=true`. Expect ONLY the new
   keys: for zinc PR 36, 2 `random_password.generated` + 2 `aws_ssm_parameter.generated`
   (`/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey` and the `/nitrite-staging/raichu/` one),
   plus the new output `alb_subnet_cidrs`. Any other change: stop.
2. `scripts/tf cluster apply -var allow_new_generated_secrets=true`, from the PR branch
   (before merging it).
3. `bun scripts/secrets/writeback.ts` and commit `secrets/derived.sops.yaml`. **Required**:
   the next plain apply fails while a live key is missing from that file.
4. Only now merge the gitops change that reads the key. Merged earlier, the zinc
   ExternalSecret cannot find it: ESO keeps the old Secret, but the app shows Degraded and
   its sync stops at wave -1. Reloader rolls zinc when the Secret gains the key.
5. Check the key is there WITHOUT printing it:
   `scripts/ss kubectl -n nitrite-staging get secret zinc -o go-template='{{ len (index .data "ATOMI_Pii__ReferenceKey") }}'`
   (base64 length, 88 for 64 chars), then the same in `nitrite`.

zinc PR 36 also reads `Pii:KnownNetworks` (in `gitops/nitrite/values/zinc.yaml`, both envs):
the ALB's public subnets, so `X-Forwarded-For` is trusted only from the ALB. After the
rollout, one staff reveal on staging must log the caller's public IP, not a `10.80.x.x` one.

### Staging databases: 1 → 2 copies, backups on (one-time switch)
Staging's Postgres was one copy without backups; it now has prod's setup (2 copies, WAL archive, daily backup). Order matters:
1. **Terraform apply first** (new bucket `…-staging-backup` + roles `zinc-maindb-staging`/`lithium-maindb-staging`). Check the bucket is EMPTY: CNPG refuses to archive into a folder that already has WAL or backups (`Expected empty archive`). A new bucket is; to reuse a name, empty it first.
2. **Then merge the gitops change**, in a quiet moment and nothing else in the same minutes. CNPG first makes the second copy (no break), then restarts the primary on its disk with the backup sidecar: zinc and sign-in have no database for that moment. It does not switch over during this. Never merge before the apply: without the role the archive fails and WAL piles up on the disk. **Wait for `ContinuousArchiving` = True on both databases** (`scripts/ss kubectl -n nitrite-staging describe cluster`) before anything else touches them: while archiving fails, the next switchover hangs.
3. After: `scripts/ss kubectl -n nitrite-staging get cluster` (2 ready), run a backup (`cnpg backup zinc-maindb -n nitrite-staging --method plugin --plugin-name barman-cloud.cloudnative-pg.io`) and wait for phase `completed`.
4. **Practise a restore here, not in prod:** new Cluster from the staging backup (`bootstrap.recovery` + `externalClusters` with the barman plugin, `serverName` = the old cluster name) in a scratch name. It needs `serviceAccountName: zinc-maindb` (or `lithium-maindb`), else it has no right to read the bucket, and NO `isWALArchiver` plugin of its own (it would write into the real archive). Check the data, delete it. `quote-store` stays one copy, no backups.

### silicon (backoffice, STAGING ONLY): pin an image, switch it off
silicon is the staff site: https://backoffice.staging.snatcherseal.com, one pod, namespace nitrite-staging, Argo app
`nitrite-staging-silicon`. Files: `gitops/nitrite-staging/values/silicon.yaml`, `gitops/nitrite-staging/secrets/silicon`,
and its small sign-in step in `gitops/nitrite-staging/lithium/silicon` (a Sync hook of the silicon app, wave -2; staging only; the shared
provisioner and the sign-in app's render are untouched).
Its cookie secret is its own (SSM `/nitrite-staging/raichu/silicon/LOGTO_COOKIE_SECRET`), never argon's.

- **Before the first merge:** the image package `nitrite-silicon` must be **public** (no pull secret here: a private one turns the
  app, `nitrite-staging` and root red). Its certificate is ISSUED (2026-12-24): an Ingress host with no certificate stops the
  shared load balancer from applying changes for ALL sites.
- **Pin an image** (public image `ghcr.io/atomicloud/nitrite.silicon/nitrite-silicon`): in `gitops/nitrite-staging/values/silicon.yaml`
  set `image.tag` to the release tag (never `latest`) AND `replicaCount: 1`, open a PR.
- **Switch it off**: `replicaCount: 0` in the same values file (Ingress, Secret and certificate stay).
- **Remove it completely, in this order:** (1) set `replicaCount: 0` and delete the Ingress first (remove the app from
  `gitops/clusters/raichu-emerald/staging/apps.yaml`; its finalizer makes Argo delete its objects, the Ingress included), wait until
  the Ingress is gone; (2) only then remove the certificate in terraform (a certificate still used by a listener cannot be deleted
  and a removed one with a live rule breaks the shared load balancer); (3) the Logto app by hand last. Its sign-in step is a Sync
  hook of the same app (`gitops/nitrite-staging/lithium/silicon`); the sign-in app `nitrite-staging-lithium` is not involved.

### ETS and night pods with a play KTMB (STAGING ONLY)

App `nitrite-staging-ets`, one values file: `gitops/nitrite-staging/values/ets.yaml`. Eight pods, one of each, never two: the play
KTMB, five of tin (counter, enricher, recoverer, returner, buyer), helium's poller and reserver. The chart refuses the real KTMB, any
account but `play` and any other namespace. Tickets of the play KTMB have numbers that begin with `PLAY`; no money moves there.
No automated sync. **After the first merge press Sync at once** (0 pods, harmless): the root waits for an app that is `Missing`.

On, in this order:

1. zinc of staging is a release whose refund list knows `trainType` (none up to v1.131.0: an older one ignores the word and gives
   the Shuttle's list), sells only the kinds that are in `ets.trainTypes`, for the listed test accounts, and its passport guard is on.
2. First a pull request with helium's refund job, with every train type of the pods, more is right (`refunder.appSettings.zinc.refundTrainTypes: "ets,night"` in
   `values/helium.yaml`, release v1.31.0 or newer), then one with
   `ets.tag` 1.87.0 or newer (the play KTMB is in it; night needs 1.88.0) and `enabled: true`.
   `gitops/ets.test.ts` is red when the refund job is missing.
3. The old small buyer of the REAL KTMB has the same name, and the keys of step 4 are its locks. So first:
   `scripts/ss kubectl -n nitrite-staging get deploy,configmap,pod -l app=ets-buyer` shows nothing. Else end it (its tool with
   `MODE=stop`) and wait until its pod is gone. The Sync would fail on it too.
4. On STATE, before the Sync: `SET ets:buyer:spent 0` (without it the buyer does not pay; an older number is of the old small
   buyer, whose books are written down), `SET ets:reserver:engine rust` (without it the reserver calls nobody), and
   `DEL ets:buyer:stop` after a look at why it is there. **Leave `ets:reader:stop` alone**: no pod here reads it, it holds back the
   fares reader, which calls the REAL KTMB.
5. Sync `nitrite-staging-ets`. The pods start in order: play KTMB, counter, enricher, then the others, the buyer last.
6. When all eight run and every zinc pod has the SECOND release with the booking engine: the pull request with zinc's `Booking.OtherTrainTypes: true` (zinc rolls out). Before a kind goes on, all of this must
   stand, else every train is only "not sold" and nobody sees why: passport guard on, an exchange rate, the ETS fees, the cancel rule (50
   percent, closes 130 minutes before departure), fares younger than 26 hours, and the
   testers' old waiting ETS orders cancelled (else the same train says "already ordered"). Then on the staff page: limits, routes, and the kinds of
   `ets.trainTypes` last. After the first such order zinc must not go back to a release without the booking engine.
7. Last, a pull request of its own: `ETS_ENGINE: "true"` in `values/argon.yaml`. The website then puts these trains into the cart and
   orders reach the pods. The way back begins on zinc's staff page ("Off by hand"), then the pods,
   the website last: its switch only hides the button.

The buyer stops at its limits, RM 200 a ticket, 300 a day, 500 in 7 days and in all, also with play money (so high only with the
play KTMB; else 140 / 150 / 150 / 150: four lines in `values/ets.yaml` and four in `values/zinc.yaml`, `gitops/ets-limits.test.ts` says when). To go on: `SET ets:buyer:spent 0` (that is
only the sum in all) and `DEL ets:buyer:day:<day>` for today and the 6 days before, Malaysia's date, as `ets:buyer:day:2027-02-23`.
Stop everything at once: `SET ets:ktmb:stop <why>` on STATE. The fares reader of the real KTMB obeys the same key: before you delete
it, read who wrote it and why, for deleting frees that reader too. After a refusal the pods themselves write BOTH `ets:ktmb:stop`
and `ets:buyer:stop`: read why, then delete both. Then restart the pods to go on. Pods to 0:
`enabled: false` and Sync; buyer, returner and recoverer may take 11 minutes to end, that is right.
**Off by hand** (no pull request; no automated sync and no HPA, so it stays until somebody presses Sync). **First the staff page of zinc: ets
and night off**, and see one quote refused. That alone stops new orders at once, from open pages and the API too; the website's switch
only hides the button and comes after the pods. An order that was paid before is not lost: it is bought when the pods are on again, or
the money comes back after departure. Then the pods: begin 15 minutes before they must be off. With time, `SET ets:buyer:stop <why>`
on STATE: no new purchase begins. A pod that buys ends only when its purchase has
its end, so "pod gone" also says "no purchase is running". The play KTMB goes last, so that a payment can end:

```bash
scripts/ss kubectl -n nitrite-staging scale --replicas=0 deploy/ets-buyer deploy/ets-returner deploy/ets-recoverer deploy/ets-reserver deploy/ets-poller deploy/ets-enricher deploy/ets-counter
scripts/ss kubectl -n nitrite-staging get pod -l app.kubernetes.io/instance=ets   # again until only play-ktmb is left: 11 minutes at most
scripts/ss kubectl -n nitrite-staging scale --replicas=0 deploy/play-ktmb
scripts/ss kubectl -n nitrite-staging get pod -l app.kubernetes.io/instance=ets   # "No resources found" = off
```

**On again**: `DEL ets:buyer:stop` after a look at why it is there, then Sync `nitrite-staging-ets` (it puts back one pod of each). Leave
`ets:buyer:spent` and `ets:reserver:engine` as they are. Last, when the pods run: the kinds of `ets.trainTypes` on again on the staff page.

Rules in `templates/network.yaml` count only while the cluster enforces them (EKS Auto Mode: ConfigMap `amazon-vpc-cni` in
`kube-system` with `enable-network-policy-controller: "true"`). Without it the programs' own check of the address is the lock.

### Two reservers: tin-reserver in Go, helium-reserver in Rust

Only one of them calls KTMB. The key `reserver:engine` on STATE says which: no key or `go` = tin-reserver, `rust` =
helium-reserver, `off` = nobody. Both read it every second; the one that takes over waits 3 more seconds.
helium-reserver has 0 pods until `values/reserver.yaml` of that environment says `enabled: true`. The commands below name staging;
production has its own app `nitrite-reserver`, its own `gitops/nitrite/values/reserver.yaml` and its own key on its own STATE.
**Production's tin must be 1.82.0 or newer with `reserver.engineKey` first**: an older one ignores the key and calls beside Rust.

Stop everything: `SET reserver:engine off`. No new call after 1 second; a Reserve that is already on its way ends by itself (60
seconds at most) and its seat still goes to the buyer. helium-reserver also stops 2 seconds after STATE went silent.
**tin-reserver obeys only when its `reserver.engineKey` is set (step 1) and it can read STATE.** Before step 1, or when a pod of
it does not log `this reserver only watches`: scale tin-reserver to 0. `go` is not a stop: tin-reserver calls then, if
it has pods. Pods to 0: `enabled: false` and Sync.

The apps `nitrite-staging-reserver` and `nitrite-reserver` have no automated sync, as tin: after every merge a person reads the diff and presses Sync.
**After the first merge press Sync at once** (0 pods, harmless): until then the app is `Missing`, so `nitrite-staging` is not
Healthy and the root may wait there and not go on to monitoring and dev. `nitrite-reserver` hangs on the root itself: until its
Sync the root may not go on to staging either.
After a change of Secret `tin` restart it by hand, as tin: `scripts/ss kubectl -n nitrite-staging rollout restart deployment/helium-reserver`.

Switch over, in this order. While tin-reserver has no pods (`ktmbLoginReplicas: 0`), set the key to `off` before it gets any:
that switch starts loginer, enricher, poller and tin-reserver together.

1. `SET reserver:engine off` on STATE, and only then Sync `nitrite-staging-tin` with a tin that has `reserver.engineKey:
   "reserver:engine"` in its values. An older tin goes on calling, whatever the key says. Check its log for `Reserver engine`.
2. The image is public, as those of the other programs. tin-buyer runs with `buyer.reportHolds: true` (staging has it).
   Then `values/reserver.yaml`: the image tag, `ktmbUrl`, every account by loginKey in the order of tin, `enabled: true`. The pod
   only watches. The first account is `ktmb.loginKey` of tin (`login-session`). The others are what this prints, in the same
   order (names only, no mail, no password):
   `scripts/ss kubectl -n nitrite-staging get secret tin -o json | jq -r '.data["ATOMI_KTMB__MORE_ACCOUNTS"] // "W10=" | @base64d | fromjson | .[].loginKey'`
   Leave `several.stopAfterWin: true`, with one account too. More pods: `several.maxPods`, up to the number of accounts.
3. Dashboard "Reserving": "KTMB accounts without a reserver" is 0.
4. On STATE: `SET reserver:engine off`. Wait until EVERY pod of tin-reserver has logged `this reserver only watches`: one
   that cannot read the key goes on calling. Then `SET reserver:engine rust`.

Back: `SET reserver:engine go`. The pod of tin-reserver is still there and warm, it calls again after about 4 seconds.

The list of accounts: add at the end only and never change the order. The place decides which login is read (the first
one uses `ktmb:userData` and `ktmb:store`), so another order means the lease of one account with the login of another.
Never two rollouts of helium-reserver at once: with three different lists that overlap in a ring (ab, bc, ca) an account
can stay without a pod for as long as they differ.

Never delete `ktmb:lease:*` by hand while pods run, and keep STATE at one copy without eviction: a lost lease can give one
account to two pods for 2 seconds.

### Quote service (STAGING ONLY): the internal quote service zinc calls

zinc (`Guarantee:Mode`, staging `Shadow`) calls an internal quote service at
`http://quote.nitrite-staging.svc.cluster.local:8080` with the header token `Guarantee:QuoteToken`.
Its code is in a PRIVATE repo, so there is no image to build: app `nitrite-staging-quote`
(chart `gitops/charts/quote`) runs an init container (pinned `alpine/git`) that clones ONE pinned
commit (`gitops/nitrite-staging/values/quote.yaml`, full 40-hex SHA) over SSH with a read-only
deploy key, checking GitHub's published host keys only; then the pinned Bun image runs it.
In-cluster only (ClusterIP, no Ingress). Prod: nothing (no app, no keys, zinc default `Off`).

| Piece | Where |
|---|---|
| Token, DB password, deploy key | terraform generated keys `staging:quote/*` (`ssm.tf`), SOPS `staging_quote.*` |
| zinc's copy of the token | none: the staging zinc ExternalSecret reads the SAME parameter `quote/QUOTE_TOKEN` |
| Read-only DB role `quote_ro` | CNPG managed role on staging `zinc-maindb` (`gitops/nitrite-staging/data`): `pg_read_all_data`, LOGIN, connection limit 10 (service pool 4 x 2 during a rollout + the 2 retrain ticks), nothing else. Password Secret `quote-maindb-role` (ESO). The service connects through `zinc-maindb-rw` (it follows the primary after a switchover; `-ro`, the second copy, would work too now) |

First rollout (done once; same order as "Add a generated key"): `scripts/tf cluster plan -var
allow_new_generated_secrets=true` (expect 6 to add: 2 `random_password`, 1 `tls_private_key`, 3
`aws_ssm_parameter`, nothing else), apply, `bun scripts/secrets/writeback.ts`, commit
`secrets/derived.sops.yaml`. Register the public key (`scripts/tf cluster output generated_ssh_public_keys`)
on the private repo as a **read-only** deploy key. Only then merge the gitops change.

- **Release a new version:** bump `source.commit` in `gitops/nitrite-staging/values/quote.yaml` (reviewed PR).
  The init container fails (pod stays Init:Error) if the commit is not reachable with the deploy key.
- **Rotate the token:** `docs/SECRETS.md` §3 with `staging:quote/QUOTE_TOKEN`, then force-sync BOTH
  ExternalSecrets (`scripts/ss kubectl -n nitrite-staging annotate externalsecret quote zinc force-sync=$(date +%s) --overwrite`;
  Reloader rolls both). Until both rolled, zinc's calls get 401 and it simply offers no quotes.
- **Rotate the deploy key** (GitHub allows several deploy keys, so old and new can both be registered).
  Window: from step 2 until step 3 is done, the NEW key is in SSM (and reaches `quote-deploy-key` within
  the ESO refresh, up to 1 h) but GitHub does not know it, so any quote pod created then stays in `Init`.
  Running pods keep serving. Do steps 2 and 3 back to back and do not restart, scale or drain quote pods
  until step 3 is done:
  1. Reviewed commit: set `prevent_destroy = false` on `tls_private_key.generated` in `ssm.tf`.
  2. `TF_VAR_rotate_generated_secrets='["staging:quote/DEPLOY_KEY"]' scripts/tf cluster apply -replace='tls_private_key.generated["staging:quote/DEPLOY_KEY"]'`
     (only that key; the plan must show nothing else replaced), then `bun scripts/secrets/writeback.ts`.
  3. Right away: add the NEW public key (`scripts/tf cluster output generated_ssh_public_keys`) as a read-only deploy key.
  4. Force-sync `quote-deploy-key`, restart `deploy/quote`, check the clone log; only then delete the OLD key on GitHub.
  5. Restore `prevent_destroy = true`, commit `secrets/` and `ssm.tf`.
- **Check it** (prints status codes only, never the token or a response body; exits non-zero on failure):
  ```bash
  scripts/ss kubectl -n nitrite-staging get deploy/quote externalsecret/quote externalsecret/quote-deploy-key
  scripts/ss kubectl -n nitrite-staging logs deploy/quote -c clone          # "cloned <sha>"
  scripts/ss kubectl -n nitrite-staging exec deploy/quote -c quote -- bun -e '
    const h = { "x-quote-token": process.env.QUOTE_TOKEN };
    const a = await fetch("http://127.0.0.1:8080/readyz");
    const b = await fetch("http://127.0.0.1:8080/v1/policy", { headers: h });
    const ok = a.ok && b.ok && typeof (await b.json()) === "object";
    console.log("readyz", a.status, "policy", b.status, ok ? "json ok" : "FAILED"); process.exit(ok ? 0 : 1);'
  ```

#### Retrain loop (STAGING ONLY)

The service keeps its models in its own tiny Postgres, `quote-store` (CNPG, 1 instance, 1Gi, no backups; owner
Secret `quote-store-app`, `uri` = `STORE_DB_URL`). zinc's database stays read-only for it. Two CronJobs run
`src/ops/cli.ts tick` from the same pinned commit, with no Kubernetes API token:

| CronJob | When | What |
|---|---|---|
| `quote-retrain-nightly` | 03:00 Asia/Singapore | checks new tickets, drift and events, decides retrain yes/no (reason logged), trains only when needed; switches only if a 5-week walk-forward check says the new model is not worse (about 10-15 min of one core) |
| `quote-retrain-requests` | every 10 min | serves the owner's "Retrain now" (the owner page in argon); exits in seconds otherwise |

The quote pod polls the store and swaps to a newly promoted model within a minute. Owner page: argon `/retrain`.

- **Roll back (one line):** `scripts/ss kubectl -n nitrite-staging exec deploy/quote -c quote -- bun run /app/src/ops/cli.ts rollback`
  (`--to <version>` for an older one; `status` / `runs` / `audit` print JSON). The pod switches within a minute.
- **Make a newly deployed model file live** (a deploy alone never replaces the live model once the store has one):
  `scripts/ss kubectl -n nitrite-staging exec deploy/quote -c quote -- bun run /app/src/ops/cli.ts activate-file`.
- **Run a tick now:** `scripts/ss kubectl -n nitrite-staging create job --from=cronjob/quote-retrain-requests quote-retrain-manual-$(date +%s)`.
- **Base dataset (once, from the model author's export):** port-forward `svc/quote-store-rw` and run
  `STORE_DB_URL=... bun run src/ops/cli.ts dataset-put <dir>` from the private repo (password from `quote-store-app`, never printed).
- **Store lost or recreated?** CNPG makes a NEW `quote-store-app` password, which the running quote pod does not pick up (Reloader only watches labelled Secrets): restart it right after the store is back, `scripts/ss kubectl -n nitrite-staging rollout restart deploy/quote`. The pod then re-seeds the deployed model file; old versions and run history are gone (staging only). The CronJobs read the Secret fresh on every run.

### Email (SES): sign-up codes and notifications

One Amazon SES identity, `snatcherseal.com` in ap-southeast-1 (`terraform/cluster/ses.tf`), sending
as `noreply@snatcherseal.com` (IAM allows no other From).

| Piece | Where | Notes |
|---|---|---|
| Domain identity + Easy DKIM (3 CNAMEs `*._domainkey`) | `ses.tf`, Cloudflare | 2048-bit keys |
| MAIL FROM `mail.snatcherseal.com` (MX → `feedback-smtp.ap-southeast-1.amazonses.com`, SPF `include:amazonses.com`) | `ses.tf`, Cloudflare | SPF passes AND aligns (DMARC) without touching the apex |
| DMARC `_dmarc.snatcherseal.com` `p=none` | `ses.tf`, Cloudflare | report-only, never blocks mail. `dmarc_rua` adds a report mailbox |
| **Lark** (apex MX + apex SPF `include:spf.onlarksuite.com`) | Cloudflare, by hand | **untouched**: inbound mail and Lark's own sending keep working |
| Logto SES key (IAM user `raichu-emerald-lithium-ses[-staging]`, send-only) | `ses.tf` → SSM `<prefix>/lithium/SES_*` → ExternalSecret `lithium-email` (staging overlay only until prod email is on) → `lithium-provisioner` | the ONE AWS key in the cluster: Logto's SES connector takes no default credential chain. Not in SOPS (a rebuild makes a new one) |
| zinc | Pod Identity (roles `zinc_api[_staging]`, `ses:SendEmail` From-pinned) | no key. Needs the zinc SES transport (zinc PR) + its config; `Notification.Enabled` stays **false on prod** |

`EMAIL` (provisioner Job env, per env): `off` = Logto's connectors and sign-up methods are not
touched. `connector` = only the SES connector (nothing changes for users). `ses` = the connector
AND the email becomes mandatory. Before the connector is written or the email made mandatory,
the provisioner does ONE real send through SES (Logto's connector test, to the SES mailbox
simulator `success@simulator.amazonses.com`, or `EMAIL_TEST_TO`). If it fails (domain not verified
yet, bad key, IAM) the run FAILS (sync shows failed) and the email connector and sign-up settings stay as they were; the idempotent resource/app/JWT steps run before this check for SES, so those may already be in place. A missing key fails earlier, while the env is validated, before Logto is contacted at all.

What a user sees with `EMAIL=ses`: sign-up asks for username, password **and email**, then a
6-digit code mailed from SnatcherSeal. **Existing username-only users** are asked by Logto at
their next sign-in to add an email and enter its code (Logto's mandatory sign-up profile), then
continue. That only works if SES can DELIVER to them: in the **SES sandbox** only verified
addresses get mail, so a user whose address is not verified would be stuck at the code step.
That is why prod waits for production access, and staging users must be sandbox-verified.
"Forgot password" works by email code. zinc picks the email up from the next token sync
(argon), so booking/ticket emails can reach it.

**Rollout (staging first, one step at a time; each PR waits for the step before):**

1. Lead: `scripts/tf cluster plan`, owner reviews, `scripts/tf cluster apply` (PR "SES + Logto
   email", staging `EMAIL=connector`). Creates the identity, DNS records, the staging Logto key and
   the zinc staging permission. Within about an hour check:
   `scripts/ss aws sesv2 get-email-identity --email-identity snatcherseal.com --query '{v:VerifiedForSendingStatus,dkim:DkimAttributes.Status,zone:DkimAttributes.SigningHostedZone}'`
   Check the ZONE FIRST (it is known at once; DKIM can only succeed with it). Then
   → `true`, `SUCCESS`, and the zone must equal `ses_dkim_signing_zone` (default `dkim.amazonses.com`;
   if SES says otherwise, set it in `terraform.tfvars` and apply again). MAIL FROM:
   `--query MailFromAttributes.MailFromDomainStatus` → `SUCCESS`.
2. Sync `nitrite-staging-lithium` (it auto-syncs; a run before step 1 is done FAILS at the test send
   and retries, which is expected). Log: `SES test send ok (mailbox simulator)`, `created email
   connector aws-ses-mail`. Users see no change.
3. **SES sandbox test:** put the addresses of EVERY staging user who will sign in into the gitignored
   `terraform/cluster/terraform.tfvars` (`ses_sandbox_recipients = ["you@example.com"]`), apply, each
   clicks the link AWS mails them. Real-delivery check: Logto console (port-forward, step 6) →
   Connectors → Email → AWS → "Send test" to your address; check the headers: `dkim=pass`,
   `spf=pass` (mail.snatcherseal.com), `dmarc=pass`. Before step 4, EVERY such address must say
   `true`: `scripts/ss aws sesv2 get-email-identity --email-identity <address> --query VerifiedForSendingStatus`
   (the provisioner's own test send goes to the SES simulator, which works in the sandbox: it
   does NOT prove a real user gets the code).
4. Staging enforcement (PR "staging email sign-up ON", `EMAIL: ses` in the staging overlay): merge,
   sync. Then on `staging.snatcherseal.com`: sign in with an existing user → asked for an email →
   code arrives → continue. New registration (staging sign-up is open since 2026-12-19):
   "Create account" → username +
   password + email → code → account made, zinc profile has the email.
5. **Owner (AWS console, only you can do this):** request SES production access with the text in
   `docs/SES-PRODUCTION-ACCESS.md`. AWS answers within about a day. Sandbox = 200 mails/day, verified recipients only.
6. Prod (PR "email sign-up ON in prod", only after 4 + 5): first
   `scripts/ss aws sesv2 get-account --query ProductionAccessEnabled` must say `true` (out of the
   sandbox; otherwise real users could not get their code). Then apply terraform FIRST (`email_envs` gains
   `"prod"`: the prod key lands in SSM), then merge (`EMAIL: ses`), sync `nitrite-lithium`, check the log
   as in step 2, then sign in once on `snatcherseal.com`.
7. zinc email (later, separate): zinc release with the SES transport, then `Smtp.TRANSACTIONAL`
   `Transport: Ses` in the zinc values; `Notification.Enabled` true only by an owner decision.

**Turning email sign-up OFF again** (`EMAIL: off` alone changes nothing in Logto), in this order:
1. Set `EMAIL: off` in that env's Job / overlay (prod `job.yaml`, staging overlay), reviewed commit,
   push, sync `<app>-lithium` and wait for its `lithium-provisioner` Job to finish. From now on no
   sync re-applies the email settings. (Doing the console step first: any sync in between would
   put the email requirement back.)
2. Logto console (port-forward, step 6) → Sign-in experience: Sign-up back to **username + password
   only** (no email); Sign-in: remove the **email** method (keep username + password);
   Forgot password: remove **email verification code** (empty). Save, then reload the page and check
   all three really show that.
3. Only then retire the connector (console → Connectors → delete AWS) and the key (remove the env
   from `email_envs`, apply; `email_envs` also owns the zinc SES send permission for that env, so do
   this only when zinc does not send through SES either; otherwise leave the env listed and do not revoke the key by hand: Terraform still manages it as Active, so a later apply would reactivate or recreate it and republish it to SSM). Doing 3 earlier breaks every email code and every password reset.
   `EMAIL: connector` is only for keeping BOTH the connector and the key; never combine it with 3.

**Other email settings** (all optional; unset = exactly the behaviour above):

| Env | Meaning |
|---|---|
| `EMAIL=smtp` | Same as `ses` (connector + mandatory verified email) but through Logto's SMTP connector (`simple-mail-transfer-protocol`). Needs `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD` (Secret ref, `optional: true`), `EMAIL_FROM`, optional `EMAIL_FROM_NAME` (default SnatcherSeal) and **`EMAIL_TEST_TO`**. `SMTP_SECURE`: `true` = TLS from the start (default on port 465), else STARTTLS is **required** |
| `EMAIL_PROVIDER=ses\|smtp` | Only with `EMAIL=connector`: which connector to keep (default `ses`). With `EMAIL=ses` / `smtp` it must match or is left unset |
| `EMAIL_TEST_TO` | The test-send recipient. SES: default the simulator. **SMTP: required** (no simulator; use a real mailbox you can read). Never put a personal address in git: use a team/QA mailbox |
| `EMAIL_REPLACE_CONNECTOR=true` | Allow replacing an email connector of the OTHER provider. Default: the run refuses and the email settings stay untouched. With SMTP (`EMAIL=smtp`, or `connector` + `EMAIL_PROVIDER=smtp`) that happens before any write at all; with SES (`ses`, or `connector` with SES) at the connector step, after the same idempotent resource/app/JWT steps as always |
| `SES_IDENTITY_ARN` | SES delegated sending (`arn:<partition>:ses:<region>:<12 digits>:identity/<id>`, region = `SES_REGION`): passed to the connector as `emailAddressIdentityArn`. The key is still a static IAM user key of the delegate account |

SMTP fails closed like SES: a missing / `__UNSET__` / half credential or no `EMAIL_TEST_TO` fails the
run before Logto is called; the test send goes through Logto's connector test route with the NEW
config; if it fails nothing is written for email (for SMTP the test runs before any write; for SES it runs at the
connector step as it always did, after the idempotent resource/app/JWT steps; the email settings stay
untouched either way). A rerun with nothing changed makes no write and no test send.

#### Switching the email provider (SES ↔ SMTP)

Logto keeps ONE email connector, and creating one **replaces** the old one in a single call (no gap
without a connector). The provisioner sends the test mail first, then makes that one call, so the
connector is never replaced by a broken config. Sign-up/sign-in methods are the same for both
providers, so users see only a different sender path.

1. **Prepare (no change yet):** the SMTP relay exists; its DKIM/SPF for `EMAIL_FROM` pass and align (DMARC);
   its credentials are in the secret store / ExternalSecret `lithium-email` (`SMTP_PASSWORD`); a mailbox
   you can read is named in `EMAIL_TEST_TO`. **Keep the old SES key and `SES_*` env in place** (that is the
   rollback).
2. **Freeze (a quiet 10 minutes):** announce it; merge nothing else touching `nitrite[-staging]-lithium`;
   pause that app's auto-sync if you want it explicit. Prod only: take a Logto DB backup first,
   `scripts/ss kubectl cnpg backup lithium-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io`
   and wait until that `Backup` shows phase `completed` (`scripts/ss kubectl -n nitrite get backup`) before step 3 (staging has backups too now, 3 days: take one the same way in `nitrite-staging`). Note the current connector: Logto console →
   Connectors → Email.
3. **Switch (one reviewed PR):** in that env's Job/overlay keep the mode you run today and change only
   the provider: `EMAIL: ses` → `EMAIL: smtp` (mandatory email stays), `EMAIL: connector` → `EMAIL: connector`
   + `EMAIL_PROVIDER: smtp` (connector only: sign-up is NOT changed). `EMAIL_PROVIDER` must always agree
   with `EMAIL` or be absent: leave it unset when moving from `EMAIL: ses`, never keep `ses` next to
   `EMAIL: smtp` (the run would abort before any Logto call). Add the `SMTP_*` env,
   `EMAIL_TEST_TO` and `EMAIL_REPLACE_CONNECTOR: "true"`; sync `<app>-lithium`. Log must show
   `SMTP test send ok (EMAIL_TEST_TO)` then `replaced email connector aws-ses-mail with
   simple-mail-transfer-protocol`. The test mail (code 000000) must be in the mailbox. A refusal or a
   failed test send happens before any Logto write: Logto still has the SES connector, fix and rerun,
   nothing to roll back. (One exception, still no email write: if Logto's connector list changes
   during the run, step 5 refuses and says rerun; resource/app/JWT steps that already ran are idempotent.) A failure AFTER the swap (the sign-in patch, or the Kubernetes delivery at the
   end) leaves SMTP active but the Job red: the rerun is idempotent and finishes the rest; check the Job
   log and the console (Connectors → Email) rather than assuming SES is still in place.
4. **Verify real delivery** (same bar as step 3 of the rollout). First check the real settings (Logto
   console → Sign-in experience): which of email sign-up, email-code sign-in and "forgot password" by
   email are on. `EMAIL: smtp` enables all three (an existing username-only user is asked to add and verify
   an email: that is the code mail). Connector-only keeps whatever the tenant already had (a restored DB
   may have none): then rely on Connectors → Email → "Send test" to your mailbox, and exercise a flow only
   if the settings enable it. Either way check the headers (`dkim=pass`, `spf=pass`, `dmarc=pass`).
5. **Unfreeze, then tidy:** remove `EMAIL_REPLACE_CONNECTOR` (a rerun with it set is harmless but the
   guard is better on). The SES connector needs no deleting: the swap already replaced it. Only after the
   rollback window, and only if nothing else sends through SES: remove the env from `email_envs` (that is
   what revokes Logto's key; Terraform manages it, so do not revoke by hand). While zinc still sends
   through SES leave the env listed (it also owns zinc's SES permission), and keep the SES identity and
   its DNS until every SES sender has moved.

Why the freeze matters: Logto's Management API has no transactions or compare-and-swap, and `POST
/connectors` replaces the email connector unconditionally. The provisioner re-reads the connector list
right before its write and refuses an unexpected provider, but a console edit in the milliseconds
between that read and the write cannot be detected. So during the switch nobody edits Connectors or
Sign-in experience in the Logto console, and no second provisioner Job runs (Argo `BeforeHookCreation`
already makes the Job single). Any failure leaves a state a rerun converges from.

**Rollback** (any time after step 3): restore the env values you had before step 3 (`EMAIL: ses`, or
`EMAIL: connector`; and remove `EMAIL_PROVIDER: smtp`, or set it to `ses` only with `EMAIL: connector`; the `SES_*` env and key are still there) and set
`EMAIL_REPLACE_CONNECTOR: "true"`, sync: a test send through SES, then the swap back. **Also remove
`EMAIL_TEST_TO`** (or set an address verified in the SES sandbox): for SES it overrides the mailbox
simulator, and a QA mailbox outside the sandbox's verified identities would fail the test send and block
the rollback. If the SES key was already revoked, rollback needs a NEW valid key first (the old config and any DB backup carry the revoked one): get one first. If the env is still in `email_envs`, rotate with the existing procedure ("Rotate Logto's SES send key": `scripts/tf cluster apply -replace='aws_iam_access_key.logto_ses[...]'`, then force-sync `lithium-email`). If step 5 already removed it from `email_envs`, add it back, apply Terraform (it creates a new key and writes SSM; `-replace` cannot restore a key that is not in the list), and wait until `lithium-email` has refreshed. Then roll back as above; the swap back logs `replaced email connector simple-mail-transfer-protocol with aws-ses-mail` (not `updated email connector`). Switching back never needs a sign-up change: with `EMAIL: ses`/`smtp` the methods are identical for both providers, and with `EMAIL: connector` they are never touched.

### Google sign-in

Logto's official Google connector (`google-universal`), created by the provisioner with the **fixed
id `google`** (`POST /api/connectors` takes an optional id). Logto sends the browser to Google with
the redirect URI `<origin>/callback/<connector id>`, so it is always exactly:

- prod `https://auth.snatcherseal.com/callback/google`
- staging `https://auth.staging.snatcherseal.com/callback/google`

(both are registered on the ONE Google OAuth client, `SNATCHERSEAL_GOOGLE_CLIENT_ID` / `_CLIENT_SECRET`).
A connector made by hand in the console gets a random id, so a different callback: the provisioner
refuses it (delete it, rerun). Scope `openid email profile`.

`GOOGLE` (provisioner Job env, per env): `off` (default) = no Google connector, the social
settings are not touched. `on` = the connector (created, or its client id/secret/scope updated;
other console-set keys are kept), `google` added to the sign-in page's social connectors, and
**automatic account linking**: Logto's Google connector hands over the email only when Google says
`email_verified`; if it equals an existing user's (verified) email, Google signs in AS that user,
no second account. `GOOGLE=on` with a missing / `__UNSET__` client id or secret FAILS the run
before Logto is touched (sync shows failed; nothing half-set).

Both envs run `SIGN_IN_MODE: SignInAndRegister` (staging since 2026-12-19): an existing account
with the same verified email is linked; a brand-new Google user registers. (With `SignIn`, Logto refuses a new Google user: "The social account has not been registered yet.")
A new Google user still has to finish the mandatory profile Logto asks for (username + password).

**Order (owner stores the client first, the PR merges after):**

1. Owner: `fy secret set SNATCHERSEAL_GOOGLE_CLIENT_ID` and `SNATCHERSEAL_GOOGLE_CLIENT_SECRET`.
2. `bun scripts/secrets/import.ts google` → commit `secrets/secrets.sops.yaml`.
3. `scripts/tf cluster apply`: writes SSM `<prefix>/lithium/GOOGLE_CLIENT_ID` + `_CLIENT_SECRET`
   (both trees; `__UNSET__` until sealed). Plan shows only `aws_ssm_parameter.user[...]` updates.
4. Merge the staging PR (ExternalSecret `lithium-google` + `GOOGLE=on`); `scripts/ss kubectl -n nitrite-staging
   get externalsecret lithium-google` must be Ready, then sync `nitrite-staging-lithium`; the
   provisioner log must say `created Google connector (id google)`.
5. Check: `https://auth.staging.snatcherseal.com` shows "Continue with Google"; sign in with an
   address that has a staging account → you land in THAT account.
6. Prod: the separate draft PR (ExternalSecret `lithium-google` + `GOOGLE=on` in the prod base `gitops/nitrite/lithium`), same steps 4-5 on prod, after the owner's OK.

Merging the staging PR BEFORE step 3 makes the staging provisioner fail closed on every sync (Logto
and the app creds stay as they were; no outage) until the client is in SSM.
**Account linking trust (owner decision):** a Google sign-in whose email Google marks `email_verified`
signs in as the existing account with that email, but only when EXACTLY ONE such account exists
(Logto's rule). For `@gmail.com` Google is the authority on the address; for other domains it
vouches for a mailbox check that may be old, so a recycled address could in theory reach the old
owner's account. Our own side is strict: every account's email is verified by code (`EMAIL=ses`).
The safer alternative is Logto's manual mode (the user must first sign in to the existing account,
then Google is linked): change `automaticAccountLinking` to `false` in `provision.ts` (the
provisioner re-asserts it on every sync, so a console toggle does not stick).

Rotate the client secret (ONE client serves both envs, so do not revoke the old secret early):
1. Google console: ADD a second client secret (do not delete the old one yet).
2. `fy secret set SNATCHERSEAL_GOOGLE_CLIENT_SECRET`, then steps 2-3 above.
3. In EACH env: `scripts/ss kubectl -n <ns> annotate externalsecret lithium-google force-sync=$(date +%s) --overwrite`,
   wait for Ready, sync `<app>-lithium`; log `updated Google connector (config)`.
4. Only when both envs logged that: delete the old secret in Google.

Turn it off (ORDER matters: while `GOOGLE=on` every sync recreates the connector):
1. Set `GOOGLE` to off (or remove it) in git, sync `<app>-lithium` (off touches nothing).
2. Console: Connectors → Social → delete Google; Sign-in experience → Social sign-in: remove Google
   and set "Automatic account linking" back to what you want.

### KTMB blocks AWS IPs (contingency, D9)

There is no proxy by default. Signs: tin loginer/enricher or helium scheduler logs
show KTMB 403/429s or timeouts, while the same calls from a home IP work.

1. The owner gets a proxy (HTTP CONNECT, Malaysian or Singapore residential/ISP IP):
   `fy secret set SNATCHERSEAL_KTMB_PROXY` (tin splits several entries on `;`).
2. Run `bun scripts/secrets/import.ts ktmb && scripts/tf cluster apply`. This creates
   SSM `tin/ATOMI_KTMB__PROXY`.
3. Add `- { secretKey: ATOMI_KTMB__PROXY, remoteRef: { key: tin/ATOMI_KTMB__PROXY } }`
   (RELATIVE key: the store already adds the `/nitrite/raichu/` prefix)
   to the `tin` ExternalSecret. Do the same for helium (`ATOMI_APP__SEARCHER__PROXY`).
   Commit, push, then restart tin and helium.

## 10. 💸 Teardown (safe order)

Orphaned load balancers and their ENIs silently block subnet/VPC deletion
(`design/spikes-ur-t3/cluster-vpc.md`), so Kubernetes-made AWS objects go first.

**Phase A: cluster down, data kept.** Buckets, SSM and state stay (~$1/month).

```bash
# 1. final backups
scripts/ss kubectl cnpg backup zinc-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io
scripts/ss kubectl cnpg backup lithium-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io
#    + pg_dump both DBs into the backup bucket (step 9) and check they are there:
scripts/ss aws s3 ls s3://$(scripts/tf cluster output -raw backup_bucket)/ --recursive | tail

# 2. stop Argo CD from recreating things (the root app is a helm release of terraform/platform)
scripts/ss kubectl -n argocd patch application root --type merge -p '{"spec":{"syncPolicy":null}}'

# 3. delete what made AWS objects: Ingresses (ALB) first. Then PVC owners (EBS).
#    PLAIN TEARDOWN: our external-dns is still running, so it removes its brand CNAMEs.
#    AFTER A DURIANCLOUD HANDOFF (MIGRATION step 7 done): the brand records now belong
#    to the new cluster and must STAY. Run gate 4b(ii) BEFORE this step: if our
#    external-dns still exists, or still owns a name, deleting the Ingresses would
#    delete live records. Stop and finish MIGRATION step 7 first.
scripts/ss kubectl -n argocd delete application nitrite-argon nitrite-zinc nitrite-lithium nitrite-tin nitrite-helium
scripts/ss kubectl -n nitrite delete ingress --all
# plain teardown: external-dns now deletes the brand records (checked in step 4b(i))
scripts/ss kubectl -n argocd delete application nitrite-data
scripts/ss kubectl -n nitrite delete cluster.postgresql.cnpg.io --all
scripts/ss kubectl -n nitrite delete dragonfly --all
scripts/ss kubectl -n nitrite delete pvc --all

# 4. verify nothing is left behind (all three must print nothing)
VPC=$(scripts/tf cluster output -raw vpc_id)
scripts/ss aws elbv2 describe-load-balancers --query "LoadBalancers[?VpcId=='$VPC'].LoadBalancerArn" --output text
scripts/ss aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=$VPC Name=status,Values=available --query 'NetworkInterfaces[].NetworkInterfaceId' --output text
scripts/ss aws ec2 describe-volumes --filters Name=tag:eks:cluster-name,Values=raichu-emerald --query 'Volumes[].VolumeId' --output text

# 4b. DNS gate: run the ONE that matches, and do NOT go on to step 5 until it
#     passes. Both ask Cloudflare's authoritative server (no cache).
NS1=$(dig +short NS snatcherseal.com | head -1)
BRAND="snatcherseal.com www.snatcherseal.com auth.snatcherseal.com api.snatcherseal.com"
# 4b(i) PLAIN TEARDOWN (no handoff): the records are GONE. external-dns deletes
#       them only while it runs.
for _ in $(seq 1 30); do
  left=$(for h in $BRAND; do dig +short @"$NS1" "$h"; dig +short @"$NS1" TXT "_extdns.cname.$h"; done)
  [ -z "$left" ] && break; sleep 10
done
[ -z "$left" ] && echo "brand records gone" || echo "STOP: brand records still in Cloudflare (external-dns logs)"
# 4b(ii) AFTER A DURIANCLOUD HANDOFF: the records STAY, point at the new
#       destination, and are no longer ours. NEW = the new load balancer hostname
#       (MIGRATION step 7.3). Our external-dns Application must already be deleted.
NEW=REPLACE_WITH_NEW_LB_HOSTNAME   # left as is, every name fails: STOP
bad=""
out=$(scripts/ss kubectl -n argocd get application external-dns -o name 2>&1) || true
case "$out" in *NotFound*) ;; *) bad="$bad our-external-dns-app($out)" ;; esac  # anything but NotFound = STOP
for h in $BRAND; do
  dig +short @"$NS1" TXT "_extdns.cname.$h" | grep -q 'external-dns/owner=raichu-emerald' && bad="$bad $h(still-owned-by-us)"
  # the apex CNAME is flattened by Cloudflare: check its target in the dashboard
  [ "$h" = snatcherseal.com ] || [ "$(dig +short @"$NS1" CNAME "$h")" = "${NEW%.}." ] || bad="$bad $h(not-pointing-at-new)"
done
[ -z "$bad" ] && echo "handoff complete: brand records belong to the new cluster" || echo "STOP:$bad"

# 5. remove the Applications that carry a finalizer while Argo CD still runs
#    (external-dns: step 4b proved its records are gone or handed over; after a
#    handoff it is already deleted), let Auto Mode drain its nodes, then remove
#    Argo CD + the root app
scripts/ss kubectl -n argocd delete application external-dns --wait --ignore-not-found
scripts/ss kubectl delete nodepool nitrite
scripts/tf platform destroy

# 6. destroy cluster, then network (keeps buckets and SSM params)
scripts/tf cluster destroy -target=aws_eks_cluster.this
scripts/tf cluster destroy -target=aws_nat_gateway.this -target=aws_eip.nat
scripts/tf cluster destroy -target=aws_vpc.this
```

**Phase B: delete everything.** Only after the data is safe in DurianCloud. The
order matters: the state of every stack lives in the bucket that is deleted last.

1. Keep a private copy of every state first (never commit it):
   ```bash
   scripts/ss aws s3 cp --recursive s3://nitrite-raichu-tfstate-<acct>/nitrite/ <private dir>/
   ```
2. In ONE reviewed commit, set `prevent_destroy = false`:
   - in `terraform/cluster/s3.tf`;
   - in `terraform/cluster/ssm.tf` (both `random_password.generated` and `aws_ssm_parameter.generated`);
   - in `terraform/bootstrap/main.tf`.
3. Data buckets. **Target only the buckets**: a full apply would recreate the
   phase-A infrastructure.
   ```bash
   scripts/tf cluster apply   -target='aws_s3_bucket.this' -var force_destroy_data=true
   scripts/tf cluster destroy -var force_destroy_data=true      # buckets, SSM, IAM, ACM, DNS validation
   ```
4. Bootstrap. Move its state back to local first, because the bucket that holds
   it is about to go. `unmigrate` pulls the state, checks the local copy, and only
   then deletes the S3 object. After that, `scripts/tf` keeps using the local state.
   ```bash
   scripts/tf bootstrap unmigrate
   scripts/tf bootstrap apply   -target=aws_s3_bucket.state -var force_destroy_state=true
   scripts/tf bootstrap destroy -var force_destroy_state=true   # bucket (all versions), lock table
   ```
   Keep the age key backups (step 3) afterwards: the encrypted files stay in git,
   and the age key is the only way to read them.

---

## Still manual, and why

| Step | Why it cannot be code (yet) |
|---|---|
| Owner sets the secret **values** in fy (§0) | Only the owner holds them (KTMB robot account, Airwallex demo, Cloudflare token). Everything after `fy secret set` is scripted |
| Age key creation + **two offline backups** (§1, §3) | A root credential must not be made or stored by the repo. It is the ONLY way in (age only, D-SOPS-KMS) |
| Reviewing each `terraform apply` | Deliberate: cloud spend is lead-only. `TF_APPLY_ARGS=-auto-approve scripts/up` skips it |
| tin **manual sync** (§7) | Fence: tin holds real KTMB seats, so a human reads the diff first |
| Image tag pins (§5) | Release choice. It is a git commit (GitOps), not a console step. Kargo replaces it on DurianCloud |
| ACM certificate fallback patch (§8.2) | Only if certificate discovery fails; the ARN holds the account id, so it stays out of git |
| Alias certificate validation records (§8b) | The `durian.cloud` zone is outside the token's scope (snatcherseal.com only) and lives in two DNS providers |
| Airwallex demo webhook (§8.4) | Airwallex dashboard only |
| Teardown (§10) | Destructive and rare; ordered by hand on purpose |
