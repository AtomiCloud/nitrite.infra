# Single AZ: everything in ap-southeast-1b

Owner order (2026-12-18): "make sure it is single AZ. i dont want to pay for multi-az cost".

**Result:** all worker nodes, all volumes and the NAT gateway in **ap-southeast-1b**
(where the prod databases already are). The second AZ (1a) keeps only the empty
subnets that EKS and the ALB require. Those are free.

## What changes (this PR)

| File                                                        | Change                                                                         | Effect                                                                                                                                                |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gitops/platform/nodes/nodepool.yaml`                       | `topology.kubernetes.io/zone In [ap-southeast-1b]`, `weight: 100`              | New nodes only in 1b. Today's 1a node drifts and is replaced in 1b. Weight is not a drift field.                                                      |
| `gitops/platform/config/storage-ingress.yaml`               | StorageClass `gp3`: `allowedTopologies` 1b (already `WaitForFirstConsumer`)    | New volumes only in 1b. A StorageClass is immutable, so Argo deletes and re-creates it (`Replace=true,Force=true`). Existing volumes are not touched. |
| `gitops/bootstrap/argocd-values.yaml`                       | Argo CD `nodeSelector` zone 1b                                                 | Argo CD is the only thing that tolerates the built-in `system` pool, which AWS does not let us edit.                                                  |
| `terraform/cluster` (`vpc.tf`, `variables.tf`, `locals.tf`) | `var.primary_az = ap-southeast-1b`; the NAT moves into that AZ's public subnet | Pod internet traffic no longer crosses AZs. Same EIP, so the egress IP stays the same.                                                                |
| `scripts/move-pv-az`                                        | New. Moves one PVC to another AZ by cloning its EBS volume                     | Used for staging (done) and for one prod volume (rollout step 1).                                                                                     |

**What is not changed, and why:**

- **The built-in `system` NodePool.** AWS: "You cannot modify the built-in `system`
  and `general-purpose` node pools. You can only enable or disable them."
  - Disabling it also removes the `default` NodeClass that our pool uses, and it
    would replace every node. Not worth it.
  - It has 0 nodes. Our pool now has weight 100, so Karpenter always tries ours
    first, and Argo CD is pinned to 1b.
- **The ALB.** An ALB must have subnets in at least 2 AZs, so it stays in 1a + 1b.
  - Moving it saves nothing: for ALBs, AWS does not charge for traffic from the
    ALB to targets in another AZ.
  - Targets are pod IPs (`target-type: ip`), so traffic goes ALB → pod directly,
    with no node hop.
  - Its 2 public IPv4s ($3.65/month each) are the minimum for an ALB.
- **NLB.** There is none (no `Service` of type `LoadBalancer`).
- **EKS control plane.** It needs 2 AZs and costs the same either way.

**What it saves:** cross-AZ ("regional") transfer. Cost Explorer shows ≈3.5 GB/day
on a normal day. At $0.01/GB in each direction, that is **≈ US$1–2/month at list
price** (today credits cover it). The saving is small. The main point is that the
bill no longer grows with traffic between AZs.

**The trade-off (accepted by the owner's order):** if ap-southeast-1b has an
outage, SnatcherSeal is down until it returns. In practice this was already true,
because both prod databases were single-instance in 1b.

## Live state before the change (2026-12-18)

- **Nodes:** 1 in 1a (`i-0bdc7fd64235df611`) and 3 in 1b.
- **NAT gateway:** in **1a** (`public[0]`). Every pod's internet traffic from 1b crossed AZs.
- **Volumes:**

| Namespace       | PVC                                                                         | AZ before | Now                                             |
| --------------- | --------------------------------------------------------------------------- | --------- | ----------------------------------------------- |
| nitrite         | zinc-maindb-1, lithium-maindb-1, df-zinc-streamcache-0, df-tin-livecache-0  | 1b        | 1b (no change)                                  |
| **nitrite**     | **df-tin-statecache-0**                                                     | **1a**    | **1a: must move before merge (rollout step 1)** |
| nitrite-staging | zinc-maindb-1, lithium-maindb-1, df-tin-statecache-0, df-zinc-streamcache-0 | 1a        | **1b: moved 2026-12-18**                        |
| nitrite-staging | df-tin-livecache-0                                                          | 1b        | 1b                                              |

Note: the prod `tin-statecache` volume is in 1a. It was not on the list I started
from, but it must move: once the 1a node is gone, it cannot start anywhere else.

## How a volume moves with no data loss (`scripts/move-pv-az`)

1. Stop the workload, so the volume is detached and the copy is clean:
   - **CNPG:** `kubectl annotate cluster <name> cnpg.io/hibernation=on`. The pods
     stop and the PVCs stay. Argo does not revert the annotation, because the app
     uses ServerSideApply and git does not own that field.
   - **Dragonfly:** add `argocd.argoproj.io/skip-reconcile=true` to the data
     Application, then set the Dragonfly CR to `replicas: 0`. Dragonfly writes a
     final snapshot when it shuts down (checked on staging).
2. `scripts/move-pv-az <ns> <pvc>` does the rest:
   - sets the old PV to Retain;
   - takes an EBS snapshot;
   - creates a new volume in 1b with the same type, IOPS and tags (the Auto Mode
     driver only attaches volumes tagged `eks:eks-cluster-name`);
   - creates a static PV pre-bound to the same PVC name;
   - re-creates the PVC with the same labels, annotations and owner (CNPG needs
     its `cnpg.io/*` metadata).
3. Start the workload again. The PV's zone sends the pod to a 1b node.

Nothing is deleted. The old PV (Retain), the old volume and the snapshot stay for
rollback. The script prints the rollback and cleanup commands.

**Staging result (2026-12-18):**

| Store                            | Check                             | Result                                                                                 |
| -------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| zinc-maindb                      | exact row counts of all 37 tables | identical before and after                                                             |
| lithium-maindb (Logto)           | exact row counts of all 79 tables | identical, except Logto's own `logs` table, which grew by 2 new rows after the restart |
| tin-statecache, zinc-streamcache | snapshot loaded on start          | both loaded the snapshot written at shutdown (`Load finished`)                         |

- **Downtime per store:** ≈ 2–4 min (snapshot + volume create).
- Argo `nitrite-staging-data` is back to normal reconcile.

## Prod rollout (owner; quiet window, ≈ 30 min)

All commands are run from the repo root. `scripts/ss` gives AWS and kubectl access.

1. **Move the prod `tin-statecache` volume. This must happen BEFORE the merge.**
   tin's state store is down for ≈ 3–5 min. Pick a time with no live bookings.
   ```bash
   scripts/ss kubectl -n argocd annotate application nitrite-data argocd.argoproj.io/skip-reconcile=true
   scripts/ss kubectl -n nitrite patch dragonfly tin-statecache --type merge -p '{"spec":{"replicas":0}}'
   scripts/ss kubectl -n nitrite wait --for=delete pod/tin-statecache-0 --timeout=120s
   scripts/move-pv-az nitrite df-tin-statecache-0
   scripts/ss kubectl -n nitrite patch dragonfly tin-statecache --type merge -p '{"spec":{"replicas":1}}'
   scripts/ss kubectl -n argocd annotate application nitrite-data argocd.argoproj.io/skip-reconcile-
   ```
   Check:
   - `scripts/ss kubectl -n nitrite logs tin-statecache-0 -c dragonfly | grep -E 'Loading|Load finished'` shows the newest `dump-…` loaded;
   - the pod runs on a 1b node;
   - Argo `nitrite-data` is Synced.
2. **Merge the PR.** Argo syncs the NodePool and re-creates the StorageClass.
   - Karpenter marks the 1a node Drifted, starts a 1b node and drains the 1a node.
   - After step 1, no pod on it has a blocking PDB, so this takes minutes.
   - Prod pods on that node restart once on a 1b node (the normal node shift).
     `scripts/ss kubectl get pods -A -o wide | grep i-0bdc7fd64235df611` lists them beforehand.
3. `scripts/tf platform apply`. This adds the Argo CD nodeSelector. It restarts
   Argo CD only, not the apps.
4. `scripts/tf cluster plan`, then `apply`.
   - The plan must show only `aws_nat_gateway.this must be replaced` and
     `aws_route.private_nat updated in-place` (checked 2026-12-18).
   - **≈ 2–5 min with no internet egress** (KTMB, Airwallex, Logto email calls fail
     and retry). Same EIP afterwards.
5. **Verify:**
   ```bash
   scripts/ss kubectl get nodes -L topology.kubernetes.io/zone
   scripts/ss kubectl get pv -o json | jq -r '.items[].spec.nodeAffinity.required.nodeSelectorTerms[0].matchExpressions[] | select(.key=="topology.kubernetes.io/zone") | .values[0]' | sort | uniq -c
   scripts/ss kubectl get sc gp3 -o jsonpath='{.allowedTopologies}'
   ```
   Expected: all 1b, and every Argo app Synced/Healthy.
6. **Cleanup** (a few days later, once all is well). Delete the old 1a PVs,
   volumes and snapshots. Keeping them costs ≈ $2/month.

   | Old PV                                   | Volume                | Snapshot               | What                          |
   | ---------------------------------------- | --------------------- | ---------------------- | ----------------------------- |
   | pvc-4c5d59a3-5495-4ff6-a36d-ab080dab29f1 | vol-04c95f49295b43a26 | snap-0edb9c5468ecea8c9 | staging zinc-maindb-1         |
   | pvc-a11baad2-06eb-44dc-8a94-494ee1857a47 | vol-0e7d1c8f62ec22a78 | snap-0894ff1393f48efa7 | staging lithium-maindb-1      |
   | pvc-eee7b13d-f79d-4692-b7f9-15a646839fc6 | vol-0950884ca6403486c | snap-0d39fbf597012926c | staging df-tin-statecache-0   |
   | pvc-e9b92d74-e48a-4127-98e4-3f1c628ac569 | vol-015c4eb15683910ea | snap-0509d584eb47b568a | staging df-zinc-streamcache-0 |
   | (printed by step 1)                      |                       |                        | prod df-tin-statecache-0      |

   For each row:

   ```bash
   scripts/ss kubectl delete pv <pv>
   scripts/ss aws ec2 delete-volume --volume-id <vol>
   scripts/ss aws ec2 delete-snapshot --snapshot-id <snap>
   ```

**Rollback:**

- Revert the PR. Nodes may use 1a again; the moved volumes stay in 1b, which is fine.
- NAT: set `primary_az = "ap-southeast-1a"` and apply. Same ≈ 2–5 min egress gap.

## How often does a prod database restart? (findings, not changed here)

Settings: `consolidationPolicy: WhenEmptyOrUnderutilized`, `expireAfter: 480h`,
budget 1 node, CNPG `instances: 1` with its default PDB (`<db>-primary`,
minAvailable 1, so **0 disruptions allowed**).

- **Consolidation:** never moves a DB. Karpenter skips any node with a blocking
  PDB. The live events confirm it: `DisruptionBlocked: Pdb prevents pod evictions
(nitrite/zinc-maindb-primary)`.
  - Side effect: the DB node is never packed away, which can leave a half-empty
    node running.
- **Expiry (`expireAfter` 480h = 20 days):** this one always happens.
  - At 20 days the node expires. Karpenter starts a new node and tries to drain
    the old one.
  - The PDB blocks the DB pod, but **not forever.** Auto Mode gives every node a
    **24h `terminationGracePeriod`** (seen on our NodeClaims) and enforces a hard
    21-day node lifetime (480h + 24h = 21 days).
  - After 24h the pod is killed anyway, at whatever time that lands on.
- **Drift:** happens when Auto Mode ships a new node image (it does this from
  time to time) or when the NodePool changes. It works like expiry: blocked by the
  PDB for up to 24h, then forced.
- **How often:** at least **once every ~21 days for each DB node**, sometimes
  sooner because of drift. Both prod DBs sit on the same node today
  (`i-0c76d7de9e922f520`, started 2026-12-16 01:10 PST).
  - That node expires 2027-01-05 01:10 PST.
  - Both DBs will be force-restarted by **2027-01-06 01:10 PST** at the latest,
    at an unplanned time.
- **How long it lasts:** ≈ 1–3 min of database downtime per restart:
  1. Postgres shuts down (seconds);
  2. the EBS volume detaches and re-attaches on the new 1b node (≈ 30–90 s; up to
     ≈ 6 min if the detach hangs);
  3. Postgres starts (seconds; the DBs are small).
- **Does the PDB block drains forever?** No, at most 24h per node. What it does
  block is graceful moves, so the restart happens at a random time instead of
  during a quiet moment.

### Cheapest way to cut that downtime (recommendation; owner chose this, follow-up PR)

**Give each prod DB a standby (`instances: 2`), both in 1b, on different nodes.**

- When a node is drained, CNPG first switches the primary over to the standby.
  Apps use the `-rw` service, so they follow it.
- **Downtime drops from minutes to ≈ 5–30 s**, and the standby is already in sync.

| Cost                                                                                                                                                                             | $/month     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| One extra gp3 volume per DB: 10 GiB + 5 GiB = 15 GiB × $0.096/GB-month                                                                                                           | ≈ **$1.44** |
| CPU/memory: +100m and +384Mi per DB. Likely fits on the existing nodes ($0). Worst case Karpenter adds one t3a.medium (≈ $34.50 + Auto Mode fee ≈ $4 + 80 GiB root volume $7.68) | ≈ **$0–46** |

- **Staging stays at 1 instance.** Staging downtime does not matter.
- **Not worth it on its own:** `karpenter.sh/do-not-disrupt` and disruption-budget
  "maintenance windows".
  - Expiry is a forceful disruption. AWS and Karpenter docs say do-not-disrupt does
    not stop it, so the DB would still be killed at the 21-day cap.
  - A budget window only times consolidation and drift.
