# RUNBOOK — SnatcherSeal starter cluster `raichu-emerald`

Exact, ordered commands. Run everything from the repo root
(`/home/kirin/Workspace/atomi/snatcherseal/infra`).

- **Only the lead applies cloud changes.** Steps that create, change or delete
  AWS resources (cost money) are marked 💸.
- Every AWS/kubectl command goes through `scripts/ss`. It runs the command with
  the owner's IAM key taken from `fy secret` by NAME
  (`SNATCHERSEAL_AWS_ACCESS_KEY_ID`, `SNATCHERSEAL_AWS_SECRET_ACCESS_KEY`).
  The key is never on disk, in argv or in git; output is masked.
- `scripts/ss` sets `KUBECONFIG=.kube/config` (gitignored), so it never touches
  any other cluster's kubeconfig (BunnyBooker's `raichu-ruby` etc. are unreachable from here).

Time budget, first build: ~60–90 min (EKS ~15 min, the rest is waiting on syncs).

---

## 0. Prerequisites (once)

| What | Who | How |
|---|---|---|
| IAM user key for the credits account | owner | `fy secret set SNATCHERSEAL_AWS_ACCESS_KEY_ID`, `fy secret set SNATCHERSEAL_AWS_SECRET_ACCESS_KEY` |
| Owner decisions D2, D5, D7, D8, D9 | owner | `docs/DECISIONS.md` |
| App blockers G1 (chart deps) + G2 (images) fixed | repo workers | `docs/APP-DEPLOY-PLAN.md` §4 |
| Tools | — | terraform ≥ 1.11 (have 1.15.3), aws CLI v2, kubectl, helm 3, jq, yq |

Check the key works and is the right account:

```bash
scripts/ss aws sts get-caller-identity
```

## 1. Init the repo remote (decision D7)

```bash
git remote add origin git@github.com:AtomiCloud/nitrite.infra.git   # PRIVATE repo
# (do not push until step 5 has filled the gitops placeholders)
```

## 2. 💸 Bootstrap remote state (S3 bucket + DynamoDB lock)

```bash
scripts/ss terraform -chdir=terraform/bootstrap init
scripts/ss terraform -chdir=terraform/bootstrap plan -out=tfplan
scripts/ss terraform -chdir=terraform/bootstrap apply tfplan
```

Keeps local state in `terraform/bootstrap/terraform.tfstate` (gitignored). Back
it up somewhere private, or re-adopt later with `terraform import`.

## 3. Wire the cluster stack to the remote state

```bash
scripts/ss terraform -chdir=terraform/bootstrap output -raw cluster_backend_hcl > terraform/cluster/backend.hcl
scripts/ss terraform -chdir=terraform/cluster init -backend-config=backend.hcl
```

## 4. 💸 Plan and apply the cluster

Set the domain (decision D5) so the ACM certificate is made:

```bash
cat > terraform/cluster/terraform.tfvars <<'EOF'
domain = "raichu.cluster.durian.cloud"   # D5
# mark = "emerald"                       # D2
# public_access_cidrs = ["<your IP>/32"] # optional hardening
EOF
scripts/ss terraform -chdir=terraform/cluster plan -out=tfplan
#   review: ~45 resources; NO aws_eks_node_group, NO addons, ONE aws_nat_gateway
scripts/ss terraform -chdir=terraform/cluster apply tfplan
```

Then add the ACM validation CNAMEs at the DNS provider for the domain:

```bash
scripts/ss terraform -chdir=terraform/cluster output -json acm_validation_records
```

For `durian.cloud` (owner ruling 17 Nov 2026: served by BOTH Cloudflare and
Route 53) add each record at **both** providers, DNS-only (grey cloud).

## 5. Kubeconfig + fill gitops placeholders, then push

```bash
scripts/ss aws eks update-kubeconfig --region ap-southeast-1 --name raichu-emerald --alias raichu-emerald
scripts/ss kubectl get nodeclass default          # must exist (Auto Mode built-in)
scripts/ss kubectl get nodes                      # empty is fine: nodes appear on demand

scripts/ss scripts/fill-gitops                    # bucket names + ACM ARN into gitops/
git add -A && git -c core.hooksPath=/dev/null -c commit.gpgsign=false commit -m "fill raichu-emerald outputs"
git push -u origin main
```

