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
| Cloudflare DNS token (Zone:DNS:Edit, snatcherseal.com only) | owner | `fy secret set SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` |
| Images published to GHCR (gap G2, D8 CI) | repo workers | `docs/APP-DEPLOY-PLAN.md` §4 |
| Tools | — | terraform ≥ 1.11 (have 1.15.3), aws CLI v2, kubectl, helm 3, jq, yq |

Check the key works and is the right account:

```bash
scripts/ss aws sts get-caller-identity
```

## 1. Push the repo (decision D7: PUBLIC)

The lead creates the public repo `AtomiCloud/nitrite.infra`, then:

```bash
git remote add origin git@github.com:AtomiCloud/nitrite.infra.git
git push -u origin main
```

Argo CD reads it anonymously over `https://github.com/AtomiCloud/nitrite.infra.git`.
The repo holds **no secrets and no account id**. Keep it that way: never
commit `terraform.tfvars`, `backend.hcl`, state, or the ACM ARN (all gitignored or kept in-cluster).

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

Needs the Cloudflare token too: the owner sets
`fy secret set SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN` (API token, permission
**Zone → DNS → Edit**, zone resources **snatcherseal.com only**).
`scripts/ss` passes it to Terraform as `CLOUDFLARE_API_TOKEN`.

Local, gitignored overrides (only if needed):

```bash
cat > terraform/cluster/terraform.tfvars <<'EOF2'
# mark = "emerald"                        # D2
# public_access_cidrs = ["<your IP>/32"]  # optional hardening
# alias_domain = "raichu.cluster.durian.cloud"  # optional LPSM alias cert (step 10b)
EOF2
scripts/ss terraform -chdir=terraform/cluster plan -out=tfplan
#   review: ~55 resources; NO aws_eks_node_group, NO addons, ONE aws_nat_gateway,
#   4 cloudflare_dns_record.acm_validation, 0 cloudflare_dns_record.brand (no ALB yet)
scripts/ss terraform -chdir=terraform/cluster apply tfplan
```

The apply writes the ACM validation CNAMEs into Cloudflare and **waits until
the brand certificate is ISSUED** (usually a few minutes; timeout 30 min).
Bucket names are fixed (`snatcherseal-nitrite-raichu-{store,backup}`); if
AWS says a name is taken, set `bucket_prefix` and update the two gitops files
that mention it (`values/zinc.yaml`, `data/postgres.yaml`).

## 5. Kubeconfig

```bash
scripts/ss aws eks update-kubeconfig --region ap-southeast-1 --name raichu-emerald --alias raichu-emerald
scripts/ss kubectl get nodeclass default          # must exist (Auto Mode built-in)
scripts/ss kubectl get nodes                      # empty is fine: nodes appear on demand
```

## 6. 💸 Install Argo CD and point it at this repo

