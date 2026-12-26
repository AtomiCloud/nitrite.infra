// The alarms (gitops/charts/monitoring/alarms/alarms.yaml), as the chart renders them, in VictoriaMetrics' own rule
// engine (vmalert-tool) with made-up numbers. The base is a healthy system in both namespaces; each case breaks one
// thing and says which alarms fire: these and NO others.
//   RENDER_DIR=.render bun test gitops/monitoring-alarms.test.ts        (needs helm and docker; never skipped in CI)
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const chart = join(root, 'gitops/charts/monitoring');
const TOOL = 'victoriametrics/vmalert-tool:v1.156.0'; // the version of the store, values.yaml
const helm = (...set: string[]) => {
  const p = Bun.spawnSync(['helm', 'template', 'monitoring', chart, '--namespace', 'monitoring', ...set.flatMap((s) => ['--set', s])]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return docsOf(p.stdout.toString());
};
const run = Boolean(process.env.RENDER_DIR) && Bun.which('helm') !== null && Bun.spawnSync(['docker', 'version']).exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-alarms: CI must run this test (needs helm and docker)');

const written = Bun.YAML.parse(readFileSync(join(chart, 'alarms/alarms.yaml'), 'utf8')) as any[];
const docs = run ? helm('grafana.enabled=true', 'alarms.send=true', 'collect.nitrite.enabled=true') : [];
const get = (kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const rules: any[] = get('GrafanaAlertRuleGroup', 'alarms')?.spec.rules ?? [];
const fromNumbers = rules.filter((r) => r.data[0].datasourceUid === 'numbers');

// ------------------------------------------------------------------ the numbers
type Series = Record<string, string>; // series -> values, one a minute
const NS = ['nitrite', 'nitrite-staging'];
const BEGIN = Date.UTC(2000, 0, 1) / 1000; // the clock of the tool begins here
const BOOKING = ['booking_manual', 'booking_recovering_overdue', 'ktmb_payment_unclear', 'ticket_file_missing', 'termination_unconfirmed'];
const MONEY = ['payment_recovery', 'card_charge_unknown', 'card_refund_failed', 'card_refund_unknown_owner', 'card_hold_problem', 'paynow_order_manual', 'paynow_refund_manual', 'withdrawal_manual'];
const s = (name: string, ns: string, labels: Record<string, string> = {}) =>
  `${name}{${Object.entries({ namespace: ns, ...labels }).map(([k, v]) => `${k}="${v}"`).join(',')}}`;
const S = (name: string, ns: string, labels: Record<string, string> = {}) => s(`snatcherseal_${name}`, ns, labels);

/** all is well for `min` minutes; the clock of the tool begins on 2000-01-01 08:00 in Singapore */
const healthy = (min: number): Series => {
  const flat = (v: number) => `${v}+0x${min}`;
  const out: Series = {};
  for (const ns of NS) {
    out[S('bookings', ns, { status: 'pending' })] = flat(5);
    for (const kind of [...BOOKING, ...MONEY, 'group_blocked', 'booking_buying_stuck']) out[S('needs_person', ns, { kind })] = flat(0);
    out[S('guarantee_stopped', ns)] = flat(0);
    out[S('database_scrape_error', ns)] = flat(0);
    out[S('database_up', ns)] = flat(1);
    out[S('queue_bookings', ns, { date: '2000-01-01', direction: 'JToW' })] = flat(2);
    out[S('queue_bookings', ns, { date: '2000-01-09', direction: 'WToJ' })] = flat(3);
    out[S('tickets_bought_total', ns)] = `100+0.01x${min}`;
    out[S('polls_total', ns, { date: '2000-01-01' })] = `5000+700x${min}`;
    out[S('ktmb_login', ns, { account: 'one', result: 'ok' })] = flat(1);
    out[S('ktmb_wallet_ringgit', ns, { account: 'one' })] = flat(300);
    out[S('ktmb_wallet_limit_ringgit', ns, { account: 'one' })] = flat(50);
    out[S('ktmb_wallet_limit_own', ns, { account: 'one' })] = flat(0);
    out[S('ktmb_wallet_bought_seconds', ns, { account: 'one' })] = flat(BEGIN);
    for (const site of ['website', 'api', 'sign-in']) out[S('site_up', ns, { site })] = flat(1);
    for (const deployment of ['tin-poller', 'tin-buyer']) out[s('kube_deployment_spec_replicas', ns, { deployment })] = flat(1);
    out[S('pod_ready', ns, { pod: 'zinc-api-1' })] = flat(1);
    out[S('pod_restarts_total', ns, { pod: 'zinc-api-1' })] = flat(2);
    // a job every 10 minutes that needs 1 minute
    const every10 = (first: number) => Array.from({ length: Math.ceil((min + 1) / 10) }, (_, i) => Array(10).fill(first + i * 600).join(' ')).join(' ');
    out[s('kube_cronjob_status_last_schedule_time', ns, { cronjob: 'helium-scheduler' })] = every10(100_000);
    out[s('kube_cronjob_next_schedule_time', ns, { cronjob: 'helium-scheduler' })] = every10(100_600);
    out[S('job_last_good_run_seconds', ns, { cronjob: 'helium-scheduler', job: 'helium-scheduler' })] = every10(100_060);
    out[s('kube_cronjob_created', ns, { cronjob: 'helium-scheduler' })] = flat(1);
    out[s('kube_cronjob_spec_suspend', ns, { cronjob: 'helium-scheduler' })] = flat(0);
    // finished pods are not ready, and that is right
    out[S('pod_ready', ns, { pod: 'helium-scheduler-1' })] = flat(0);
    out[s('kube_pod_status_phase', ns, { pod: 'helium-scheduler-1', phase: 'Succeeded' })] = flat(1);
    out[S('disk_free_bytes', ns, { disk: 'zinc-maindb-1' })] = flat(60);
    out[S('disk_size_bytes', ns, { disk: 'zinc-maindb-1' })] = flat(100);
  }
  return out;
};

interface Case {
  name: string;
  /** minutes */
  at: number;
  numbers: Series | ((min: number) => Series);
  /** what the question itself answers: the webhook carries it out of our system */
  value?: { alarm: string; is: number };
  /** series whose name matches are taken out of the healthy system */
  without?: RegExp;
  fires: { alarm: string; labels: Record<string, string> }[];
}
const P = { namespace: 'nitrite', level: 'page' };
const PM = { namespace: 'nitrite', level: 'message' };
const T = { namespace: 'nitrite-staging', level: 'message' };
const M = { namespace: 'monitoring', level: 'message' };
const CPU = 'process_cpu_seconds_total{namespace="monitoring",job="alloy"}';
const KUBE = 'up{namespace="monitoring",job="kubernetes",instance="kube-state-metrics"}';
const SENT = 'loki_write_sent_entries_total{namespace="monitoring"}';
const DROPPED = 'loki_process_dropped_lines_by_label_total{namespace="monitoring",label_value="nitrite-staging/tin"}';

/** one account's wallet in production: every number that Alloy writes with one line of tin */
const wallet = (account: string, w: { money: string; limit: number; own?: 1; bought?: true }): Series => ({
  [S('ktmb_wallet_ringgit', 'nitrite', { account })]: w.money,
  [S('ktmb_wallet_limit_ringgit', 'nitrite', { account })]: `${w.limit}+0x100`,
  [S('ktmb_wallet_limit_own', 'nitrite', { account })]: `${w.own ?? 0}+0x100`,
  ...(w.bought && { [S('ktmb_wallet_bought_seconds', 'nitrite', { account })]: `${BEGIN}+0x100` }),
});

const CASES: Case[] = [
  { name: 'all is well', at: 60, numbers: {}, fires: [] },
  { name: 'no number at all: 9 says so, in both namespaces', at: 60, numbers: {}, without: /./, fires: [P, T].map((l) => ({ alarm: 'booking-numbers-missing', labels: { ...l, why: 'no numbers at all' } })) },
  // 1
  { name: '1 fires: one booking stuck', at: 34, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x30 1x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '1' } }] },
  { name: '1 waits 2 minutes', at: 32, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x30 1x30' }, fires: [] },
  { name: '1 fires again when it grows: a new `case`, at once', at: 52, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x30 1x19 2x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '2' } }] },
  { name: '1: one is solved, then a new one: again a new `case`, though the number is 2 as before', at: 64, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x20 2x19 1x19 2x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '3' } }] },
  { name: '1: one is solved and one stays: the same `case`, no new message', at: 54, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x20 2x19 1x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '2' } }] },
  { name: '1 on staging is a message, not a page', at: 34, numbers: { [S('needs_person', 'nitrite-staging', { kind: 'booking_buying_stuck' })]: '0x30 1x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...T, case: '1' } }] },
  { name: '1 stays on when its number is missing for 10 minutes', at: 69, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x30 1x28 _x20' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '1' } }] },
  { name: '2 and 3 too', at: 69, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_manual' })]: '0x30 1x28 _x20', [S('needs_person', 'nitrite', { kind: 'withdrawal_manual' })]: '0x30 1x28 _x20' }, fires: [{ alarm: 'booking-needs-person', labels: { ...P, kind: 'booking_manual', case: '1' } }, { alarm: 'money-needs-person', labels: { ...P, kind: 'withdrawal_manual', case: '1' } }] },
  { name: '1 is over when nothing is stuck', at: 50, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x20 1x19 0x30' }, fires: [] },
  // 2, 3
  ...BOOKING.map((kind) => ({ name: `2 fires: ${kind}`, at: 42, numbers: { [S('needs_person', 'nitrite', { kind })]: '0x30 1x30' }, fires: [{ alarm: 'booking-needs-person', labels: { ...P, kind, case: '1' } }] })),
  ...MONEY.map((kind) => ({ name: `3 fires: ${kind}`, at: 47, numbers: { [S('needs_person', 'nitrite', { kind })]: '0x30 1x30' }, fires: [{ alarm: 'money-needs-person', labels: { ...P, kind, case: '1' } }] })),
  { name: '2 waits 10 minutes', at: 39, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_manual' })]: '0x30 1x30' }, fires: [] },
  { name: '2: "stuck in buying" is alarm 1 only', at: 60, numbers: { [S('needs_person', 'nitrite', { kind: 'booking_buying_stuck' })]: '0x30 1x30' }, fires: [{ alarm: 'stuck-in-buying', labels: { ...P, case: '1' } }] },
  { name: '3: a kind this zinc does not have is no alarm', at: 60, numbers: {}, without: /card_/, fires: [] },
  // 2b, 4, 5: from log lines, further down
  { name: '5b fires: under the limit for every account, for one that buys', at: 35, numbers: wallet('two', { money: '_x30 12x30', limit: 50, bought: true }), fires: [{ alarm: 'ktmb-wallet-under-limit', labels: { ...P, account: 'two' } }], value: { alarm: 'ktmb-wallet-under-limit', is: 1 } },
  { name: '5b: that account only logs in and never bought: on the board, no call', at: 35, numbers: wallet('two', { money: '12x60', limit: 50 }), fires: [] },
  { name: '5b fires: it never bought, but it has a limit of its own', at: 35, numbers: wallet('two', { money: '12x60', limit: 50, own: 1 }), fires: [{ alarm: 'ktmb-wallet-under-limit', labels: { ...P, account: 'two' } }] },
  { name: '5b: switched off for that account, also when it is empty and buys', at: 35, numbers: wallet('two', { money: '0x60', limit: 0, own: 1, bought: true }), fires: [] },
  { name: '5b fires: one account has a higher limit, the other one is fine', at: 35, numbers: wallet('two', { money: '900x60', limit: 1000, own: 1, bought: true }), fires: [{ alarm: 'ktmb-wallet-under-limit', labels: { ...P, account: 'two' } }] },
  { name: '5b: it bought 8 days ago the last time, then it counts as one that only logs in', at: 35, numbers: { ...wallet('two', { money: '12x60', limit: 50 }), [S('ktmb_wallet_bought_seconds', 'nitrite', { account: 'two' })]: `${BEGIN - 8 * 86_400}+0x60` }, fires: [] },
  { name: '5b: the limit was taken away', at: 60, numbers: { ...wallet('two', { money: '12x90', limit: 50, bought: true }), [S('ktmb_wallet_limit_ringgit', 'nitrite', { account: 'two' })]: '50x30 0x60' }, fires: [] },
  { name: '5b: a new limit holds at once when the line comes, the old one is forgotten', at: 60, numbers: { ...wallet('two', { money: '40x90', limit: 50, bought: true }), [S('ktmb_wallet_limit_ringgit', 'nitrite', { account: 'two' })]: '50x30 30x60' }, fires: [] },
  { name: '5b fires: the wallet is at 0', at: 35, numbers: { [S('ktmb_wallet_ringgit', 'nitrite', { account: 'one' })]: '300x30 0x30' }, fires: [{ alarm: 'ktmb-wallet-under-limit', labels: { ...P, account: 'one' } }], value: { alarm: 'ktmb-wallet-under-limit', is: 1 } },
  { name: '5b stays on after a restart of Alloy, when the number is gone until the next purchase', at: 200, numbers: { [S('ktmb_wallet_ringgit', 'nitrite', { account: 'one' })]: '300x30 12x5 _x170' }, fires: [{ alarm: 'ktmb-wallet-under-limit', labels: { ...P, account: 'one' } }] },
  { name: '5b: tin has not bought yet, so there is no number: no alarm', at: 60, numbers: {}, without: /ktmb_wallet/, fires: [] },
  // 6
  { name: '6 fires: the poller goes on writing its line, but no poll works', at: 43, numbers: { [S('polls_total', 'nitrite', { date: '2000-01-01' })]: '5000+700x30 26000x30' }, fires: [{ alarm: 'no-polls', labels: P }] },
  { name: '6 fires: no line of the poller at all', at: 60, numbers: {}, without: /polls_total.*"nitrite"/, fires: [{ alarm: 'no-polls', labels: P }] },
  { name: '6: 4 minutes without a poll are no alarm', at: 34, numbers: { [S('polls_total', 'nitrite', { date: '2000-01-01' })]: '5000+700x30 26000x30' }, fires: [] },
  { name: '6: nobody waits, so nothing must be polled', at: 60, numbers: {}, without: /(polls_total|queue_bookings).*"nitrite"/, fires: [] },
  { name: '6: the poller is switched off on purpose', at: 60, numbers: { [s('kube_deployment_spec_replicas', 'nitrite', { deployment: 'tin-poller' })]: '0x60' }, without: /polls_total.*"nitrite"/, fires: [] },
  { name: '6: quiet during KTMB\'s pause; 11 has told us', at: 60, numbers: { [S('polls_total', 'nitrite', { date: '2000-01-01' })]: '5000+700x30 26000x30', [S('ktmb_refused_total', 'nitrite', { status: '429' })]: '_x30 1x40' }, fires: [] },
  { name: '6: the same when KTMB says it with status 200: quiet during KTMB\'s pause; 11 has told us', at: 60, numbers: { [S('polls_total', 'nitrite', { date: '2000-01-01' })]: '5000+700x30 26000x30', [S('ktmb_refused_total', 'nitrite', { status: '200' })]: '_x30 1x40' }, fires: [] },
  // Alloy is away for 10 minutes: then the queue's numbers are there at once, the poller's counter begins again later
  ...[61, 62, 63, 64, 66].map((at) => ({ name: `6: Alloy comes back after 10 minutes, minute ${at - 60}`, at, numbers: { ...Object.fromEntries(NS.flatMap((ns) => [[S('queue_bookings', ns, { date: '2000-01-01', direction: 'JToW' }), '2x50 _x9 2x20'], [S('queue_bookings', ns, { date: '2000-01-09', direction: 'WToJ' }), '3x50 _x9 3x20'], [S('polls_total', ns, { date: '2000-01-01' }), '5000+700x50 _x11 1400 1400 2800 2800 4200 4200 5600x9']])) }, fires: [] })),
  // 7
  { name: '7 fires: the API does not answer', at: 34, numbers: { [S('site_up', 'nitrite', { site: 'api' })]: '1x30 0x30' }, fires: [{ alarm: 'site-down', labels: { ...P, site: 'api' } }] },
  { name: '7 waits 3 minutes (a release)', at: 33, numbers: { [S('site_up', 'nitrite', { site: 'api' })]: '1x30 0 0 1x30' }, fires: [] },
  // 9
  { name: '9 fires: the database is not read any more', at: 60, numbers: {}, without: /(snatcherseal_bookings|needs_person|guarantee|queue|tickets|database).*"nitrite"/, fires: [{ alarm: 'booking-numbers-missing', labels: { ...P, why: 'no numbers at all' } }] },
  { name: '9 fires: the database does not answer', at: 45, numbers: { [S('database_up', 'nitrite')]: '1x30 0x30' }, fires: [{ alarm: 'booking-numbers-missing', labels: { ...P, why: 'the database does not answer' } }] },
  { name: '9 fires: one query fails (a renamed column)', at: 45, numbers: { [S('database_scrape_error', 'nitrite')]: '0x30 1x30' }, fires: [{ alarm: 'booking-numbers-missing', labels: { ...P, why: 'at least one query fails' } }] },
  // 10
  { name: '10 fires: selling is stopped', at: 45, numbers: { [S('guarantee_stopped', 'nitrite')]: '0x30 1x30' }, fires: [{ alarm: 'guarantee-blocked', labels: { ...PM, why: 'selling guarantees is stopped' } }] },
  { name: '10 fires: a group waits for a decision', at: 45, numbers: { [S('needs_person', 'nitrite', { kind: 'group_blocked' })]: '0x30 1x30' }, fires: [{ alarm: 'guarantee-blocked', labels: { ...PM, why: 'a group waits for your decision' } }] },
  // 11
  { name: '11 fires: too many calls', at: 33, numbers: { [S('ktmb_refused_total', 'nitrite', { status: '429' })]: '_x30 1x40' }, fires: [{ alarm: 'ktmb-refuses', labels: PM }] },
  { name: '11 fires: too many calls, said with status 200', at: 33, numbers: { [S('ktmb_refused_total', 'nitrite', { status: '200' })]: '_x30 1x40' }, fires: [{ alarm: 'ktmb-refuses', labels: PM }] },
  { name: '11: another refusal (403) is on the dashboard only', at: 33, numbers: { [S('ktmb_refused_total', 'nitrite', { status: '403' })]: '_x30 1x40' }, fires: [] },
  // 12
  { name: '12 fires: they wait for today, no ticket in 24 hours', at: 1500, numbers: (m) => ({ [S('tickets_bought_total', 'nitrite')]: `100x${m}`, [S('queue_bookings', 'nitrite', { date: '2000-01-02', direction: 'JToW' })]: `4x${m}` }), fires: [{ alarm: 'nothing-bought', labels: PM }] },
  { name: '12 fires also when the total of the database falls by one', at: 1500, numbers: (m) => ({ [S('tickets_bought_total', 'nitrite')]: `100x700 99x${m - 700}`, [S('queue_bookings', 'nitrite', { date: '2000-01-02', direction: 'JToW' })]: `4x${m}` }), fires: [{ alarm: 'nothing-bought', labels: PM }] },
  { name: '12 fires also when the total is small and its first number is new', at: 1600, numbers: (m) => ({ [S('tickets_bought_total', 'nitrite')]: `_x200 6x${m - 200}`, [S('queue_bookings', 'nitrite', { date: '2000-01-02', direction: 'JToW' })]: `4x${m}` }), fires: [{ alarm: 'nothing-bought', labels: PM }] },
  { name: '12: they wait for a later day only', at: 1500, numbers: (m) => ({ [S('tickets_bought_total', 'nitrite')]: `100x${m}` }), fires: [] },
  { name: '12: tin-buyer runs only since 10 hours', at: 1500, numbers: (m) => ({ [S('tickets_bought_total', 'nitrite')]: `100x${m}`, [S('queue_bookings', 'nitrite', { date: '2000-01-02', direction: 'JToW' })]: `4x${m}`, [s('kube_deployment_spec_replicas', 'nitrite', { deployment: 'tin-buyer' })]: `0x900 1x${m - 900}` }), fires: [] },
  // 13
  { name: '13 fires: restarts', at: 45, numbers: { [S('pod_restarts_total', 'nitrite', { pod: 'zinc-api-1' })]: '2x28 3 3 4 4 5x30' }, fires: [{ alarm: 'part-broken', labels: { ...PM, pod: 'zinc-api-1', why: 'restarted 3 times in 15 minutes' } }] },
  { name: '13 fires: a pod is not ready', at: 45, numbers: { [S('pod_ready', 'nitrite', { pod: 'zinc-api-1' })]: '1x30 0x30' }, fires: [{ alarm: 'part-broken', labels: { ...PM, pod: 'zinc-api-1', why: 'is not ready' } }] },
  { name: '13 fires: a job failed 3 times', at: 75, numbers: { [S('job_last_good_run_seconds', 'nitrite', { cronjob: 'helium-scheduler', job: 'helium-scheduler' })]: '100060x90' }, fires: [{ alarm: 'part-broken', labels: { ...PM, cronjob: 'helium-scheduler', why: 'did not work 3 times in a row' } }] },
  { name: '13: two missed runs are no alarm', at: 29, numbers: { [S('job_last_good_run_seconds', 'nitrite', { cronjob: 'helium-scheduler', job: 'helium-scheduler' })]: '100060x90' }, fires: [] },
  { name: '13: a job that is switched off', at: 75, numbers: { [S('job_last_good_run_seconds', 'nitrite', { cronjob: 'helium-scheduler', job: 'helium-scheduler' })]: '100060x90', [s('kube_cronjob_spec_suspend', 'nitrite', { cronjob: 'helium-scheduler' })]: '1x90' }, fires: [] },
  { name: '13 fires: a disk is 86% full', at: 45, numbers: { [S('disk_free_bytes', 'nitrite', { disk: 'zinc-maindb-1' })]: '60x30 14x30' }, fires: [{ alarm: 'part-broken', labels: { ...PM, disk: 'zinc-maindb-1', why: 'is more than 85% full' } }] },
  // 14
  { name: '14 fires: Alloy uses its whole CPU', at: 60, numbers: { [CPU]: '0+6x30 180+58x40' }, fires: [{ alarm: 'monitoring-behind', labels: { ...M, why: 'Alloy uses all of its CPU: logs and their alarms come late' } }] },
  { name: '14: a tenth of a CPU is normal', at: 60, numbers: { [CPU]: '0+6x70', [DROPPED]: '50x70', [KUBE]: '1x70', [SENT]: '0+100x70' }, fires: [] },
  { name: '14 fires: the poller is dead, and without kube-state-metrics 6 cannot see it', at: 60, numbers: { [KUBE]: '1x30 0x40' }, without: /kube_|pod_|job_last|polls_total/, fires: [{ alarm: 'monitoring-behind', labels: { ...M, why: 'kube-state-metrics does not answer: the alarms no-polls, nothing-bought and part-broken are blind' } }] },
  { name: '14 fires: no log line is stored', at: 60, numbers: { [SENT]: '0+100x25 2500x40' }, fires: [{ alarm: 'monitoring-behind', labels: { ...M, why: 'no log line was stored for 15 minutes: the alarms from log lines are blind' } }] },
  { name: '14 fires: lines are dropped', at: 60, numbers: { [DROPPED]: '50x30 60+200x40' }, fires: [{ alarm: 'monitoring-behind', labels: { ...M, label_value: 'nitrite-staging/tin', why: 'a part writes more than 100 lines a second, the rest is not stored' } }] },
];

/** alarms that ask VictoriaLogs: lines as Alloy stores them (the text of tin's message is the contract) */
interface LogCase { name: string; lines: [minutesAgo: number, ns: string, message: string, account?: string, fields?: Record<string, string>][]; alarm: string; fires: Record<string, string>[]; service?: string }
const LOST = 'KTMB SESSION LOST: it is open, its token is not stored, and KTMB did not end it. The next login will be refused';
const REFUSED = 'KTMB refused the login';
const UNCLEAR = 'Payment outcome uncertain, parking booking for reconciliation (seat NOT released)';
const LOW = 'KTMB wallet is low: holding bookings (no Duplicate refunds) until it can pay again';
const AUDIT = 'ALERT audit trail: a line could not be written';
// the line as zinc writes it: the logger's first line, a line break, six blanks, the message (plain text, no fields)
const AUDIT_REAL = 'fail: App.Modules.Audit.AuditTrailWriter[0]\n      ALERT audit trail: a line could not be written (act_fails): kind MadeUp, row 1, booking 2';
// every word that tin 1.88.0 and helium 1.34.0 write in the field `alert`, and ets_wallet_empty, which comes with a later tin
const ETS_PERSON = ['unclear', 'buyer_died', 'bought_not_reported', 'bought_for_staff', 'ticket_after_close', 'held_seat_is_paid', 'claim_lost', 'price', 'asked_before', 'return_unclear', 'return_refused', 'return_unheard', 'return_unreadable', 'ticket_gone', 'look_unreadable', 'wallet_empty', 'ktmb_refused', 'stopped', 'stop_not_written', 'no_login', 'no_demand'].map((w) => `ets_${w}`);
const ETS_LATER = ['enricher_waits', 'poller_blind', 'seat_not_given_back', 'seat_unreadable', 'hold_unclear', 'list_not_cleared', 'fault_before_claim', 'ledger_too_high', 'above_unreadable', 'train_twice', 'trip_incomplete', 'place_twice', 'map_incomplete', 'map_unreadable', 'map_unknown', 'unknown_station'].map((w) => `ets_${w}`);
const ONE = '0a1b2c3d-1111-4222-8333-444455556666';
const TWO = '9f8e7d6c-1111-4222-8333-444455556666';
type Line = LogCase['lines'][number];
const ets = (ago: number, alert: string, bookingId?: string, ns = 'nitrite-staging'): Line => [ago, ns, 'ALERT: made up', undefined, { alert, ...(bookingId && { bookingId }) }];
const hears = (kind: string, id = '', namespace = 'nitrite-staging') => ({ namespace, kind, case: id });
const LOG_CASES: LogCase[] = [
  ...['tin', 'helium'].map((service): LogCase => ({ name: `2c fires for every word that needs a person, from ${service}`, alarm: 'ets-needs-person', service, lines: [...ETS_PERSON, ...ETS_LATER].map((w) => ets(5, w)), fires: ETS_PERSON.map((w) => hears(w)) })),
  { name: '2c fires for a word nobody has thought of yet', alarm: 'ets-needs-person', lines: [ets(1, 'ets_made_up')], fires: [hears('ets_made_up')] },
  { name: '2c: two bookings are two cases, the same booking again is one, production is on its own', alarm: 'ets-needs-person', lines: [ets(9, 'ets_unclear', ONE), ets(3, 'ets_unclear', ONE), ets(2, 'ets_unclear', TWO), ets(2, 'ets_unclear', ONE, 'nitrite')], fires: [hears('ets_unclear', '0a1b2c3d', 'nitrite'), hears('ets_unclear', '0a1b2c3d'), hears('ets_unclear', '9f8e7d6c')] },
  { name: '2c: too old, a word of the Shuttle, the word only in the text, and a line of zinc', alarm: 'ets-needs-person', lines: [ets(35, 'ets_unclear', ONE), ets(1, 'other_route', ONE), [1, 'nitrite-staging', 'alert ets_unclear']], fires: [] },
  { name: '2c: the same field from another service', alarm: 'ets-needs-person', service: 'zinc', lines: [ets(1, 'ets_unclear', ONE)], fires: [] },
  { name: '2d fires for every word that can wait', alarm: 'ets-look-later', lines: [...ETS_PERSON, ...ETS_LATER].map((w) => ets(5, w)), fires: ETS_LATER.map((w) => hears(w)) },
  { name: '2d: too old, and a new word is not for 2d', alarm: 'ets-look-later', lines: [ets(35, 'ets_train_twice'), ets(1, 'ets_made_up')], fires: [] },
  { name: '15 fires: one audit line that could not be written', alarm: 'audit-line-lost', service: 'zinc', lines: [[3, 'nitrite-staging', AUDIT]], fires: [{ namespace: 'nitrite-staging' }] },
  { name: '15 fires for each namespace on its own, any number of lines', alarm: 'audit-line-lost', service: 'zinc', lines: [[4, 'nitrite-staging', AUDIT], [1, 'nitrite-staging', AUDIT], [2, 'nitrite', AUDIT]], fires: [{ namespace: 'nitrite' }, { namespace: 'nitrite-staging' }] },
  { name: '15 fires: the line in the real two-line form, and another "fail:" line of the same logger is quiet', alarm: 'audit-line-lost', service: 'zinc', lines: [[2, 'nitrite-staging', AUDIT_REAL], [1, 'nitrite-staging', 'fail: App.Modules.Audit.AuditTrailWriter[0]\n      something else went wrong']], fires: [{ namespace: 'nitrite-staging' }] },
  { name: '15: normal lines of zinc are quiet, and so is the same text from another service, or an older line than 5 minutes', alarm: 'audit-line-lost', service: 'zinc', lines: [[1, 'nitrite-staging', 'fail: App.Made.Up[0]'], [2, 'nitrite-staging', 'Booking purchased'], [7, 'nitrite-staging', AUDIT]], fires: [] },
  { name: '15: the same text written by tin is not zinc', alarm: 'audit-line-lost', service: 'tin', lines: [[1, 'nitrite-staging', AUDIT]], fires: [] },
  { name: '2b fires: one unclear payment', alarm: 'payment-unclear', lines: [[25, 'nitrite', UNCLEAR]], fires: [{ namespace: 'nitrite' }] },
  { name: '2b: other lines, and one that is too old', alarm: 'payment-unclear', lines: [[35, 'nitrite', UNCLEAR], [1, 'nitrite', 'Payment outcome uncertain, item waits out the grace without spending an attempt'], [1, 'nitrite', 'Successfully purchased Ticket']], fires: [] },
  { name: '4 fires: a session is lost, once', alarm: 'ktmb-login-lost', lines: [[25, 'nitrite', LOST, 'two']], fires: [{ namespace: 'nitrite', account: 'two' }] },
  { name: '4 fires: the third refused login of one account', alarm: 'ktmb-login-lost', lines: [[14, 'nitrite', REFUSED, 'one'], [8, 'nitrite', REFUSED, 'one'], [2, 'nitrite', REFUSED, 'one']], fires: [{ namespace: 'nitrite', account: 'one' }] },
  { name: '4: two refused logins, one too old, one of another account, one in the other namespace', alarm: 'ktmb-login-lost', lines: [[35, 'nitrite', REFUSED, 'one'], [8, 'nitrite', REFUSED, 'one'], [2, 'nitrite', REFUSED, 'one'], [2, 'nitrite', REFUSED, 'two'], [2, 'nitrite-staging', REFUSED, 'one'], [1, 'nitrite', 'KTMB login', 'one']], fires: [] },
  { name: '5 fires, and stays on until tin tries again after an hour', alarm: 'ktmb-wallet-low', lines: [[62, 'nitrite', LOW, '1']], fires: [{ namespace: 'nitrite', account: '1' }] },
  { name: '5 fires for each account on its own', alarm: 'ktmb-wallet-low', lines: [[62, 'nitrite', LOW, '1'], [2, 'nitrite', LOW, '3']], fires: [{ namespace: 'nitrite', account: '1' }, { namespace: 'nitrite', account: '3' }] },
  { name: '5 fires also for the line of an older tin, that names no account', alarm: 'ktmb-wallet-low', lines: [[2, 'nitrite', LOW]], fires: [{ namespace: 'nitrite', account: '' }] },
  { name: '5: more than 70 minutes ago, and tin can pay again', alarm: 'ktmb-wallet-low', lines: [[75, 'nitrite', LOW], [1, 'nitrite', 'Successfully purchased Ticket']], fires: [] },
];

const dir = run ? mkdtempSync(join(tmpdir(), 'monitoring-alarms-')) : '';
afterAll(() => dir && rmSync(dir, { recursive: true, force: true }));

describe('the file', () => {
  test('the 13 alarms of the plan (8 is the sign of life, 2 and 5 have a second half) and one for Alloy itself; each one says what it means, what to do and what missing numbers mean', () => {
    expect(written.map((a) => a.no)).toEqual([1, 2, '2b', '2c', '2d', 3, 4, 5, '5b', 6, 7, 9, 10, 11, 12, 13, 14, 15] as any);
    for (const a of written) expect([a.name, Boolean(a.expr) !== Boolean(a.logs)]).toEqual([a.name, true]);
    for (const a of written) for (const k of ['name', 'for', a.logs ? 'logs' : 'expr', 'means', 'do', 'no_data']) expect([a.name, k, typeof a[k], String(a[k]).length > 1]).toEqual([a.name, k, 'string', true]);
    expect(written.filter((a) => a.page).map((a) => a.no)).toEqual([1, 2, '2b', '2c', 3, 4, 5, '5b', 6, 7, 9] as any);
  });

  // Grafana fills in {{ }} with Go templates, and so does helm: a small chart of its own reads the texts with made-up labels
  test.skipIf(!Bun.which('helm'))('2c and 2d say for each word what to do, and on staging that it is the play KTMB', () => {
    const at = mkdtempSync(join(tmpdir(), 'monitoring-texts-'));
    try {
      const cases = [...ETS_PERSON, ...ETS_LATER, 'ets_made_up'].flatMap((kind) => ['nitrite', 'nitrite-staging'].map((namespace) => ({ kind, namespace, ...(kind === 'ets_unclear' && { case: '0a1b2c3d' }) })));
      mkdirSync(join(at, 'templates'));
      writeFileSync(join(at, 'Chart.yaml'), 'apiVersion: v2\nname: texts\nversion: 0.0.0\n');
      writeFileSync(join(at, 'values.yaml'), JSON.stringify({ cases, texts: written.filter((a) => ['2c', '2d'].includes(a.no)).map((a) => ({ no: a.no, means: `{{ $labels := .l }}${a.means}`, do: `{{ $labels := .l }}${a.do}` })) }));
      writeFileSync(join(at, 'templates/out.yaml'), 'said:\n{{- range $t := .Values.texts }}{{ range $c := $.Values.cases }}\n- {{ dict "no" $t.no "l" $c "means" (tpl $t.means (dict "l" $c "Template" $.Template)) "do" (tpl $t.do (dict "l" $c "Template" $.Template)) | toJson }}\n{{- end }}{{ end }}\n');
      const p = Bun.spawnSync(['helm', 'template', 'x', at]);
      expect(p.stderr.toString()).toBe('');
      const said = (Bun.YAML.parse(p.stdout.toString()) as any).said as any[];
      expect(said.length).toBe(cases.length * 2);
      for (const s of said) expect([s.l, s.means.startsWith('STAGING, play KTMB')]).toEqual([s.l, s.l.namespace === 'nitrite-staging']);
      expect(said.find((s) => s.no === '2c' && s.l.kind === 'ets_unclear' && s.l.namespace === 'nitrite').means).toBe('ETS: ets_unclear, booking 0a1b2c3d...');
      const of = (no: string, kind: string) => said.find((s) => s.no === no && s.l.kind === kind).do;
      for (const w of ETS_PERSON) expect([w, of('2c', w) === of('2c', 'ets_made_up')]).toEqual([w, false]); // each has words of its own
      expect(of('2c', 'ets_unclear')).toContain('Do NOT send the booking back to waiting');
      expect(of('2c', 'ets_wallet_empty')).toContain('delete the key ets:buyer:stop');
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });

  test('each alarm has a case where it fires and one where it does not', () => {
    for (const a of written) {
      const cases = a.logs ? LOG_CASES.filter((c) => c.alarm === a.name).map((c) => c.fires.length > 0) : CASES.map((c) => c.fires.some((f) => f.alarm === a.name));
      expect([a.name, cases.includes(true), cases.includes(false)]).toEqual([a.name, true, true]);
    }
  });
});

describe.skipIf(!run)('rendered', () => {
  test('no answer = all is well, a store that does not answer changes nothing; one folder', () => {
    expect(rules.map((r) => r.title)).toEqual(written.map((a) => a.name));
    for (const r of rules) expect([r.title, r.noDataState, r.execErrState, r.data[0].datasourceUid]).toEqual([r.title, 'OK', 'KeepLast', written.find((a) => a.name === r.title).logs ? 'logs' : 'numbers']);
    expect(get('GrafanaAlertRuleGroup', 'alarms').spec.folderRef).toBe('snatcherseal');
  });

  test('a webhook that calls and a quiet one, their addresses only in the Secret; again after 4 hours', () => {
    const points = docs.filter((d) => d.kind === 'GrafanaContactPoint');
    expect(points.map((p) => [p.metadata.name, p.spec.receivers.map((r: any) => [r.type, r.settings.url, r.valuesFrom])])).toEqual([
      ['alarms', [['webhook', undefined, [{ targetPath: 'url', valueFrom: { secretKeyRef: { name: 'alarms', key: 'WEBHOOK_URL' } } }]]]],
      ['messages', [['webhook', undefined, [{ targetPath: 'url', valueFrom: { secretKeyRef: { name: 'alarms', key: 'MESSAGE_URL' } } }]]]],
      ['sign-of-life', [['webhook', undefined, [{ targetPath: 'url', valueFrom: { secretKeyRef: { name: 'alarms', key: 'SIGN_OF_LIFE_URL' } } }]]]],
    ]);
    const route = get('GrafanaNotificationPolicy', 'alarms').spec.route;
    expect([route.receiver, route.repeat_interval]).toEqual(['alarms', '4h']);
    const remote = Object.fromEntries(get('ExternalSecret', 'alarms').spec.data.map((d: any) => [d.secretKey, d.remoteRef.key]));
    expect(remote).toEqual({ WEBHOOK_URL: 'ALARM_WEBHOOK_URL', MESSAGE_URL: 'ALARM_MESSAGE_URL', SIGN_OF_LIFE_URL: 'ALARM_SIGN_OF_LIFE_URL' });
  });

  test('only a message goes the quiet way; a page, and an alarm without a level or with an unknown one, calls', () => {
    const { route } = get('GrafanaNotificationPolicy', 'alarms').spec;
    // one single way out of the root, for one exact word, and it stops there: nothing goes to both, nothing else is quiet
    expect(route.routes).toEqual([{ receiver: 'messages', object_matchers: [['level', '=', 'message']] }]);
    const goes = (level?: string) => route.routes.find((r: any) => r.object_matchers.every(([l, , v]: string[]) => (l === 'level' ? (level ?? '') : '') === v))?.receiver ?? route.receiver;
    expect([goes('page'), goes('message'), goes(undefined), goes('Message'), goes('pgae')]).toEqual(['alarms', 'messages', 'alarms', 'alarms', 'alarms']);
    const settings = (n: string) => get('GrafanaContactPoint', n).spec.receivers[0];
    for (const n of ['alarms', 'messages']) expect([n, settings(n).disableResolveMessage, settings(n).settings.title.startsWith('{{ if eq .Status "firing" }}{{ if eq .CommonLabels.level "message" }}MESSAGE{{ else }}PAGE{{ end }}')]).toEqual([n, false, true]);
  });

  test('a second case of a page alarm calls again: the labels that tell two cases apart make a group of their own', () => {
    const { group_by } = get('GrafanaNotificationPolicy', 'alarms').spec.route;
    const cases = [...CASES.flatMap((c) => c.fires), ...LOG_CASES.flatMap((c) => c.fires.map((labels) => ({ alarm: c.alarm, labels })))];
    const pages = cases.filter((c) => written.find((a) => a.name === c.alarm).page);
    const apart = new Set(pages.flatMap((c) => Object.keys(c.labels)).filter((l) => l !== 'why')); // why = the same trouble, said better
    expect([...apart].filter((l) => !group_by.includes(l))).toEqual([]);
    expect([...group_by].sort()).toEqual(['account', 'alertname', 'case', 'kind', 'level', 'namespace', 'site']);
  });

  test('the old number of a case that grew is not called OVER', () => {
    const { title, message } = get('GrafanaContactPoint', 'alarms').spec.receivers[0].settings;
    expect(title).toContain('OVER{{ if .CommonLabels.case }} OR REPLACED{{ end }}');
    expect(message).toContain('{{ range .Alerts.Resolved }}{{ if .Labels.case }}Over, or a newer message goes on from here: {{ else }}Over: {{ end }}{{ .Annotations.summary }}');
  });

  test('8, sign of life: every 2 to 3 minutes, so that one or two can get lost within 10, only while Alloy, the store and Grafana work, and it never says "resolved"', () => {
    const [r] = get('GrafanaAlertRuleGroup', 'sign-of-life').spec.rules;
    expect([r.for, r.noDataState, r.execErrState, r.notificationSettings.receiver, r.notificationSettings.repeat_interval]).toEqual(['0s', 'OK', 'OK', 'sign-of-life', '2m']);
    expect(r.data[0].model.expr).toBe('min(up{job="alloy"}) > 0');
    expect(get('GrafanaContactPoint', 'sign-of-life').spec.receivers[0].disableResolveMessage).toBe(true);
  });

  test('switched off as it stands in git: seen in Grafana, sent to nobody', () => {
    const off = helm('grafana.enabled=true');
    expect(off.filter((d) => ['GrafanaContactPoint', 'GrafanaNotificationPolicy'].includes(d.kind))).toEqual([]);
    expect(off.filter((d) => d.kind === 'GrafanaAlertRuleGroup').map((d) => d.metadata.name)).toEqual(['alarms']);
    expect(off.filter((d) => d.kind === 'ExternalSecret').map((d) => d.metadata.name)).not.toContain('alarms');
  });

  test('every case fires exactly what it says', () => {
    chmodSync(dir, 0o755);
    const group = { name: 'alarms', interval: '1m', rules: fromNumbers.map((r) => ({ alert: r.title, expr: `(${r.data[0].model.expr}\n) > 0`, for: r.for, labels: r.labels })) };
    writeFileSync(join(dir, 'rules.yaml'), JSON.stringify({ groups: [group] }));
    const tests = CASES.map((c) => {
      const min = c.at + 1;
      const base = Object.fromEntries(Object.entries(healthy(min)).filter(([k]) => !c.without?.test(k)));
      const all = { ...base, ...(typeof c.numbers === 'function' ? c.numbers(min) : c.numbers) };
      return {
        name: c.name,
        interval: '1m',
        input_series: Object.entries(all).map(([series, values]) => ({ series, values })),
        ...(c.value && { metricsql_expr_test: [{ expr: `sum(${fromNumbers.find((x) => x.title === c.value!.alarm)!.data[0].model.expr})`, eval_time: `${c.at}m`, exp_samples: [{ labels: '{}', value: c.value.is }] }] }),
        alert_rule_test: fromNumbers.map((r) => ({ eval_time: `${c.at}m`, alertname: r.title, exp_alerts: c.fires.filter((f) => f.alarm === r.title).map((f) => ({ exp_labels: f.labels })) })),
      };
    });
    writeFileSync(join(dir, 'tests.yaml'), JSON.stringify({ rule_files: ['rules.yaml'], evaluation_interval: '1m', tests }));
    const p = Bun.spawnSync(['docker', 'run', '--rm', '-v', `${dir}:/work:ro`, '-w', '/work', TOOL, 'unittest', '--files=/work/tests.yaml', '--disableAlertgroupLabel'], { stdout: 'pipe', stderr: 'pipe' });
    const out = `${p.stdout}${p.stderr}`;
    expect({ exit: p.exitCode, failed: p.exitCode === 0 ? '' : out }).toEqual({ exit: 0, failed: '' });
  }, 300_000);

  test('alarms from log lines, in a real VictoriaLogs', async () => {
    const image = get('StatefulSet', 'victoria-logs').spec.template.spec.containers[0].image;
    for (const c of LOG_CASES) expect([c.alarm, rules.find((r) => r.title === c.alarm)?.data[0].model.queryType]).toEqual([c.alarm, 'stats']);
    const name = `monitoring-alarms-test-${process.pid}`;
    const docker = (...a: string[]) => Bun.spawnSync(['docker', ...a], { stdout: 'pipe', stderr: 'pipe' });
    expect(docker('run', '-d', '--name', name, '-p', '127.0.0.1::9428', image).exitCode).toBe(0);
    try {
      const url = `http://127.0.0.1:${docker('port', name, '9428/tcp').stdout.toString().trim().split('\n')[0]!.split(':').pop()}`;
      for (let i = 0; i < 40 && !(await fetch(`${url}/health`).then((r) => r.ok, () => false)); i++) await Bun.sleep(250);
      for (const [i, c] of LOG_CASES.entries()) {
        // each case is a tenant of its own
        const headers = { AccountID: String(i + 1), 'content-type': 'application/stream+json' };
        const lines = c.lines.map(([ago, namespace, _msg, account, fields]) => JSON.stringify({ _time: new Date(Date.now() - ago * 60_000).toISOString(), namespace, service: c.service ?? 'tin', module: 'x', _msg, ...(account && { account }), ...fields }));
        expect((await fetch(`${url}/insert/jsonline?_stream_fields=namespace,service,module`, { method: 'POST', headers, body: `${lines.join('\n')}\n` })).status).toBe(200);
      }
      await Bun.sleep(2000);
      for (const [i, c] of LOG_CASES.entries()) {
        const count: any = await (await fetch(`${url}/select/logsql/stats_query`, { method: 'POST', headers: { AccountID: String(i + 1) }, body: new URLSearchParams({ query: '* | stats count() n' }) })).json();
        expect([c.name, count.data.result[0]?.value[1]]).toEqual([c.name, String(c.lines.length)]); // the lines are there
        const query = rules.find((r) => r.title === c.alarm).data[0].model.expr;
        const got: any = await (await fetch(`${url}/select/logsql/stats_query`, { method: 'POST', headers: { AccountID: String(i + 1) }, body: new URLSearchParams({ query }) })).json();
        const rows = got.data.result.filter((r: any) => Number(r.value[1]) > 0).map((r: any) => Object.fromEntries(Object.entries(r.metric).filter(([k]) => k !== '__name__')))
          .sort((a: any, b: any) => (a.account ?? '').localeCompare(b.account ?? '') || (a.namespace ?? '').localeCompare(b.namespace ?? '')); // the store answers in any order
        const line = (r: Record<string, string>) => `${r.namespace} ${r.kind} ${r.case ?? ''}`; // of 2c and 2d: a label without a value is no label
        if (c.alarm.startsWith('ets-')) expect([c.name, rows.map(line).sort()]).toEqual([c.name, c.fires.map(line).sort()]);
        else expect([c.name, rows]).toEqual([c.name, c.fires]);
      }
    } finally {
      docker('rm', '-f', '-v', name);
    }
  }, 60_000);

  test('15 names all four words: act_fails is a booking act, change_refused is a staff change the audit trail refused', () => {
    const a = written.find((x) => x.name === 'audit-line-lost');
    expect(a.means).toContain('change_refused = a staff change could not be saved with its audit line, so it was not saved; the staff member saw the error');
    expect(a.means).toContain('act_fails = the database connection or transaction was broken, so the act itself (purchase, cancel, refund, boost) did not go through either; it was not the audit that stopped it');
    expect(a.do).toContain('late, lost, act_fails or change_refused');
    expect(a.do).toContain('For change_refused look at the kind and the SQL state');
  });

  test('5b looks back 14 days at each number: a quiet account logs in once in days, and Alloy forgets at a restart', () => {
    expect(rules.find((r) => r.title === 'ktmb-wallet-under-limit').data[0].model.expr.match(/\[\w+\]/g)).toEqual(['[14d]', '[14d]', '[14d]', '[14d]']);
  });

  test('the test itself can fail: a wrong answer is found', () => {
    const wrong = { rule_files: ['rules.yaml'], evaluation_interval: '1m', tests: [{ interval: '1m', input_series: [], alert_rule_test: [{ eval_time: '30m', alertname: 'booking-numbers-missing', exp_alerts: [] }] }] };
    writeFileSync(join(dir, 'wrong.yaml'), JSON.stringify(wrong));
    const p = Bun.spawnSync(['docker', 'run', '--rm', '-v', `${dir}:/work:ro`, '-w', '/work', TOOL, 'unittest', '--files=/work/wrong.yaml', '--disableAlertgroupLabel'], { stdout: 'pipe', stderr: 'pipe' });
    expect(p.exitCode).not.toBe(0);
    expect(`${p.stdout}${p.stderr}`).toContain('no numbers at all'); // the alarm it did not expect
  }, 60_000);
});

// The wallet limit works while `alarms.send` is false: the alarm is seen in Grafana, and NOTHING is sent anywhere.
describe.skipIf(!run)('send false: the limit is there, nothing leaves', () => {
  const off = run ? helm('grafana.enabled=true', 'alarms.send=false', 'collect.nitrite.enabled=true') : [];
  const kinds = (ds: any[]) => ds.map((d) => `${d.kind}/${d.metadata.name}`);

  test('the limit gets into the Secret for Alloy, with send false and with send true: one value, optional for Alloy', () => {
    for (const ds of [off, docs]) {
      const e = ds.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'ktmb-wallet-limit');
      expect(e.spec.data).toEqual([{ secretKey: 'KTMB_WALLET_LIMIT', remoteRef: { key: 'KTMB_WALLET_LIMIT' } }]);
      expect(e.spec.secretStoreRef).toEqual({ kind: 'SecretStore', name: 'aws-ssm' });
      // the LAST wave: while the value is missing in SSM nothing waits behind this object
      expect(e.metadata.annotations['argocd.argoproj.io/sync-wave']).toBe('7');
      const store = ds.find((d) => d.kind === 'SecretStore' && d.metadata.name === 'aws-ssm');
      // the store is made before every ExternalSecret that reads from it, the alarms' own one (send true) included
      const wave = (d: any) => Number(d.metadata.annotations['argocd.argoproj.io/sync-wave']);
      for (const x of ds.filter((d) => d.kind === 'ExternalSecret' && d.spec.secretStoreRef?.name === 'aws-ssm')) expect([x.metadata.name, wave(store) < wave(x)]).toEqual([x.metadata.name, true]);
      expect(store.spec.provider.aws.prefix).toBe('/nitrite-staging/raichu/monitoring/');
      const envs: any[] = [];
      const walk = (x: any) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object') { if (x.name === 'KTMB_WALLET_LIMIT' && x.valueFrom) envs.push(x); Object.values(x).forEach(walk); } };
      walk(ds);
      expect(envs.map((e) => e.valueFrom.secretKeyRef)).toEqual([{ name: 'ktmb-wallet-limit', key: 'KTMB_WALLET_LIMIT', optional: true }]);
    }
  });

  test('send false: no contact point, no notification policy, no Secret of addresses, no sign of life: no receiver at all', () => {
    for (const k of ['GrafanaContactPoint', 'GrafanaNotificationPolicy']) expect(off.filter((d) => d.kind === k).map((d) => d.metadata.name)).toEqual([]);
    expect(off.filter((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'alarms')).toEqual([]);
    expect(JSON.stringify(off)).not.toContain('WEBHOOK_URL');
    expect(JSON.stringify(off)).not.toContain('ALARM_');
    // and with send true those are there, so the test above really tells the two apart
    expect(docs.filter((d) => d.kind === 'GrafanaContactPoint').length).toBeGreaterThan(0);
    expect(docs.filter((d) => d.kind === 'GrafanaNotificationPolicy').length).toBeGreaterThan(0);
    expect(kinds(docs).filter((k) => !kinds(off).includes(k)).every((k) => /ContactPoint|NotificationPolicy|ExternalSecret\/alarms|AlertRuleGroup\/sign-of-life/.test(k))).toBe(true);
  });

  test("Grafana's own default policy has no way out: no SMTP anywhere in what is rendered, with send false and true", () => {
    for (const ds of [off, docs]) {
      const all = JSON.stringify(ds).toLowerCase();
      expect(all).not.toContain('smtp');
      expect(all).not.toContain('gf_smtp');
      expect(all).not.toContain('grafana-default-email');
    }
  });

  test('alarm 5b is in the rule group with send false, the very same rules as with send true: it fires in Grafana (the cases above run these rules)', () => {
    const rg = (ds: any[]) => ds.find((d) => d.kind === 'GrafanaAlertRuleGroup' && d.metadata.name === 'alarms');
    expect(rg(off).spec).toEqual(rg(docs).spec);
    expect(rg(off).spec.rules.map((r: any) => r.title)).toContain('ktmb-wallet-under-limit');
  });
});
