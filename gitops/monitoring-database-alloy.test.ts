// The REAL Alloy image reads a throw-away zinc database with the chart's rendered queries and connection string, and
// writes to a REAL VictoriaMetrics; we then ask VictoriaMetrics. Proves the end: the final names and labels, no id in
// any label, the read-only session, and that a broken query or a lost database is VISIBLE (never a quiet 0).
//   bun test gitops/monitoring-database-alloy.test.ts          (needs docker and helm; skipped without, never in CI)
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = resolve(import.meta.dir, '..');
const chart = join(root, 'gitops/charts/monitoring');
const sh = (cmd: string[], input?: string) => {
  const p = Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', stdin: input === undefined ? undefined : Buffer.from(input) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};
const have = sh(['docker', 'version']).code === 0 && sh(['helm', 'version']).code === 0;
if (!have && process.env.CI) throw new Error('monitoring-database-alloy: CI must run this test (needs docker and helm)');
if (!have) console.warn('monitoring-database-alloy: skipped (needs docker and helm)');

const tag = `mdb-alloy-${process.pid}`;
const pg = `${tag}-pg`, vm = `${tag}-vm`, alloy = `${tag}-alloy`;
const ROLE = 'monitoring_ro';
let dir = '';
const admin = (db: string, sql: string, user = 'postgres', pw = 'pw') => sh(['docker', 'exec', '-i', '-e', `PGPASSWORD=${pw}`, pg, 'psql', '-h', '127.0.0.1', '-U', user, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1'], sql);
const query = async (q: string): Promise<{ metric: Record<string, string>; value: number }[]> => {
  const port = sh(['docker', 'port', vm, '8428/tcp']).out.trim().split('\n')[0]!.split(':').pop();
  const j: any = await fetch(`http://127.0.0.1:${port}/api/v1/query?query=${encodeURIComponent(q)}`).then((r) => r.json(), () => ({ data: { result: [] } }));
  return j.data.result.map((r: any) => ({ metric: r.metric, value: Number(r.value[1]) }));
};
const until = async (f: () => Promise<boolean>, s = 90) => { for (let i = 0; i < s * 2; i++) { if (await f()) return true; await Bun.sleep(500); } return false; };

beforeAll(async () => {
  if (!have) return;
  const r = sh(['helm', 'template', 'monitoring', chart, '-n', 'monitoring']);
  if (r.code !== 0) throw new Error(r.err);
  const docs = docsOf(r.out);
  const cm = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy').data;
  const grants = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'monitoring-db-grants').data['grants.sql'];
  const image = docs.find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy').spec.template.spec.containers[0].image;
  const dsn = (docs.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'zinc-db-nitrite-staging').spec.target.template.data.DSN as string)
    .replace('{{ .password }}', 'mpw').replace('zinc-maindb-rw.nitrite-staging.svc.cluster.local', pg).replace('sslmode=require', 'sslmode=disable').replace('/nitrite-zinc?', '/zinc?');

  sh(['docker', 'network', 'create', tag]);
  expect(sh(['docker', 'run', '-d', '--name', pg, '--network', tag, '-e', 'POSTGRES_PASSWORD=pw', '--tmpfs', '/var/lib/postgresql/data:size=1g', 'postgres:17-alpine', '-c', 'fsync=off']).code).toBe(0);
  for (let i = 0; i < 60; i++) { if (sh(['docker', 'exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres']).code === 0) break; await Bun.sleep(1000); }
  await Bun.sleep(1500);
  const a = admin('postgres', `CREATE ROLE zinc LOGIN PASSWORD 'zpw'; CREATE ROLE ${ROLE} LOGIN PASSWORD 'mpw' CONNECTION LIMIT 10 NOINHERIT; CREATE DATABASE zinc OWNER zinc;`);
  if (a.code !== 0) throw new Error(a.err);
  const s = admin('zinc', readFileSync(join(root, 'gitops/monitoring-database/zinc-schema.sql'), 'utf8'), 'zinc', 'zpw');
  if (s.code !== 0) throw new Error(s.err);
  const g = sh(['docker', 'exec', '-i', '-e', 'PGPASSWORD=zpw', pg, 'psql', '-h', '127.0.0.1', '-U', 'zinc', '-d', 'zinc', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `role=${ROLE}`], `GRANT CONNECT ON DATABASE zinc TO ${ROLE};\n${grants}`);
  if (g.code !== 0) throw new Error(g.err);
  const seed = admin('zinc', `
    INSERT INTO "Bookings" ("Id","Date","Time","UserId","Status","CreatedAt","Direction","Priority","TicketCompletedAt")
      SELECT gen_random_uuid(), (now() AT TIME ZONE 'Asia/Singapore')::date + (i % 3), '05:00', 'made-up-user-' || i, CASE WHEN i < 4 THEN 0 ELSE 2 END, now() - interval '2 hours', i % 2, i = 1,
        CASE WHEN i >= 4 THEN now() - interval '1 day' END FROM generate_series(1, 10) i;
    INSERT INTO "Withdrawals" ("Id","CreatedAt","Status","Amount","PayNowNumber","WalletId") VALUES (gen_random_uuid(), now(), 0, 5, '0', gen_random_uuid());
    INSERT INTO "GuaranteeSettings" ("Id","Stopped") VALUES (1, false);`, 'zinc', 'zpw');
  if (seed.code !== 0) throw new Error(seed.err);

  expect(sh(['docker', 'run', '-d', '--name', vm, '--network', tag, '-p', '127.0.0.1::8428', 'victoriametrics/victoria-metrics:v1.156.0', '-retentionPeriod=1d', '-storageDataPath=/tmp/vm']).code).toBe(0);

  dir = mkdtempSync(join(tmpdir(), 'monitoring-database-'));
  chmodSync(dir, 0o755);
  const alloyText = (cm['database.tpl.alloy'] as string).replaceAll('scrape_interval = "1m"', 'scrape_interval = "5s"').replace('scrape_timeout  = "30s"', 'scrape_timeout  = "4s"');
  writeFileSync(join(dir, 'database.alloy'), alloyText);
  // a test-only query: what the session of the connection string really is
  const probe = `\nsnatcherseal_sql_probe:\n  query: "SELECT current_setting('default_transaction_read_only') AS ro, current_setting('statement_timeout') AS st, 1::float8 AS probe_one"\n  metrics:\n    - ro: { usage: LABEL }\n    - st: { usage: LABEL }\n    - probe_one: { usage: GAUGE }\n`;
  writeFileSync(join(dir, 'zinc-nitrite-staging.yaml'), (cm['zinc-nitrite-staging.yaml'] as string) + probe);
  // the two ends: where the chart's `store` relabel would be, and where the numbers go
  writeFileSync(join(dir, 'ends.alloy'), `prometheus.relabel "store" {\n\tforward_to = [prometheus.remote_write.vm.receiver]\n\trule {\n\t\taction = "keep"\n\t\tsource_labels = ["namespace"]\n\t\tregex = "nitrite-staging|monitoring"\n\t}\n}\n\nprometheus.remote_write "vm" {\n\tendpoint { url = "http://${vm}:8428/api/v1/write" }\n}\n`);
  const run = sh(['docker', 'run', '-d', '--name', alloy, '--network', tag, '-v', `${dir}:/etc/alloy:ro`, '-e', `ZINC_DB_NITRITE_STAGING=${dsn}`, '-e', 'ALLOY_PASSWORD=x', image, 'run', '/etc/alloy', '--storage.path=/tmp/alloy', '--server.http.listen-addr=0.0.0.0:12345', '--disable-reporting']);
  if (run.code !== 0) throw new Error(run.err);
  await until(async () => (await query('snatcherseal_bookings')).length >= 12);
}, 240_000);

afterAll(() => {
  if (!have || process.env.KEEP) return;
  for (const c of [alloy, vm, pg]) sh(['docker', 'rm', '-f', '-v', c]);
  sh(['docker', 'network', 'rm', tag]);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!have)('real Alloy + real VictoriaMetrics', () => {
  test('the final names, from the reader, with the label namespace', async () => {
    const names = (await query('{namespace="nitrite-staging",__name__=~"snatcherseal_.*"}')).map((r) => r.metric.__name__!);
    for (const n of ['bookings', 'queue_oldest_seconds', 'bookings_buying_stuck', 'tickets_bought_total', 'success_counted', 'needs_person', 'guaranteed_groups', 'guarantee_stopped', 'withdrawals', 'card_holds', 'card_held_sgd', 'money_in_sgd_total', 'database_up', 'database_scrape_error', 'database_read_seconds', 'together_groups', 'queue_bookings']) {
      expect(names, n).toContain(`snatcherseal_${n}`);
    }
    expect(names.filter((n) => n.includes('_sql_'))).toEqual([]);
  });
  test('the numbers are the rows', async () => {
    const v = async (q: string) => (await query(q))[0]?.value;
    expect(await v('snatcherseal_bookings{status="pending"}')).toBe(3);
    expect(await v('snatcherseal_bookings{status="completed"}')).toBe(7);
    expect(await v('snatcherseal_tickets_bought_total')).toBe(7);
    expect(await v('snatcherseal_bookings_boosted{state="ever"}')).toBe(1);
    expect(await v('snatcherseal_withdrawals{status="pending"}')).toBe(1);
    expect(await v('snatcherseal_guarantee_stopped')).toBe(0);
    expect((await query('snatcherseal_needs_person')).length).toBe(15);
    expect(await v('snatcherseal_database_up')).toBe(1);
    expect(await v('snatcherseal_database_scrape_error')).toBe(0);
    const read = (await query('snatcherseal_database_read_seconds'))[0]!.value;
    expect(Math.abs(Date.now() / 1000 - read)).toBeLessThan(60);
  });
  test('labels: only the declared ones (+ namespace, job, instance); never an id, a name or a server address', async () => {
    const all = await query('{namespace="nitrite-staging",job="zinc-database",__name__=~"snatcherseal_.*"}');
    const allowed = new Set(['__name__', 'namespace', 'job', 'instance', 'status', 'state', 'kind', 'via', 'result', 'direction', 'date', 'ro', 'st']);
    for (const r of all) for (const k of Object.keys(r.metric)) expect(allowed.has(k), `${r.metric.__name__} has the label ${k}`).toBe(true);
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/made-up-user/);
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/);
    expect(text).not.toContain(pg);
  });
  test('the session of the connection string works in the real reader: read-only, with the time limit', async () => {
    const p = await query('snatcherseal_probe_one');
    expect(p[0]!.metric.ro).toBe('on');
    expect(p[0]!.metric.st).toBe('3s');
  });
  test('a query that breaks (a renamed column) is VISIBLE: error flag, its series gone, the others stay', async () => {
    expect(admin('zinc', `ALTER TABLE "Withdrawals" RENAME COLUMN "Status" TO "State2"`, 'zinc', 'zpw').code).toBe(0);
    expect(await until(async () => (await query('snatcherseal_database_scrape_error'))[0]?.value === 1, 60)).toBe(true);
    expect(await until(async () => (await query('snatcherseal_withdrawals')).length === 0, 60)).toBe(true);
    expect((await query('snatcherseal_needs_person{kind="withdrawal_manual"}')).length).toBe(0);
    expect((await query('snatcherseal_bookings{status="pending"}'))[0]!.value).toBe(3);
    expect((await query('snatcherseal_database_up'))[0]!.value).toBe(1);
  }, 150_000);
  test('a database that is gone is VISIBLE: database_up = 0 and every number is gone, none is 0', async () => {
    sh(['docker', 'stop', '-t', '1', pg]);
    expect(await until(async () => (await query('snatcherseal_database_up'))[0]?.value === 0, 60)).toBe(true);
    expect(await until(async () => (await query('snatcherseal_bookings')).length === 0, 60)).toBe(true);
    expect((await query('snatcherseal_needs_person')).length).toBe(0);
  }, 150_000);
});

