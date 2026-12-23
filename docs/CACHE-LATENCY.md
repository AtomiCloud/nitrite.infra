# Poller to reserver over the cache: measured 2026-12-23

Publish -> receive through Dragonfly, one clock, tin's Redis library (go-redis 9.4.0), ~300-byte messages, two
throwaway t3a.medium nodes, 5,000 messages a run, median of 3 runs. In ms: typical / slowest 5% / slowest 1%.

| Cache (CPU request) | Receiver | Quiet | Busy neighbour (4 threads) | Repeated burst (50 x 5 ms) |
|---|---|---|---|---|
| v2.2.0, 50m | other node | 0.40 / 0.57 / 0.95 | 0.37 / 1.83 / 5.14 | 0.39 / 0.73 / 3.45 |
| v2.2.0, 50m | same node | 0.25 / 0.42 / 0.85 | 0.34 / 2.75 / 5.54 | 0.28 / 1.13 / 4.40 |
| v2.2.1, 50m | other node | 0.46 / 0.68 / 1.29 | 0.35 / 1.45 / 4.82 | 0.38 / 0.79 / 3.36 |
| v2.2.1, 250m | other node | 0.43 / 0.70 / 1.23 | 0.37 / 0.55 / 2.34 | 0.39 / 0.66 / 2.09 |
| v2.2.1, 500m | other node | 0.41 / 0.60 / 0.99 | 0.36 / 0.49 / 1.74 | 0.38 / 0.70 / 2.71 |
| v2.2.1, 250m | same node | 0.28 / 0.44 / 1.01 | 0.30 / 2.46 / 6.24 | 0.31 / 1.12 / 4.42 |
| v2.2.1, 250m | same node, receiver asks 500m | 0.37 / 1.59 / 3.70 | 0.29 / 0.51 / 2.88 | 0.30 / 0.62 / 2.14 |

The receiver asked for 100m CPU unless the row says otherwise. "Slowest 5% / 1%" are the p95 / p99 limits.

- The typical time is 0.3-0.5 ms whatever we do. The cache is not the bottleneck (freed seat -> held was ~145 ms in a
  separate test against a fake KTMB, not part of these runs).
- A CPU request only helps when the cache's node is busy; 250m gets nearly all of it.
- Sharing one node is not worth a rule: ~0.1 ms better when quiet. When that node is busy, a receiver at 100m is ~2 ms
  worse; a receiver at 500m is as good as one on another node.

Limits: artificial loads; a small test receiver, not the reserver. The busy load ran on the cache's node only, so the
"other node" receiver always sat on an idle node. One of the three quiet rounds was noisier than the others (two of
three in the "receiver asks 500m" row), cause unknown: do not read much into small quiet differences.
