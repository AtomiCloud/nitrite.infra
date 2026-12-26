// How much may be spent on ETS and night trains. Up to RM 140 / 150 / 150 / 150 (a ticket, a day, 7 days, in all) always;
// above that only on staging, only while every program there talks to the play KTMB, and only while nothing of the old real buyer
// or reader has a pod in git. Two places have the numbers: zinc (RM) and the pods (sen).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const yaml = (f: string) => Bun.YAML.parse(read(f)) as any;
const PLAY = 'http://play-ktmb.nitrite-staging.svc:8080';
const NAMES = ['Ticket', 'Day', 'Week', 'Total'] as const;
const LOW = [140, 150, 150, 150];

// mayLack: zinc may name none of the four. Only production, until its zinc has the engine: some of them is always wrong
type Env = { name: string; zinc: any[]; ets?: any; pods: any[]; mayLack?: boolean };
const four = (get: (n: string) => unknown) => NAMES.map((n) => (get(n) === undefined || get(n) === null || get(n) === '' ? NaN : Number(get(n))));
/** Everything that is wrong, in words. Nothing wrong = []. */
const wrong = ({ name, zinc, ets, pods, mayLack }: Env): string[] => {
  const out: string[] = [];
  // zinc's program and its migration job have a copy each: every copy counts
  const lists: [string, number[]][] = zinc.map((s, i) => [`zinc ${i}`, four((n) => s?.Booking?.TrainBuying?.[`Ceiling${n}`])]);
  if (ets) lists.push(['pods', four((n) => ets.settings?.[`ATOMI_ETS__LIMITS__${n.toUpperCase()}`]).map((sen) => sen / 100)]);
  for (const [who, l] of lists) if (!(mayLack && l.every(Number.isNaN))) l.forEach((x, i) => !(x > 0) && out.push(`${name}: ${who} has no limit ${NAMES[i]}`));
  // zinc says yes and the pods say no = a seat is held and given back again and again
  const own = lists.find(([w]) => w === 'pods')?.[1];
  for (const [who, l] of lists) l.forEach((x, i) => own && x > own[i]! && out.push(`${name}: ${who} allows more than the pods, ${NAMES[i]}`));
  // zinc's own limits (left out = 140 / 150 / 150 / 150) count as well while no page has saved others
  zinc.forEach((s, i) => lists.push([`zinc ${i} Max`, four((n) => s?.Booking?.TrainBuying?.[`Max${n}`])]));
  if (!lists.some(([, l]) => l.some((x, i) => x > LOW[i]!))) return out;
  if (name !== 'staging') out.push(`${name}: above the low limits, never here`);
  if (ets?.ktmbUrl !== PLAY) out.push(`${name}: above the low limits, but the KTMB is not the play one`);
  for (const p of pods) if (oldReal(p) && p.spec?.replicas !== 0) out.push(`${name}: above the low limits, but ${p.metadata.name} of the real KTMB has pods`);
  return out;
};
// The buyer and the reader of the real KTMB are started by hand and were never in git. If they ever come: by their label or name.
// The new pods have the name ets-buyer too, but no label `app`.
const oldReal = (d: any) => /^(Deployment|StatefulSet|DaemonSet|Job|CronJob|Pod|ReplicaSet)$/.test(d.kind) && (/^ets-(buyer|reader|fares)/.test(d.metadata?.labels?.app ?? '') || /^ets-(reader|fares)/.test(d.metadata?.name ?? ''));

const git = (glob: string) => [...new Bun.Glob(glob).scanSync({ cwd: root })].flatMap((f) => docsOf(read(f)));
const copies = (v: any) => [v.appSettings, v.api?.appSettings, v.migration?.appSettings];
const now = (name: string): Env =>
  name === 'staging'
    ? { name, zinc: copies(yaml('gitops/nitrite-staging/values/zinc.yaml')), ets: yaml('gitops/nitrite-staging/values/ets.yaml'), pods: git('gitops/nitrite-staging/**/*.yaml') }
    : { name, zinc: copies(yaml('gitops/nitrite/values/zinc.yaml')), pods: git('gitops/nitrite/**/*.yaml'), mayLack: true };

test('today: staging names all limits, production all or none, and none is too high', () => {
  for (const e of ['staging', 'production']) expect(wrong(now(e))).toEqual([]);
});

