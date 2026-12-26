# Monitoring of SnatcherSeal

One set for staging and production, namespace `monitoring`, on staging's spot servers only.

| Part | What it does |
|---|---|
| Alloy | reads the logs over the Kubernetes API, takes private data out, counts, and asks everything for its numbers |
| VictoriaMetrics | numbers, 30 days |
| VictoriaLogs | log lines, 14 days and never more than 18 GB |
| kube-state-metrics | state of pods, jobs and disks |
| Grafana + its operator | dashboards and alarms, all from git |
| nginx (`front.yaml`) | the only way in from the internet, in front of Grafana |

**`namespace`** is on every number and every log line: `nitrite` = production, `nitrite-staging` = staging,
`monitoring` = this set itself. A number without it is not stored. Every dashboard has it as its dropdown.

**Production's switch:** `collect.nitrite.enabled` in `values.yaml`. Off = nothing of production is read,
not even its website is asked. In the first minutes after it is switched on, the counters also count the old lines that
the servers still hold: ignore production's counters of that hour.

**Grafana's switch:** `grafana.enabled`. Off = no Grafana, nothing public. Turn it on when the certificate of its host is
issued.

**Who gets into Grafana:** people sign in with our own sign-in (`grafana.signIn`), and only the roles `owner` and `admin`
get in, as Editors (enough to mute an alarm). Everybody else is refused before an account is made. Grafana reads the roles
at the login: who loses the role is out after 8 hours at most, or 1 hour without use. To put somebody out at once: Grafana's
emergency login (below), Administration, Users, "Force logout". `gitops/monitoring-login.test.ts` tries all of it in the
real Grafana with a made-up sign-in.

**The alarms' switch:** `alarms.send`. Off = alarms are only seen in Grafana. On needs the three ALARM_* values in SSM (see
`values.yaml`). `alarms.pages` lists the namespaces that may call a person: production only.

## Alarms

- Two webhooks, both addresses in one Secret: another on-call tool = other addresses, nothing else. The label `level` says
  which one: `message` goes to the quiet one, `page` to the one that calls day and night, and so does an alarm that has no level.
- **8, monitoring-silent, lives in that tool, not here:** Grafana sends a sign of life every 2 to 3 minutes to a third address,
  and the tool calls when none came for 10 minutes. No sign comes when Alloy, VictoriaMetrics or Grafana is gone.
- The same case is sent again after 4 hours. One more case is sent at once.
- After the first install look at `kubectl -n monitoring get grafananotificationpolicy`: it can fail once, because the
  webhooks are written in the same moment. The operator tries again by itself. While it is not ready, Grafana sends nothing.
- 14, monitoring-behind: Alloy uses its whole CPU or a part writes too many lines.
- 2c, ets-needs-person, and 2d, ets-look-later: every line of tin and helium with the field `alert` = `ets_...`. A new word goes to 2c by
  itself (a call in production); the list in both questions names the words that can wait. One message for each word and booking.
- 15, audit-line-lost: zinc logged "ALERT audit trail: a line could not be written" in the last 5 minutes (a message, not a call).
  Grafana only until `alarms.send`. The lines are listed on the board Needs a person. Production collects the logs of tin and
  helium only (values.yaml `collect.nitrite.logs`): add `zinc` there when production collection goes on, or this alarm is blind there.
  A fourth word, `change_refused`, comes from the zinc release that has it: a staff change could not be saved with its audit line, so it was
  not saved, and the staff member saw the error (today the only case is stopping an ETS fee; look at the kind and the SQL state in the line). `act_fails` stays for booking acts, exactly as it is. The other staff changes (prices, settings, switches, blocks, private doors) whose audit line cannot be saved are not
  saved at all: the staff member sees the error at once, and there is no alarm. The panel on the board says "none" when no line came.
- **The wallet limit works with `alarms.send` off too:** `KTMB_WALLET_LIMIT` (SSM, under `alarms.ssmPath`) goes into the Secret
  `ktmb-wallet-limit`, which Alloy reads (optional: while the Secret is missing there is no limit). Alarm 5b then shows in
  Grafana. Nothing is sent: contact points, the notification policy and the three ALARM_* addresses exist only with
  `send: true`, and Grafana has no SMTP, so its own default policy has no way out either.
  - **Before the merge:** put the value into SSM first. An ExternalSecret that cannot read its value is not Ready: the rest is
    applied (it is the last wave), but the app stays Degraded and the sync ends as failed after its retries.
  - **After the first sync:** when the ExternalSecret `ktmb-wallet-limit` is Ready, restart Alloy once. Alloy reads the limit
    only when it starts, and in that sync it started before the Secret existed (the Secret is in wave 7, Alloy in wave 0). Then
    look at the column "limit" of the board KTMB wallets. Whoever releases this does that restart.
- After a new webhook address: Grafana has it within an hour. After a new `KTMB_WALLET_LIMIT`: restart
  Alloy; it holds for an account from its next purchase or login on, for a quiet one that can take days. Then look at the
  column "limit" of the board KTMB wallets: a typing mistake switches a limit off. To stop a call at once: mute it in Grafana.

## Where the next files go

| What | Where |
|---|---|
| numbers from the database (PR B) | `files/alloy/<name>.alloy` (or `.tpl.alloy` when Helm must fill something in), its queries in `files/queries/<name>.yaml` (Alloy finds them as `/etc/alloy/<name>.yaml`). Send them to `prometheus.relabel.store.receiver` |
| a dashboard | `scripts/monitoring-dashboards.ts`, then `bun scripts/monitoring-dashboards.ts` writes `dashboards/*.json`. A new number also goes into `gitops/monitoring-sample.ts` |
| an alarm | `alarms/alarms.yaml`, and a case where it fires and one where it does not in `gitops/monitoring-alarms.test.ts` |