## 6. 💸 Install Argo CD and point it at this repo

```bash
scripts/ss helm upgrade --install argocd argo-cd \
  --repo https://argoproj.github.io/argo-helm --version 10.20.12 \
  -n argocd --create-namespace -f gitops/bootstrap/argocd-values.yaml --wait

# read-only deploy key for the private infra repo (fy secret SNATCHERSEAL_ARGOCD_DEPLOY_KEY)
scripts/argocd-repo-secret

scripts/ss kubectl apply -f gitops/bootstrap/root.yaml
```

UI (no public endpoint):

```bash
scripts/ss kubectl -n argocd port-forward svc/argocd-server 8080:80
# user admin; password: read it in your own terminal, not in chat:
#   scripts/ss kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d
```

Wait for the platform layer (waves −20 → −10) to go Healthy:

```bash
scripts/ss kubectl -n argocd get applications
```

`nitrite-data` will show ExternalSecrets **SecretSyncedError** until step 7 —
expected. CNPG and Dragonfly come up on their own.

## 7. Secrets (pre) + image tags

1. Owner sets the `pre` secrets (names in `docs/SECRETS.md` §2): `fy secret set <NAME>` each.
2. Copy them into SSM:

   ```bash
   scripts/sync-secrets pre
   ```

3. Pin image tags (images must already be on GHCR — gap G2):

   ```bash
   scripts/set-image-tags zinc=<tag> tin=<tag> helium=<tag> argon=<tag>
   git commit -am "pin image tags" && git push
   ```

## 8. Logto first boot → apps → secrets (logto)

`nitrite-lithium` syncs (wave 1). Open the admin console:

```bash
scripts/ss kubectl -n nitrite port-forward svc/lithium 3002:3002   # http://localhost:3002
```

Create (names matter; see zinc `infra/local/logto/README.md`):

| Logto object | Type | Notes |
|---|---|---|
| API resource `https://api.zinc.nitrite.raichu.cluster.durian.cloud` | API | permission/scope `tin` |
| Role `tin` | Machine-to-machine | grants the `tin` scope |
| Role `admin` | User | for SnatcherSeal admins |
| `nitrite-site` | Traditional web | redirect `https://web.argon.nitrite.raichu.cluster.durian.cloud/callback`, post-logout `https://web.argon.nitrite.raichu.cluster.durian.cloud` |
| `nitrite-tin` | Machine-to-machine | role `tin` |
| `nitrite-helium` | Machine-to-machine | role `tin` |
| custom JWT claim `roles` | Access token | zinc authorises on the `roles` claim |

Store the generated ids/secrets with `fy secret set SNATCHERSEAL_LOGTO_*`
(names in `docs/SECRETS.md` §3), then:

```bash
scripts/sync-secrets logto
scripts/ss kubectl -n nitrite annotate externalsecret --all force-sync=$(date +%s) --overwrite
```

## 9. App sync

zinc, helium and argon sync automatically (waves 2–3). **tin is manual on
purpose** (it holds real KTMB seats):

```bash
scripts/ss kubectl -n argocd get applications
# In the Argo CD UI: nitrite-tin -> App Diff. Confirm in the diff:
#   - Deployments: tin-cdc, tin-poller, tin-enricher, tin-loginer; StatefulSet tin-reserver
#   - NO tin-buyer, tin-terminator, tin-recoverer, tin-withdrawer
#   - Secret tin has ATOMI_ENRICHER__EMAIL = the SnatcherSeal robot account (check in Logto/KTMB, not chat)
# then press Sync.
```

## 10. DNS + smoke test

```bash
scripts/ss kubectl -n nitrite get ingress   # ADDRESS = the shared ALB hostname
```

Create CNAMEs (DNS-only) at both providers for `durian.cloud`:
`api.zinc.nitrite.raichu`, `web.argon.nitrite.raichu`, `auth.lithium.nitrite.raichu`
→ the ALB hostname. Then:

```bash
curl -fsS https://api.zinc.nitrite.raichu.cluster.durian.cloud/health/ready
curl -fsS https://auth.lithium.nitrite.raichu.cluster.durian.cloud/api/status
curl -fsSI https://web.argon.nitrite.raichu.cluster.durian.cloud/api/health
scripts/ss kubectl -n nitrite get cluster,scheduledbackup,dragonfly,externalsecret,pods
```

