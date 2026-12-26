// MADE-UP numbers and log lines for every name the dashboards may use: the contract between what is collected
// (files/alloy/*.alloy, files/queries) and what is shown. For monitoring-dashboards.test.ts and for looking at the
// dashboards on your own computer. Nothing here is a real number.
type Labels = Record<string, string>;
export interface Sample { name: string; labels: Labels; at: (hoursAgo: number) => number }

const STATUS = ['pending', 'buying', 'completed', 'cancelled', 'refunded', 'terminated', 'recovering', 'duplicate', 'manual_intervention', 'awaiting_payment', 'payment_needed', 'payment_expired'];
const KIND = ['booking_manual', 'booking_buying_stuck', 'booking_recovering_overdue', 'ktmb_payment_unclear', 'ticket_file_missing', 'termination_unconfirmed', 'payment_recovery', 'card_charge_unknown', 'card_refund_failed', 'card_refund_unknown_owner', 'card_hold_problem', 'paynow_order_manual', 'paynow_refund_manual', 'withdrawal_manual', 'group_blocked'];
const day = (n: number) => new Date(Date.now() + 8 * 3600_000 + n * 86_400_000).toISOString().slice(0, 10);
/** as KTMB writes a date: 27-12-2026 */
const ktmbDay = (n: number) => day(n).split('-').reverse().join('-');