```bash
scripts/ss helm upgrade --install argocd argo-cd \
  --repo https://argoproj.github.io/argo-helm --version 10.20.12 \
  -n argocd --create-namespace -f gitops/bootstrap/argocd-values.yaml --wait

scripts/ss kubectl apply -f gitops/bootstrap/root.yaml   # public repo: no credentials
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
| API resource `https://api.snatcherseal.com` | API | permission/scope `tin` (this is the audience zinc checks) |
| Role `tin` | Machine-to-machine | grants the `tin` scope |
| Role `admin` | User | for SnatcherSeal admins |
| `nitrite-site` | Traditional web | redirect URI `https://snatcherseal.com/callback`; post sign-out `https://snatcherseal.com`; CORS allowed origin `https://snatcherseal.com` |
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
#   - ConfigMap tin-*-config: buyer.payEnabled: false
#   - Secret tin has ATOMI_ENRICHER__EMAIL = the SnatcherSeal robot account (check in Logto/KTMB, not chat)
# then press Sync.
```

## 10. 💸 DNS, TLS check + smoke test

1. Get the shared ALB name and give it to Terraform (local, gitignored tfvars):

   ```bash
   ALB=$(scripts/ss kubectl -n nitrite get ingress zinc-api -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')
   echo "alb_dns_name = \"$ALB\"" >> terraform/cluster/terraform.tfvars
   scripts/ss terraform -chdir=terraform/cluster plan -out=tfplan   # +4 cloudflare_dns_record.brand
   scripts/ss terraform -chdir=terraform/cluster apply tfplan
   ```

   This creates DNS-only CNAMEs (TTL 60) in Cloudflare: `snatcherseal.com`
   (flattened apex), `www`, `auth`, `api` → the ALB.

2. Check the ALB found the ACM certificate by hostname (certificate discovery):

   ```bash
   curl -fsS https://api.snatcherseal.com/health/ready
   ```

   **If TLS fails** (no HTTPS listener or wrong certificate), discovery is not
   working under Auto Mode. Fallback, in-cluster only (the ARN holds the account
   id, so it never goes in git; Argo CD ignores this field):

   ```bash
   ARN=$(scripts/ss terraform -chdir=terraform/cluster output -raw brand_certificate_arn)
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

4. Owner registers the Airwallex **demo** webhook in the Airwallex demo dashboard:
   `https://api.snatcherseal.com/<zinc webhook path>`.

### 10b. Optional: DurianCloud LPSM alias names

Not needed to launch. It makes `api.zinc.nitrite.raichu.cluster.durian.cloud` and
the other alias names work on this cluster too.

1. Set `alias_domain = "raichu.cluster.durian.cloud"` in `terraform.tfvars`, then plan and apply.
2. Get the records with `scripts/ss terraform -chdir=terraform/cluster output -json alias_acm_validation_records`.
   Add each validation CNAME by hand in the `durian.cloud` zone at **both**
   Cloudflare and Route 53 (owner ruling 17 Nov 2026). The DNS token cannot do
   this, because it is scoped to snatcherseal.com only.
3. Wait until the cert shows `ISSUED`:
   `scripts/ss aws acm describe-certificate --certificate-arn $(scripts/ss terraform -chdir=terraform/cluster output -raw alias_certificate_arn) --query Certificate.Status`.
4. Uncomment the alias host lines in `gitops/nitrite/values/{zinc,lithium,argon}.yaml`, commit and push.
   Then add CNAMEs `<module>.<service>.nitrite.raichu` → the ALB in the `durian.cloud` zone.

## 11. Day-2

| Task | Command |
|---|---|
| Upgrade an app | `scripts/set-image-tags zinc=<tag>` → commit → push |
| Flip another fence (OWNER ONLY) | edit the flag in `gitops/nitrite/values/<svc>.yaml`, reviewed commit, push, manual Sync for tin |
| On-demand DB backup | `scripts/ss kubectl cnpg backup zinc-maindb -n nitrite --method plugin --plugin-name barman-cloud.cloudnative-pg.io` |
| Logical dump (for moves) | `scripts/ss kubectl -n nitrite exec zinc-maindb-1 -c postgres -- pg_dump -Fc -d nitrite-zinc > zinc.dump` (keep it private, never commit) |
| Rotate a generated key | update the SSM parameter, force-sync the ExternalSecret, restart the pods |
| EKS upgrade | bump `kubernetes_version` one minor at a time, plan, apply |
| Flip the buy (OWNER ONLY) | in ONE reviewed commit set BOTH `buyer.enabled: true` and `appSettings.buyer.payEnabled: true` in `values/tin.yaml`, AND remove `ATOMI_BUYER__PAYENABLED` from the `tin` ExternalSecret; push; manual Sync |

### KTMB blocks AWS IPs (contingency, D9)

There is no proxy by default. Signs: tin loginer/enricher or helium scheduler logs
show KTMB 403/429s or timeouts, while the same calls from a home IP work.

1. Owner gets a proxy (HTTP CONNECT, Malaysian or Singapore residential/ISP IP)
   and stores it: `fy secret set SNATCHERSEAL_KTMB_PROXY`. tin splits several
   entries on `;`.
2. Add the line `SNATCHERSEAL_KTMB_PROXY  pre  tin/ATOMI_KTMB__PROXY` to `scripts/secrets.map`.
   Add `- { secretKey: ATOMI_KTMB__PROXY, remoteRef: { key: /nitrite/raichu/tin/ATOMI_KTMB__PROXY } }`
   to the `tin` ExternalSecret.
   For helium, set `ATOMI_APP__SEARCHER__PROXY` the same way in the `helium` ExternalSecret.
3. Run `scripts/sync-secrets pre`, commit, push, force-sync the ExternalSecrets, and restart tin + helium.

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

# 1b. take the brand names off the ALB (removes the 4 Cloudflare CNAMEs;
#     ACM validation records stay until phase B). Delete the alb_dns_name
#     line from terraform/cluster/terraform.tfvars, then:
scripts/ss terraform -chdir=terraform/cluster apply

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

# 6. destroy cluster, then network (keeps buckets and SSM params)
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
