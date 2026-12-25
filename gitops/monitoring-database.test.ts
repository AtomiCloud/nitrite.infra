// The numbers from zinc's database (PR B of the monitoring), proved on a THROW-AWAY PostgreSQL 17 with zinc's real
// tables (monitoring-database/zinc-schema.sql, made from zinc's migrations) and MADE-UP rows only:
//   1. the names and labels (what the dashboards and alarms ask for), from the chart as Helm renders it
//   2. every query, with rows that prove each number and each edge case, run AS the read-only user
//   3. that user: single columns only, cannot write, cannot read a forbidden column; nothing it does not need
//   4. EXPLAIN ANALYZE on 100,000 made-up bookings: no query above 200 ms
//   5. the real Alloy image reads it all and sends it to a real VictoriaMetrics: the final names, no ids in labels
//   6. the switch: production's reader and role exist only when `collect.nitrite.enabled` is true
//   bun test gitops/monitoring-database.test.ts          (needs docker and helm; skipped without, never in CI)
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';

setDefaultTimeout(120_000);
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = resolve(import.meta.dir, '..');
const chart = join(root, 'gitops/charts/monitoring');
const sh = (cmd: string[], input?: string) => {
  const p = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: input === undefined ? undefined : Buffer.from(input) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const helm = (...set: string[]) => {
  const r = sh(['helm', 'template', 'monitoring', chart, '-n', 'monitoring', ...set.flatMap((s) => ['--set', s])]);
  if (r.code !== 0) throw new Error(`helm template failed: ${r.err}`);
  return docsOf(r.out);
};
const haveTools = sh(['docker', 'version']).code === 0 && sh(['helm', 'version']).code === 0;
if (!haveTools && process.env.CI) throw new Error('monitoring-database: CI must run this test (needs docker and helm)');
if (!haveTools) console.warn('monitoring-database: skipped (needs docker and helm)');

const stg = (docs: any[]) => docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy' && d.metadata.namespace === 'monitoring').data;
const ROLE = 'monitoring_ro';

// ------------------------------------------------------------------ 1. names and labels (the contract with PR C)
const BOOKING_STATUSES = ['pending', 'buying', 'completed', 'cancelled', 'refunded', 'terminated', 'recovering', 'duplicate', 'manual_intervention', 'awaiting_payment', 'payment_needed', 'payment_expired'];
const NEEDS = [
  'booking_manual', 'booking_buying_stuck', 'booking_recovering_overdue', 'ktmb_payment_unclear', 'ticket_file_missing', 'termination_unconfirmed',
  'payment_recovery', 'card_charge_unknown', 'card_refund_failed', 'card_refund_unknown_owner', 'card_hold_problem', 'paynow_order_manual',
  'paynow_refund_manual', 'withdrawal_manual', 'group_blocked',
];
// final name -> its labels, as the dashboards ask for them
const NAMES: Record<string, string[]> = {
  database_read_seconds: [],
  bookings: ['status'], queue_oldest_seconds: [], bookings_buying_stuck: [], bookings_buying_oldest_seconds: [], bookings_boosted: ['state'],
  tickets_bought_total: [], tickets_last_24_hours: [], tickets_last_7_days: [], success_counted: [], success_bought: [], queue_bookings: ['date', 'direction'], together_groups: ['result'],
  needs_person: ['kind'],
  guaranteed_groups: ['status'], guarantee_stopped: [], guarantee_loss_sgd: [], guarantee_reserve_sgd: [],
  paynow_orders_waiting: [], paynow_orders_overdue: [], money_in_sgd_total: ['via'], money_out_sgd_total: ['via'], refunds_waiting: ['via'],
  withdrawals: ['status'],
  card_holds: ['state'], card_held_sgd: [],
};

type Metric = { query: string; labels: string[]; values: string[]; sql: string };
/** The queries file Helm renders for a namespace, as Alloy reads it: query -> labels, value columns, SQL. */
function queriesOf(docs: any[], ns: string): Metric[] {
  const text = stg(docs)[`zinc-${ns}.yaml`] as string;
  const y = Bun.YAML.parse(text) as Record<string, { query: string; metrics: Record<string, { usage: string }>[] }>;
  return Object.entries(y).map(([query, q]) => {
    const cols = q.metrics.flatMap((m) => Object.entries(m));
    return { query, sql: q.query, labels: cols.filter(([, v]) => v.usage === 'LABEL').map(([k]) => k), values: cols.filter(([, v]) => v.usage !== 'LABEL').map(([k]) => k) };
  });
}

const staging = haveTools ? helm() : [];
const stagingQueries = haveTools ? queriesOf(staging, 'nitrite-staging') : [];

describe.skipIf(!haveTools)('names and labels', () => {
  test('exactly these metrics with exactly these labels, nothing else', () => {
    const got: Record<string, Set<string>> = {};
    for (const q of stagingQueries) for (const v of q.values) (got[v] ??= new Set()).add(q.labels.join(','));
    expect(Object.keys(got).sort()).toEqual(Object.keys(NAMES).sort());
    for (const [name, labels] of Object.entries(NAMES)) expect([...got[name]!]).toEqual([labels.join(',')]);
  });
  test('every query key is snatcherseal_sql_<letters> (Alloy cuts it off to make the final name)', () => {
    for (const q of stagingQueries) expect(q.query).toMatch(/^snatcherseal_sql_[a-z]+$/);
    expect(new Set(stagingQueries.map((q) => q.query)).size).toBe(stagingQueries.length);
  });
  test("every day is Singapore's: no query counts a day in UTC", () => {
    for (const q of stagingQueries) {
      expect(q.sql, q.query).not.toMatch(/now\(\)\s*::\s*date|current_date|CURRENT_DATE|date_trunc\(\s*'day'\s*,\s*now\(\)\s*\)/);
      if (/::date|"Date"/.test(q.sql) && /now\(\)/.test(q.sql) && /"Date"/.test(q.sql)) expect(q.sql, q.query).toContain("AT TIME ZONE 'Asia/Singapore'");
    }
  });
  test('the help text of every metric is whole (a comma inside { } cuts an unquoted text)', () => {
    for (const f of ['common', 'bookings', 'groups', 'paynow', 'withdrawals', 'cards']) {
      const text = readFileSync(join(chart, `files/database/${f}.yaml`), 'utf8');
      expect(text, f).not.toMatch(/description: [^"'\n][^\n]*\}\s*$/m);
    }
    const desc = (name: string) => JSON.stringify(Bun.YAML.parse(stg(staging)['zinc-nitrite-staging.yaml'] as string)).match(new RegExp(`"${name}":\\{[^}]*`))![0];
    expect(desc('money_in_sgd_total')).toContain('delta_prometheus()');
    expect(desc('money_in_sgd_total')).toContain('demo money');
    expect(desc('tickets_bought_total')).toContain('same rule as the success rate');
  });
  test('no label can carry an id, a name, an e-mail or a time of one person', () => {
    for (const q of stagingQueries) for (const l of q.labels) expect(l).toMatch(/^(status|state|kind|via|result|direction|date)$/);
  });
  test('production has no card queries until zinc is upgraded there, and no card table is named', () => {
    const prod = queriesOf(helm('collect.nitrite.enabled=true'), 'nitrite');
    expect(prod.some((q) => /Card|HoldForeign|PaymentRecoveries/.test(q.sql))).toBe(false);
    expect(prod.flatMap((q) => q.values)).not.toContain('card_holds');
    expect(prod.flatMap((q) => q.values)).toContain('bookings');
  });
});

// ------------------------------------------------------------------ the switch
describe.skipIf(!haveTools)('production switch', () => {
  const values = Bun.YAML.parse(readFileSync(join(chart, 'values.yaml'), 'utf8')) as any;
  const kust = (p: string) => readFileSync(join(root, p), 'utf8');
  test('off: nothing of the database is rendered for production', () => {
    expect(values.collect.nitrite.enabled).toBe(false);
    const texts = staging.map((d) => JSON.stringify(d));
    expect(texts.some((t) => t.includes('zinc-db-nitrite"') || t.includes('"namespace":"nitrite","annotations"') || t.includes('ZINC_DB_NITRITE"'))).toBe(false);
    expect(Object.keys(stg(staging)).filter((k) => k.startsWith('zinc-'))).toEqual(['zinc-nitrite-staging.yaml']);
  });
  test('on: its own Job, Secret, connection string and queries appear in production', () => {
    const on = helm('collect.nitrite.enabled=true');
    expect(on.some((d) => d.kind === 'Job' && d.metadata.name === 'monitoring-db-grant' && d.metadata.namespace === 'nitrite')).toBe(true);
    expect(on.some((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'zinc-db-nitrite')).toBe(true);
    expect(Object.keys(stg(on))).toContain('zinc-nitrite.yaml');
  });
  test('the managed role of production is in the data app only while the switch is on', () => {
    const wired = /monitoring-role\.patch\.yaml/.test(kust('gitops/nitrite/data/kustomization.yaml'));
    expect(wired).toBe(values.collect.nitrite.enabled);
  });
  test('the managed role of staging is there, with the name and the Secret of the chart', () => {
    const k = kust('gitops/nitrite-staging/data/kustomization.yaml');
    expect(k).toContain(`name: ${ROLE}`);
    expect(k).toContain(`passwordSecret: { name: ${values.database.secret} }`);
    expect(values.database.role).toBe(ROLE);
    const patch = Bun.YAML.parse(kust('gitops/nitrite/data/monitoring-role.patch.yaml')) as any[];
    expect(patch[0].value.roles[0]).toMatchObject({ name: ROLE, login: true, superuser: false, createrole: false, createdb: false, replication: false, bypassrls: false, connectionLimit: values.database.connectionLimit, passwordSecret: { name: values.database.secret } });
  });
  test('the connection string reads read-only, with a time limit, and the password never in git', () => {
    const es = staging.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'zinc-db-nitrite-staging');
    const dsn = es.spec.target.template.data.DSN as string;
    expect(dsn).toContain('default_transaction_read_only=on');
    expect(dsn).toContain(`statement_timeout=${values.database.statementTimeoutMs}`);
    expect(dsn).toContain('sslmode=require');
    expect(dsn).toContain('{{ .password }}');
    expect(JSON.stringify(staging)).not.toMatch(/postgres(ql)?:\/\/[^:]+:[A-Za-z0-9]{20,}@/);
  });
  test('the grant Job: a hook, as the owner, on the spot servers, locked down, the image pinned, and it checks what it did', () => {
    const job = staging.find((d) => d.kind === 'Job' && d.metadata.name === 'monitoring-db-grant');
    expect(job.metadata.namespace).toBe('nitrite-staging');
    expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe('Sync');
    const spec = job.spec.template.spec;
    expect(spec.nodeSelector).toEqual(values.nodeSelector);
    expect(spec.automountServiceAccountToken).toBe(false);
    const c = spec.containers[0];
    expect(c.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect([c.securityContext.readOnlyRootFilesystem, c.securityContext.allowPrivilegeEscalation]).toEqual([true, false]);
    expect(c.env.find((e: any) => e.name === 'PGUSER').valueFrom.secretKeyRef.name).toBe('zinc-maindb-app');
    const script = c.args[0] as string;
    expect(script).toContain('-f /grants/grants.sql');
    for (const col of ['UserId', 'Passenger_FullName']) expect(script).toContain(`'${col}', 'SELECT'`);
    const sql = staging.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'monitoring-db-grants').data['grants.sql'] as string;
    expect(sql.indexOf('REVOKE ALL ON ALL TABLES')).toBeGreaterThan(-1);
    expect(sql.indexOf('REVOKE ALL ON ALL TABLES')).toBeLessThan(sql.indexOf('GRANT SELECT'));
  });
  test('what a hook mounts or reads comes in an EARLIER wave than the hook (first install, and every later sync)', () => {
    const wave = (d: any) => Number(d.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
    for (const on of [staging, helm('collect.nitrite.enabled=true')]) {
      for (const job of on.filter((d) => d.kind === 'Job' && d.metadata.annotations?.['argocd.argoproj.io/hook'])) {
        const spec = job.spec.template.spec;
        const mounts = [
          ...(spec.volumes ?? []).flatMap((v: any) => (v.configMap ? [['ConfigMap', v.configMap.name]] : v.secret ? [['Secret', v.secret.secretName]] : [])),
        ];
        expect(mounts.length).toBeGreaterThan(0);
        for (const [kind, name] of mounts) {
          const d = on.find((x) => x.kind === kind && x.metadata.name === name && x.metadata.namespace === job.metadata.namespace);
          expect(d, `${kind} ${name} is part of the chart`).toBeTruthy();
          expect(wave(d), `${kind} ${name} must come before the hook ${job.metadata.name}`).toBeLessThan(wave(job));
        }
      }
    }
  });
  test('the grants run in ONE transaction', () => {
    const job = staging.find((d) => d.kind === 'Job' && d.metadata.name === 'monitoring-db-grant');
    expect(job.spec.template.spec.containers[0].args[0]).toMatch(/psql [^\n]*--single-transaction[^\n]*-f \/grants\/grants\.sql/);
  });
  test('the password is made once, never again', () => {
    const es = staging.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === values.database.secret);
    expect(es.spec.refreshPolicy).toBe('CreatedOnce');
    expect(es.spec.target.template.metadata.labels['cnpg.io/reload']).toBe('true');
  });
});

// ------------------------------------------------------------------ the database
const id = `monitoring-db-test-${process.pid}`;
const SGD = `(now() AT TIME ZONE 'Asia/Singapore')::date`;
const OPTS = '-c statement_timeout=3000 -c default_transaction_read_only=on -c idle_in_transaction_session_timeout=10000 -c lock_timeout=2000';
let pgPort = '';
const owner = (db: string, sql: string, extra: string[] = []) => sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=zpw', id, 'psql', '-h', '127.0.0.1', '-U', 'zinc', '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1', ...extra], sql);
const admin = (sql: string) => sh(['docker', 'exec', '-i', id, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1'], sql);
/** As the reader, with the session settings of its connection string. */
const reader = (db: string, sql: string) =>
  sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=mpw', '-e', `PGOPTIONS=${OPTS}`, id, 'psql', '-h', '127.0.0.1', '-U', ROLE, '-d', db, '-X', '--csv', '-v', 'ON_ERROR_STOP=1'], sql);
const csv = (text: string): Record<string, string>[] => {
  const lines = text.trim().split('\n').filter(Boolean);
  if (lines.length === 0) return [];
  const head = lines[0]!.split(',');
  return lines.slice(1).map((l) => Object.fromEntries(l.split(',').map((v, i) => [head[i]!, v])));
};
type Row = { labels: Record<string, string>; value: number };
/** Runs every query of the namespace as the reader and returns final name -> rows (the way the exporter shows them). */
function read(db: string, queries = stagingQueries): { metrics: Record<string, Row[]>; failed: Record<string, string> } {
  const metrics: Record<string, Row[]> = {};
  const failed: Record<string, string> = {};
  for (const q of queries) {
    const r = reader(db, q.sql);
    if (r.code !== 0) { failed[q.query] = r.err; continue; }
    for (const row of csv(r.out)) for (const v of q.values) {
      (metrics[v] ??= []).push({ labels: Object.fromEntries(q.labels.map((l) => [l, row[l]!])), value: Number(row[v]) });
    }
  }
  return { metrics, failed };
}
const val = (m: Record<string, Row[]>, name: string, labels: Record<string, string> = {}) => {
  const rows = (m[name] ?? []).filter((r) => Object.entries(labels).every(([k, v]) => r.labels[k] === v));
  if (rows.length !== 1) throw new Error(`${name}${JSON.stringify(labels)}: ${rows.length} rows`);
  return rows[0]!.value;
};
const near = (a: number, b: number, tol = 20) => Math.abs(a - b) <= tol;

let grantsSql = '';
const newDb = (name: string) => {
  const r = admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE); CREATE DATABASE "${name}" TEMPLATE base OWNER zinc;`);
  if (r.code !== 0) throw new Error(r.err);
};
// ------- made-up rows
let n = 0;
const uuid = () => `'00000000-0000-4000-8000-${String(++n).padStart(12, '0')}'`;
const D = (d: number) => `(${SGD} + ${d})`;
const ago = (s: string) => `now() - interval '${s}'`;
/** one made-up booking; fields are SQL expressions */
const booking = (f: Record<string, string | number | null> = {}) => {
  const row: Record<string, string> = { Id: uuid(), Date: D(-3), Time: `'05:00'`, UserId: `'made-up-user'`, Status: '2', CreatedAt: ago('1 hour'), Direction: '0', Priority: 'false' };
  for (const [k, v] of Object.entries(f)) row[k] = v === null ? 'NULL' : String(v);
  return `INSERT INTO "Bookings" (${Object.keys(row).map((c) => `"${c}"`).join(',')}) VALUES (${Object.values(row).join(',')});`;
};
const ins = (table: string, f: Record<string, string | number>) =>
  `INSERT INTO "${table}" (${Object.keys(f).map((c) => `"${c}"`).join(',')}) VALUES (${Object.values(f).join(',')});`;
const TK = { TicketCompletedAt: ago('4 days') };
/** a made-up guaranteed group with a reason for how it ended */
const group = (reason: string, gid: string) => ins('GuaranteedGroups', { Id: gid, QuoteId: uuid(), UserId: `'made-up-user'`, Status: `'cancelled'`, Mode: 0, PaymentMethod: 0, Direction: 0, Date: D(-3), Time: `'05:00'`, People: 2, FeeSgd: 1, ChanceAll: 0.5, ChancePartial: 0.5, PerPerson: `'{0.5,0.5}'`, ExpectedCostSgd: 1, ReserveSgd: 0, ModelVersion: `'m'`, RulesVersion: `'r'`, QuotedAt: ago('3 days'), CutStartAt: ago('3 days'), CutFloorAt: ago('3 days'), CreatedAt: ago('3 days'), Estimated: 'false', FeeKeptSgd: 0, FeeLostSgd: 0, HandBackCostSgd: 0, RefundCostSgd: 0, PnlSgd: 0, DecisionReason: `'${reason}'` });
const paynowOrder = (status: number, extra: Record<string, string | number> = {}) => {
  const oid = uuid();
  return { oid, sql: ins('PayNowOrders', { Id: oid, UserId: `'made-up-user'`, Amount: 10, Currency: `'SGD'`, Status: status, ExpiresAt: ago('1 day'), PayeeLegalName: `'Made Up'`, PayeePhone: `'0000'`, CreatedAt: ago('2 days'), UpdatedAt: ago('2 days'), ...extra }) };
};

beforeAll(async () => {
  if (!haveTools) return;
  const r = sh(['docker', 'run', '-d', '--name', id, '-e', 'POSTGRES_PASSWORD=pw', '--tmpfs', '/var/lib/postgresql/data:size=2g', '-p', '127.0.0.1::5432', 'postgres:17-alpine', '-c', 'max_connections=100', '-c', 'fsync=off']);
  if (r.code !== 0) throw new Error(r.err);
  for (let i = 0; i < 60; i++) { if (sh(['docker', 'exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).code === 0) break; await Bun.sleep(1000); }
  pgPort = sh(['docker', 'port', id, '5432/tcp']).out.trim().split('\n')[0]!.split(':').pop()!;
  const a = admin(`CREATE ROLE zinc LOGIN PASSWORD 'zpw'; CREATE ROLE ${ROLE} LOGIN PASSWORD 'mpw' CONNECTION LIMIT 10 NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; CREATE DATABASE base OWNER zinc;`);
  if (a.code !== 0) throw new Error(a.err);
  const schema = owner('base', readFileSync(join(root, 'gitops/monitoring-database/zinc-schema.sql'), 'utf8'));
  if (schema.code !== 0) throw new Error(schema.err);
  const cm = staging.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'monitoring-db-grants' && d.metadata.namespace === 'nitrite-staging');
  grantsSql = cm.data['grants.sql'];
  const g = owner('base', `GRANT CONNECT ON DATABASE base TO ${ROLE};\n${grantsSql}`, ['-v', `role=${ROLE}`, '--single-transaction']);
  if (g.code !== 0) throw new Error(g.err);
}, 180_000);

afterAll(() => {
  if (!haveTools) return;
  sh(['docker', 'rm', '-f', '-v', id]);
});

describe.skipIf(!haveTools)('the reader may read single columns only', () => {
  let schemaCols: Record<string, string>[] = [];
  const cols = () => csv(owner('base', `SELECT c.relname AS t, a.attname AS c, has_column_privilege('${ROLE}', c.oid, a.attnum, 'SELECT') AS can
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace s ON s.oid = c.relnamespace
    WHERE s.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1, 2`, ['--csv']).out);
  const forbidden = (): [string, string][] => [
    ['Bookings', 'UserId'], ['Bookings', 'Ticket'], ['Users', 'WipedAt'], ['Bookings', 'Passenger_FullName'], ['Bookings', 'Passenger_PassportNumber'], ['Bookings', 'Passenger_PassportExpiry'], ['Bookings', 'Passenger_Gender'],
    ['Bookings', 'PassportKey'], ['Bookings', 'PriceBreakdown'], ['Bookings', 'KtmbAmount'], ['Bookings', 'TicketNo'], ['Bookings', 'Id'],
    ['PayNowOrders', 'UserId'], ['PayNowOrders', 'PayeeLegalName'], ['PayNowOrders', 'PayeePhone'], ['PayNowOrders', 'ClientSecret'], ['PayNowOrders', 'QrCode'], ['PayNowOrders', 'Amount'],
    ['PayNowRefunds', 'UserId'], ['PayNowRefunds', 'PayeeLegalName'], ['PayNowRefunds', 'PayeePhone'], ['PayNowRefunds', 'BookingId'],
    ['Withdrawals', 'PayNowNumber'], ['Withdrawals', 'Amount'], ['Withdrawals', 'CompleterId'], ['Withdrawals', 'WalletId'],
    ['CardHolds', 'UserId'], ['CardHolds', 'IntentId'], ['CardHolds', 'SavedCardId'], ['CardCharges', 'UserId'], ['CardCharges', 'BookingId'], ['CardCharges', 'IntentId'],
    ['CardRefunds', 'UserId'], ['CardRefunds', 'BookingId'], ['CardRefunds', 'Arn'], ['GuaranteedGroups', 'UserId'], ['GuaranteedGroups', 'QuoteId'],
    ['PaymentRecoveries', 'UserId'], ['PaymentRecoveries', 'BookingId'], ['HoldForeignRefunds', 'IntentId'], ['HoldForeignRefunds', 'Amount'],
    ['Users', 'Id'], ['Users', 'Username'], ['Users', 'Email'], ['Passengers', 'FullName'], ['SavedCards', 'Id'], ['Wallets', 'Id'], ['Transactions', 'Id'], ['Payments', 'Id'],
  ].filter(([t, c]) => schemaCols.some((r) => r.t === t && r.c === c)) as [string, string][];

  test('the forbidden columns exist in the schema (the list does not rot) and cannot be read', () => {
    schemaCols = cols();
    const FORBIDDEN = forbidden();
    expect(FORBIDDEN.length).toBeGreaterThan(30);
    for (const [t, c] of FORBIDDEN) {
      const r = reader('base', `SELECT "${c}" FROM "${t}" LIMIT 1`);
      expect(r.code, `${t}.${c} was readable`).not.toBe(0);
      expect(r.err).toContain('permission denied');
    }
  });
  test('SELECT * is refused on every table, also the ones that are granted in part', () => {
    for (const t of ['Bookings', 'PayNowOrders', 'CardHolds', 'Withdrawals', 'Users', 'Passengers']) expect(reader('base', `SELECT * FROM "${t}" LIMIT 1`).err).toContain('permission denied');
  });
  test('only the named columns can be read: the granted set is exactly the chart\'s lists', () => {
    const all = cols();
    const can = all.filter((r) => r.can === 't').map((r) => `${r.t}.${r.c}`).sort();
    const named = new Set<string>();
    for (const m of grantsSql.matchAll(/GRANT SELECT \(([^)]*)\) ON "(\w+)"/g)) for (const c of m[1]!.split(',')) named.add(`${m[2]}.${c.trim().replaceAll('"', '')}`);
    expect(can).toEqual([...named].sort());
    expect(can.length).toBeLessThan(80);
    // not one column of a table that has none named
    for (const t of ['Users', 'Passengers', 'SavedCards', 'Wallets', 'Transactions', 'Payments']) expect(can.filter((x) => x.startsWith(`${t}.`))).toEqual([]);
  });
  test('every granted column is needed: take one away and a query fails', () => {
    const granted = cols().filter((r) => r.can === 't');
    newDb('mut');
    for (const { t, c } of granted) {
      owner('mut', `REVOKE SELECT ("${c}") ON "${t}" FROM ${ROLE};`);
      const all = sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=mpw', '-e', `PGOPTIONS=${OPTS}`, id, 'psql', '-h', '127.0.0.1', '-U', ROLE, '-d', 'mut', '-X', '-q', '--csv'], stagingQueries.map((q) => q.sql + ';').join('\n'));
      const failing = (all.err.match(/permission denied/g) ?? []).length;
      expect(failing, `${t}.${c} is granted but no query needs it`).toBeGreaterThan(0);
      owner('mut', `GRANT SELECT ("${c}") ON "${t}" TO ${ROLE};`);
    }
  }, 120_000);
  test('it cannot write, create, or change anything', () => {
    const attempts = [
      `INSERT INTO "Withdrawals" ("Id","CreatedAt","Status","Amount","PayNowNumber","WalletId") VALUES (gen_random_uuid(), now(), 0, 1, 'x', gen_random_uuid())`,
      `UPDATE "Bookings" SET "Status" = 3`, `DELETE FROM "Bookings"`, `TRUNCATE "Bookings"`, `CREATE TABLE public.x (a int)`, `CREATE TEMP TABLE x (a int)`,
      `ALTER TABLE "Bookings" ADD COLUMN x int`, `DROP TABLE "Bookings"`, `CREATE ROLE evil`, `GRANT SELECT ON "Users" TO PUBLIC`,
    ];
    for (const sql of attempts) expect(reader('base', sql).code, sql).not.toBe(0);
    // also without the session settings: the rights alone refuse
    const bare = sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=mpw', id, 'psql', '-h', '127.0.0.1', '-U', ROLE, '-d', 'base', '-X', '-v', 'ON_ERROR_STOP=1'], `UPDATE "Bookings" SET "Status" = 3`);
    expect(bare.code).not.toBe(0);
    expect(bare.err).toContain('permission denied');
  });
  test('the session of the connection string is read-only and cuts long statements', () => {
    expect(csv(reader('base', 'SHOW default_transaction_read_only').out)[0]!.default_transaction_read_only).toBe('on');
    const t0 = Date.now();
    const slow = reader('base', 'SELECT pg_sleep(30)');
    expect(slow.code).not.toBe(0);
    expect(slow.err).toContain('statement timeout');
    expect(Date.now() - t0).toBeLessThan(9000);
    expect(csv(reader('base', 'SHOW statement_timeout').out)[0]!.statement_timeout).toBe('3s'); // zinc's migrations give up a lock after 5 s: ours must go first
  });
  test('its connections are limited and it is nothing special', () => {
    const r = csv(owner('base', `SELECT rolconnlimit, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = '${ROLE}'`, ['--csv']).out)[0]!;
    expect(r).toEqual({ rolconnlimit: '10', rolsuper: 'f', rolcreatedb: 'f', rolcreaterole: 'f', rolreplication: 'f', rolbypassrls: 'f', rolinherit: 'f' });
    expect(csv(owner('base', `SELECT count(*) AS n FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = '${ROLE}'`, ['--csv']).out)[0]!.n).toBe('0');
  });
  test('a column that zinc renamed: the grants fail as a whole and take NOTHING back; the other numbers stay', () => {
    newDb('renamed2');
    owner('renamed2', `ALTER TABLE "Withdrawals" RENAME COLUMN "Status" TO "State2"`);
    const before = read('renamed2');
    const r = owner('renamed2', grantsSql, ['-v', `role=${ROLE}`, '--single-transaction']);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('Status');
    const after = read('renamed2');
    expect(Object.keys(after.failed).sort()).toEqual(Object.keys(before.failed).sort()); // only the withdrawal queries
    expect(Object.keys(after.failed).sort()).toEqual(['snatcherseal_sql_needswithdrawals', 'snatcherseal_sql_withdrawals']);
    expect(val(after.metrics, 'bookings', { status: 'pending' })).toBe(0);
  });
  const FN = 'public.monitoring_ticket_file_missing()';
  test('the one function with the rights of the owner: a number comes out, nothing goes in, its search path is fixed', () => {
    const fns = csv(owner('base', `SELECT p.oid::regprocedure AS name, r.rolname AS owner, p.prosecdef AS definer, p.provolatile AS volatile, replace(array_to_string(p.proconfig, ';'), ',', ' then') AS config,
      p.pronargs AS args, p.proretset AS rows, p.prorettype::regtype AS gives, p.prosqlbody IS NULL AS string, r.rolsuper AS super FROM pg_proc p JOIN pg_roles r ON r.oid = p.proowner WHERE p.pronamespace = 'public'::regnamespace`, ['--csv']).out);
    expect(fns).toEqual([{ name: 'monitoring_ticket_file_missing()', owner: 'zinc', definer: 't', volatile: 's', config: 'search_path=pg_catalog then pg_temp', args: '0', rows: 'f', gives: 'bigint', string: 't', super: 'f' }]);
  });
  test('only the reader may run it, also after a second run of the grants', () => {
    newDb('execute');
    admin('CREATE ROLE made_up_other LOGIN');
    owner('execute', `GRANT CONNECT ON DATABASE execute TO made_up_other; GRANT USAGE ON SCHEMA public TO made_up_other;`);
    const may = () => csv(owner('execute', `SELECT has_function_privilege('${ROLE}', '${FN}', 'EXECUTE') AS reader, has_function_privilege('made_up_other', '${FN}', 'EXECUTE') AS other, has_function_privilege('public', '${FN}', 'EXECUTE') AS everybody`, ['--csv']).out)[0];
    expect(may()).toEqual({ reader: 't', other: 'f', everybody: 'f' });
    expect(owner('execute', grantsSql, ['-v', `role=${ROLE}`, '--single-transaction']).err).toBe('');
    expect(may()).toEqual({ reader: 't', other: 'f', everybody: 'f' });
    const r = sh(['docker', 'exec', '-i', id, 'psql', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'execute', '-X', '-c', `SET ROLE made_up_other; SELECT ${FN}`]);
    expect(r.err).toContain('permission denied for function');
    // the reader runs it, but cannot change it or make one like it
    expect(reader('execute', `SELECT ${FN} AS n`).out.trim()).toBe('n\n0');
    for (const sql of [`DROP FUNCTION ${FN}`, `ALTER FUNCTION ${FN} SECURITY INVOKER`, `CREATE OR REPLACE FUNCTION ${FN} RETURNS bigint LANGUAGE sql AS 'SELECT 1::bigint'`, 'CREATE FUNCTION public.mine() RETURNS int LANGUAGE sql AS \'SELECT 1\'']) {
      const bare = sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=mpw', id, 'psql', '-h', '127.0.0.1', '-U', ROLE, '-d', 'execute', '-X', '-v', 'ON_ERROR_STOP=1'], sql); // without the read-only session
      expect([sql, bare.code !== 0, /must be owner|permission denied/.test(bare.err)]).toEqual([sql, true, true]);
    }
  });
  test('it never holds up a migration of zinc, and then the query fails out loud (alarm 9), never a silent 0', () => {
    for (const change of ['ALTER TABLE "Users" RENAME COLUMN "WipedAt" TO "ErasedAt"', 'ALTER TABLE "Users" DROP COLUMN "WipedAt"', 'ALTER TABLE "Bookings" DROP COLUMN "Ticket"', 'ALTER TABLE "Bookings" ALTER COLUMN "UserId" TYPE text', 'DROP TABLE "Users" CASCADE']) {
      newDb('migrated');
      expect([change, owner('migrated', change).code]).toEqual([change, 0]);
      const { failed } = read('migrated');
      expect([change, Object.keys(failed)]).toEqual([change, change.includes('TYPE text') ? [] : ['snatcherseal_sql_needsbookings']]);
    }
    newDb('migrated'); // the grants never ran
    owner('migrated', `DROP FUNCTION ${FN}`);
    expect(Object.keys(read('migrated').failed)).toEqual(['snatcherseal_sql_needsbookings']);
  }, 60_000);
  test('it also answers on a read-only copy of the database', () => {
    const inside = (cmd: string) => sh(['docker', 'exec', '-u', 'postgres', id, 'sh', '-c', cmd]);
    newDb('copied');
    owner('copied', booking({ Status: 2, Date: D(1), TicketCompletedAt: ago('61 minutes') }));
    const made = inside(`pg_basebackup -h 127.0.0.1 -U postgres -D /tmp/copy -R -X stream -c fast && pg_ctl -D /tmp/copy -o '-p 5433 -c max_connections=100 -c fsync=off -k /tmp' -l /tmp/copy.log -w -t 60 start >/dev/null`);
    expect([made.code, made.code === 0 ? '' : made.err]).toEqual([0, '']);
    try {
      const r = sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=mpw', '-e', `PGOPTIONS=${OPTS}`, id, 'psql', '-h', '127.0.0.1', '-p', '5433', '-U', ROLE, '-d', 'copied', '-X', '-At', '-v', 'ON_ERROR_STOP=1'], `SELECT pg_is_in_recovery(), ${FN};`);
      expect([r.err, r.out.trim()]).toEqual(['', 't|1']);
    } finally {
      inside('pg_ctl -D /tmp/copy -m immediate stop; rm -rf /tmp/copy');
    }
  }, 120_000);
  test('running the grants again changes nothing, and a column taken from a list loses its right', () => {
    newDb('regrant');
    owner('regrant', `GRANT SELECT ("UserId") ON "Bookings" TO ${ROLE};`);
    expect(reader('regrant', 'SELECT "UserId" FROM "Bookings" LIMIT 1').code).toBe(0); // the right that must go
    owner('regrant', grantsSql, ['-v', `role=${ROLE}`, '--single-transaction']);
    expect(reader('regrant', 'SELECT "UserId" FROM "Bookings" LIMIT 1').code).not.toBe(0);
    owner('regrant', grantsSql, ['-v', `role=${ROLE}`, '--single-transaction']);
    expect(reader('regrant', 'SELECT "Status" FROM "Bookings" LIMIT 1').code).toBe(0);
  });
});

describe.skipIf(!haveTools)('every query on made-up rows', () => {
  test('nothing in the database: every count is 0 and still there, nothing is made up', () => {
    newDb('empty');
    const { metrics, failed } = read('empty');
    expect(failed).toEqual({});
    for (const s of BOOKING_STATUSES) expect(val(metrics, 'bookings', { status: s })).toBe(0);
    for (const k of NEEDS) expect(val(metrics, 'needs_person', { kind: k })).toBe(0);
    for (const s of ['open', 'active', 'held', 'parked', 'completed', 'cut', 'cancelled', 'ended']) expect(val(metrics, 'guaranteed_groups', { status: s })).toBe(0);
    for (const r of ['all', 'some', 'none']) expect(val(metrics, 'together_groups', { result: r })).toBe(0);
    for (const s of ['pending', 'processing', 'manual']) expect(val(metrics, 'withdrawals', { status: s })).toBe(0);
    for (const s of ['placing', 'held', 'refused', 'unclear', 'ending', 'captured', 'released', 'lost']) expect(val(metrics, 'card_holds', { state: s })).toBe(0);
    for (const via of ['card', 'paynow']) {
      expect(val(metrics, 'money_in_sgd_total', { via })).toBe(0);
      expect(val(metrics, 'money_out_sgd_total', { via })).toBe(0);
      expect(val(metrics, 'refunds_waiting', { via })).toBe(0);
    }
    for (const name of ['tickets_bought_total', 'tickets_last_24_hours', 'tickets_last_7_days', 'success_counted', 'success_bought', 'queue_oldest_seconds', 'bookings_buying_stuck', 'bookings_buying_oldest_seconds', 'card_held_sgd', 'guarantee_loss_sgd', 'guarantee_reserve_sgd', 'paynow_orders_waiting', 'paynow_orders_overdue']) expect(val(metrics, name)).toBe(0);
    expect(val(metrics, 'bookings_boosted', { state: 'waiting' })).toBe(0);
    expect(val(metrics, 'bookings_boosted', { state: 'ever' })).toBe(0);
    // empty queue = no series; no settings row = no series: "missing", never a 0 that looks like an answer
    expect(metrics.queue_bookings).toBeUndefined();
    expect(metrics.guarantee_stopped).toBeUndefined();
    expect(metrics.needs_person!.length).toBe(15);
  });

  test('success rate: duplicates, customer cancels, PayNow never paid or paid late are left out; given back later still counts', () => {
    newDb('success');
    const o = (s: number) => paynowOrder(s);
    const [exp, can, late, paid] = [o(2), o(3), o(4), o(1)];
    const gRefused = uuid(), gUnpaid = uuid();
    const rows = [
      booking({ Status: 2, ...TK }), // 1 bought
      booking({ Status: 5, ...TK }), // 2 given back later: still bought
      booking({ Status: 3, CancelSource: 1 }), // customer cancelled before a ticket: left out
      booking({ Status: 3, CancelSource: 3 }), // cancelled by the system: counted, not bought
      booking({ Status: 3, CancelSource: 1, ...TK }), // customer cancel but a ticket existed: counted, bought
      booking({ Status: 7 }), // duplicate: left out
      booking({ Status: 9 }), // PayNow not paid yet: left out
      booking({ Status: 0 }), // still waiting after its train left: counted, not bought
      booking({ Status: 4 }), // refunded: counted, not bought
      booking({ Status: 2, Date: D(-1), ...TK }), // yesterday: in
      booking({ Status: 2, Date: D(-7), ...TK }), // 7 days ago: in
      booking({ Status: 2, Date: D(-8), ...TK }), // 8 days ago: out
      booking({ Status: 2, Date: D(0), ...TK }), // today: out
      booking({ Status: 10 }), // payment needed (ticket held): bought
      booking({ Status: 2 }), // old row without TicketCompletedAt: bought by its status
      booking({ Status: 11 }), // payment expired (ticket cancelled): bought (it had one)
      booking({ Status: 3, CancelSource: 3, SubmissionId: `'${exp.oid.slice(1, -1)}'` }), // PayNow expired: left out
      booking({ Status: 3, CancelSource: 3, SubmissionId: `'${can.oid.slice(1, -1)}'` }), // PayNow abandoned: left out
      booking({ Status: 4, SubmissionId: `'${late.oid.slice(1, -1)}'` }), // paid late and refunded: left out
      booking({ Status: 2, SubmissionId: `'${paid.oid.slice(1, -1)}'`, ...TK }), // PayNow paid in time: counted, bought
      booking({ Status: 3, CancelSource: 3, SubmissionId: gRefused }), // the card said no (hold_refused): never bought for, left out
      booking({ Status: 4, SubmissionId: gUnpaid }), // hold_unpaid, no KTMB booking number: left out
      booking({ Status: 2, BookingNo: `'K1'`, SubmissionId: gUnpaid, ...TK }), // hold_unpaid but it HAS a ticket: counted, bought
    ];
    expect(owner('success', [exp, can, late, paid].map((x) => x.sql).join('\n') + group('hold_refused', gRefused) + group('hold_unpaid', gUnpaid) + rows.join('\n')).err).toBe('');
    const { metrics, failed } = read('success');
    expect(failed).toEqual({});
    // counted: 1,2,4,5,8,9,10,11,14,15,16,20 + the unpaid one with a ticket = 13.  bought: 1,2,5,10,11,14,15,16,20 + that one = 10
    expect(val(metrics, 'success_counted')).toBe(13);
    expect(val(metrics, 'success_bought')).toBe(10);
  });

  test('bookings per status, tickets, boosted, queue, buying: each number, with the edges', () => {
    newDb('queue');
    const rows = [
      booking({ Status: 0, Date: D(0), Direction: 0, CreatedAt: ago('3 hours'), Priority: 'true' }),
      booking({ Status: 0, Date: D(0), Direction: 0, Priority: 'true' }),
      booking({ Status: 0, Date: D(0), Direction: 1 }),
      booking({ Status: 0, Date: D(2), Direction: 0, SlotOptions: `'{05:00,06:00,07:00}'` }), // several times: ONE booking
      booking({ Status: 0, Date: D(14), Direction: 0 }),
      booking({ Status: 0, Date: D(15), Direction: 0 }), // beyond 14 days
      booking({ Status: 0, Date: D(-1), Direction: 0 }), // train left
      booking({ Status: 1, LastBuyingAt: ago('12 minutes') }), // stuck
      booking({ Status: 1, LastBuyingAt: ago('2 minutes') }), // buying normally
      booking({ Status: 1, LastBuyingAt: null, CreatedAt: ago('25 minutes') }), // never started: stuck, oldest
      booking({ Status: 2, Priority: 'true', ...TK }),
      booking({ Status: 5, ...TK }),
      booking({ Status: 2 }), // no TicketCompletedAt: not counted as a ticket
    ];
    rows.push(booking({ Status: 2, TicketCompletedAt: ago('3 hours') }), booking({ Status: 2, TicketCompletedAt: ago('30 hours') }), booking({ Status: 5, TicketCompletedAt: ago('8 days') }));
    owner('queue', rows.join('\n'));
    const { metrics, failed } = read('queue');
    expect(failed).toEqual({});
    expect(val(metrics, 'bookings', { status: 'pending' })).toBe(7);
    expect(val(metrics, 'bookings', { status: 'buying' })).toBe(3);
    expect(val(metrics, 'bookings', { status: 'completed' })).toBe(4);
    expect(val(metrics, 'bookings', { status: 'terminated' })).toBe(2);
    expect(val(metrics, 'bookings', { status: 'cancelled' })).toBe(0);
    expect(val(metrics, 'tickets_last_24_hours')).toBe(1);
    expect(val(metrics, 'tickets_last_7_days')).toBe(4); // two of 4 days ago; the one of 8 days ago is out
    expect(val(metrics, 'tickets_bought_total')).toBe(6); // also the old row without TicketCompletedAt (same rule as the success rate)
    expect(val(metrics, 'bookings_boosted', { state: 'waiting' })).toBe(2);
    expect(val(metrics, 'bookings_boosted', { state: 'ever' })).toBe(3);
    const q = metrics.queue_bookings!.map((r) => `${r.labels.date}|${r.labels.direction}|${r.value}`).sort();
    const today = csv(owner('queue', `SELECT ${SGD}::text AS d, (${SGD} + 2)::text AS d2, (${SGD} + 14)::text AS d14`, ['--csv']).out)[0]!;
    expect(q).toEqual([`${today.d}|JToW|2`, `${today.d}|WToJ|1`, `${today.d2}|JToW|1`, `${today.d14}|JToW|1`].sort());
    expect(near(val(metrics, 'queue_oldest_seconds'), 3 * 3600, 30)).toBe(true);
    expect(val(metrics, 'bookings_buying_stuck')).toBe(2);
    expect(near(val(metrics, 'bookings_buying_oldest_seconds'), 25 * 60, 30)).toBe(true);
    expect(val(metrics, 'needs_person', { kind: 'booking_buying_stuck' })).toBe(2);
  });

  test('groups that ride together: all, some, none; a customer cancel is left out; a guaranteed group is not counted', () => {
    newDb('together');
    const party = () => uuid();
    const mk = (p: string, f: Record<string, string | number | null>) => booking({ PartyId: p, Date: D(-2), ...f });
    const p1 = party(), p2 = party(), p3 = party(), p4 = party(), p5 = party(), p6 = party(), p7 = party();
    const grp = uuid();
    const rows = [
      ...[1, 2, 3].map(() => mk(p1, { Status: 2, ...TK })), // all
      mk(p2, { Status: 2, ...TK }), mk(p2, { Status: 2, ...TK }), mk(p2, { Status: 4 }), // some
      mk(p3, { Status: 4 }), mk(p3, { Status: 3, CancelSource: 3 }), // none
      mk(p4, { Status: 2, ...TK }), mk(p4, { Status: 2, ...TK }), mk(p4, { Status: 3, CancelSource: 1 }), // all (the cancel is left out)
      mk(p5, { Status: 2, ...TK }), mk(p5, { Status: 3, CancelSource: 1 }), // one left: no group
      mk(p6, { Status: 2, ...TK, SubmissionId: grp }), mk(p6, { Status: 2, ...TK, SubmissionId: grp }), // guaranteed
      booking({ PartyId: p7, Date: D(-9), Status: 2, ...TK }), booking({ PartyId: p7, Date: D(-9), Status: 2, ...TK }), // too old
    ];
    const g = ins('GuaranteedGroups', { Id: grp, QuoteId: uuid(), UserId: `'made-up-user'`, Status: `'completed'`, Mode: 0, PaymentMethod: 0, Direction: 0, Date: D(-2), Time: `'05:00'`, People: 2, FeeSgd: 1, ChanceAll: 0.5, ChancePartial: 0.5, PerPerson: `'{0.5,0.5}'`, ExpectedCostSgd: 1, ReserveSgd: 1, ModelVersion: `'m'`, RulesVersion: `'r'`, QuotedAt: ago('3 days'), CutStartAt: ago('3 days'), CutFloorAt: ago('3 days'), CreatedAt: ago('3 days'), Estimated: 'false', FeeKeptSgd: 0, FeeLostSgd: 0, HandBackCostSgd: 0, RefundCostSgd: 0, PnlSgd: 0 });
    const x = owner('together', g + rows.join('\n'));
    expect(x.err).toBe('');
    const { metrics, failed } = read('together');
    expect(failed).toEqual({});
    expect(val(metrics, 'together_groups', { result: 'all' })).toBe(2);
    expect(val(metrics, 'together_groups', { result: 'some' })).toBe(1);
    expect(val(metrics, 'together_groups', { result: 'none' })).toBe(1);
  });

  test('needs a person: every kind of the bookings, each at its limit', () => {
    newDb('needs');
    const rows = [
      booking({ Status: 8 }), booking({ Status: 8 }), // manual x2
      booking({ Status: 6, FirstRecoveringAt: ago('131 minutes') }), booking({ Status: 6, FirstRecoveringAt: ago('129 minutes') }), // 1 overdue
      booking({ Status: 3, PayStartedAt: ago('61 minutes') }), // unclear
      booking({ Status: 3, PayStartedAt: ago('59 minutes') }), // not yet
      booking({ Status: 3, PayStartedAt: ago('2 hours'), FenceResolvedAt: ago('1 hour') }), // resolved
      booking({ Status: 3, PayStartedAt: ago('2 hours'), BookingNo: `'KTMB1'` }), // has its number
      booking({ Status: 2, Date: D(1), Ticket: `'t.pdf'`, TicketCompletedAt: ago('2 hours') }), // has its file
      booking({ Status: 2, Date: D(1), TicketCompletedAt: ago('61 minutes') }), // file missing
      booking({ Status: 10, Date: D(1), TicketCompletedAt: ago('61 minutes') }), // file missing
      booking({ Status: 2, Date: D(1), TicketCompletedAt: ago('30 minutes') }), // too early
      booking({ Status: 2, Date: D(-1), TicketCompletedAt: ago('5 hours') }), // train left
      booking({ Status: 3 }),
    ];
    const bid = () => uuid();
    owner('needs', rows.join('\n') + ins('BookingCancellations', { Id: bid(), CreatedAt: ago('61 minutes'), Publishes: 0 }) + ins('BookingCancellations', { Id: bid(), CreatedAt: ago('59 minutes'), Publishes: 0 }) + ins('BookingCancellations', { Id: bid(), CreatedAt: ago('2 hours'), ConfirmedAt: ago('1 hour'), Publishes: 1 }));
    const { metrics, failed } = read('needs');
    expect(failed).toEqual({});
    const k = (kind: string) => val(metrics, 'needs_person', { kind });
    expect(k('booking_manual')).toBe(2);
    expect(k('booking_recovering_overdue')).toBe(1);
    expect(k('ktmb_payment_unclear')).toBe(1);
    expect(k('ticket_file_missing')).toBe(2);
    expect(k('termination_unconfirmed')).toBe(1);
  });

  test('ticket file missing: quiet for an erased account, calls for a normal one', () => {
    newDb('erased');
    const user = (id: string, wiped?: string) => ins('Users', { Id: `'${id}'`, Username: `'${id}'`, ...(wiped && { WipedAt: wiped }) });
    const noFile = (id: string, status = 2) => booking({ UserId: `'${id}'`, Status: status, Date: D(1), TicketCompletedAt: ago('61 minutes') });
    const missing = () => val(read('erased').metrics, 'needs_person', { kind: 'ticket_file_missing' });
    expect(owner('erased', user('made-up-erased', ago('1 minute')) + user('made-up-normal') + noFile('made-up-erased') + noFile('made-up-erased', 10)).err).toBe('');
    expect(missing()).toBe(0);
    owner('erased', noFile('made-up-normal'));
    expect(missing()).toBe(1);
    owner('erased', noFile('made-up-nobody')); // zinc cannot make a booking without its user; if there is one, call
    expect(missing()).toBe(2);
    // other work of an erased account stays work: it ends when a person or zinc ends it
    owner('erased', booking({ UserId: `'made-up-erased'`, Status: 8 }));
    expect(val(read('erased').metrics, 'needs_person', { kind: 'booking_manual' })).toBe(1);
  });

  test('groups: statuses, stopped, loss and reserve, a parked group', () => {
    newDb('groups');
    const g = (status: string, f: Record<string, string | number> = {}) => ins('GuaranteedGroups', { Id: uuid(), QuoteId: uuid(), UserId: `'made-up-user'`, Status: `'${status}'`, Mode: 0, PaymentMethod: 0, Direction: 0, Date: D(1), Time: `'05:00'`, People: 2, FeeSgd: 1, ChanceAll: 0.5, ChancePartial: 0.5, PerPerson: `'{0.5,0.5}'`, ExpectedCostSgd: 1, ReserveSgd: 0, ModelVersion: `'m'`, RulesVersion: `'r'`, QuotedAt: ago('3 days'), CutStartAt: ago('3 days'), CutFloorAt: ago('3 days'), CreatedAt: ago('3 days'), Estimated: 'false', FeeKeptSgd: 0, FeeLostSgd: 0, HandBackCostSgd: 0, RefundCostSgd: 0, PnlSgd: 0, ...f });
    owner('groups', [
      g('open'), g('completed', { ReserveSgd: 77 }), g('active', { ReserveSgd: 30 }), g('active', { ReserveSgd: 20 }), g('held', { ReserveSgd: 5 }), g('parked'), g('parked'), g('completed', { ReserveSgd: 99, PnlSgd: 4, ClosedAt: `now()` }),
      g('cut', { PnlSgd: -12.5, ClosedAt: `now()` }), g('cut', { PnlSgd: -7.5, ClosedAt: `now()` }), g('cancelled', { PnlSgd: 3, ClosedAt: `now()` }), g('ended'),
      ins('GuaranteeSettings', { Id: 1, Stopped: 'true' }),
    ].join('\n'));
    const { metrics, failed } = read('groups');
    expect(failed).toEqual({});
    const s = (status: string) => val(metrics, 'guaranteed_groups', { status });
    expect([s('open'), s('active'), s('held'), s('parked'), s('completed'), s('cut'), s('cancelled'), s('ended')]).toEqual([1, 2, 1, 2, 2, 2, 1, 1]);
    expect(val(metrics, 'guarantee_stopped')).toBe(1);
    expect(val(metrics, 'needs_person', { kind: 'group_blocked' })).toBe(2);
    expect(val(metrics, 'guarantee_loss_sgd')).toBe(20); // only what was lost: 12.5 + 7.5 (a gain is not a negative loss)
    expect(val(metrics, 'guarantee_reserve_sgd')).toBe(55); // 30 + 20 + 5 + the open one (0): not a completed one, closed or not (77)
    owner('groups', `UPDATE "GuaranteeSettings" SET "Stopped" = false`);
    expect(val(read('groups').metrics, 'guarantee_stopped')).toBe(0);
  });

  test('PayNow: waiting, overdue, money in, refunds out and owed, manual cases', () => {
    newDb('paynow');
    const rows = [
      paynowOrder(0, { ExpiresAt: `now() + interval '5 minutes'` }).sql, // waiting
      paynowOrder(0, { ExpiresAt: ago('9 minutes') }).sql, // waiting, expired but still inside the 10 minutes
      paynowOrder(0, { ExpiresAt: ago('11 minutes') }).sql, // overdue
      paynowOrder(1, { PaidAt: ago('1 day'), PaidAmount: 20.25 }).sql,
      paynowOrder(4, { PaidAt: ago('1 day'), PaidAmount: 10 }).sql,
      paynowOrder(5, { PaidAt: ago('1 day'), PaidAmount: 0.5 }).sql, // manual
      paynowOrder(2).sql,
    ];
    const order = paynowOrder(1, { PaidAt: ago('1 day'), PaidAmount: 7 });
    const ref = (status: number, amount: number) => ins('PayNowRefunds', { Id: uuid(), BookingId: uuid(), OrderId: order.oid, UserId: `'made-up-user'`, Amount: amount, Reason: 0, Status: status, PayeeLegalName: `'Made Up'`, PayeePhone: `'0000'`, Generation: 0, Attempts: 0, CreatedAt: ago('1 day'), UpdatedAt: ago('1 day') });
    const x = owner('paynow', [...rows, order.sql, ref(0, 1), ref(1, 2), ref(2, 4), ref(3, 8), ref(4, 16), ref(5, 32), ref(6, 64), ref(7, 128)].join('\n'));
    expect(x.err).toBe('');
    const { metrics, failed } = read('paynow');
    expect(failed).toEqual({});
    expect(val(metrics, 'paynow_orders_waiting')).toBe(3);
    expect(val(metrics, 'paynow_orders_overdue')).toBe(1);
    expect(val(metrics, 'money_in_sgd_total', { via: 'paynow' })).toBe(20.25 + 10 + 0.5 + 7);
    expect(val(metrics, 'money_out_sgd_total', { via: 'paynow' })).toBe(4 + 32); // settled + paid by hand
    expect(val(metrics, 'refunds_waiting', { via: 'paynow' })).toBe(3); // due, in flight, sending
    expect(val(metrics, 'needs_person', { kind: 'paynow_order_manual' })).toBe(1);
    expect(val(metrics, 'needs_person', { kind: 'paynow_refund_manual' })).toBe(3); // failed, manual, reserved by hand
  });

  test('withdrawals: waiting by status; the others are not counted', () => {
    newDb('wd');
    const w = (status: number) => ins('Withdrawals', { Id: uuid(), CreatedAt: ago('1 day'), Status: status, Amount: 5, PayNowNumber: `'0000'`, WalletId: uuid() });
    owner('wd', [0, 0, 1, 2, 3, 4, 5, 5, 5].map(w).join('\n'));
    const { metrics, failed } = read('wd');
    expect(failed).toEqual({});
    expect([val(metrics, 'withdrawals', { status: 'pending' }), val(metrics, 'withdrawals', { status: 'processing' }), val(metrics, 'withdrawals', { status: 'manual' })]).toEqual([2, 1, 3]);
    expect(val(metrics, 'needs_person', { kind: 'withdrawal_manual' })).toBe(3);
  });

  test('cards: holds, held amount, a hold of 0, charged money without counting a share of a hold twice, refunds, hold problems', () => {
    newDb('cards');
    const sid = uuid();
    const hold = (state: string, amount: number, f: Record<string, string | number> = {}) => ins('CardHolds', { Id: uuid(), UserId: `'made-up-user'`, SubmissionId: uuid(), Date: D(1), Direction: 0, Kind: `'single'`, SavedCardId: uuid(), Amount: amount, FeeSgd: 0, Long: 'false', State: `'${state}'`, CaptureAmount: 0, Attempts: 0, CaptureKey: 0, CreatedAt: ago('1 minute'), UpdatedAt: ago('1 minute'), ...f });
    const holdId = uuid();
    const charge = (state: number, amount: number, captured: number, f: Record<string, string | number> = {}) => ins('CardCharges', { Id: uuid(), BookingId: uuid(), SavedCardId: sid, UserId: `'made-up-user'`, Amount: amount, State: state, CapturedAmount: captured, ReconcileAttempts: 0, CreatedAt: ago('1 day'), UpdatedAt: ago('1 minute'), ...f });
    const refund = (status: number, amount: number) => ins('CardRefunds', { Id: uuid(), CardChargeId: uuid(), BookingId: uuid(), UserId: `'made-up-user'`, Amount: amount, Status: status, Attempts: 0, Generation: 0, CreatedAt: ago('1 day'), UpdatedAt: ago('1 day') });
    const sql = [
      hold('placing', 10), hold('held', 20, { HeldAt: `now()`, ActAt: `now() + interval '1 day'`, LastReadAt: `now()` }), hold('held', 0, { HeldAt: `now()`, ActAt: `now() + interval '1 day'`, LastReadAt: `now()` }), // a hold of 0
      hold('unclear', 5), hold('ending', 2.5), hold('refused', 100), hold('released', 200), hold('released', 300),
      hold('captured', 40, { CaptureAmount: 37.5, CapturedAt: ago('1 day') }), hold('captured', 40, { CaptureAmount: 0, CapturedAt: ago('1 day') }), // captured 0
      hold('lost', 50, { CaptureAmount: 9, FallbackState: `'captured'` }), hold('lost', 50, { CaptureAmount: 0, FallbackState: `'failed'`, UpdatedAt: ago('1 minute') }),
      charge(6, 11, 11), charge(6, 4, 4), charge(2, 3, 0), charge(11, 9, 9, { HoldId: holdId }), // a share of a hold: its money is in the hold
      charge(3, 1, 0, { UpdatedAt: ago('11 minutes') }), charge(3, 1, 0, { UpdatedAt: ago('9 minutes') }), charge(0, 1, 0, { UpdatedAt: ago('11 minutes') }), charge(9, 1, 0, { UpdatedAt: ago('11 minutes') }), charge(5, 1, 0, { UpdatedAt: ago('11 minutes') }),
      refund(0, 1), refund(1, 2), refund(2, 4), refund(3, 8), refund(3, 16), refund(4, 32),
      ins('HoldForeignRefunds', { ProviderRefundId: `'r1'`, IntentId: `'i1'`, Amount: 1, FirstSeenAt: ago('1 day') }), ins('HoldForeignRefunds', { ProviderRefundId: `'r2'`, IntentId: `'i2'`, Amount: 1, FirstSeenAt: ago('1 day'), SettledAt: ago('1 hour') }),
      ins('PaymentRecoveries', { Id: uuid(), BookingId: uuid(), UserId: `'made-up-user'`, Generation: uuid(), State: 1, Scope: 1, AmountDue: 1, Currency: `'SGD'`, FirstFailureAt: ago('1 day'), DueAt: ago('1 day'), DepartureAt: ago('1 day'), FailedChargeId: uuid(), SafeReasonCode: `'x'`, Version: 0, UpdatedAt: ago('1 day'), CreatedAt: ago('1 day') }), // staff only: counts
      ins('PaymentRecoveries', { Id: uuid(), BookingId: uuid(), UserId: `'made-up-user'`, Generation: uuid(), State: 4, Scope: 0, AmountDue: 1, Currency: `'SGD'`, FirstFailureAt: ago('1 day'), DueAt: ago('1 day'), DepartureAt: ago('1 day'), FailedChargeId: uuid(), SafeReasonCode: `'x'`, Version: 0, UpdatedAt: ago('1 day'), CreatedAt: ago('1 day') }), // cancel unresolved: counts
      ins('PaymentRecoveries', { Id: uuid(), BookingId: uuid(), UserId: `'made-up-user'`, Generation: uuid(), State: 1, Scope: 0, AmountDue: 1, Currency: `'SGD'`, FirstFailureAt: ago('1 day'), DueAt: ago('1 day'), DepartureAt: ago('1 day'), FailedChargeId: uuid(), SafeReasonCode: `'x'`, Version: 0, UpdatedAt: ago('1 day'), CreatedAt: ago('1 day') }), // the customer can still pay: not yet
      ins('PaymentRecoveries', { Id: uuid(), BookingId: uuid(), UserId: `'made-up-user'`, Generation: uuid(), State: 4, Scope: 1, AmountDue: 1, Currency: `'SGD'`, FirstFailureAt: ago('1 day'), DueAt: ago('1 day'), DepartureAt: ago('1 day'), FailedChargeId: uuid(), SafeReasonCode: `'x'`, Version: 0, UpdatedAt: ago('1 day'), CreatedAt: ago('1 day'), ResolvedAt: ago('1 hour') }), // resolved
    ].join('\n');
    const x = owner('cards', sql);
    expect(x.err).toBe('');
    const { metrics, failed } = read('cards');
    expect(failed).toEqual({});
    const h = (s: string) => val(metrics, 'card_holds', { state: s });
    expect([h('placing'), h('held'), h('unclear'), h('ending'), h('refused'), h('released'), h('captured'), h('lost')]).toEqual([1, 2, 1, 1, 1, 2, 2, 2]);
    expect(val(metrics, 'card_held_sgd')).toBe(10 + 20 + 0 + 5 + 2.5); // placing, held, held of 0, unclear, ending: not released, refused, captured, lost
    expect(val(metrics, 'money_in_sgd_total', { via: 'card' })).toBe(11 + 4 + 37.5 + 9); // charges without a hold + captured holds + a lost hold captured by its fallback; the share (9) is not added
    expect(val(metrics, 'money_out_sgd_total', { via: 'card' })).toBe(8 + 16);
    expect(val(metrics, 'refunds_waiting', { via: 'card' })).toBe(3);
    expect(val(metrics, 'needs_person', { kind: 'card_charge_unknown' })).toBe(4); // unknown, authorizing, voiding, capturing: each over 10 minutes; the 9-minute one and the declined one are not
    expect(val(metrics, 'needs_person', { kind: 'card_refund_failed' })).toBe(1);
    expect(val(metrics, 'needs_person', { kind: 'card_refund_unknown_owner' })).toBe(1);
    expect(val(metrics, 'needs_person', { kind: 'payment_recovery' })).toBe(2);
    expect(val(metrics, 'needs_person', { kind: 'card_hold_problem' })).toBe(0);
  });

  test('card money: a guarantee fee charged ALONE is in, one taken INSIDE a hold is not added twice, its refund is out, the money taken after the tickets went back is in', () => {
    newDb('fees');
    const hold = (state: string, f: Record<string, string | number> = {}) => { const hid = uuid(); return { hid, sql: ins('CardHolds', { Id: hid, UserId: `'made-up-user'`, SubmissionId: uuid(), Date: D(1), Direction: 0, Kind: `'single'`, SavedCardId: uuid(), Amount: 10, FeeSgd: 0, Long: 'false', State: `'${state}'`, CaptureAmount: 0, Attempts: 0, CaptureKey: 0, CreatedAt: ago('1 minute'), UpdatedAt: ago('1 minute'), ...f }) }; };
    const fee = (state: string, captured: number, attempt: string) => ins('GuaranteeFeeCharges', { Id: uuid(), GuaranteedGroupId: uuid(), SavedCardId: uuid(), AttemptId: attempt, State: `'${state}'`, Attempts: 0, ReconciliationAttempts: 0, Amount: captured, CapturedAmount: captured, CreatedAt: ago('1 day'), UpdatedAt: ago('1 day') });
    const inside = hold('released', { FeeCapturedSgd: 6, FeeRefundState: `'done'` });
    const byHand = hold('released', { FeeCapturedSgd: 4, FeeRefundState: `'done_by_hand'` });
    const owed = hold('released', { FeeCapturedSgd: 3, FeeRefundState: `'due'` });
    const sent = hold('released', { FeeCapturedSgd: 1, FeeRefundState: `'sent'` });
    const x = owner('fees', [
      inside.sql, byHand.sql, owed.sql, sent.sql,
      ins('CardCharges', { Id: uuid(), BookingId: uuid(), SavedCardId: uuid(), UserId: `'made-up-user'`, Amount: 90, State: 6, CapturedAmount: 90, ReconcileAttempts: 0, CreatedAt: ago('1 day'), UpdatedAt: ago('1 day') }), // 90 in
      fee('captured', 9, uuid()), // a fee charged alone: 9 in
      fee('captured', 6, inside.hid), fee('captured', 4, byHand.hid), fee('captured', 3, owed.hid), // inside a hold: its money is in the hold, not added
      fee('declined', 7, uuid()), // not taken
    ].join('\n'));
    expect(x.err).toBe('');
    let m = read('fees').metrics;
    expect(val(m, 'money_in_sgd_total', { via: 'card' })).toBe(99);
    expect(val(m, 'money_out_sgd_total', { via: 'card' })).toBe(10); // 6 + 4 fee refunds done (one by hand)
    expect(val(m, 'refunds_waiting', { via: 'card' })).toBe(2); // the fee refunds 'due' and 'sent'
    const lost = hold('lost', { FallbackState: `'alert_captured'`, Amount: 20, CaptureAmount: 5 }); // the whole hold is 20, the bank took what was sent: 5
    expect(owner('fees', lost.sql).err).toBe('');
    m = read('fees').metrics;
    expect(val(m, 'money_in_sgd_total', { via: 'card' })).toBe(104); // + the 5 the bank took after the tickets were given back (not the 20 of the hold)
    expect(val(m, 'needs_person', { kind: 'card_hold_problem' })).toBe(1); // and the alarm still shows it
  });

  test('hold problems: each case of zinc\'s own alarms, and a healthy hold is none', () => {
    newDb('holds');
    const hold = (state: string, f: Record<string, string | number | null> = {}) => {
      const row: Record<string, string | number> = { Id: uuid(), UserId: `'made-up-user'`, SubmissionId: uuid(), Date: D(1), Direction: 0, Kind: `'single'`, SavedCardId: uuid(), Amount: 10, FeeSgd: 0, Long: 'false', State: `'${state}'`, CaptureAmount: 0, Attempts: 0, CaptureKey: 0, CreatedAt: ago('1 minute'), UpdatedAt: ago('1 minute'), HeldAt: ago('1 minute'), ActAt: `now() + interval '1 day'`, LastReadAt: ago('1 minute') };
      for (const [k, v] of Object.entries(f)) { if (v === null) delete row[k]; else row[k] = v; }
      return ins('CardHolds', row);
    };
    const healthy = [hold('held'), hold('placing'), hold('unclear'), hold('ending', { EndingAt: ago('5 minutes') }), hold('lost', { FallbackState: `'sending'`, FallbackSince: ago('1 hour') }), hold('captured', { ReleasePending: 'true', CapturedAt: ago('10 minutes') }), hold('held', { FeeCapturedSgd: 1, FeeRefundState: `'due'`, FeeRefundSince: ago('1 hour') })];
    owner('holds', healthy.join('\n'));
    expect(val(read('holds').metrics, 'needs_person', { kind: 'card_hold_problem' })).toBe(0);
    const problems = [
      hold('held', { ActAt: ago('3 hours') }), hold('held', { ActAt: null }), hold('held', { LastReadAt: ago('25 hours'), HeldAt: ago('25 hours') }),
      hold('ending', { EndingAt: ago('16 minutes') }), hold('placing', { CreatedAt: ago('31 minutes') }), hold('unclear', { CreatedAt: ago('31 minutes') }),
      hold('lost', { FallbackState: `'alert'` }), hold('lost', { FallbackState: `'alert_captured'` }), hold('lost', { FallbackState: `'due'`, FallbackSince: ago('3 hours') }),
      hold('lost', { FallbackState: `'failed'`, UpdatedAt: ago('16 minutes') }), hold('captured', { ReleasePending: 'true', CapturedAt: ago('31 minutes') }),
      hold('released', { FallbackReleaseIntent: `'x'`, UpdatedAt: ago('31 minutes') }), hold('held', { FeeCapturedSgd: 1, FeeRefundState: `'alert'` }), hold('held', { FeeCapturedSgd: 1, FeeRefundState: `'due'`, FeeRefundSince: ago('3 hours') }),
    ];
    owner('holds', problems.join('\n'));
    expect(val(read('holds').metrics, 'needs_person', { kind: 'card_hold_problem' })).toBe(problems.length);
  });

  test('a renamed column breaks only its own query: its series are gone, the others stay', () => {
    newDb('renamed');
    owner('renamed', `ALTER TABLE "Withdrawals" RENAME COLUMN "Status" TO "State2"`);
    const { metrics, failed } = read('renamed');
    expect(Object.keys(failed).sort()).toEqual(['snatcherseal_sql_needswithdrawals', 'snatcherseal_sql_withdrawals']);
    expect(metrics.withdrawals).toBeUndefined();
    expect(val(metrics, 'bookings', { status: 'pending' })).toBe(0);
  });
});

// ------------------------------------------------------------------ production runs zinc 1.97.0 (commit cef10dd5)
// Every group of queries needs these columns (= the columns its grant file names, see the test "every granted column is
// needed"). A group that needs a table or column that 1.97.0 does not have stays OFF for production, BY NAME.
describe.skipIf(!haveTools)("production's zinc 1.97.0: which groups can run there", () => {
  const GROUPS = ['bookings', 'groups', 'paynow', 'withdrawals', 'cards'];
  /** table -> columns that a group's grant file names */
  const needs = (group: string) => {
    const text = readFileSync(join(chart, `files/database/grants/${group}.sql`), 'utf8');
    return [...text.matchAll(/GRANT SELECT \(([^)]*)\) ON "(\w+)"/g)].flatMap((m) => m[1]!.split(',').map((c) => ({ table: m[2]!, column: c.trim().replaceAll('"', '') })));
  };
  /** the groups that name a table or column that 1.97.0 does not have, with what is missing */
  let missing: Record<string, string[]> = {};
  beforeAll(() => {
    const a = admin('CREATE DATABASE prod197 OWNER zinc');
    if (a.code !== 0) throw new Error(a.err);
    const s = owner('prod197', readFileSync(join(root, 'gitops/monitoring-database/zinc-1.97.0-schema.sql'), 'utf8'));
    if (s.code !== 0) throw new Error(s.err);
    const have = new Set(csv(owner('prod197', `SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public'`, ['--csv']).out).map((r) => r.c));
    missing = {};
    for (const g of GROUPS) {
      const gone = needs(g).filter((n) => !have.has(`${n.table}.${n.column}`)).map((n) => `${n.table}.${n.column}`);
      if (gone.length) missing[g] = gone;
    }
  });

  test('only the card group needs what 1.97.0 does not have (a new one in this list is a decision)', () => {
    expect(Object.keys(missing)).toEqual(['cards']);
    expect(missing.cards).toContain('CardHolds.State');
    expect(missing.cards).toContain('HoldForeignRefunds.SettledAt');
    expect(missing.cards).toContain('CardCharges.HoldId');
  });
  test("production's list of groups has none of them, and every other group is on it", () => {
    const values = Bun.YAML.parse(readFileSync(join(chart, 'values.yaml'), 'utf8')) as any;
    const prod = values.collect.nitrite.database.groups as string[];
    for (const g of Object.keys(missing)) expect(prod).not.toContain(g);
    expect(prod.sort()).toEqual(GROUPS.filter((g) => !(g in missing)).sort());
  });
  test("production's queries run on 1.97.0 with production's own rights: none fails, 10 kinds of needs_person, nothing made up", () => {
    const on = helm('collect.nitrite.enabled=true');
    const grants = on.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'monitoring-db-grants' && d.metadata.namespace === 'nitrite').data['grants.sql'];
    const g = owner('prod197', `GRANT CONNECT ON DATABASE prod197 TO ${ROLE};\n${grants}`, ['-v', `role=${ROLE}`, '--single-transaction']);
    expect(g.err).toBe('');
    const { metrics, failed } = read('prod197', queriesOf(on, 'nitrite'));
    expect(failed).toEqual({});
    expect(metrics.needs_person!.map((r) => r.labels.kind).sort()).toEqual(NEEDS.filter((k) => !/^card_|^payment_recovery$/.test(k)).sort());
    expect(metrics.card_holds).toBeUndefined();
    expect(val(metrics, 'bookings', { status: 'pending' })).toBe(0);
    expect(val(metrics, 'success_counted')).toBe(0);
  });
  test('the staging queries of the card group really fail there (so the list above is not a guess)', () => {
    const { failed } = read('prod197', stagingQueries.filter((q) => /Card|HoldForeign|PaymentRecoveries/.test(q.sql)));
    expect(Object.keys(failed).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!haveTools)('speed on 100,000 made-up bookings', () => {
  test('every query is under 200 ms, and the plan of each one is shown', () => {
    newDb('big');
    const x = owner('big', `
      INSERT INTO "Bookings" ("Id","Date","Time","UserId","Status","CreatedAt","Direction","Priority","TicketCompletedAt","CancelSource","SubmissionId","PartyId","CompletedAt","Ticket")
      SELECT gen_random_uuid(), ${SGD} + ((i % 400) - 380), '05:00', 'u' || (i % 5000),
        CASE WHEN i % 100000 < 100 THEN 0 WHEN i % 100 = 0 THEN 3 WHEN i % 50 = 0 THEN 4 WHEN i % 40 = 0 THEN 5 WHEN i % 997 = 0 THEN 7 ELSE 2 END,
        now() - (i || ' minutes')::interval, i % 2, i % 20 = 0,
        CASE WHEN i % 100 <> 0 THEN now() - (i || ' minutes')::interval END, CASE WHEN i % 7 = 0 THEN 1 END,
        CASE WHEN i % 3 = 0 THEN gen_random_uuid() END, CASE WHEN i % 11 = 0 THEN gen_random_uuid() END, now() - (i || ' minutes')::interval, CASE WHEN i % 100 <> 0 THEN 't.pdf' END
      FROM generate_series(1, 100000) i;
      INSERT INTO "PayNowOrders" ("Id","UserId","Amount","Currency","Status","ExpiresAt","PayeeLegalName","PayeePhone","CreatedAt","UpdatedAt","PaidAt","PaidAmount")
        SELECT gen_random_uuid(), 'u', 10, 'SGD', CASE WHEN i % 500 = 0 THEN 0 ELSE 1 END, now() - (i || ' minutes')::interval, 'n', 'p', now(), now(), now(), 10 FROM generate_series(1, 40000) i;
      INSERT INTO "CardHolds" ("Id","UserId","SubmissionId","Date","Direction","Kind","SavedCardId","Amount","FeeSgd","Long","State","CaptureAmount","Attempts","CaptureKey","CreatedAt","UpdatedAt")
        SELECT gen_random_uuid(), 'u', gen_random_uuid(), ${SGD}, 0, 'single', gen_random_uuid(), 10, 0, false, CASE WHEN i % 1000 = 0 THEN 'held' ELSE 'released' END, 0, 0, 0, now(), now() FROM generate_series(1, 30000) i;
      INSERT INTO "CardCharges" ("Id","BookingId","SavedCardId","UserId","Amount","State","CapturedAmount","ReconcileAttempts","CreatedAt","UpdatedAt")
        SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'u', 10, CASE WHEN i % 1000 = 0 THEN 3 ELSE 6 END, 10, 0, now(), now() FROM generate_series(1, 60000) i;
      INSERT INTO "CardRefunds" ("Id","CardChargeId","BookingId","UserId","Amount","Status","Attempts","Generation","CreatedAt","UpdatedAt")
        SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'u', 10, CASE WHEN i % 1000 = 0 THEN 4 ELSE 3 END, 0, 0, now(), now() FROM generate_series(1, 20000) i;
      INSERT INTO "PayNowRefunds" ("Id","BookingId","OrderId","UserId","Amount","Reason","Status","PayeeLegalName","PayeePhone","Generation","Attempts","CreatedAt","UpdatedAt")
        SELECT gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'u', 10, 0, CASE WHEN i % 1000 = 0 THEN 4 ELSE 2 END, 'n', 'p', 0, 0, now(), now() FROM generate_series(1, 10000) i;
      INSERT INTO "Withdrawals" ("Id","CreatedAt","Status","Amount","PayNowNumber","WalletId")
        SELECT gen_random_uuid(), now(), CASE WHEN i % 1000 = 0 THEN 5 ELSE 1 END, 5, '0', gen_random_uuid() FROM generate_series(1, 10000) i;
      INSERT INTO "BookingCancellations" ("Id","CreatedAt","Publishes","ConfirmedAt") SELECT gen_random_uuid(), now(), 1, now() FROM generate_series(1, 20000) i;
      INSERT INTO "GuaranteedGroups" ("Id","QuoteId","UserId","Status","Mode","PaymentMethod","Direction","Date","Time","People","FeeSgd","ChanceAll","ChancePartial","PerPerson","ExpectedCostSgd","ReserveSgd","ModelVersion","RulesVersion","QuotedAt","CutStartAt","CutFloorAt","CreatedAt","Estimated","FeeKeptSgd","FeeLostSgd","HandBackCostSgd","RefundCostSgd","PnlSgd","ClosedAt")
        SELECT gen_random_uuid(), gen_random_uuid(), 'u', CASE WHEN i % 5 = 0 THEN 'cut' ELSE 'completed' END, 0, 0, 0, ${SGD}, '05:00', 2, 1, 0.5, 0.5, '{0.5,0.5}', 1, 1, 'm', 'r', now(), now(), now(), now(), false, 0, 0, 0, 0, -1, now() FROM generate_series(1, 20000) i;
      INSERT INTO "GuaranteeSettings" ("Id","Stopped") VALUES (1,false);
      ANALYZE "Bookings", "PayNowOrders", "CardHolds", "CardCharges", "CardRefunds", "PayNowRefunds", "Withdrawals", "BookingCancellations", "GuaranteedGroups";`);
    expect(x.err).toBe('');
    const report: string[] = [];
    for (const q of stagingQueries) {
      const run = () => reader('big', `EXPLAIN (ANALYZE, TIMING OFF, FORMAT TEXT) ${q.sql}`);
      run(); // once to warm up, as the second minute of a running reader
      const r = run();
      expect(r.code, `${q.query}: ${r.err}`).toBe(0);
      const ms = Number(/Execution Time: ([\d.]+) ms/.exec(r.out)![1]);
      report.push(`${q.query}: ${ms} ms`);
      expect(ms, q.query).toBeLessThan(200);
    }
    console.log(report.join('\n'));
    const total = csv(owner('big', `SELECT count(*) AS n FROM "Bookings"`, ['--csv']).out)[0]!.n;
    expect(total).toBe('100000');
  }, 300_000);
});
