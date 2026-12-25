# Dev: dev.snatcherseal.com (branch `ets`)

## What it is
The owner's order: **a fork of staging, called dev**, on the same cloud setup as staging (namespace `nitrite-dev` on the same EKS cluster, the same
load balancer and certificate way, the same Cloudflare DNS), and **public**. Nothing more was asked for, so nothing more is there.
It runs the long-running branch `ets` of argon and zinc: today's site, rebased on staging, plus the ETS pages with a **pretend** timetable.

- `https://dev.snatcherseal.com` = argon. `https://auth.dev.snatcherseal.com` = dev's own Logto (its own users, own database).
- zinc has no public address. argon talks to it inside the cluster.
- Pods (7): argon, silicon (the back office, `backoffice.dev.snatcherseal.com`, staff only), zinc-api, Logto, Logto's own small cache (its chart cannot leave it out), ONE Postgres (two databases), ONE Dragonfly.
- Not there: tin, helium, quote, oracle, poller, backups, telemetry, pinned CPUs, tunnel, Cloudflare Access, Pod Identity.

## Where things are
| What | Where | Lives on |
|---|---|---|
| Argo CD project + ONE parent app `nitrite-dev` (last root wave) | `gitops/clusters/raichu-emerald/dev.yaml` | main |
| The 5 child Applications (data, lithium, zinc, argon, silicon) | `gitops/clusters/raichu-emerald/dev/apps.yaml` | main (so a push to `ets` cannot change them) |
| Namespace (baseline, ALB readiness-gate label), quota, limits, PriorityClass, secret store, the RIGHTS of the provisioner and the restart Job | `gitops/platform/config/dev.yaml` | main |
| Spot, priority, Job-deadline and Service-guard policies | `gitops/platform/nodes/{spot,dev}.yaml` | main |
| **The two Ingress objects** (own app `nitrite-dev-ingress`, wave 20 = the parent's, the last) | `gitops/nitrite-dev-ingress/`, `gitops/clusters/raichu-emerald/dev-ingress.yaml` | main, merged LATER (see "Order") |
| What dev runs: values, data, secrets | `gitops/nitrite-dev/**` | branch `ets` |
| Certificate (ACM) + the SES key of Logto's sign-in mail | `terraform/dev/` (own state key `nitrite/raichu/dev.tfstate`) | branch `ets` |
| The switch tool | `scripts/dev-env` | branch `ets` |

`ets` is a **branch of this repo** (nitrite.infra), not a tag. The Applications on main read it (and zinc's chart from the branch `ets` of nitrite.zinc), so a daily
change is a push to `ets`: main and the other two environments are never touched. **Everything on main goes in by PR only** (RUNBOOK); a push to `ets` can never change main.

## Order (the first start)
1. Branch `ets` exists in nitrite.infra, nitrite.zinc, nitrite.argon.
2. PR 1 (main, without Ingress): project, parent + 4 child apps, namespace, policies. dev is committed **OFF** (0 pods, Postgres hibernated, no env Secrets): every app
   is green and a push to `ets` while OFF starts no pod. **One thing the merge does start:** CNPG creates the (empty) database once, then hibernates it
   (may start a spot server for a few minutes). Accepted. If the live cloudflared app of the earlier plan still exists, this PR removes the app, but it has no finalizer: **clean up by hand** `kubectl -n nitrite-dev delete deploy cloudflared` (0 pods) and the hand-made Secret `cloudflared`, if any.
3. **Certificate first:** `scripts/tf dev init`, then `scripts/tf dev apply` (owner/gasper): the ACM certificate for `dev.` and `auth.dev.`, its Cloudflare validation records, and the IAM user + key for
   sign-in mail. Wait until the certificate is ISSUED (`terraform output certificate_status`).
4. `scripts/dev-env mail-secret` (puts the SES key into Secret `lithium-email` without showing it). Without it the Logto provisioner fails clearly, it never half-configures.
5. PR 2 (main): the Ingress (`gitops/nitrite-dev-ingress/` + `dev-ingress.yaml`). **Only after step 3**: without a certificate the controller cannot build the shared group (`nitrite`, which prod uses): the running rules stay, but no Ingress change goes through until it is fixed, prod's neither. The Ingress carry `group.order: "1000"`, so dev is LAST in the group and does not push staging's and prod's rules down or change the listener's default certificate. The load balancer controller then creates the target groups; external-dns writes the two names.
6. After the first push of the E part (`ets`): clean up by hand `kubectl -n nitrite-dev delete externalsecret nitrite-dev-test-user` (the old password test user; `nitrite-dev-data` has prune off, so it would stay OutOfSync).
7. Set the two `<commit>-ets` image tags in `values/{zinc,argon}.yaml` (noindex, banner and ETS code are only in those builds), then `scripts/dev-env on`, commit, push `ets`.

**The way back:** revert the Ingress PR (M2), wait until both names are gone from the load balancer (`aws elbv2 describe-rules`), and only then remove the certificate (`scripts/tf dev destroy`). In the other order AWS refuses: a certificate that is in use can not be deleted.

While dev is OFF the Services exist but have no pods, so the load balancer has no targets and answers **503 for dev's two names only**; the controller and every other
site are unaffected (this is how the AWS Load Balancer Controller treats a target group with no registered targets; not tried on this cluster).

## Switch on / off
One place: `gitops/nitrite-dev/switch/` on the branch. `scripts/dev-env on|off|status` edits it; you commit and push to `ets`.
While OFF the database hook Jobs are not created (`Skip`) and the zinc/argon env Secrets are left out, so nothing fails and every app is green. After ON the Jobs run in the same sync and
**wait for Postgres** (6 tries with growing pauses, ~10 min); the apps retry up to 5 times with `refresh: true`, so a retry always takes the NEWEST commit of `ets`.
**OFF wins always:** a policy on main (`dev-job-deadline`) gives EVERY Job of nitrite-dev (except CNPG's own) a 15 minute deadline. To end a running sync at once, `scripts/dev-env off` prints the exact commands.

Sign-in after the first ON: argon and zinc start before the provisioner has written the real Logto ids, so a PostSync Job (`lithium-restart-consumers`, wave 1, after the provisioner)
waits until the Secret `argon` holds the provisioned id and then restarts argon and zinc (once per id set). Reloader is NOT used. The Job's rights and the provisioner's are in
`gitops/platform/config/dev.yaml` on main: a push to `ets` can write Jobs but not Roles or RoleBindings (the project's whitelist has no rbac kind, SecretStore, PushSecret or Ingress).

## Sign-in
Dev has its OWN Logto, wired like staging: **sign-in codes by e-mail (SES)**, sign-up open, the same fixed-code test account (`audit@snatcherseal.com`, code `123456`, from the
same fork build as staging), the zinc app (so "delete my account" also removes the Logto user). Google is off (it needs a click at Google first). Mail is sent only by Logto
(sign-in codes); zinc's own mails (booking notices) are OFF. The SES key is an IAM user of `terraform/dev` that may only `ses:SendEmail` with From = `noreply@snatcherseal.com`;
the SES identity itself stays in `terraform/cluster`.
Test passengers, after the test account has signed in once: `scripts/dev-env seed --file <zinc>/scripts/dev/seed-passengers.sql` (finds the account's Logto id itself; safe twice).
Banner: `ARGON_TEST_SITE: "true"` in `gitops/nitrite-dev/values/argon.yaml` (`env:`), the one place; the code is on branch `ets` of argon.

## Every day
Rebase `ets` of argon and zinc on main, push (GitHub builds `<commit>-ets` images), then on the infra branch `ets`: rebase on main and set the two image tags in
`gitops/nitrite-dev/values/{zinc,argon}.yaml`. A migration that changed after a rebase can break the database: wipe it.

## Wipe the database
**Since 25 Dec 2026 dev holds orders for REAL ETS tickets: never run reset-db while one exists; ask caylie first and take a pg_dump.**

`scripts/dev-env reset-db` (only while dev is ON). It asks you to type `wipe nitrite-dev`, then: deletes dev's Postgres cluster, its old disks by name + uid (a new Cluster's disk of the same name is never
touched), and the Logto and zinc setup Jobs (the chart's own too); waits for Argo CD to make the cluster again and ready; refreshes zinc's database password; waits until no operation runs,
presses Sync on `nitrite-dev-lithium` and then `nitrite-dev-zinc` and **checks the press was taken** (the operation start time changes) and finished; waits for the NEW provisioner Job;
then restarts zinc and argon. Every command carries `-n nitrite-dev`; any other namespace or app is refused. The test account is made again by the provisioner.

## What it must never do
- Call the real KTMB: no KTMB program, no KTMB login or address in dev's output (a test fails the build).
  **Exception, decided 24 Dec 2026: dev may HOLD orders for real ETS tickets.** Only for the owner's admin account and our staff test user; limits RM 140 a ticket / 150 a day / 150 in all (settings `Ets__Buying__*`). dev itself still never calls KTMB: a buyer in `nitrite-staging` takes the order from dev's zinc, and the KTMB login and wallet stay there. Off in one step: the key `ets:buyer:stop` in staging's statecache (read before every call); dev's zinc has a stop button too.
- Charge money: no Airwallex key; zinc runs as landscape `pichu`, whose own rules refuse live keys.
- Mail anyone but sign-in codes (Logto, SES, one sender); zinc's Notification is off.
- Touch customer data, staging's or prod's database, secrets or buckets; no AWS key in git, no ClusterSecretStore accepts nitrite-dev.
- Run on an on-demand server or crowd out others: spot only (a dev pod without it is refused), lowest priority `dev-low`, quota 12 pods / 1200m / 3Gi.
- Open another door: the project whitelists only the kinds dev renders (no Ingress, SecretStore, PushSecret, TargetGroupBinding, Role, RoleBinding), a Service with externalIPs, NodePort or
  LoadBalancer, or with an `alb.ingress.kubernetes.io/` annotation, is refused, and the namespace is baseline (no privileged pod, hostPath or host network).
- Be indexed: dev is public, so argon on branch `ets` adds `X-Robots-Tag: noindex` itself when `ARGON_NOINDEX=true` (set in dev's argon values; unset everywhere else).

## The quota (`gitops/platform/config/dev.yaml`)
| Pod | CPU | Memory |
|---|---|---|
| argon | 50m | 128Mi |
| silicon | 50m | 128Mi |
| zinc-api | 100m | 448Mi |
| Logto | 100m | 384Mi |
| Logto cache | 25m | 64Mi |
| Postgres | 50m | 256Mi |
| Dragonfly | 25m | 64Mi |
| **steady, 7 pods** | **400m** | **1472Mi** |
| + a rolling update of zinc or Logto + 2 hook Jobs + silicon's sign-in Job (11 pods) | ~760m | ~2.45Gi |
| Quota | 1200m, 12 pods | 3072Mi (3Gi), PVC 2 / 10Gi, load balancers 0 (Services; an Ingress is not counted) |

## What is proven, what is not
Proven (rehearsal in k3s with Argo CD, earlier plan): chart pods accepted, OFF green with 0 pods, OFF during a failing migration ends in ~13 min, ON again, reset-db to a working zinc + Logto,
SecretStore / RoleBinding / privileged / hostPath refused. **Not tried for the public setup:** the Ingress and the load balancer, the ACM validation, the SES key and the sign-in mail, the fixed-code
test account behind the load balancer, `ZINC_APP=on`, the Service-guard policy on a real API server. They run for the first time on apply.

## The back office of dev (silicon): backoffice.dev.snatcherseal.com
Dev's own copy of the staff site, like staging's (PR 343). Same chart as argon (`gitops/charts/argon`, `name: silicon`), its OWN values (`gitops/nitrite-dev/values/silicon.yaml`: dev's Logto
`auth.dev.snatcherseal.com`, API resource `https://api.dev.snatcherseal.com`, zinc inside nitrite-dev, image `nitrite-silicon:<sha6>-ets`), its own Secret `silicon` (`secrets/silicon`: its **own cookie secret**
`silicon-generated`, never argon's; Logto app id and secret from `nitrite-logto-apps` `SILICON_APP_ID/_SECRET`), and its own sign-in step (`lithium/silicon`: staging's folder `gitops/nitrite-staging/lithium/silicon`
used as a kustomize base, so the script is not copied; dev changes only the namespace, Logto and back-office address, the 900 s deadline and the hook). The dev switch covers it: `scripts/dev-env on|off` sets its
replicas, its Secret and its hook (`Skip` while OFF). `reset-db` also syncs and restarts it. Apps, Ingress, rights and quota are on MAIN (`nitrite-dev-silicon`, `gitops/nitrite-dev-ingress/silicon.yaml`).
- **What silicon does not have:** no `noindex` header switch or test banner (its pages are always `noindex, nofollow` by a meta tag, so dev's back office is out of search anyway). A banner would be a change in silicon.
  Its ETS staff pages (`/ets-orders` with Stop / Start buying, `/ets-timetable`) exist only where `ETS_PAGES` is exactly `true` (set here). Stop and Start answer only while zinc's own buying switch is on.
- **zinc's buyers:** `ATOMI_Ets__Buying__UserIds__0/1` come from the Secret `ets-buyers` (keys `OWNER`, `STAFF_TEST`; made by hand, never in git) through zinc's ExternalSecret. Without that Secret zinc's env Secret waits.
- **Taken along from main:** `gitops/charts/argon` (the `name:` option, #343) and the silicon sign-in files under `gitops/nitrite-staging/` are copied here byte for byte (commit "take along"), so merging main
  later adds nothing there; if #343 changed those files after that commit, take main's version of them (`git checkout origin/main -- <path>`).

### Friday order (dev back office, 25 Dec)
1. Certificate: `scripts/tf dev apply` (the back office has a certificate of its own in `terraform/dev`, like staging's); wait until `aws acm list-certificates` shows backoffice.dev.snatcherseal.com as ISSUED (the terraform output shows the state from BEFORE the validation, so it is stale).
2. Push `ets` (branch `feat/dev-backoffice` merged into it): values, secrets, sign-in step, switch. Dev is OFF or ON as committed; nothing public yet.
3. Main PR 1 (`feat/dev-backoffice-main`, first commit): app `nitrite-dev-silicon`, the two Secrets it may read, quota 12 pods / 3Gi. Merge; Argo CD makes the app.
4. Check: `scripts/dev-env on` (if OFF), then the pod `nitrite-silicon` is Running, the sign-in Job `lithium-silicon-app` succeeded, Secret `silicon` has the app id.
5. Main PR 2 (second commit, opened as its own PR): the Ingress. Open it only after steps 1 and 4 are true. Then `https://backoffice.dev.snatcherseal.com` answers (sign-in works for a staff account of dev's Logto).
6. Checks: the owner opens it; zinc has the two buyers (`kubectl -n nitrite-dev get secret zinc` key exists, value not printed).
7. **Way back:** revert PR 2 (wait until the name is gone from the load balancer), then `scripts/dev-env off` or revert PR 1; the certificate may stay (it only costs the DNS validation record); remove it with `scripts/tf dev destroy -target` only after the name is gone from the load balancer.