export function samples(namespace: string): Sample[] {
  const out: Sample[] = [];
  const now = Date.now() / 1000;
  const wave = (h: number, size: number) => size * (1 + 0.4 * Math.sin(h / 3));
  const flat = (name: string, value: number | ((h: number) => number), labels: Labels = {}) => out.push({ name, labels: { namespace, ...labels }, at: typeof value === 'number' ? () => value : value });
  const s = (name: string, value: number | ((h: number) => number), labels: Labels = {}) => flat(`snatcherseal_${name}`, value, labels);
  /** a counter that grows by `perHour` */
  const c = (name: string, perHour: number, labels: Labels = {}) => s(name, (h) => Math.floor((200 - h) * perHour + Math.sin(h) * 0.3 * perHour + 1), labels);
  const histogram = (name: string, perHour: number, buckets: number[], middle: number) => {
    buckets.forEach((le) => c(`${name}_bucket`, perHour * (1 - Math.exp(-le / middle)), { le: String(le) }));
    c(`${name}_bucket`, perHour, { le: '+Inf' });
  };
  // files/alloy/counters.alloy
  for (let i = 0; i < 14; i++) { c('polls_total', 90_000 / (i + 1), { date: ktmbDay(i) }); s('dates_watched', 1, { date: ktmbDay(i) }); }
  c('polls_failed_total', 900);
  for (const [status, n] of [['429', 0.2], ['403', 1.4]] as const) c('ktmb_refused_total', n, { status });
  c('new_days_found_total', 0.1);
  for (const [reserver, have] of [['helium-reserver-a.1', 3], ['helium-reserver-b.2', 2]] as const) { s('reserver_accounts', have, { reserver }); s('reserver_accounts_without', 0, { reserver }); }
  c('seats_seen_total', 14); c('seats_held_total', 6); c('seats_given_back_total', 1.5);
  for (const [why, n] of [['taken', 5], ['refused', 2], ['too_many_calls', 0.3], ['ktmb_down', 0.4], ['network', 0.6]] as const) c('seats_not_held_total', n, { why });
  histogram('seen_to_held_seconds', 6, [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 30], 1.1);
  histogram('rise_to_held_seconds', 6, [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 5, 10, 30], 0.8);
  histogram('buy_seconds', 5, [1, 2, 3, 5, 7, 10, 15, 20, 30, 60, 120], 9);
  histogram('seat_age_at_buy_seconds', 5, [0.5, 1, 2, 5, 10, 20, 30, 60, 120, 300], 3);
  for (const [result, n] of [['bought', 4.5], ['sent_back', 0.4], ['duplicate_passenger', 0.1], ['ticket_missing', 0.05], ['failed_before_payment', 0.2], ['payment_unclear', 0.05], ['not_reported', 0.05], ['failed', 0.1]] as const) c('buy_result_total', n, { result });
  for (const queue of ['terminator', 'recover', 'reserver']) s('other_route_waiting', queue === 'recover' ? 1 : 0, { queue });
  c('ktmb_wallet_low', 0.05, { account: '3' });
  s('ktmb_wallet_refused_seconds', now - 26 * 3600, { account: '3' });
  s('ktmb_wallet_bought_seconds', (h) => now - h * 3600 - 900, { account: '1' });
  // 1 has its own limit, 2 and 4 only log in, 3 has no alarm, 5 has none of all this but buys
  for (const [account, ringgit, limit, own] of [['1', 412.5, 500, 1], ['2', 96.2, 50, 0], ['3', 3.1, 0, 1], ['4', 61, 50, 0], ['5', 244, 50, 0]] as const) {
    s('ktmb_wallet_limit_ringgit', limit, { account }); s('ktmb_wallet_limit_own', own, { account });
    s('ktmb_wallet_ringgit', (h) => ringgit + h * 9, { account });
    s('ktmb_wallet_read_seconds', (h) => now - h * 3600 - 900, { account });
    c('ktmb_login', 0.2, { account, result: 'ok' }); if (account === '1') { c('ktmb_login', 0.03, { account, result: 'refused' }); c('ktmb_login', 0.01, { account, result: 'failed' }); c('ktmb_login', 0.01, { account, result: 'lost' }); }
  }
  s('ktmb_wallet_bought_seconds', now - 3 * 86400, { account: '5' });
  c('payment_message_failed_total', 0.1);
  for (const [part, ms] of [['middle', 320], ['slowest_tenth', 900]] as const) s(`ktmb_answer_${part}_ms`, (h) => wave(h, ms));
  // files/alloy/collect.tpl.alloy
  for (const queue of ['recover', 'recover-feature', 'buyer-pending-release', 'terminator', 'reserver', 'ktmb-check']) s('queue_length', (h) => Math.max(0, Math.round(wave(h, queue.length) - 6)), { queue });
  s('holds_open', 2, { state: 'won', train: `JToW:${day(1)}:05:00:00` }); s('holds_open', 1, { state: 'taken', train: `JToW:${day(2)}:05:00:00` });
  for (const site of ['website', 'api', 'sign-in']) {
    s('site_up', site === 'sign-in' && namespace === 'nitrite-staging' ? 0 : 1, { site });
    flat('probe_duration_seconds', (h) => wave(h, 0.05 * site.length), { site });
    flat('probe_ssl_earliest_cert_expiry', now + 48 * 86_400, { site });
  }
  for (const pod of ['zinc-api-7d9f', 'nitrite-argon-55c1', 'tin-poller-9a2b', 'tin-buyer-1c4e']) { s('pod_ready', pod.startsWith('tin-buyer') ? 0 : 1, { pod }); c('pod_restarts_total', pod.startsWith('tin') ? 0.2 : 0.01, { pod }); }
  s('pod_ready', 0, { pod: 'helium-scheduler-1' }); flat('kube_pod_status_phase', 1, { pod: 'helium-scheduler-1', phase: 'Succeeded' });
  for (const job of ['helium-scheduler', 'helium-refunder', 'quote-retrain-nightly']) s('job_last_good_run_seconds', (h) => now - h * 3600 - job.length * 30, { job, cronjob: job });
  // two pollees at the same time
  for (const [service, pod, container, cpus, mb] of [['zinc-api', 'zinc-api-66c8947fbb-7h5t5', 'zinc', 0.05, 310], ['zinc-api', 'zinc-api-66c8947fbb-zzx64', 'zinc', 0.04, 290], ['nitrite-argon', 'nitrite-argon-58cdcc85b-8gfs8', 'argon', 0.02, 210], ['zinc-maindb', 'zinc-maindb-1', 'postgres', 0.03, 260], ['helium-pollee', 'helium-pollee-made1-a', 'helium-pollee', 0.11, 38], ['helium-pollee', 'helium-pollee-made2-b', 'helium-pollee', 0.3, 52]] as const) {
    flat('container_cpu_usage_seconds_total', (h) => (200 - h) * 3600 * cpus, { service, pod, container });
    flat('container_memory_working_set_bytes', (h) => wave(h, mb * 1e6), { service, pod, container });
  }
  for (const [disk, free] of [['zinc-maindb-1', 71], ['lithium-maindb-1', 12]] as const) { s('disk_free_bytes', free * 1e8, { disk }); s('disk_size_bytes', 1e10, { disk }); }
  for (const [disk, free] of [['victoria-metrics', 88], ['victoria-logs', 40], ['alloy', 97], ['grafana', 60]] as const) { flat('snatcherseal_disk_free_bytes', free * 1e8, { namespace: 'monitoring', disk }); flat('snatcherseal_disk_size_bytes', 1e10, { namespace: 'monitoring', disk }); }
  flat('loki_process_dropped_lines_by_label_total', (h) => Math.floor((200 - h) * 3), { namespace: 'monitoring', label_name: 'part', label_value: `${namespace}/tin` });
  flat('process_cpu_seconds_total', (h) => (200 - h) * 3600 * 0.12, { namespace: 'monitoring', job: 'alloy' });
  // the database (files/queries)
  // the same case has the same number wherever it is shown
  const waits = (kind: string) => (h: number) => (namespace === 'nitrite-staging' && h < 7 && ['booking_manual', 'booking_buying_stuck', 'paynow_refund_manual', 'group_blocked'].includes(kind) ? 1 : 0);
  STATUS.forEach((status, i) => s('bookings', (h) => (status === 'manual_intervention' ? waits('booking_manual')(h) : Math.round([wave(h, 38), 2, 1210, 85, 140, 12, 1, 6, 0, 3, 2, 1][i]!)), { status }));
  c('tickets_bought_total', 4.4);
  s('tickets_last_24_hours', 105); s('tickets_last_7_days', 740);
  s('bookings_boosted', 7, { state: 'waiting' }); s('bookings_boosted', 96, { state: 'ever' });
  for (let i = 0; i < 9; i++) for (const direction of ['JToW', 'WToJ']) if ((i + direction.length) % 3) s('queue_bookings', Math.round((9 - i) / 2), { date: day(i), direction });
  s('queue_oldest_seconds', (h) => 90_000 - h * 3600);
  s('bookings_buying_oldest_seconds', namespace === 'nitrite-staging' ? 1_900 : 45);
  s('database_up', 1); s('database_scrape_error', 0); s('database_read_seconds', (h) => now - h * 3600 - 20);
  // production's zinc-api does not know these kinds yet: missing, not 0
  for (const kind of KIND.filter((k) => namespace !== 'nitrite' || !/^card_|^payment_recovery/.test(k))) s('needs_person', waits(kind), { kind });
  ['open', 'active', 'held', 'parked', 'completed', 'cut', 'cancelled', 'ended'].forEach((status, i) => s('guaranteed_groups', status === 'parked' ? waits('group_blocked') : [1, 4, 0, 0, 31, 3, 2, 5][i]!, { status }));
  s('guarantee_stopped', 0);
  for (const [result, v] of [['all', 11], ['some', 4], ['none', 3]] as const) s('together_groups', v, { result });
  ['placing', 'held', 'refused', 'unclear', 'ending', 'captured', 'released', 'lost'].forEach((state, i) => s('card_holds', [0, 9, 4, 0, 1, 60, 33, 1][i]!, { state }));
  s('card_held_sgd', (h) => wave(h, 412.6));
  for (const [via, v] of [['card', 31.4], ['paynow', 52.7]] as const) { s('money_in_sgd_total', (h) => (200 - h) * v, { via }); s('money_out_sgd_total', (h) => (200 - h) * v * 0.12, { via }); s('refunds_waiting', via === 'card' ? 2 : 1, { via }); }
  s('paynow_orders_waiting', 3); s('paynow_orders_overdue', 0);
  for (const [status, v] of [['pending', 2], ['processing', 1], ['manual', 0]] as const) s('withdrawals', v, { status });
  s('guarantee_loss_sgd', 11.11); s('guarantee_reserve_sgd', 22.22);
  s('success_bought', (h) => Math.round(wave(h, 61))); s('success_counted', 96);
  return out;
}