Register the Airwallex **demo** webhook in the Airwallex demo dashboard (owner):
`https://api.zinc.nitrite.raichu.cluster.durian.cloud/<zinc webhook path>`.

## 11. Day-2

| Task | Command |
|---|---|
| Upgrade an app | `scripts/set-image-tags zinc=<tag>` → commit → push |
| Flip a fence (OWNER ONLY) | edit `gitops/nitrite/values/tin.yaml` `buyer.enabled`, reviewed commit, push, manual Sync |
| On-demand DB backup | `scripts/ss kubectl cnpg backup zinc-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io` |
| Logical dump (for moves) | `scripts/ss kubectl -n nitrite exec zinc-maindb-1 -c postgres -- pg_dump -Fc -d nitrite-zinc > zinc.dump` (keep it private, never commit) |
| Rotate a generated key | update the SSM parameter, force-sync the ExternalSecret, restart the pods |
| EKS upgrade | bump `kubernetes_version` one minor at a time, plan, apply |

## 12. 💸 Teardown (safe order)

Orphaned load balancers and their ENIs silently block subnet/VPC deletion
(`design/spikes-ur-t3/cluster-vpc.md`), so Kubernetes-made AWS objects go first.

**Phase A — cluster down, data kept (buckets, SSM, state stay; ~$1/month):**

```bash
# 1. final backups
scripts/ss kubectl cnpg backup zinc-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io
scripts/ss kubectl cnpg backup lithium-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io
#    + pg_dump both DBs into the backup bucket (step 11) and check they are there:
scripts/ss aws s3 ls s3://$(scripts/ss terraform -chdir=terraform/cluster output -raw backup_bucket)/ --recursive | tail

# 2. stop Argo CD from recreating things
scripts/ss kubectl -n argocd delete application root --cascade=orphan

# 3. delete what made AWS objects: Ingresses (ALB) first, then PVC owners (EBS)
scripts/ss kubectl -n argocd delete application nitrite-argon nitrite-zinc nitrite-lithium nitrite-tin nitrite-helium
scripts/ss kubectl -n nitrite delete ingress --all
scripts/ss kubectl -n argocd delete application nitrite-data
scripts/ss kubectl -n nitrite delete cluster.postgresql.cnpg.io --all
scripts/ss kubectl -n nitrite delete dragonfly --all
scripts/ss kubectl -n nitrite delete pvc --all

# 4. verify nothing is left behind (all three must print nothing)
VPC=$(scripts/ss terraform -chdir=terraform/cluster output -raw vpc_id)
scripts/ss aws elbv2 describe-load-balancers --query "LoadBalancers[?VpcId=='$VPC'].LoadBalancerArn" --output text
scripts/ss aws ec2 describe-network-interfaces --filters Name=vpc-id,Values=$VPC Name=status,Values=available --query 'NetworkInterfaces[].NetworkInterfaceId' --output text
scripts/ss aws ec2 describe-volumes --filters Name=tag:eks:cluster-name,Values=raichu-emerald --query 'Volumes[].VolumeId' --output text

# 5. let Auto Mode drain its nodes, then remove Argo CD
scripts/ss kubectl delete nodepool nitrite
scripts/ss helm uninstall argocd -n argocd

# 6. destroy cluster, then network (keeps buckets, SSM params, IAM user)
scripts/ss terraform -chdir=terraform/cluster destroy -target=aws_eks_cluster.this
scripts/ss terraform -chdir=terraform/cluster destroy -target=aws_nat_gateway.this -target=aws_eip.nat
scripts/ss terraform -chdir=terraform/cluster destroy -target=aws_vpc.this
```

**Phase B — delete everything (only after the data is safe in DurianCloud):**

1. In `terraform/cluster/s3.tf` and `ssm.tf` change `prevent_destroy = true` → `false`.
2. ```bash
   scripts/ss terraform -chdir=terraform/cluster apply -var force_destroy_data=true
   scripts/ss terraform -chdir=terraform/cluster destroy -var force_destroy_data=true
   ```
3. State bucket last: set `prevent_destroy = false` in `terraform/bootstrap/main.tf`,
   empty the bucket (all versions) and `terraform -chdir=terraform/bootstrap destroy`.
