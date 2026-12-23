# Cost — minimum size, ap-southeast-1, per month (730 h)

**≈ US$327 / month** (≈ $0.45/h; +$1.44 for the prod Postgres standbys (D21) and +$0.10 for a Dragonfly volume the table had missed), paid from the owner's AWS credits.

Prices are on-demand list prices for Asia Pacific (Singapore). EC2 prices were
read from AWS's public price list on 2026-12-15. The other prices are AWS list
prices as known; check them in the AWS Pricing Calculator before relying on them.

| Line | Size | Unit price | $/month |
|---|---|---|---|
| EKS control plane (standard support) | 1 cluster | $0.10/h | 73.00 |
| EC2 nodes | 2 × t3a.large (2 vCPU, 8 GiB) | $0.0944/h each | 137.82 |
| EKS Auto Mode management fee | on those 2 nodes | ≈12% of EC2 (estimate) | 16.54 |
| EBS node volumes | 2 × 80 GiB gp3 (Auto Mode default) | $0.096/GB-mo | 15.36 |
| EBS PVCs | 2 × (10 + 5) GiB Postgres (primary + standby, D21), 3 × 1 GiB Dragonfly | $0.096/GB-mo | 3.17 |
| NAT gateway | 1, in the nodes' AZ (single AZ, D20: no cross-AZ transfer) | $0.059/h + $0.059/GB (~30 GB) | 44.84 |
| ALB (shared, all hosts) | 1, ~1 LCU | $0.0252/h + $0.008/LCU-h | 24.24 |
| Public IPv4 | NAT EIP + ALB in 2 AZs = 3 | $0.005/h each | 10.95 |
| S3 (tickets + backups + state) | < 20 GB | $0.025/GB-mo + requests | ~1.00 |
| DynamoDB lock, SSM standard params, ACM, aws/ssm KMS key, IAM | — | free / pennies | ~0.10 |
| CloudWatch | control-plane logs off | — | 0 |
| **Total** | | | **≈ 327** |

No SOPS KMS key: SOPS is age only (D-SOPS-KMS), so the optional bootstrap key is off (saves ~$1/month).

Fixed floor, even with zero nodes: control plane + NAT + ALB + IPv4 ≈ **$152**.

## How the 2 nodes are sized

Sum of pod requests ≈ 1.85 vCPU / 5.2 GiB (with the prod Postgres standbys, D21). The pods are:
- Argo CD, about 0.2 vCPU / 0.8 GiB.
- Operators (cert-manager, CNPG + barman, ESO, Dragonfly, metrics-server), about 0.2 / 0.7.
- Data (2 Postgres, each primary + standby (D21), 3 Dragonfly), about 0.55 / 2.2.
- Apps (zinc, Logto, argon, 5 tin workers, helium cron + pollee jobs), about 0.9 / 1.5.

Karpenter (Auto Mode) packs these onto about 2 × t3a.large, or 1 × t3a.xlarge,
which costs the same. The NodePool caps the cluster at 16 vCPU / 64 GiB; what a
runaway can cost is in "Peak size and the node cap" below.

t3a nodes run in "unlimited" burst mode. If they run above 20% CPU (t3a.medium; 30% for t3a.large) for a long
time, AWS adds surplus CPU-credit charges. Our load is far below that.

## Staging environment (D19): what it adds

Staging (namespace `nitrite-staging`) is a full copy of the app stack. Its pod requests,
summed from the rendered manifests (`bun scripts/render-envs.ts`), are those of prod's
app stack without the prod Postgres standbys (D21): **≈ 0.92 vCPU / 3.3 GiB** (2 Postgres, 4 Dragonfly, Logto + its cache, zinc,
argon, 5 tin workers; plus helium cron and pollee jobs while they run). Shared, so NOT
doubled: EKS control plane, NAT, ALB (one ALB, staging hosts are more rules on it), Argo CD,
operators.