/** Prometheus' text format, one point every `everyMin` minutes */
export function numbers(hours: number, everyMin: number): string {
  const rows: string[] = [];
  const list = ['nitrite', 'nitrite-staging'].flatMap(samples);
  for (let m = hours * 60; m >= 0; m -= everyMin) {
    const t = Date.now() - m * 60_000;
    for (const x of list) rows.push(`${x.name}{${Object.entries(x.labels).map(([k, v]) => `${k}="${v}"`).join(',')}} ${x.at(m / 60)} ${t}`);
  }
  return `${rows.join('\n')}\n`;
}

export function lines(): string {
  const line = (minutesAgo: number, namespace: string, service: string, level: string, _msg: string, more: Labels = {}) => JSON.stringify({ _time: new Date(Date.now() - minutesAgo * 60_000).toISOString(), namespace, service, module: 'made-up', level, _msg, ...more });
  return `${['nitrite', 'nitrite-staging'].flatMap((ns) => [
    line(200, ns, 'tin', 'info', 'KTMB login', { account: '1', result: 'ok' }),
    line(90, ns, 'tin', 'error', 'KTMB refused the login', { account: '2', result: 'refused' }),
    line(40, ns, 'tin', 'info', 'KTMB wallet read after the purchase', { account: '1', walletBalance: '412.5' }),
    line(12, ns, 'helium', '50', 'KTMB refused a call', { status: '403' }),
    line(5, ns, 'zinc', '', 'fail: App.Made.Up[0]'),
    line(30, ns, 'zinc', 'error', 'fail: App.Modules.Audit.AuditTrailWriter[0]\n      ALERT audit trail: a line could not be written (late): kind MadeUp, row 1, booking 2'),
  ]).join('\n')}\n`;
}