// ------------------------------------------------------------------ the FINAL file, as rendered, nothing patched
// Everything above changes the scrape interval and puts our own ends on it. Here the whole rendered configuration
// (what the Argo app puts in /etc/alloy: collect, redact, counters, database, queries) is started in the real image
// exactly as the chart renders it, once for staging alone and once with production's switch turned on. It must load:
// a component that does not build (a scrape_timeout longer than its interval, a DSN Alloy cannot parse) stops Alloy.
describe.skipIf(!have)('the whole rendered configuration starts, unpatched', () => {
  for (const [label, set] of [['staging only', []], ['with production switched on', ['--set', 'collect.nitrite.enabled=true']]] as const) {
    test(label, async () => {
      const r = sh(['helm', 'template', 'monitoring', chart, '-n', 'monitoring', ...set]);
      expect(r.code, r.err).toBe(0);
      const docs = docsOf(r.out);
      const cm = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy').data as Record<string, string>;
      const sts = docs.find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy').spec.template.spec.containers[0];
      const d2 = mkdtempSync(join(tmpdir(), 'monitoring-final-'));
      chmodSync(d2, 0o755);
      for (const [k, v] of Object.entries(cm)) writeFileSync(join(d2, k), v);
      // no cluster here: a made-up service account, so that the Kubernetes parts BUILD (they cannot connect, that is all)
      const sa = join(d2, '..', `${tag}-sa-${label.startsWith('with') ? 'prod' : 'stg'}`);
      mkdirSync(sa, { recursive: true });
      chmodSync(sa, 0o755);
      writeFileSync(join(sa, 'token'), 'made-up-token');
      const pem = sh(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=made-up', '-days', '1', '-keyout', '/dev/null']);
      expect(pem.code, pem.err).toBe(0);
      writeFileSync(join(sa, 'ca.crt'), pem.out);
      for (const x of ['token', 'ca.crt']) chmodSync(join(sa, x), 0o644);
      const name = `${tag}-final-${label.startsWith('with') ? 'prod' : 'stg'}`;
      // every variable the pod gets: a made-up value (a connection string that parses, for the databases)
      const env = sts.env.flatMap((e: any) => ['-e', `${e.name}=${e.name.startsWith('ZINC_DB_') ? 'postgresql://monitoring_ro:x@127.0.0.1:1/zinc?sslmode=disable' : 'x'}`]);
      const up = sh(['docker', 'run', '-d', '--name', name, '-v', `${d2}:/etc/alloy:ro`, '-v', `${sa}:/var/run/secrets/kubernetes.io/serviceaccount:ro`, '-e', 'KUBERNETES_SERVICE_HOST=127.0.0.1', '-e', 'KUBERNETES_SERVICE_PORT=1', ...env, sts.image, ...sts.args.map((a: string) => a.replace('--storage.path=/data', '--storage.path=/tmp/alloy'))]);
      expect(up.code, up.err).toBe(0);
      try {
        await Bun.sleep(20_000);
        const state = sh(['docker', 'inspect', '-f', '{{.State.Running}}', name]).out.trim();
        const logs = sh(['docker', 'logs', name]);
        const all = `${logs.out}${logs.err}`;
        const bad = all.split('\n').filter((l) => /failed to evaluate config|Failed to build component|could not perform the initial load|level=error.*(config|build)/i.test(l));
        expect(bad).toEqual([]);
        expect(state).toBe('true');
        expect(all).toContain('finished node evaluation');
        // our two readers are among the components that were built
        expect(all).toContain('prometheus.exporter.postgres');
      } finally {
        sh(['docker', 'rm', '-f', '-v', name]);
        rmSync(d2, { recursive: true, force: true });
        rmSync(sa, { recursive: true, force: true });
      }
    }, 90_000);
  }
});
