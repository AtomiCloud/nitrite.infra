# Cost — minimum size, ap-southeast-1, per month (730 h)

**≈ US$317 / month** (≈ $0.43/h; +$1.44 for the prod Postgres standbys (D21) and +$0.10 for a Dragonfly volume the table had missed), paid from the owner's AWS credits.

Prices are on-demand list prices for Asia Pacific (Singapore). EC2 prices were
read from AWS's public price list on 2026-12-15. The other prices are AWS list
prices as known; check them in the AWS Pricing Calculator before relying on them.

| Line | Size | Unit price | $/month |
|---|---|---|---|
| EKS control plane (standard support) | 1 cluster | $0.10/h | 73.00 |
| EC2 nodes | 2 × t3a.large (2 vCPU, 8 GiB) | $0.0944/h each | 137.82 |
| EKS Auto Mode management fee | on those 2 nodes | ≈12% of EC2 (estimate) | 16.54 |
| EBS node volumes | 2 × 30 GiB gp3 (nodeclass.yaml) | $0.096/GB-mo | 5.76 |
| EBS PVCs | 2 × (10 + 5) GiB Postgres (primary + standby, D21), 3 × 1 GiB Dragonfly | $0.096/GB-mo | 3.17 |
| NAT gateway | 1, in the nodes' AZ (single AZ, D20: no cross-AZ transfer) | $0.059/h + $0.059/GB (~30 GB) | 44.84 |
| ALB (shared, all hosts) | 1, ~1 LCU | $0.0252/h + $0.008/LCU-h | 24.24 |
| Public IPv4 | NAT EIP + ALB in 2 AZs = 3 | $0.005/h each | 10.95 |
| S3 (tickets + backups + state) | < 20 GB | $0.025/GB-mo + requests | ~1.00 |
| DynamoDB lock, SSM standard params, ACM, aws/ssm KMS key, IAM | — | free / pennies | ~0.10 |
| CloudWatch | control-plane logs off | — | 0 |
| **Total** | | | **≈ 317** |

No SOPS KMS key: SOPS is age only (D-SOPS-KMS), so the optional bootstrap key is off (saves ~$1/month).

Fixed floor, even with zero nodes: control plane + NAT + ALB + IPv4 ≈ **$152**.

## How the 2 nodes are sized

Sum of pod requests ≈ 1.85 vCPU / 5.2 GiB (with the prod Postgres standbys, D21). The pods are:
- Argo CD, about 0.2 vCPU / 0.8 GiB.
- Operators (cert-manager, CNPG + barman, ESO, Dragonfly, metrics-server), about 0.2 / 0.7.
- Data (2 Postgres, each primary + standby (D21), 3 Dragonfly), about 0.55 / 2.2.
- Apps (zinc, Logto, argon, 5 tin workers, helium cron + pollee jobs), about 0.9 / 1.5.

Karpenter (Auto Mode) packs these onto about 2 × t3a.large, or 1 × t3a.xlarge,
which costs the same. The NodePool caps the cluster at 32 vCPU / 128 GiB; what a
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
| Nodes | best case: fits on the 2 × t3a.large (≈2.6 of ≈3.8 allocatable vCPU, ≈8 of ≈14 GiB); worst case: Karpenter adds 1 × t3a.large ($68.91 + ≈12% Auto Mode fee + 30 GiB root volume $2.88) | **0 – ≈80** |
| EBS PVCs | 2 × (10 + 5 GiB) Postgres (two copies each, like prod), 3 × 1 GiB Dragonfly | ≈3.28 (+1.55 for the second copies) |
| S3 | staging ticket bucket + staging backup bucket (3 days of Postgres backups, old versions gone after 3 days) | pennies |
| ACM cert, SSM standard params, IAM, extra ALB rules / LCU | | ≈0 |
| **Delta** | | **≈ +$2 (packs) to ≈ +$82 (one more node)** |

So the cluster goes from ≈ $317 to ≈ $319–399 / month. Staging runs on
the spot pool with its own cap ("Spot nodes" below). To keep staging cheap, lower replicas in `gitops/nitrite-staging/values/*.yaml`
(in git: Argo self-heals a hand scale-down) between test windows; Karpenter then removes an
emptied node within ~10 min.

## Peak size and the node cap

