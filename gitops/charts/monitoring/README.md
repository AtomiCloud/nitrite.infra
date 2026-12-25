# Monitoring of SnatcherSeal

One set for staging and production, namespace `monitoring`, on staging's spot servers only.

| Part | What it does |
|---|---|
| Alloy | reads the logs over the Kubernetes API, takes private data out, counts, and asks everything for its numbers |
| VictoriaMetrics | numbers, 30 days |
| VictoriaLogs | log lines, 14 days and never more than 18 GB |
| kube-state-metrics | state of pods, jobs and disks |
| Grafana + its operator | dashboards and alarms, all from git |
| cloudflared | the only way in from the internet |

**`namespace`** is on every number and every log line: `nitrite` = production, `nitrite-staging` = staging,
`monitoring` = this set itself. A number without it is not stored. Every dashboard has it as its dropdown.

**Production's switch:** `collect.nitrite.enabled` in `values.yaml`. Off = nothing of production is read,
not even its website is asked. In the first minutes after it is switched on, the counters also count the old lines that
the servers still hold: ignore production's counters of that hour.

**Grafana's switch:** `tunnel.enabled`. Off = no Grafana and no cloudflared, until Cloudflare's three values are in SSM.

## Where the next files go

| What | Where |
|---|---|
| numbers from the database (PR B) | `files/alloy/<name>.alloy` (or `.tpl.alloy` when Helm must fill something in), its queries in `files/queries/<name>.yaml` (Alloy finds them as `/etc/alloy/<name>.yaml`). Send them to `prometheus.relabel.store.receiver` |
| a dashboard (PR C) | `dashboards/<name>.json`. Data sources: uid `numbers` and `logs` |
| alarms, contact point (PR C) | `alarms/<name>.yaml`, objects of the Grafana operator as they are, with `instanceSelector: { matchLabels: { grafana: snatcherseal } }`. The contact point is a plain webhook; its address is one key of one Secret, so the on-call tool can change without touching an alarm |

## Good to know

- `snatcherseal_job_last_good_run_seconds` holds the TIME of the last good run: "how long ago" is `time() - x`.
- `sum(snatcherseal_dates_watched)` is the number of dates watched; a date that is silent for 5 minutes is gone.
- `snatcherseal_seats_not_held_total{why}`: tin writes KTMB's words only as a fingerprint. `taken` is the one we know
  ("Not enough seat for onward trip."), every other answer of KTMB is `refused`.
- When Alloy restarts it goes on in each log where it stopped: no LINE is lost. A COUNTER can be a little wrong then: up to
  5 seconds of events are not counted (they were read, but their number was not stored yet), and the last line of each
  container is read once more. So an alarm for which one event is enough asks VictoriaLogs, not a counter.
- `monitoring-logins` is new when the app is deleted and made again, but Grafana's disk still has the old login: then
  `grafana cli admin reset-admin-password` in its pod, or a new disk.
- `monitoring-logins` is made once. A login that is added later needs a Secret of its own.
- Emergency login (when Cloudflare is down): `kubectl -n monitoring port-forward svc/grafana-service 3000`, then open
  `http://<name>:<password>@localhost:3000`. Name and password: keys `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` of
  the Secret `monitoring-logins`. There is no password form.
- A new value in SSM reaches Grafana's and cloudflared's Secret within an hour. Grafana then restarts by itself,
  cloudflared must be restarted by hand.
- Argo CD never deletes a disk, but deleting the namespace `monitoring` still does.
- Alloy may use one CPU at most, so that it never slows down its neighbours. Then it is late, but it loses no line.
