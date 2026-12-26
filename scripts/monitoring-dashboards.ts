// Makes the 8 Grafana dashboards of SnatcherSeal: gitops/charts/monitoring/dashboards/*.json. Change them HERE, then:
//   bun scripts/monitoring-dashboards.ts
// The dropdown `namespace`, the units and the look are the same everywhere because they are written once.
// gitops/monitoring-dashboards.test.ts checks that the JSON files are fresh.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OUT = join(import.meta.dir, '../gitops/charts/monitoring/dashboards');
const NUMBERS = { type: 'prometheus', uid: 'numbers' };
const LOGS = { type: 'victoriametrics-logs-datasource', uid: 'logs' };

/** one of our numbers, always for the namespace of the dropdown */
const n = (name: string, labels = '') => `snatcherseal_${name}{namespace="$namespace"${labels && `, ${labels}`}}`;
/** its last value, up to 14 days old: a quiet KTMB account logs in once in days */
const lately = (name: string) => `last_over_time(${n(name)}[14d])`;
/** polls a second of the 10 soonest dates. KTMB writes 27-12-2026: it is turned round, to sort it. limitk() would take any 10 */
const DAYS = `label_replace(label_replace(sum(rate(${n('polls_total')}[6m])) by (date) > 0, "day", "$3-$2-$1", "date", "([0-9]+)-([0-9]+)-([0-9]+)"), "n", "$3$2$1", "date", "([0-9]+)-([0-9]+)-([0-9]+)")`;
const SOONEST = `sort_by_label(sum(${DAYS} and on (date) bottomk(10, label_value(${DAYS}, "n"))) by (day), "day")`;
/** how much it grew */
const grew = (name: string, time: string, by = '', labels = '') => `sum(increase(${n(name, labels)}[${time}]))${by && ` by (${by})`}`;
/** the same for a total that is read from the database: it can FALL (a refund that comes back). increase() would take that
 * for a restart and add the whole total again; delta() counts a small total from 0 when the time begins without a number */
const change = (name: string, time: string, by = '') => `sum(delta_prometheus(${n(name)}[${time}]))${by && ` by (${by})`}`;
/** middle and slowest tenth of a duration */
const spread = (name: string, time = '1h'): Query[] => [
  [`histogram_quantile(0.5, sum(increase(${n(`${name}_bucket`)}[${time}])) by (le))`, 'middle'],
  [`histogram_quantile(0.9, sum(increase(${n(`${name}_bucket`)}[${time}])) by (le))`, 'slowest tenth'],
];

type Query = [expr: string, name?: string];
interface Panel {
  type: string;
  title: string;
  w: number;
  h: number;
  /** what the number is, in plain words (the "i" of the panel) */
  about: string;
  unit?: string;
  more?: Record<string, unknown>;
  queries?: Query[];
  instant?: boolean;
  datasource?: typeof NUMBERS;
}
interface Options {
  colours?: typeof ACCOUNTS;
  w?: number;
  h?: number;
  /** red from this value on. Only for things that need a person */
  redFrom?: number;
  decimals?: number;
  names?: Record<string, string>;
  mappings?: unknown[];
  max?: number;
  /** the axis goes at least up to here, so that a small number does not look like a big one */
  softMax?: number;
  /** what a bar panel says when the question has no answer, and that means "none" (not "not collected here") */
  none?: string;
}
const renamed = (names: Record<string, string> = {}) =>
  Object.entries(names).map(([id, value]) => ({ matcher: { id: 'byName', options: id }, properties: [{ id: 'displayName', value }] }));
/** our accounts at KTMB: five colours that also a colour-blind person tells apart, on white and on black; no plain red */
const ACCOUNTS = ['#257de0', '#e76624', '#00a888', '#b87a00', '#e24d8b'].map((fixedColor, i) => ({ matcher: { id: 'byName', options: `account ${i + 1}` }, properties: [{ id: 'color', value: { mode: 'fixed', fixedColor } }] }));
const steps = (redFrom?: number) => ({
  mode: 'absolute',
  steps: [{ color: 'text', value: null }, ...(redFrom === undefined ? [] : [{ color: 'red', value: redFrom }])],
});

/** "1 booking", not "1 bookings" */
const one = (unit: string, mappings: unknown[] = []) => {
  const word = unit.match(/^suffix: (\w+)s$/)?.[1];
  return word ? [{ type: 'value', options: { 1: { text: `1 ${word}` } } }, ...mappings] : mappings;
};
/** things that are counted have no half steps on the axis */
const whole = (unit: string) => (/^suffix: [\w]+$/.test(unit) ? 0 : undefined);

