# Dev: dev.snatcherseal.com (branch `ets`)

## What it is
A third environment, namespace `nitrite-dev`, to build ETS on the long-running branch `ets` of argon and zinc.
Today's site, always rebased on staging, plus the ETS pages with a **pretend** timetable.
It is **closed**: no public address, no load balancer. The only way in is Cloudflare Access (e-mail code) through a tunnel.

- `https://dev.snatcherseal.com` = argon. `https://dev-auth.snatcherseal.com` = dev's own Logto (own users).
- zinc has no public host. argon talks to it inside the cluster.
- Pods: argon, zinc-api, Logto, Logto's own small cache (its chart cannot leave it out), ONE Postgres (two databases), ONE Dragonfly, cloudflared.
- Not there: tin, helium, quote, oracle, poller, backups, telemetry, pinned CPUs, any Ingress, AWS access of any kind.

## Where things are
| What | Where | Lives on |
|---|---|---|
| Argo CD project + ONE parent app `nitrite-dev` (last root wave) | `gitops/clusters/raichu-emerald/dev.yaml` | main |
| The 5 child Applications | `gitops/clusters/raichu-emerald/dev/apps.yaml` | main (so a push to `ets` cannot change them) |
| Namespace (baseline), quota, limits, PriorityClass, secret store, the RIGHTS of the provisioner and the restart Job | `gitops/platform/config/dev.yaml` | main |
| Spot, priority and Job-deadline policies | `gitops/platform/nodes/{spot,dev}.yaml` | main |
| What dev runs: values, data, secrets | `gitops/nitrite-dev/**` | branch `ets` |
| Cloudflare tunnel + Access | `terraform/dev/` (own state key `nitrite/raichu/dev.tfstate`) | branch `ets` |
| The switch tool | `scripts/dev-env` | branch `ets` |

