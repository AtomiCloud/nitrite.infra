# CNPG standby for the prod databases

Owner decision (!A155, 2026-12-18): keep CNPG and add a standby.

**Result:** prod `zinc-maindb` and `lithium-maindb` run **2 instances**: a primary
and a streaming standby, both in ap-southeast-1b (single AZ, D20) and on
different nodes when possible. When a node is drained or lost, the primary moves
to the standby in **seconds** instead of the database restarting for minutes.
Staging stays at 1 instance.

## What changes (this PR, on top of the single-AZ PR)

| File                                                        | Change                                                                                                                                                                                                        |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitops/nitrite/data/postgres.yaml` (both Clusters)         | `instances: 2`, `primaryUpdateStrategy: unsupervised`, `primaryUpdateMethod: switchover`, `affinity` (`enablePodAntiAffinity: true`, `topologyKey: kubernetes.io/hostname`, `podAntiAffinityType: preferred`) |
| `gitops/nitrite/data/postgres.yaml` (both ScheduledBackups) | `target: primary`. CNPG's default is `prefer-standby`, which would take base backups from the standby.                                                                                                        |
| `gitops/nitrite-staging/data/kustomization.yaml`            | Staging patch: `instances: 1` and `primaryUpdateMethod: restart` (a switchover needs a standby).                                                                                                              |

## The checks the lead asked for

| Check                                           | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Apps follow the primary?**                    | Yes. zinc uses `Host: zinc-maindb-rw`. Logto uses the CNPG `uri` of `lithium-maindb-app` (host `lithium-maindb-rw`). The `-rw` Service always points at the current primary.                                                                                                                                                                                                                                                                                                |
| **Backups and WAL from the primary only?**      | WAL: `archive_mode=on` (checked live in prod), and only the primary archives (`always` would make standbys archive too). Base backups: `target: primary` added. The last two prod backups ran on `zinc-maindb-1`, the primary.                                                                                                                                                                                                                                              |
| **PDB with 2 instances**                        | CNPG keeps one PDB, `<db>-primary` (minAvailable 1, on the primary only). The standby has **no** PDB (seen on staging with 2 instances). So a drain evicts the standby at once, and the primary is moved by a switchover, not by eviction.                                                                                                                                                                                                                                  |
| **Does Karpenter trigger the switchover?**      | Yes. Karpenter v1 taints nodes `karpenter.sh/disrupted` (it does not cordon them). The CNPG 1.31 operator here has `drainTaints: [node.kubernetes.io/unschedulable, ToBeDeletedByClusterAutoscaler, karpenter.sh/disrupted, karpenter.sh/disruption]` (from its startup log). When the primary's node gets that taint, CNPG switches over first. Then the old primary is a standby with no PDB, and it drains. The NodePool budget (1 node) keeps it to one node at a time. |
| **Rolling updates**                             | `unsupervised` + `switchover`: the standby is updated first, then CNPG switches over and updates the old primary. Limitation (CNPG docs): an image change and a PostgreSQL parameter change cannot go in the same update.                                                                                                                                                                                                                                                   |
| **Does the change restart the prod primaries?** | No (rehearsed on staging, below). Adding instances creates the standby with `pg_basebackup` streamed from the primary. The affinity values are CNPG's defaults, so the pod spec does not change.                                                                                                                                                                                                                                                                            |
| **Same AZ**                                     | The StorageClass (single-AZ PR) only makes 1b volumes, and the NodePool only makes 1b nodes.                                                                                                                                                                                                                                                                                                                                                                                |

## Staging rehearsal (2026-12-18, staging zinc-maindb, then reverted)

Setup: the exact prod spec was patched onto staging `zinc-maindb` (Argo paused),
with a probe pod running `select 1` through `zinc-maindb-rw` every 0.5 s.

| Test                                                 | Result                                                                                                                        |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 1 → 2 instances                                      | Standby ready in < 1 min. **The primary pod was not restarted** (same UID, 0 restarts). The standby went to a different node. |
| PDBs                                                 | Only `zinc-maindb-primary`. No PDB for the standby.                                                                           |
| Planned switchover (what a Karpenter drain triggers) | **≈ 5 s** of failed queries (19:27:39 → 19:27:43 UTC), then served by the new primary.                                        |
| Primary pod deleted (unplanned)                      | **≈ 1 s** of failed queries. CNPG promoted the standby.                                                                       |
| Revert to 1 instance                                 | CNPG removed the standby and its volume. Staging is back to 1 instance in 1b, Argo Synced, no rows lost.                      |

**One ordering finding:** before the single-AZ PR is live, the standby landed on
the **1a** node (the NodePool still allowed 1a). So this PR must roll out
**after** the single-AZ PR is merged and the 1a node is gone.

A real **node loss** (not a pod delete) takes longer. CNPG docs: the primary is
seen as unready about 40–55 s after the node becomes unreachable, and promotion
follows about 20 s later. So expect ≈ 1 min, against minutes (or until the node
returns) today.

## Cost

| Line                                                                   | $/month                                                                                                                                                                                             |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One extra gp3 volume per DB: 10 GiB + 5 GiB = 15 GiB × $0.096/GB-month | **≈ 1.44**                                                                                                                                                                                          |
| CPU/memory: +100m/384Mi (zinc) and +50m/256Mi (lithium) in requests    | **≈ 0** today: the 4 nodes have room (memory requests at 39–87% of 3.2 GiB per node). Worst case, Karpenter keeps or adds one t3a.medium (≈ $34.50 + ≈ $4 Auto Mode fee + $7.68 root volume ≈ $46). |
| Transfer                                                               | 0: same AZ                                                                                                                                                                                          |

## Limits (honest)

- **Asynchronous standby** (the CNPG default):
  - A planned switchover loses nothing.
  - An unplanned failover can lose the last few hundred ms of commits.
  - Synchronous replication would close that gap, but with only one standby,
    writes would stop whenever that standby is down. Not worth it here.
- **Preferred anti-affinity:**
  - If Karpenter can only fit both instances on one node, they share it, and a
    loss of that node takes both down (the same as today).
  - Karpenter treats preferred anti-affinity as required when it plans new
    nodes, so this should be rare.
- **Single AZ** (D20): an outage of ap-southeast-1b still takes both instances down.

## Prod rollout (owner)

1. **Prerequisite:** the single-AZ PR is merged and rolled out (its doc,
   `docs/plans/single-az.md`). Check that `scripts/ss kubectl get nodes -L topology.kubernetes.io/zone`
   shows only ap-southeast-1b.
2. **Merge this PR.** Argo syncs `nitrite-data`, and CNPG creates `zinc-maindb-2`
   and `lithium-maindb-2` by streaming from the primaries. The DBs are small, so
   this takes about 1 min. The primaries are not restarted.
3. **Verify:**
   ```bash
   scripts/ss kubectl -n nitrite get cluster                       # READY 2, "Cluster in healthy state"
   scripts/ss kubectl -n nitrite get pods -l cnpg.io/podRole=instance -o wide   # primary and standby on different nodes
   scripts/ss kubectl -n nitrite get pdb                           # only <db>-primary
   scripts/ss kubectl -n nitrite get cluster zinc-maindb -o jsonpath='{.status.conditions}'   # ContinuousArchiving True
   ```
   After the next 03:00 SGT backup (11:00 PST), check that it ran on the primary:
   `scripts/ss kubectl -n nitrite get backups.postgresql.cnpg.io -o custom-columns=N:.metadata.name,P:.status.phase,POD:.status.instanceID.podName`.
4. **Rollback:** revert the PR (`instances: 1`). CNPG removes the standby and its
   volume. The primary is not touched.