## The numbers from zinc's database (PR B)

Alloy reads zinc's database itself, with its own user `monitoring_ro`. One reader per collected namespace, one query every
minute for each number (the slowest of 26 takes 24 ms on 100,000 bookings).

| What | Where |
|---|---|
| the queries, in groups | `files/database/<group>.yaml` (`common` always; `bookings`, `groups`, `paynow`, `withdrawals`, `cards`). A namespace takes the groups of `collect.<ns>.database.groups` |
| the rights, in the same groups | `files/database/grants/<group>.sql`: `SELECT` on single columns, after taking back everything (a column that leaves a list loses its right) |
| the reader | `files/alloy/database.tpl.alloy`; the column of a query IS the metric name (`snatcherseal_sql_<query>_` is cut off) |
| the user | a managed role of CloudNativePG: staging in `gitops/nitrite-staging/data/kustomization.yaml`; production `gitops/nitrite/data/monitoring-role.patch.yaml`, **not wired in** until `collect.nitrite.enabled` is `true` (a test fails if one is on and the other is not) |
| the password | made once inside the namespace of the database (`templates/database.yaml`), copied into `monitoring` as a ready connection string. Never in git |
| the rights are given by | the Job `monitoring-db-grant` (a Sync hook, as the database owner), like quote's |

**Never a silent 0.** A count that is really 0 is a row with 0 (all 12 booking statuses, all 15 kinds of `needs_person`, ...). A query that
fails (a table or column is gone after a zinc release) gives **no series**, and `snatcherseal_database_scrape_error` is 1; a reader that
cannot connect gives `snatcherseal_database_up` 0 and nothing else. `snatcherseal_database_read_seconds` is the database's clock at the
last read ("how old" = `time()` minus it). So panels and alarms must **not** add `or vector(0)` to these numbers: "no data" is the honest answer.
Production has no `cards` group until zinc is upgraded there: its `card_*`, `payment_recovery` rows are then missing, not 0.

Sums that end in `_total` (`tickets_bought_total`, `money_in_sgd_total`, `money_out_sgd_total`) are read from the tables each minute and **can fall**
(zinc moves a PayNow refund from "paid" back to "by hand" when the bank returns it): use `delta_prometheus()`, not `increase()` and not plain `delta()` (that one counts from 0 after a gap or at a new installation).

Rights and the order of a sync:
- The grants run as ONE transaction (`psql --single-transaction`). If a zinc release renames or drops a column that a grants file names, the
  Job fails, **nothing is taken back** (the numbers stay), and the sync of the monitoring app is red until the grants file is right.
  The same release breaks the query that names that column: only that query's numbers go missing (`database_scrape_error` = 1).
- The ConfigMap of the grants has wave -2, the Job (hook) wave -1: a test checks that whatever a hook mounts comes earlier.
- If a zinc migration drops a table and makes it again, its rights are gone, and nothing gives them back until the monitoring app syncs
  again (sync it by hand after such a release; the numbers of that table are missing meanwhile, never 0).
- A reader query must not hold a lock longer than zinc's migrations wait (5 s): its own limit is 3 s (`statementTimeoutMs`).

Proof: `bun test gitops/monitoring-database.test.ts gitops/monitoring-database-alloy.test.ts` (docker + helm; a throw-away PostgreSQL 17 with
zinc's real tables in `gitops/monitoring-database/zinc-schema.sql`, made-up rows only; then the real Alloy and VictoriaMetrics images).
After a zinc release that changes one of these tables: make the schema file again (its header says how) and run both tests.

## Good to know

- **A change in `files/alloy` is ready only when the whole configuration was started once**, unpatched, in the real Alloy:
  `gitops/monitoring-alloy.test.ts` does that. `alloy validate` and the tests of single parts do not see a value that a part
  refuses at its start. On 24 December 2026 staging was without monitoring for that reason: the interval of 5 s was added
  after the run in the test cluster, and it was shorter than the waiting time of 10 s that Alloy takes by itself.
- **CPU and memory of every container** come from the servers themselves, every 15 seconds, because a pollee lives only 125:
  `container_cpu_usage_seconds_total` and `container_memory_working_set_bytes` with `namespace`, `service`, `pod`, `container`.
  A pod that lives less than 15 seconds can be missed. Ask by `service` (the pod's name without its endings), not with
  `label_replace`: staging makes about 4,000 new series a day, and over a week that is too much for the store. For the CPU that
  many short pods used, take `increase()` over the time, not a sum of `rate()`: that one counts a pod that ended again and again.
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
- Emergency login (when the sign-in is down). It works only from inside the cluster, the front door never lets it through:
  `kubectl -n monitoring port-forward svc/grafana-service 3000`, then open `http://<name>:<password>@localhost:3000`. Name and
  password: keys `GRAFANA_ADMIN_USER` and `GRAFANA_ADMIN_PASSWORD` of the Secret `monitoring-logins`. There is no password form.
- A new secret of the sign-in app reaches `grafana-login` within an hour; Grafana reads it only when it starts.
- Argo CD never deletes a disk, but deleting the namespace `monitoring` still does.
- Alloy may use one CPU at most, so that it never slows down its neighbours. Then it is late, but it loses no line.
