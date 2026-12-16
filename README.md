# nitrite.infra — SnatcherSeal starter cluster

One small **EKS Auto Mode** cluster in **ap-southeast-1**. It runs SnatcherSeal
(platform `nitrite`) at **snatcherseal.com** (site), **auth.snatcherseal.com**
(Logto) and **api.snatcherseal.com** (API), and is built to move into DurianCloud later. It is
DurianCloud landscape `raichu`, cluster `raichu-emerald`.

> **Written, not applied.** Nothing here has touched AWS. Only the lead applies
> cloud changes, using `RUNBOOK.md`.

| Read | For |
|---|---|
| [RUNBOOK.md](RUNBOOK.md) | exact ordered commands: bootstrap → apply → Argo CD → apps → teardown |
| [docs/DECISIONS.md](docs/DECISIONS.md) | every choice, and the ones the **owner** must make |
| [docs/SECRETS.md](docs/SECRETS.md) | every secret by NAME, who supplies it |
| [docs/APP-DEPLOY-PLAN.md](docs/APP-DEPLOY-PLAN.md) | what runs, effect fences, repo gaps (blocker G2: images) |
| [docs/COST.md](docs/COST.md) | ≈ $325/month at minimum size |
| [docs/MIGRATION-TO-DURIANCLOUD.md](docs/MIGRATION-TO-DURIANCLOUD.md) | what moves, what is thrown away |

## Layout

```
terraform/bootstrap/   S3 state bucket + DynamoDB lock (local state)
terraform/cluster/     VPC (2 AZ, 1 NAT), EKS Auto Mode, IAM, pod identity,
                       S3 store + backup buckets, SSM generated secrets, ACM certs,
                       Cloudflare DNS for snatcherseal.com
gitops/bootstrap/      Argo CD helm values + the one root Application
gitops/clusters/raichu-emerald/   app-of-apps: platform.yaml, nitrite.yaml
gitops/platform/config/           NodePool, StorageClass, ALB IngressClass, ESO stores
gitops/nitrite/data/              CNPG, Dragonfly, ExternalSecrets
gitops/nitrite/values/            per-service values for raichu
gitops/charts/argon/              stop-gap argon chart
scripts/               ss (run as the SnatcherSeal AWS user), sync-secrets,
                       set-image-tags
```

## Rules baked in

- PUBLIC repo: no secret values and no AWS account id in git. AWS + Cloudflare
  tokens only via `fy secret use` (`scripts/ss`).
- Every AWS resource is tagged `durian.cloud/{landscape,platform,mark,cluster,...}`.
  Every pod is labelled `durian.cloud/{landscape,platform,service,module}`.
- KTMB: reads + seat holds ON with the SnatcherSeal robot account. **The final
  buy is OFF** and only the owner flips it. Airwallex is **demo only**.
- tin is never auto-synced by Argo CD.

## Validate locally

```bash
terraform -chdir=terraform/bootstrap init -backend=false && terraform -chdir=terraform/bootstrap validate
terraform -chdir=terraform/cluster   init -backend=false && terraform -chdir=terraform/cluster   validate
tflint --init && tflint --chdir=terraform/cluster --config=$PWD/.tflint.hcl
helm template argon gitops/charts/argon -f gitops/nitrite/values/argon.yaml
```