| Line | Size | $/month |
|---|---|---|
| Nodes | best case: fits on the 2 × t3a.large (≈2.6 of ≈3.8 allocatable vCPU, ≈8 of ≈14 GiB); worst case: Karpenter adds 1 × t3a.large ($68.91 + ≈12% Auto Mode fee + 80 GiB root volume $7.68) | **0 – ≈85** |
| EBS PVCs | 10 + 5 GiB Postgres, 3 × 1 GiB Dragonfly | ≈1.73 |
| S3 | staging ticket bucket (no Postgres backups for staging) | pennies |
| ACM cert, SSM standard params, IAM, extra ALB rules / LCU | | ≈0 |
| **Delta** | | **≈ +$2 (packs) to ≈ +$87 (one more node)** |

So the cluster goes from ≈ $327 to ≈ $329–414 / month. Staging runs under
the same NodePool cap. To keep staging cheap, lower replicas in `gitops/nitrite-staging/values/*.yaml`
(in git: Argo self-heals a hand scale-down) between test windows; Karpenter then removes an
emptied node within ~10 min.

## Peak size and the node cap

Checked 2026-12-23: 4 × t3a.medium, before credits ≈ $11.3 a day (≈ $344/month) for the
whole AWS bill. One t3a.medium costs **$46.27/month**: $34.46 EC2 + $4.13 Auto Mode fee +
$7.68 for its 80 GiB disk.

| Size | Nodes | vCPU | Nodes, $/month |
|---|---|---|---|
| Today | 4 | 8 | 185 |
| Peak load | 8 | 16 | 370 |
| **NodePool cap** | 8 | **16** | 370 if it stays full all month |

Peak load on on-demand nodes alone fills the cap: nothing is spare for a node replacement
or a big ticket release (≈ 15 nodes). Pods
that do not fit wait. Interruptible work on spot nodes is the planned way out.

Node counts are a packing calculation from pod requests, not a load test. The cap counts
vCPU, not dollars. Karpenter takes the cheapest type that fits, t3a.medium so far; if that
ran out it may take a dearer one (example: 8 × m5.large ≈ $850/month). Busy t3a nodes
also pay for CPU credits ($0.05 per vCPU-hour above the 20% baseline): at most ≈ $467/month
if all 8 ran at 100% CPU all month.

What guards it:
- **The cap** covers this NodePool, not the built-in `system` pool, and Karpenter can briefly
  overshoot a limit while scaling fast. It is a strong brake, not an exact bill limit.
- **AWS quota:** all on-demand nodes in the region together. It is 16 vCPU, the
  same as the cap. The cluster plan warns if the live quota is ever below the cap.
- **Cost alarms:** mail when a day passes $18, or a month passes (or is forecast to pass)
  $500, both before credits. Eight on-demand nodes all month pass the
  monthly one; the daily one needs a little more (spot nodes, CPU credits). They
  are fixed lines, not live alerts: data can be a day or more late, and one extra node all
  month stays silent.

## Ways to cut (owner's call)

| Change | Saves / month | Trade-off |
|---|---|---|
| Spot capacity in the NodePool | ~$80 | evictions with 2 min notice; bad for the reserver and single-instance Postgres |
| 2 × t3a.medium (4 GiB each) | ~$69 | tight memory, little headroom |
| arm64 nodes (t4g.large) | ~$15 | every image must be multi-arch |
| 1-year Compute Savings Plan | ~25–30% of EC2 | commitment |
| No NAT (nodes in public subnets) | ~$45 | owner chose one NAT; nodes get public IPs |

## Postgres: in-cluster vs RDS (see DECISIONS D10)

| | CNPG in-cluster (chosen) | RDS db.t4g.small single-AZ | RDS Multi-AZ |
|---|---|---|---|
| $/month | ~12 (share of nodes + 15 GiB + S3) | ~35–40 | ~70–80 |

Both are replaced by Neon in DurianCloud, so the cheaper one wins.
