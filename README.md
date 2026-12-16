# nitrite.infra — SnatcherSeal starter cluster

One small **EKS Auto Mode** cluster in **ap-southeast-1**. It runs SnatcherSeal
(platform `nitrite`) at **snatcherseal.com** (site), **auth.snatcherseal.com**
(Logto) and **api.snatcherseal.com** (API), and is built to move into DurianCloud later. It is
DurianCloud landscape `raichu`, cluster `raichu-emerald`.

> **Written, not applied.** Nothing here has touched AWS. Only the lead applies
> cloud changes, using `RUNBOOK.md`.

| Read | For |
|---|---|
| [RUNBOOK.md](RUNBOOK.md) | `scripts/up` and the few manual steps: secrets → stacks → GitOps → Logto → teardown |
| [docs/DECISIONS.md](docs/DECISIONS.md) | every choice, and the ones the **owner** must make |
| [docs/SECRETS.md](docs/SECRETS.md) | every secret by NAME, who supplies it |
| [docs/APP-DEPLOY-PLAN.md](docs/APP-DEPLOY-PLAN.md) | what runs, effect fences, repo gaps (blocker G2: images) |
| [docs/COST.md](docs/COST.md) | ≈ $325/month at minimum size |
| [docs/MIGRATION-TO-DURIANCLOUD.md](docs/MIGRATION-TO-DURIANCLOUD.md) | what moves, what is thrown away |

## Layout

```
secrets/               SOPS (age only): secrets.sops.yaml (user), derived.sops.yaml
                       (machine), schemas *.dec.yaml.example, recipients .sops.yaml + age.pub
terraform/bootstrap/   S3 state bucket + DynamoDB lock (state moves into the bucket)
terraform/cluster/     VPC (2 AZ, 1 NAT), EKS Auto Mode, IAM, pod identity, S3 store + backup
                       buckets, ALL SSM secrets (from SOPS + generated), ACM + Cloudflare validation
terraform/platform/    Argo CD + the root Application (helm releases)
gitops/bootstrap/      Argo CD values + root Application (read by terraform/platform)
gitops/clusters/raichu-emerald/   app-of-apps: platform.yaml, nitrite.yaml (prod), nitrite-staging.yaml
                                  (parent of staging/apps.yaml, the staging apps)
gitops/platform/nodes/            the workload NodePool (wave -30)
gitops/platform/config/           StorageClass, ALB IngressClass, ESO stores, external-dns token
gitops/nitrite/data/              CNPG, Dragonfly, ExternalSecrets
gitops/nitrite/values/            per-service values for raichu (PROD = the base)
gitops/nitrite-staging/           STAGING (namespace nitrite-staging, D19): overlays + value
                                  overrides on top of gitops/nitrite
gitops/charts/argon/              stop-gap argon chart
scripts/up             whole platform, in order (bootstrap -> cluster -> writeback -> platform)
scripts/tf             terraform per stack: AWS creds + SOPS TF_VARs + generated backend.hcl
scripts/ss             run as the SnatcherSeal AWS user (fy secrets; or --ambient / SS_AMBIENT=1: shell creds, else SOPS aws.*, account-checked)
scripts/kubeconfig     .kube/config from the cluster output
scripts/secrets/       bun: keygen, recipients, import (fy -> sops), seal, tfenv, writeback, check
scripts/set-image-tags pin image tags per env (--env staging, the default | prod)
scripts/render-envs.ts render every app of both envs like Argo CD (CI checks it)
```

## Rules baked in

- PUBLIC repo: no secret values and no AWS account id in git. Secrets live in SOPS,
  encrypted. `bun scripts/secrets/check.ts` (also CI) fails on any plaintext value,
  tracked `*.dec.yaml` file, private key or KMS recipient (age only, D-SOPS-KMS:
  a KMS ARN would add the account id). The age key is the only way in: the owner keeps
  two offline copies (RUNBOOK 3).
- Everything is code: clean checkout + sops key + AWS creds → `scripts/up`. The few
  manual steps are listed, with reasons, at the end of `RUNBOOK.md`.
- Every AWS resource is tagged `durian.cloud/{landscape,platform,mark,cluster,...}`.
  Every pod is labelled `durian.cloud/{landscape,platform,service,module}`.
- KTMB: reads + seat holds ON with the SnatcherSeal robot account. **The final
  buy is OFF** and only the owner flips it. Airwallex is **demo only**.
- tin is never auto-synced by Argo CD.
- Two environments (D19): staging first, verify, then prod (RUNBOOK "Environments").

## Validate locally (no cloud calls)

```bash
tflint --init --config=$PWD/.tflint.hcl   # once per machine: installs the AWS ruleset
for s in bootstrap cluster platform; do
  terraform -chdir=terraform/$s init -backend=false && terraform -chdir=terraform/$s validate
  tflint --chdir=terraform/$s --config=$PWD/.tflint.hcl
done
bun scripts/secrets/check.ts && bun test scripts/secrets
terraform -chdir=terraform/cluster test      # mocked first plan, restore guard, required token
git config core.hooksPath .githooks         # once per clone: leak guard on commit + push
bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test gitops   # both envs, rendered
```