const stat = (title: string, unit: string, query: string | Query[], about: string, o: Options = {}): Panel => {
  const several = typeof query !== 'string'; // one value under the other: side by side they are cut on a phone
  return {
  type: 'stat', title, unit, about, w: o.w ?? 8, h: o.h ?? 4, instant: true,
  queries: typeof query === 'string' ? [[query]] : query,
  more: {
    fieldConfig: { defaults: { color: { mode: 'thresholds' }, thresholds: steps(o.redFrom), decimals: o.decimals, mappings: one(unit, o.mappings) }, overrides: renamed(o.names) },
    options: { text: { titleSize: 14, valueSize: several ? 18 : 30 }, orientation: several ? 'horizontal' : 'auto', reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, colorMode: 'value', graphMode: 'none', justifyMode: 'auto', textMode: 'auto', wideLayout: true },
  },
  };
};
const lines = (title: string, unit: string, queries: Query[], about: string, o: Options = {}): Panel => ({
  type: 'timeseries', title, unit, about, w: o.w ?? 12, h: o.h ?? 8, queries,
  more: {
    fieldConfig: {
      // the colour follows the name, so a line keeps its colour when another one comes or goes
      defaults: { color: { mode: 'palette-classic-by-name' }, decimals: o.decimals ?? whole(unit), min: 0, max: o.max, custom: { lineWidth: 2, fillOpacity: 0, showPoints: 'auto', pointSize: 4, spanNulls: 300_000, axisSoftMax: o.softMax ?? 1 } },
      // a rename that stands before a colour rule hides the old name from it: where a name has a colour rule, the rule renames too
      overrides: [...renamed(Object.fromEntries(Object.entries(o.names ?? {}).filter(([id]) => !(o.colours ?? []).some((c) => c.matcher.options === id)))), ...(o.colours ?? [])],
    },
    options: { legend: { displayMode: 'list', placement: 'bottom', showLegend: queries.length > 1 || Boolean(queries[0]![1]) }, tooltip: { mode: 'multi', sort: 'desc' } },
  },
});
/** a bar for each name. It is a table: Grafana's own bar panel measures the names too narrow and cuts them */
const bars = (title: string, unit: string, [[expr, name]]: [Query], about: string, o: Options = {}): Panel => {
  const labels = [...name!.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!);
  return {
    type: 'table', title, unit, about, w: o.w ?? 12, h: o.h ?? 8, queries: [[expr, name]], instant: true,
    more: {
      fieldConfig: {
        defaults: { color: o.redFrom === undefined ? { mode: 'fixed', fixedColor: 'blue' } : { mode: 'thresholds' }, thresholds: steps(o.redFrom), min: 0, max: o.max, decimals: o.decimals, mappings: one(unit, o.mappings), custom: { align: 'left', filterable: false }, ...(o.none && { noValue: o.none }) },
        overrides: [
          { matcher: { id: 'byName', options: 'Value' }, properties: [{ id: 'custom.cellOptions', value: { type: 'gauge', mode: 'basic', valueDisplayMode: 'text' } }] },
          ...labels.map((label) => ({
            matcher: { id: 'byName', options: label },
            properties: [
              { id: 'unit', value: 'string' }, { id: 'color', value: { mode: 'fixed', fixedColor: 'text' } }, { id: 'custom.width', value: labels.length > 1 ? 110 : 210 },
              { id: 'mappings', value: o.names ? [{ type: 'value', options: Object.fromEntries(Object.entries(o.names).map(([id, text], index) => [id, { text, index }])) }] : [] },
            ],
          })),
        ],
      },
      options: { showHeader: false, cellHeight: 'sm', ...(labels.length > 1 && { sortBy: [{ displayName: labels[0], desc: false }] }) },
      transformations: [{ id: 'organize', options: { excludeByName: { Time: true }, indexByName: Object.fromEntries([...labels, 'Value'].map((f, i) => [f, i])), renameByName: {} } }],
    },
  };
};
interface Column { title: string; unit: string; query: string; none: string; decimals?: number; mappings?: unknown[] }
/** one row for each value of the label `by`, one column for each question */
const table = (title: string, by: string, columns: Column[], about: string, h: number, w = 24): Panel => {
  const field = (k: number) => `Value #${String.fromCharCode(65 + k)}`;
  return {
    type: 'table', title, unit: 'string', about, w, h, instant: true, queries: columns.map((c) => [c.query, c.title]),
    more: {
      fieldConfig: {
        defaults: { custom: { align: 'left', filterable: false } },
        overrides: columns.map((c, k) => ({
          matcher: { id: 'byName', options: field(k) },
          properties: [{ id: 'displayName', value: c.title }, { id: 'unit', value: c.unit }, { id: 'noValue', value: c.none }, ...(c.decimals === undefined ? [] : [{ id: 'decimals', value: c.decimals }]), ...(c.mappings ? [{ id: 'mappings', value: c.mappings }] : [])],
        })),
      },
      options: { showHeader: true, cellHeight: 'sm', sortBy: [{ displayName: by, desc: false }] },
      transformations: [
        { id: 'merge', options: {} },
        { id: 'organize', options: { excludeByName: { Time: true }, indexByName: Object.fromEntries([by, ...columns.map((_, k) => field(k))].map((f, i) => [f, i])), renameByName: {} } },
      ],
    },
  };
};
const note = (text: string, h = 3): Panel => ({ type: 'text', title: '', about: '', w: 24, h, more: { options: { mode: 'markdown', content: text }, transparent: true } });
const logs = (title: string, query: string, about: string, h = 10, none?: string): Panel => ({
  type: 'logs', title, about, w: 24, h, datasource: LOGS, queries: [[query]],
  more: { ...(none && { fieldConfig: { defaults: { noValue: none }, overrides: [] } }), options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending', enableLogDetails: true } },
});

/** numbers from the database: a missing one is not 0, this namespace does not have it (an older zinc-api) */
const DATABASE = /snatcherseal_(bookings|needs_person|queue_(bookings|oldest)|tickets|guarantee|together|card_|money_|refunds|paynow|withdrawals|success)/;
const AGO = 'dateTimeFromNow'; // wants milliseconds
const STATUS = {
  pending: 'waiting (Pending)', buying: 'in buying (Buying)', completed: 'bought (Completed)', cancelled: 'cancelled', refunded: 'no ticket (Refunded)',
  terminated: 'given back (Terminated)', recovering: 'checked (Recovering)', duplicate: 'duplicate', manual_intervention: 'booking by hand',
  awaiting_payment: 'PayNow not paid yet', payment_needed: 'bought, card not paid', payment_expired: 'card never paid',
};
const KIND = {
  booking_manual: 'booking by hand', booking_buying_stuck: 'stuck in buying', booking_recovering_overdue: 'check takes too long', ktmb_payment_unclear: 'KTMB payment unclear',
  ticket_file_missing: 'ticket file missing', termination_unconfirmed: 'give-back not confirmed', payment_recovery: 'payment to be recovered', card_charge_unknown: 'card charge unclear',
  card_refund_failed: 'card refund failed', card_refund_unknown_owner: 'card refund, no owner', card_hold_problem: 'card hold problem', paynow_order_manual: 'PayNow, wrong amount',
  paynow_refund_manual: 'PayNow refund by hand', withdrawal_manual: 'withdrawal by hand', group_blocked: 'group needs a decision',
};
/** the 15 kinds that wait for a person: each has its own colour (the automatic one gave two of them the same yellow). The rule of a kind
 *  holds its NAME and its COLOUR together: Grafana applies the rules in order, and a rename before the colour rule hides the old name from it */
const KIND_COLOURS = ['#257de0', '#e76624', '#00a888', '#b87a00', '#e24d8b', '#7e57c2', '#8bc34a', '#00acc1', '#ef5350', '#6d4c41', '#90a4ae', '#ffd54f', '#1a237e', '#ad1457', '#9e9d24'];
export const KIND_COLOUR_OVERRIDES = Object.keys(KIND).map((kind, i) => ({ matcher: { id: 'byName', options: kind }, properties: [{ id: 'displayName', value: KIND[kind as keyof typeof KIND] }, { id: 'color', value: { mode: 'fixed', fixedColor: KIND_COLOURS[i] } }] }));
const jobs = stat('Jobs: last good run', AGO, [[`max(${n('job_last_good_run_seconds')}) by (job) * 1000`, '{{job}}']], 'When each job that runs by the clock last worked.', { w: 24, h: 5 });

export const DASHBOARDS: Record<string, { title: string; about: string; panels: Panel[] }> = {
  polling: {
    title: '1 Polling', about: 'How we ask KTMB for free seats',
    panels: [
      stat('Polls now', 'suffix: polls/s', `sum(rate(${n('polls_total')}[6m]))`, 'Polls that worked, a second, over the last 6 minutes. The poller writes its number every 2 minutes.', { decimals: 1 }),
      stat('Dates watched', 'suffix: dates', `sum(${n('dates_watched')})`, 'Travel dates that are polled. A date that was silent for 5 minutes is gone.'),
      stat('Polls that fail', 'percentunit', `sum(increase(${n('polls_failed_total')}[1h])) / (sum(increase(${n('polls_failed_total')}[1h])) + sum(increase(${n('polls_total')}[1h])))`, 'Share of all polls of the last hour that failed.', { decimals: 1 }),
      stat('"Too many calls"', 'suffix: times', grew('ktmb_refused_total', '24h', '', 'status=~"429|200"'), 'How often KTMB said "too many calls" (429, or 200 with these words) in the last 24 hours. The poller then pauses by itself.', { redFrom: 1 }),
      stat('Other refusals', 'suffix: times', grew('ktmb_refused_total', '24h', '', 'status!~"429|200"'), 'Every other refusal of KTMB (for example 403) in the last 24 hours.'),
      stat('New days opened', 'suffix: days', grew('new_days_found_total', '7d'), 'New travel days that KTMB opened in the last 7 days.'),
      lines('Polls', 'suffix: polls/s', [[`sum(rate(${n('polls_total')}[6m]))`, 'worked'], [`sum(rate(${n('polls_failed_total')}[6m]))`, 'failed']], 'All dates together, a second.', { decimals: 1 }),
      lines('Polls of the 10 soonest dates', 'suffix: polls/s', [[SOONEST, '{{day}}']], 'Each line is one travel date.', { decimals: 1 }),
      lines("KTMB's answer time", 'ms', [[`max(${n('ktmb_answer_middle_ms')})`, 'middle'], [`max(${n('ktmb_answer_slowest_tenth_ms')})`, 'slowest tenth']], 'How long KTMB needs for one poll. "slowest tenth" = nine of ten were faster.'),
      lines('Refusals', 'suffix: times/hour', [[grew('ktmb_refused_total', '1h', 'status'), '{{status}}']], 'Calls KTMB refused, by its number.', { names: { 429: 'too many calls (429)', 200: 'too many calls (200)', 403: 'not allowed (403)' } }),
      jobs,
    ],
  },
  reserving: {
    title: '2 Reserving and buying', about: 'From a free seat to a bought ticket',
    panels: [
      stat('Free seats seen', 'suffix: seats', grew('seats_seen_total', '24h'), 'Free seats that appeared in the last 24 hours, on trains somebody waits for.'),
      stat('Seats we got', 'suffix: seats', grew('seats_held_total', '24h'), 'Seats tin-reserver holds at KTMB, last 24 hours.'),
      stat('Tries that failed', 'suffix: tries', grew('seats_not_held_total', '24h'), 'Tries to take a seat that did not work, last 24 hours. Why: see below.'),
      stat('Seats given back', 'suffix: seats', grew('seats_given_back_total', '24h'), 'Held seats that nobody needed any more and that went back to KTMB, last 24 hours.'),
      stat('Held now', 'suffix: seats', `sum(${n('holds_open')})`, 'Seats that are held at KTMB at this moment.'),
      stat('Purchases that worked', 'suffix: purchases', grew('buy_result_total', '24h', '', 'result="bought"'), 'What tin-buyer bought, from its log, last 24 hours. "Tickets" on the dashboard Bookings comes from the database, also with tickets that a person entered.'),
      lines('Seats', 'suffix: seats/hour', [[grew('seats_seen_total', '1h'), 'seen'], [grew('seats_held_total', '1h'), 'got'], [grew('seats_given_back_total', '1h'), 'given back']], 'Free seats seen, got and given back, in the hour before each point.'),
      bars('Why a try failed', 'suffix: tries', [[grew('seats_not_held_total', '24h', 'why'), '{{why}}']], 'Last 24 hours. "KTMB refused" is every answer of KTMB that is not one of the others.', { names: { taken: 'others were faster', refused: 'KTMB refused', too_many_calls: 'too many calls', ktmb_down: 'KTMB is down', network: 'network' } }),
      lines('From seen to held', 's', [...spread('seen_to_held_seconds').map(([q, w]): Query => [q, `${w}, at most`]), ...spread('rise_to_held_seconds').map(([q, w]): Query => [q, `${w}, at least`])], 'From the moment tin-reserver hears of a free seat until we hold it. The true time lies between "at least" and "at most": somebody can take the first seat, and we get a newer one. Only tries that a free seat started. The way from tin-poller to tin-reserver is not in it.', { decimals: 1 }),
      lines('How long buying takes', 's', spread('buy_seconds'), 'One purchase of tin-buyer, from start to end.', { decimals: 1 }),
      lines('Age of the seat when buying begins', 's', spread('seat_age_at_buy_seconds'), 'How long the seat was already held when tin-buyer took it.', { h: 9, decimals: 1 }),
      bars('How purchases ended', 'suffix: purchases', [[grew('buy_result_total', '24h', 'result'), '{{result}}']], 'Last 24 hours.', { h: 9, names: { bought: 'bought', sent_back: 'sent back to waiting', duplicate_passenger: 'already has this ticket', ticket_missing: 'paid, no ticket file', failed_before_payment: 'failed before paying', payment_unclear: 'payment unclear', not_reported: 'bought, not reported', failed: 'failed' } }),
      lines('Work waiting in our caches', 'suffix: items', [[`max(${n('queue_length')}) by (queue)`, '{{queue}}']], 'Length of each queue. A line that stays high means its worker is behind or switched off.', { w: 24, h: 11, names: { reserver: 'bookings to look for (reserver)', terminator: 'tickets to give back (terminator)', recover: 'purchases to repair (recover)', 'recover-feature': 'purchases to repair, with a report (recover-feature)', 'buyer-pending-release': 'seats to give back (buyer-pending-release)', 'ktmb-check': 'questions to KTMB (ktmb-check)' } }),
      stat('KTMB accounts without a reserver', 'suffix: accounts', `max(${n('reserver_accounts_without')})`, 'Must be 0. Only the reserver in Rust (helium-reserver) says it; a moment above 0 is normal when a pod comes or goes.', { w: 8, h: 8, redFrom: 1 }),
      lines('KTMB accounts per reserver', 'suffix: accounts', [[`sum(${n('reserver_accounts')}) by (reserver)`, '{{reserver}}']], 'How many accounts each pod of the reserver in Rust calls with. Each account has one pod.', { w: 16 }),
    ],
  },
  bookings: {
    title: '3 Bookings', about: 'What customers wait for',
    panels: [
      stat('Waiting', 'suffix: bookings', `sum(${n('bookings', 'status="pending"')})`, 'Bookings that wait for a free seat (Pending).'),
      stat('Oldest one waits', 's', `max(${n('queue_oldest_seconds')})`, 'Time since the oldest waiting booking was made.', { decimals: 1 }),
      stat('Tickets, 24 hours', 'suffix: tickets', `sum(${n('tickets_last_24_hours')})`, 'Tickets bought in the last 24 hours, from the database, also those that were given back later.'),
      stat('Tickets, 7 days', 'suffix: tickets', `sum(${n('tickets_last_7_days')})`, 'Tickets bought in the last 7 days, from the database, also those that were given back later.'),
      stat('Boosted, waiting', 'suffix: bookings', `sum(${n('bookings_boosted', 'state="waiting"')})`, 'Boosted bookings that still wait.'),
      stat('Boosted, ever', 'suffix: bookings', `sum(${n('bookings_boosted', 'state="ever"')})`, 'All bookings that were ever boosted.'),
      bars('Bookings by status', 'suffix: bookings', [[`sum(${n('bookings')}) by (status)`, '{{status}}']], 'All bookings of the database, by their status now. "bought (Completed)" counts every booking that has a ticket, of every travel date: that is more than "Got a ticket" on board 7, which counts only the last 7 full travel days and only bookings that really had their chance.', { h: 13, names: STATUS }),
      bars('Waiting, next 14 days', 'suffix: bookings', [[`label_map(sort_by_label(sum(${n('queue_bookings')}) by (date, direction), "date", "direction"), "direction", "JToW", "Woodlands", "WToJ", "Johor")`, '{{date}} {{direction}}']], 'Travel date, and where the train goes. Bookings for later dates are only in "Waiting" above. A booking with several times counts once.', { h: 13, none: 'none waiting' }),
      lines('Waiting and in buying', 'suffix: bookings', [[`sum(${n('bookings', 'status="pending"')})`, 'waiting'], [`sum(${n('bookings', 'status="buying"')})`, 'in buying']], 'Over time.'),
      lines('Tickets bought', 'suffix: tickets/hour', [[change('tickets_bought_total', '1h'), '']], 'In the hour before each point.'),
      bars('Guaranteed groups', 'suffix: groups', [[`sum(${n('guaranteed_groups')}) by (status)`, '{{status}}']], 'All groups with a guarantee, by status.', { h: 9, names: { open: 'PayNow not paid (open)', active: 'running (active)', held: 'being decided (held)', parked: 'for a person (parked)', completed: 'complete', cut: 'FAILED, paid back (cut)', cancelled: 'cancelled', ended: 'ended' } }),
      bars('Groups without a guarantee', 'suffix: groups', [[`sum(${n('together_groups')}) by (result)`, '{{result}}']], 'Groups that travel together, travel dates of the last 7 full days: who got a ticket.', { h: 9, names: { all: 'everybody got a ticket', some: 'some got a ticket', none: 'nobody got a ticket' } }),
    ],
  },
  'needs-a-person': {
    title: '4 Needs a person', about: 'Everything that waits for us',
    panels: [
      stat('Stuck in buying', 'suffix: bookings', `sum(${n('needs_person', 'kind="booking_buying_stuck"')})`, 'In Buying for more than 10 minutes. Normal is under 3 minutes. The same number as in the list below.', { redFrom: 1 }),
      stat('Oldest in buying', 's', `max(${n('bookings_buying_oldest_seconds')})`, 'How long the oldest booking has been in Buying. 0 = none.', { redFrom: 600 }),
      stat('Waiting for a person', 'suffix: cases', `sum(${n('needs_person')})`, 'All kinds together that are collected here.', { redFrom: 1 }),
      stat('Payments that became unclear', 'suffix: times', grew('buy_result_total', '24h', '', 'result="payment_unclear"'), 'KTMB did not say whether the payment went through, last 24 hours, also those that are solved by now. What is still open is "KTMB payment unclear" in the list below. Do not send such a booking back before you looked at KTMB.', { w: 12, redFrom: 1 }),
      stat('Not collected here', 'suffix: kinds', `15 - count(sum(${n('needs_person')}) by (kind))`, 'Of the 15 kinds below, so many are not known to the zinc-api of this namespace. They are missing in the list: that does not mean 0.', { w: 12 }),
      bars('What waits, by kind', 'suffix: cases', [[`sum(${n('needs_person')}) by (kind)`, '{{kind}}']], 'One line for each kind. A kind that is not listed is not known to this version of zinc-api: that is not the same as 0.', { h: 16, redFrom: 1, names: KIND }),
      { type: 'alertlist', title: 'Alarms that are on, both namespaces', about: 'This list does not follow the dropdown: it shows production and staging. The text of each one says what to do.', w: 12, h: 16, more: { options: { viewMode: 'list', groupMode: 'default', maxItems: 30, sortOrder: 1, folder: { uid: 'snatcherseal', title: 'SnatcherSeal' }, alertInstanceLabelFilter: '{alertname!="sign-of-life"}', stateFilter: { firing: true, pending: true, error: true, noData: true, normal: false, recovering: true } } } },
      bars('Set aside: a route tin does not know', 'suffix: cases', [[`max(${n('other_route_waiting')}) by (queue)`, '{{queue}}']], 'Must be 0. Ticket not cancelled = a customer has a ticket that is not cancelled yet. Paid, waits = a paid booking waits. Held seat = a held seat of an unknown route came; that list ends by itself after 24 hours, so it can stay red for a day. A list that is missing could not be read: that is not 0.', { w: 24, h: 6, redFrom: 1, names: { terminator: 'ticket not cancelled', recover: 'paid, waits', reserver: 'held seat' } }),
      logs('Audit lines that could not be written', '{namespace="$namespace", service="zinc"} _msg:"ALERT audit trail: a line could not be written"*', 'The newest first. The word in brackets says what happened: late = the act went on and the line waits in the table AuditTrailLate until it is moved by hand (docs/ops/audit-trail.md of zinc); lost = the act went on, the line is gone; act_fails = the database connection or transaction was broken, so the act itself did not go through either (the audit did not stop it); change_refused = a staff change could not be saved with its audit line, so it was not saved; the staff member saw the error. Alarm audit-line-lost looks at the last 5 minutes.', 7, 'none'),
      lines('Over time', 'suffix: cases', [[`sum(${n('needs_person')}) by (kind) > 0`, '{{kind}}']], 'Only kinds that were not 0. Each kind has its own colour.', { w: 24, names: KIND, colours: KIND_COLOUR_OVERRIDES as any }),
    ],
  },
  money: {
    title: '5 Money', about: 'Holds, money in and out. For watching, not for bookkeeping',
    panels: [
      note('**Airwallex is still DEMO money in both namespaces.** These panels are for watching, not for bookkeeping. "24 hours" is right only when monitoring runs for 24 hours.', 3),
      stat('Held on cards now', 'prefix:S$ ', `sum(${n('card_held_sgd')})`, 'Money that is reserved on cards and not charged.', { decimals: 2 }),
      stat('Holds not finished', 'suffix: holds', `sum(${n('card_holds', 'state=~"placing|held|unclear|ending"')})`, 'In the bars below: being placed + held + unclear + ending.'),
      stat('Money in, 24 hours', 'prefix:S$ ', change('money_in_sgd_total', '24h'), 'Charged on cards and paid by PayNow.', { decimals: 2 }),
      stat('Money out, 24 hours', 'prefix:S$ ', change('money_out_sgd_total', '24h'), 'Paid back to cards and by PayNow.', { decimals: 2 }),
      stat('Open PayNow codes', 'suffix: codes', `sum(${n('paynow_orders_waiting')})`, 'Codes that customers have not paid yet. One code can pay for several bookings.'),
      stat('PayNow overdue', 'suffix: codes', `sum(${n('paynow_orders_overdue')})`, 'Codes that ran out more than 10 minutes ago and are still open. zinc-api closes them by itself; it should be 0.', { redFrom: 1 }),
      lines('Money in', 'prefix:S$ ', [[change('money_in_sgd_total', '24h', 'via'), '{{via}}']], 'In the 24 hours before each point.', { decimals: 2, names: { card: 'card', paynow: 'PayNow' } }),
      lines('Money out', 'prefix:S$ ', [[change('money_out_sgd_total', '24h', 'via'), '{{via}}']], 'In the 24 hours before each point.', { decimals: 2, names: { card: 'card', paynow: 'PayNow' } }),
      bars('Card holds by state', 'suffix: holds', [[`sum(${n('card_holds')}) by (state)`, '{{state}}']], 'All holds ever made. "released" = let go, nothing charged.', { h: 9, names: { placing: 'being placed', held: 'held', refused: 'refused by the bank', unclear: 'unclear', ending: 'ending', captured: 'charged', released: 'released', lost: 'lost' } }),
      lines('Held on cards', 'prefix:S$ ', [[`sum(${n('card_held_sgd')})`, '']], 'Over time.', { h: 9, decimals: 2 }),
      bars('Refunds on the way', 'suffix: refunds', [[`sum(${n('refunds_waiting')}) by (via)`, '{{via}}']], 'Owed, and paid back by itself. Refunds that wait for a person are on the dashboard Needs a person.', { h: 5, names: { card: 'card', paynow: 'PayNow' } }),
      bars('Withdrawals', 'suffix: withdrawals', [[`sum(${n('withdrawals')}) by (status)`, '{{status}}']], 'Withdrawals that are not finished.', { h: 5, names: { pending: 'waiting', processing: 'on the way', manual: 'by hand' } }),
      stat('Lost on guaranteed groups', 'prefix:S$ ', `sum(${n('guarantee_loss_sgd')})`, 'Loss on guaranteed groups that ended, since the beginning. Not the profit or loss of the company.', { w: 12, decimals: 2 }),
      stat('Set aside for guaranteed groups', 'prefix:S$ ', `sum(${n('guarantee_reserve_sgd')})`, 'Set aside for guaranteed groups that still run.', { w: 12, decimals: 2 }),
    ],
  },
  'ktmb-wallets': {
    title: '6 KTMB wallets', about: 'The accounts we buy with',
    panels: [
      note("**This is the money at the last login, not now.** KTMB's number stands still until the next login, also after a purchase, even when \"read\" is new. The sure sign of an empty wallet is \"KTMB refused to pay\".", 2),
      table('The accounts', 'account', [
        { title: 'money at the last login', unit: 'prefix:RM ', decimals: 2, none: 'no number yet', query: `max(${lately('ktmb_wallet_ringgit')}) by (account)` },
        { title: 'read', unit: AGO, none: 'never', query: `max(${lately('ktmb_wallet_read_seconds')}) by (account) * 1000` },
        // only a limit that counts: as the alarm ktmb-wallet-under-limit asks it
        { title: 'limit', unit: 'prefix:RM ', none: 'no alarm: it only logs in', mappings: [{ type: 'value', options: { 0: { text: 'no alarm: off, or no limit set' } } }], query: `max(${lately('ktmb_wallet_limit_ringgit')}) by (account) and on (account) ((max(${lately('ktmb_wallet_limit_own')}) by (account) > 0) or on (account) (max(${lately('ktmb_wallet_bought_seconds')}) by (account) > time() - 7 * 86400))` },
        { title: 'last payment refused', unit: AGO, none: 'not in 14 days', query: `max(${lately('ktmb_wallet_refused_seconds')}) by (account) * 1000` },
      ], 'One row for each account we have at KTMB, 1 = the main one. Read = when tin last saw this number: at a login or after a purchase. Limit = below it the alarm comes. Refused = KTMB did not let us pay, because the wallet was empty.', 8),
      lines('Wallets', 'prefix:RM ', [[`max(${n('ktmb_wallet_ringgit')}) by (account)`, 'account {{account}}']], 'One line for each account.', { w: 24, decimals: 2, colours: ACCOUNTS }),
      table('Logins, last 7 days', 'account', ([['worked', 'ok'], ['refused', 'refused'], ['no answer', 'failed'], ['SESSION LOST', 'lost']] as const).map(([title, result]) => ({ title, unit: 'suffix: times', decimals: 0, none: 'none', query: `${grew('ktmb_login', '7d', 'account', `result="${result}"`)} > 0` })), '"SESSION LOST" = KTMB has a session open that we do not know any more: the next login will be refused.', 8, 16),
      stat('KTMB refused to pay', 'suffix: times', grew('ktmb_wallet_low', '7d'), 'How often the wallet was empty in the last 7 days. The sure sign, unlike the number above.', { w: 8, h: 8, redFrom: 1 }),
      logs('What tin wrote about logins and wallets', '{namespace="$namespace", service="tin"} _msg:~"KTMB (login|refused the login|SESSION LOST|wallet)"', 'The newest lines first.'),
    ],
  },
  success: {
    title: '7 Success', about: 'How many bookings get a ticket',
    panels: [
      note('**Success rate = tickets bought / bookings that really had their chance**, travel days of the last 7 full days (Singapore time). Left out: a customer who cancelled before a ticket, PayNow never paid or paid late, duplicates, and guaranteed groups whose card said no or whose unpaid seat never got a ticket. Admin counts differently, so the two are not the same.', 6),
      stat('Success rate', 'percentunit', `sum(${n('success_bought')}) / (sum(${n('success_counted')}) > 0)`, 'Travel dates of the last 7 full days.', { w: 8, h: 6, decimals: 0 }),
      stat('Got a ticket', 'suffix: bookings', `sum(${n('success_bought')})`, 'Counts the bookings that got a ticket, travel dates of the last 7 full days, only those that really had their chance. That is less than "bought (Completed)" on board 3, which counts every booking with a ticket, of every date.', { w: 8, h: 6 }),
      stat('Had their chance', 'suffix: bookings', `sum(${n('success_counted')})`, 'With few bookings the percentage says little.', { w: 8, h: 6 }),
      lines('Success rate over time', 'percentunit', [[`sum(${n('success_bought')}) / (sum(${n('success_counted')}) > 0)`, '']], 'Each point looks at the 7 full days before it.', { w: 24, h: 9, decimals: 0, max: 1 }),
    ],
  },
  'website-and-pods': {
    title: '8 Website and pods', about: 'Does everything run?',
    panels: [
      stat('Does it answer?', 'suffix: ', [[`max(${n('site_up')}) by (site)`, '{{site}}']], 'We ask the public address once a minute.', { w: 12, h: 5, mappings: [{ type: 'value', options: { 0: { text: 'NO ANSWER', color: 'red' }, 1: { text: 'answers', color: 'text' } } }] }),
      stat('Certificate runs out in', 's', [['min(probe_ssl_earliest_cert_expiry{namespace="$namespace"}) by (site) - time()', '{{site}}']], 'It is renewed by itself. Under 14 days something is wrong.', { w: 12, h: 5, decimals: 0 }),
      stat('Pods not ready', 'suffix: pods', `sum((1 - max(${n('pod_ready')}) by (pod)) unless on (pod) (max(kube_pod_status_phase{namespace="$namespace", phase=~"Succeeded|Failed"}) by (pod) == 1))`, 'Jobs that are finished are left out.', { w: 6, redFrom: 1 }),
      stat('Pod restarts', 'suffix: restarts', grew('pod_restarts_total', '24h'), 'Last 24 hours, all pods.', { w: 6 }),
      stat('Failed payment messages', 'suffix: messages', grew('payment_message_failed_total', '24h'), 'Messages from Airwallex that failed on our side, last 24 hours. zinc-api also asks Airwallex itself, so a lost one is slow, not lost.', { w: 6 }),
      stat('Log lines not stored', 'suffix: lines', 'sum(increase(loki_process_dropped_lines_by_label_total{label_value=~"$namespace/.*"}[24h]))', 'A part that writes more than 100 lines a second loses the rest. Last 24 hours.', { w: 6 }),
      lines('Answer time', 's', [['max(probe_duration_seconds{namespace="$namespace"}) by (site)', '{{site}}']], 'How long the public address needs.', { decimals: 2 }),
      lines('Pod restarts, by pod', 'suffix: restarts/hour', [[`${grew('pod_restarts_total', '1h', 'pod')} > 0`, '{{pod}}']], 'In the hour before each point, only pods that restarted.'),
      lines('CPU, by service', 'suffix: CPUs', [
        [`topk_avg(8, sum(increase(container_cpu_usage_seconds_total{namespace="$namespace"}[5m])) by (service) / 300, "service=all others")`, '{{service}}'],
        [`max(rollup_rate(container_cpu_usage_seconds_total{namespace="$namespace", service="helium-pollee"}[5m], "max"))`, 'largest single pollee'],
      ], '1 = one whole CPU. Each service: all its pods together, average of 5 minutes, the 8 biggest. Largest single pollee: the one that used most, in its busiest 15 seconds, so it can be above the line of all pollees.', { decimals: 2, softMax: 0.2 }),
      lines('Memory, by service', 'bytes', [
        [`topk_avg(8, sum(container_memory_working_set_bytes{namespace="$namespace"}) by (service), "service=all others")`, '{{service}}'],
        [`max(max_over_time(container_memory_working_set_bytes{namespace="$namespace", service="helium-pollee"}[5m]))`, 'largest single pollee'],
      ], 'What the pods hold and cannot give back at once. Each service: all its pods together, the 8 biggest. Largest single pollee: the biggest one of the last 5 minutes.', { decimals: 0 }),
      bars('Disks', 'percentunit', [[`1 - min(${n('disk_free_bytes')}) by (disk) / max(${n('disk_size_bytes')}) by (disk)`, '{{disk}}']], 'How full. An alarm comes at 85%.', { max: 1, redFrom: 0.85, decimals: 0, h: 9 }),
      bars('Disks of the monitoring itself', 'percentunit', [['1 - min(snatcherseal_disk_free_bytes{namespace="monitoring"}) by (disk) / max(snatcherseal_disk_size_bytes{namespace="monitoring"}) by (disk)', '{{disk}}']], 'The same for both namespaces.', { max: 1, redFrom: 0.85, decimals: 0, h: 9 }),
      lines("Alloy's CPU", 'percentunit', [['sum(rate(process_cpu_seconds_total{namespace="monitoring", job="alloy"}[5m]))', '']], 'Alloy reads all logs. It may use one CPU: at 100% it is late, and so are alarms from log lines. The same for both namespaces.', { h: 7, decimals: 0 }),
      lines('Log lines not stored, by part', 'suffix: lines/hour', [['sum(increase(loki_process_dropped_lines_by_label_total{label_value=~"$namespace/.*"}[1h])) by (label_value)', '{{label_value}}']], 'A part that writes more than 100 lines a second loses the rest. Its counters still see every line.', { h: 7, decimals: 0 }),
      jobs,
      logs('Errors in the logs', '{namespace="$namespace"} (level:in(error, fatal, "50", "60") or _msg:~"^(fail|crit):")', 'The newest lines first. Private data is taken out before a line is stored.', 12),
    ],
  },
};

const variable = {
  name: 'namespace', label: 'namespace', type: 'custom', description: 'nitrite = production, nitrite-staging = staging',
  query: 'nitrite,nitrite-staging', includeAll: false, multi: false, hide: 0, skipUrlSync: false,
  options: ['nitrite', 'nitrite-staging'].map((v) => ({ text: v, value: v, selected: v === 'nitrite-staging' })),
  current: { text: 'nitrite-staging', value: 'nitrite-staging' }, // production is still switched off
};

export function render(uid: string) {
  const d = DASHBOARDS[uid]!;
  let [x, y, row] = [0, 0, 0];
  const panels = d.panels.map((p, i) => {
    if (x + p.w > 24) [x, y, row] = [0, y + row, 0];
    const gridPos = { x, y, w: p.w, h: p.h };
    [x, row] = [x + p.w, Math.max(row, p.h)];
    const ds = p.datasource ?? NUMBERS;
    const { fieldConfig, ...more } = (p.more ?? {}) as { fieldConfig?: any };
    return {
      id: i + 1, type: p.type, title: p.title, ...(p.about && { description: p.about }), gridPos,
      ...(p.queries && {
        datasource: ds,
        targets: p.queries.map(([expr, name], k) => ({
          refId: String.fromCharCode(65 + k), datasource: ds, expr,
          ...(ds === LOGS ? { queryType: 'instant', maxLines: 200 } : { legendFormat: name || p.title, instant: Boolean(p.instant), range: !p.instant, ...(p.type === 'table' && { format: 'table' }) }),
        })),
      }),
      ...(p.unit && { fieldConfig: { defaults: { unit: p.unit, noValue: DATABASE.test(JSON.stringify(p.queries)) ? 'not collected here' : 'no number yet', ...fieldConfig.defaults }, overrides: fieldConfig.overrides } }),
      ...(!p.unit && fieldConfig && { fieldConfig }), // a panel without a unit (a log list) may still say what it shows when nothing came
      ...more,
    };
  });
  return {
    uid, title: d.title, description: d.about, tags: ['snatcherseal'], schemaVersion: 41, editable: false, graphTooltip: 1, refresh: '1m',
    timezone: 'America/Los_Angeles', // the people who read this live there; Grafana's own default is the same (templates/grafana.yaml)
    time: { from: 'now-24h', to: 'now' }, templating: { list: [variable] }, annotations: { list: [] },
    links: [{ type: 'dashboards', title: 'Other dashboards', tags: ['snatcherseal'], asDropdown: true, includeVars: true, keepTime: true, icon: 'external link', targetBlank: false }],
    panels,
  };
}
export const files = () => Object.fromEntries(Object.keys(DASHBOARDS).map((uid) => [`${uid}.json`, `${JSON.stringify(render(uid), null, 1)}\n`]));

if (import.meta.main) {
  mkdirSync(OUT, { recursive: true });
  for (const f of readdirSync(OUT)) if (f.endsWith('.json')) rmSync(join(OUT, f));
  for (const [f, text] of Object.entries(files())) writeFileSync(join(OUT, f), text);
}