const zinc = (...l: (number | undefined)[]) => ({ Booking: { TrainBuying: Object.fromEntries(NAMES.map((n, i) => [`Ceiling${n}`, l[i]])) } });
const pods = (...sen: number[]) => Object.fromEntries(NAMES.map((n, i) => [`ATOMI_ETS__LIMITS__${n.toUpperCase()}`, String(sen[i])]));
const high = (over: Partial<Env> = {}): Env => ({ name: 'staging', zinc: [zinc(200, 300, 500, 500)], ets: { ktmbUrl: PLAY, settings: pods(20000, 30000, 50000, 50000) }, pods: [], ...over });

test('higher is allowed with the play KTMB on staging, and red for each other reason', () => {
  const real = (replicas?: number) => ({ kind: 'Deployment', metadata: { name: 'ets-buyer', labels: { app: 'ets-buyer' } }, spec: { replicas } });
  expect(wrong(high())).toEqual([]);
  expect(wrong({ name: 'production', mayLack: true, zinc: [{}, zinc(140, 150, 150, 150)], pods: [] })).toEqual([]);
  expect(wrong(high({ pods: [real(0)] }))).toEqual([]);
  for (const [e, why] of [
    [high({ ets: { ktmbUrl: 'https://online-api.ktmb.com.my', settings: pods(14000, 15000, 15000, 15000) } }), 'not the play one'],
    [high({ zinc: [zinc(140, 150, 150, 150)], ets: { ktmbUrl: 'https://online-api.ktmb.com.my', settings: pods(14000, 15000, 15000, 15001) } }), 'not the play one'], // the pods' own limits alone
    [high({ zinc: [zinc(140, 150, 150, 150), zinc(140, 150, 151, 150)], ets: { settings: pods(14000, 15000, 15000, 15000) } }), 'not the play one'], // one copy of zinc's alone
    [high({ pods: [real(1)] }), 'has pods'],
    [high({ pods: [real()] }), 'has pods'], // left out = 1
    [high({ pods: [{ kind: 'Pod', metadata: { name: 'ets-reader' }, spec: {} }] }), 'has pods'],
    [high({ name: 'production' }), 'never here'],
    [high({ ets: { ktmbUrl: PLAY, settings: pods(20000, 30000, 49999, 50000) } }), 'allows more than the pods, Week'],
    [{ name: 'production', zinc: [{ Booking: { TrainBuying: { ...zinc(140, 150, 150, 150).Booking.TrainBuying, MaxDay: 151 } } }], pods: [] }, 'never here'],
    [high({ zinc: [zinc(140, 150, undefined, 150)] }), 'no limit Week'],
    [high({ zinc: [{}] }), 'no limit Ticket'],
    [high({ name: 'production', mayLack: true }), 'never here'],
    [{ name: 'production', mayLack: true, zinc: [zinc(140, 150, undefined, 150)], pods: [] }, 'no limit Week'],
    [high({ ets: { ktmbUrl: PLAY, settings: {} } }), 'pods has no limit Total'],
  ] as const) {
    const w = wrong(e);
    expect([why, w.some((x) => x.includes(why))]).toEqual([why, true]);
  }
});

const helm = Bun.which('helm');
test.skipIf(!helm)('every pod that holds or pays has the same four limits', () => {
  const file = join(root, 'gitops/nitrite-staging/values/ets.yaml');
  const want = yaml('gitops/nitrite-staging/values/ets.yaml').settings;
  const seen: string[] = [];
  for (const chart of ['ets', 'reserver']) {
    const r = Bun.spawnSync([helm!, 'template', 'ets', join(root, 'gitops/charts', chart), '-n', 'nitrite-staging', '-f', file]);
    for (const d of docsOf(r.stdout.toString()).filter((x) => x.kind === 'Deployment' && !['play-ktmb', 'ets-poller'].includes(x.metadata.name))) {
      const env = Object.fromEntries(d.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
      expect([d.metadata.name, Object.fromEntries(Object.keys(want).map((k) => [k, env[k]]))]).toEqual([d.metadata.name, want]);
      seen.push(d.metadata.name);
    }
  }
  expect(seen).toEqual(expect.arrayContaining(['ets-buyer', 'ets-recoverer', 'ets-reserver']));
});