`ets` is a **branch of this repo** (nitrite.infra), not a tag. The Applications on main read it (and zinc's chart from the branch `ets` of nitrite.zinc),
so a daily change is a push to `ets`: main and the other two environments are never touched. While the branch does not exist, Argo CD shows the five apps as
"unable to resolve" and creates nothing.

## First start: the order matters (so the root app never shows an error)
1. The branch `ets` exists FIRST, in all three repos: nitrite.infra, nitrite.zinc, nitrite.argon (infra's `ets` carries `gitops/nitrite-dev/` and `terraform/dev/`).
2. THEN the PR with the main part is merged (`dev.yaml`, platform config and policies). Merged earlier, the five apps could not resolve `ets` and the root app would show an error.
3. dev is committed **OFF** (0 pods, Postgres hibernated, database hooks skipped, no env Secrets). Every dev app is green, and a push to `ets` while OFF starts no pod. **One thing the merge does start:** CNPG creates the (empty) database once, then hibernates it; that can start a spot server for a few minutes. Accepted.
4. Owner, once: in Cloudflare Zero Trust, Settings > Authentication, check that **One-time PIN** is on (add it if not). Then `scripts/tf dev apply` with the 4-right token, then `scripts/dev-env tunnel-secret`.
5. `scripts/dev-env on`, commit, push `ets`.

## Switch on / off
```
git switch ets
scripts/dev-env on          # or off; edits files only, pushes nothing
git diff && git commit -am "dev: on" && git push origin ets
scripts/dev-env status      # --cluster also lists the pods (read-only)
```
The ONE place is `gitops/nitrite-dev/switch/` (replicas 0/1 of every pod, Postgres hibernation `cnpg.io/hibernation`). A test fails if its lines disagree.
Off = no pod, the spot server goes away, only the 5 GB disk stays. First time on: run `scripts/dev-env tunnel-secret` once (after `scripts/tf dev apply`).
While OFF the database hook Jobs are not created at all (`Skip`) and the zinc/argon env Secrets are left out, so nothing fails and every app is green. After ON the Jobs run in the same sync and **wait for Postgres** (6 tries with growing pauses, ~10 min); the apps retry up to 5 times with `refresh: true`, so a retry always takes the NEWEST commit of `ets`. **OFF wins always:** a policy on main (`dev-job-deadline`) gives EVERY Job of nitrite-dev (also the chart's own) a 15 minute deadline, and a retry never re-runs an old ON commit. To end a running sync at once, `scripts/dev-env off` prints the exact commands (they terminate the running operation of the five dev apps).

Sign-in after the first ON: argon and zinc start before the provisioner has written the real Logto ids, so a PostSync Job (`lithium-restart-consumers`, wave 2, after the test user) waits until the Secret `argon` holds the provisioned id and then restarts argon and zinc (once per id set). Reloader is NOT used: it sits in root wave -5 and does not watch nitrite-dev. The Job's rights (two Secrets, two Deployments, by name) and the provisioner's are in `gitops/platform/config/dev.yaml` on main, because a push to `ets` can write Jobs but not Roles or RoleBindings: the project's whitelist has no rbac kind, SecretStore or PushSecret.

## Every day
Rebase `ets` of argon and zinc on main, push (GitHub builds `<commit>-ets` images), then on the infra branch `ets`: rebase on main and set the two image tags in
`gitops/nitrite-dev/values/{zinc,argon}.yaml`. A migration that changed after a rebase can break the database: wipe it.

## Wipe the database
`scripts/dev-env reset-db` (only while dev is ON). It asks you to type `wipe nitrite-dev`, then: deletes dev's Postgres cluster, its old disks by name + uid (a new Cluster's disk of the same name is never touched), and the Logto and zinc setup Jobs (the chart's own too); waits for Argo CD to make the cluster again and ready; refreshes zinc's database password; waits until no operation runs, presses Sync on `nitrite-dev-lithium` and then `nitrite-dev-zinc` and **checks the press was taken** (the operation start time changes) and finished; waits for the NEW provisioner and test-user Jobs; then restarts zinc and argon. Every command carries `-n nitrite-dev`; any other namespace or app is refused.

## Test passengers
After the test user has signed in once: `scripts/dev-env seed --file <zinc>/scripts/dev/seed-passengers.sql`. It finds `ets_tester`'s Logto id itself and runs the file with `psql -v user_id=...`. Safe to run twice.

## Who may get in
Login methods: terraform does not manage them. The Access applications accept whatever login methods the account has; if that also lets other methods in (e.g. Google) it changes nothing, because the policy lets only the listed addresses pass. Only e-mail addresses on the private list (`TF_VAR_allowed_emails`, never in this repo). They get a code by mail, a session lasts one week. Any other address gets no mail.
Open without a code: five machine paths of dev-auth that argon's server and zinc call (`/oidc/.well-known/openid-configuration`, `/oidc/jwks`, `/oidc/token`,
`/oidc/token/revocation`, `/oidc/me`). Nothing that shows a page.
Test user in dev's Logto: `ets_tester` (Logto usernames cannot contain `-`). The password is generated in the cluster; read it yourself:
`scripts/ss kubectl -n nitrite-dev get secret nitrite-dev-test-user -o jsonpath='{.data.TEST_USER_PASSWORD}' | base64 -d`. Self sign-up is OFF.

## What it must never do
- Call the real KTMB: no KTMB program, no KTMB login or address in dev's output (a test fails the build).
- Charge money: no Airwallex key; zinc runs as landscape `pichu`, whose own rules refuse live keys.
- Mail anyone: no mail connector, no SMTP/SES; zinc's Notification is off.
- Touch customer data, staging's or prod's database, secrets or buckets; no AWS access, no ClusterSecretStore.
- Run on an on-demand server or crowd out others: spot only (a dev pod without it is refused), lowest priority `dev-low`, quota 10 pods / 1200m / 2.5Gi.
- Read secrets of prod or staging: the project whitelists only the kinds dev renders (no SecretStore, PushSecret, Ingress, TargetGroupBinding), no ClusterSecretStore accepts nitrite-dev, and the namespace is baseline (no privileged pod, hostPath or host network).
- Be indexed: robots cannot get past Access anyway, and argon on branch `ets` adds `X-Robots-Tag: noindex` itself when `ARGON_NOINDEX=true` (set in dev's argon values; unset everywhere else).

## The quota (`gitops/platform/config/dev.yaml`)
| Pod | CPU | Memory |
|---|---|---|
| argon | 50m | 128Mi |
| zinc-api | 100m | 448Mi |
| Logto | 100m | 384Mi |
| Logto cache | 25m | 64Mi |
| Postgres | 50m | 256Mi |
| Dragonfly | 25m | 64Mi |
| cloudflared | 10m | 32Mi |
| **steady, 7 pods** | **360m** | **1376Mi** |
| + a rolling update of zinc or Logto + 2 hook Jobs (9 pods) | ~700m | ~2.3Gi |
| Quota | 1200m, 10 pods | 2560Mi (2.5Gi), PVC 2 / 10Gi, load balancers 0 |

## Tried locally (published staging images, throwaway Postgres 17 + Dragonfly, the rendered dev settings)
- zinc 1.114.0 as `pichu`, no mail, no Airwallex: migrations run, API ready in ~6 s. It refuses to start with **no storage keys and no AWS credentials**, so dev sets
  obvious stand-ins (`dev-no-storage`, not keys of anything) and a storage address that goes nowhere. Unknown `Ets` settings do not break it.
- argon v1.60.0 with `ETS_ENABLED=true` (unknown to it): healthy, serves the site; sign-in hidden until Logto is provisioned.
- Logto (commit-pinned fork) with the shared provisioner and dev's switches, plus `lithium/test-user.ts`: password sign-in of the test user works; a wrong password is refused; self sign-up is refused.
- Not tried: the admission policies, the quota, Argo CD, CNPG, the tunnel and Access (no cluster, no token): they run for the first time on apply.