Checked 2026-12-23: 4 × t3a.medium, before credits ≈ $11.3 a day (≈ $344/month) for the
whole AWS bill, still with 80 GiB disks; ≈ $325 with 30 GiB. One t3a.medium costs **$41.47/month**: $34.46 EC2 + $4.13 Auto Mode fee +
$2.88 for its 30 GiB disk (was $46.27 with Auto Mode's default 80 GiB; nodes use 7–13 GB).

| Size | Nodes | vCPU | Nodes, $/month |
|---|---|---|---|
| Today | 4 | 8 | 166 |
| Peak load | 8 | 16 | 332 |
| Full ticket release (72 h) | 15 | 30 | ≈ $29 extra per release |
| **NodePool cap** (release + 1 while a node is replaced) | 16 | **32** | 664 if it stays full all month |

Node counts are a packing calculation from pod requests, not a load test. The cap counts
vCPU, not dollars. Karpenter takes the cheapest type that fits, t3a.medium so far; if that
ran out it may take a dearer one (example: 16 × m5.large ≈ $1,600/month). Busy t3a nodes
also pay for CPU credits ($0.05 per vCPU-hour above the 20% baseline): at most ≈ $934/month
if all 16 ran at 100% CPU all month.

What guards it:
- **The cap** covers this NodePool, not the built-in `system` pool, and Karpenter can briefly
  overshoot a limit while scaling fast. It is a strong brake, not an exact bill limit.
- **AWS quota:** all on-demand nodes in the region together. It is 16 vCPU, less than the cap. A raise
  to 40 was requested on 2026-12-23. Until AWS approves, capacity stops at 8 nodes of 2 vCPU;
  the cluster plan warns while the live quota is too low.

## Spot nodes

`gitops/platform/nodes/spot.yaml`: a second, tainted NodePool on spot capacity. Staging runs
there, always. Prod's KTMB watchers prefer it and fall back to on-demand nodes, inside that
pool's cap.

A spot t3/t3a.medium with a 30 GiB disk costs ≈ **$24–25/month** (30-day average spot price,
2026-12-23; the Auto Mode fee and the disk get no spot discount), against $41.47 for an
on-demand node. A t3/t3a.large spot node (8 GiB, all of
staging fits) costs ≈ $40–42.

| Size | On-demand | Spot | Whole AWS bill, $/month |
|---|---|---|---|
| Today | 4 | 0 | ≈ 325 |
| Today, with spot | 3 | 1 large or 2 small | ≈ 323–334 |
| Peak load, no spot (lighter watchers) | 7 | 0 | ≈ 449 |
| Peak load, with spot (lighter watchers) | 4 | 2–3 | ≈ 374–401 |
| **Both caps full all month** (needs AWS's quota raise) | 16 | 6 | ≈ 969–976 |

Seen 2026-12-24: 3 on-demand nodes and 3 small spot nodes. The on-demand nodes are not merged by themselves
(the hold in `nodepool.yaml`): a merge would restart ~22 prod pods at any hour to save ≈ $8/month, so fewer prod nodes
is a planned step of its own. At today's size spot saves almost nothing; it pays off as watchers grow. CPU credits and dearer
node types come on top (see above): watchers are CPU-heavy, expect ≈ $10–40/month at peak load.

What AWS taking a node back looks like: 2 minutes' notice, then its pods start on another
node. Watchers: they are not retried, the next minute's set covers their dates. Staging: the pods on that node are down until a new node is up and their volumes are
re-attached in the same zone (drill 2026-12-23, server removed through Kubernetes: all ready after
2 min 15 s, sign-in away for 2 min, no data lost); its databases have one instance, and a cache
can lose what it wrote since its last snapshot. AWS's band for the last month in this region:
5–15% of t3/t3a.medium spot nodes taken back.

## Pinned CPUs (staging only)

`gitops/platform/nodes/pinned.yaml`: one 4-CPU spot server, only while a pinned pod runs. It gives 3 pods a CPU
of their own. ≈ **$88/month** if it runs all month, $0 when no pinned pod runs. Prices per pinned CPU
and month (Singapore 1b, 2026-12-23, spot = 30-day average, with the Auto Mode fee, a 30 GiB disk and T3 credits at a full CPU):

| Server | Pinned CPUs | On-demand | Spot |
|---|---|---|---|
| t3a.medium | 1 | 63 | not worked out |
| t3a.xlarge | 3 | 69 | 44 |
| c6a.xlarge | 3 | 49 | 29 |
| c5a.2xlarge | 7 (calculated) | 42 | 25 |

## Ways to cut (owner's call)

| Change | Saves / month | Trade-off |
|---|---|---|
| 2 × t3a.medium (4 GiB each) | ~$69 | tight memory, little headroom |
| arm64 nodes (t4g.large) | ~$15 | every image must be multi-arch |
| 1-year Compute Savings Plan | ~25–30% of EC2 | commitment |
| No NAT (nodes in public subnets) | ~$45 | owner chose one NAT; nodes get public IPs |

## Postgres: in-cluster vs RDS (see DECISIONS D10)

| | CNPG in-cluster (chosen) | RDS db.t4g.small single-AZ | RDS Multi-AZ |
|---|---|---|---|
| $/month | ~12 (share of nodes + 15 GiB + S3) | ~35–40 | ~70–80 |

Both are replaced by Neon in DurianCloud, so the cheaper one wins.

## Dev environment (docs/DEV.md)
- On: $0-25 a month. Dev fits the free room of staging's spot servers; at most one more small spot server (~$24) when it does not.
- Off: under $1 (the 5 GB disk, ~$0.60). No pod, no server (the certificate and the shared load balancer rule cost nothing).
- Load balancer and certificate: nothing extra. Dev shares the load balancer of prod and staging (one more rule on it), and an ACM certificate is free.
- Sign-in mail (SES): a few cents a month at most (only sign-in codes are sent).
