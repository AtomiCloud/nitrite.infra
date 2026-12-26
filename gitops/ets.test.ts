// The pods of the ETS and night trains with a play KTMB (gitops/charts/ets + gitops/charts/reserver), staging only.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const yaml = (f: string) => Bun.YAML.parse(read(f)) as any;
const file = 'gitops/nitrite-staging/values/ets.yaml';
const values = yaml(file);
const PLAY = 'http://play-ktmb.nitrite-staging.svc:8080';
const helm = Bun.which('helm');
const render = (chart: string, set: string[] = [], ns = 'nitrite-staging') => {
  const r = Bun.spawnSync([helm!, 'template', 'ets', join(root, 'gitops/charts', chart), '-n', ns, '-f', join(root, file), ...set.flatMap((s) => ['--set', s])]);
  return { ok: r.success, err: r.stderr.toString(), docs: r.success ? docsOf(r.stdout.toString()) : [] };
};
const both = (...set: string[]) => ['ets', 'reserver'].flatMap((c) => {
  const r = render(c, set);
  expect(r.err).toBe('');
  return r.docs;
});
const pods = (docs: any[]) => Object.fromEntries(docs.filter((d) => d.kind === 'Deployment').map((d) => [d.metadata.name, d]));
const env = (d: any) => Object.fromEntries(d.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value ?? e.valueFrom.secretKeyRef]));
const on = ['enabled=true']; // with the release and the train types of the file
const NAMES = ['ets-buyer', 'ets-counter', 'ets-enricher', 'ets-poller', 'ets-recoverer', 'ets-reserver', 'ets-returner', 'play-ktmb'];

test('on, the play KTMB only, and nothing of it in production', () => {
  expect(values).toMatchObject({ enabled: true, ktmbUrl: PLAY, accounts: [{ loginKey: 'play', number: '1' }], line: 'ets' });
  for (const f of ['gitops/nitrite/values/ets.yaml', 'gitops/nitrite/secrets/ets']) expect(existsSync(join(root, f))).toBe(false);
  expect(read('gitops/clusters/raichu-emerald/nitrite.yaml')).not.toMatch(/charts\/ets|play-ktmb/);
});

// Staging and production run as the same landscape, so no program can tell them apart: this is the wall.
const playIn = (text: string) => /play-?ktmb|ktmb[^\s"']*\.svc\b|charts\/ets\b/i.test(text);
test('production never names a play KTMB, in no file', () => {
  const files = [...new Bun.Glob('gitops/nitrite/**/*').scanSync({ cwd: root }), 'gitops/clusters/raichu-emerald/nitrite.yaml'];
  expect(files.length).toBeGreaterThan(20);
  expect(files.filter((f) => playIn(read(f)))).toEqual([]);
  for (const bad of ['ktmbUrl: http://play-ktmb.nitrite-staging.svc:8080', 'ATOMI_PLAYKTMB__ALLOWED', 'apiUrl: "http://my-ktmb.other.svc"', 'path: gitops/charts/ets']) expect([bad, playIn(bad)]).toEqual([bad, true]);
  expect(playIn('ktmbUrl: https://online-api.ktmb.com.my')).toBe(false);
});

test('the switch: the refund job covers the same train types first, else a customer without a seat never gets the money back', () => {
  const helium = yaml('gitops/nitrite-staging/values/helium.yaml');
  const sorted = (t?: string) => (t ?? '').split(',').filter(Boolean).sort();
  const refunds = (h: any) => (h.refunder.enabled && Bun.semver.order(h.refunder.image.tag.slice(1), '1.31.0') >= 0 ? sorted(h.refunder.appSettings.zinc?.refundTrainTypes) : []);
  // more is right (a type the pods stopped may still have an open order), fewer never; also while the pods are off
  const missing = (pods: string, h: any) => sorted(pods).filter((t) => !refunds(h).includes(t));
  expect(missing(values.ets.trainTypes, helium)).toEqual([]);
  expect(yaml('gitops/nitrite/values/helium.yaml').refunder.appSettings?.zinc?.refundTrainTypes).toBeUndefined(); // production sells the Shuttle only
  // the rule itself, today
  const job = (tag: string, types?: string) => ({ refunder: { enabled: true, image: { tag }, appSettings: { zinc: { refundTrainTypes: types } } } });
  expect(refunds(job('v1.32.1', 'night,ets'))).toEqual(['ets', 'night']);
  expect(refunds(job('v1.29.0', 'ets,night'))).toEqual([]); // that release does not know the setting
  expect(refunds(job('v1.32.1'))).toEqual([]);
  expect(missing('ets', job('v1.32.1', 'ets,night'))).toEqual([]);
  expect(missing('ets,night', job('v1.32.1', 'ets'))).toEqual(['night']);
});

// Two lists of zinc say who may order. In only one of them = refused, or paid and never bought.
const list = (patches: string, name: string) => (Bun.YAML.parse(patches) as any[]).map((p) => p.value).filter((v) => new RegExp(`^ATOMI_${name}__\\d+$`, 'i').test(v?.secretKey ?? ''))
  .map((v) => ({ n: Number(v.secretKey.match(/\d+$/)[0]), from: JSON.stringify([v.sourceRef, v.remoteRef]) })).sort((a, b) => a.n - b.n);
const sameBuyers = (patches: string) => { const [a, b] = [list(patches, 'Ets__Buying__UserIds'), list(patches, 'Booking__OtherTrainAccounts')]; return a.length > 0 && a.every((x, i) => x.n === i) && Bun.deepEquals(a, b); };
test('who may order: both lists of zinc are the same, and no id stands in this repo', () => {
  const zinc = yaml('gitops/nitrite-staging/secrets/zinc/kustomization.yaml').patches.find((p: any) => p.target.name === 'zinc').patch as string;
  expect(sameBuyers(zinc)).toBe(true);
  expect(sameBuyers(zinc.replace(/OtherTrainAccounts__1/, 'Other'))).toBe(false); // one is missing
  expect(sameBuyers(zinc.replace(/(OtherTrainAccounts__1.*)STAFF_TEST/, '$1SOMEBODY'))).toBe(false); // another person
  for (const f of ['gitops/nitrite-staging/values/zinc.yaml', 'gitops/nitrite/values/zinc.yaml']) expect(read(f)).not.toMatch(/OtherTrainAccounts|UserIds/i);
});

// The first zinc that may sell them: its SECOND release with the booking engine. Not released yet: no number = nothing may be sold = red on purpose.
const ENGINE_ZINC = '';
const newEnough = (tag: string, least: string) => least !== '' && Bun.semver.order(tag.split('@')[0]!, least) >= 0; // a tag may carry its digest
const maySell = (s: any, pods: any, tag: string, least: string) => s.Booking?.OtherTrainTypes !== true || (newEnough(tag, least) && s.Ets?.Enabled === true && s.Ets?.Buying?.Enabled === true && pods.enabled === true);
test('zinc sells other trains only while they can be bought: a zinc with the engine, buying on, the pods enabled; production never', () => {
  const v = yaml('gitops/nitrite-staging/values/zinc.yaml');
  for (const s of [v.appSettings, v.api.appSettings, v.migration.appSettings]) for (const tag of [v.api.image.tag, v.migration.image.tag]) expect(maySell(s, values, tag, ENGINE_ZINC)).toBe(true);
  expect(read('gitops/nitrite/values/zinc.yaml') + read('gitops/nitrite/secrets/zinc/externalsecret.yaml')).not.toMatch(/OtherTrain(Types|Accounts)/i);
  const s = (sell: boolean, buy: boolean) => ({ Booking: { OtherTrainTypes: sell }, Ets: { Enabled: true, Buying: { Enabled: buy } } });
  const [y, n] = [{ enabled: true }, { enabled: false }];
  expect([maySell(s(true, true), y, '1.9.0@sha256:0', '1.9.0'), maySell(s(false, false), n, '1.8.0', '1.9.0')]).toEqual([true, true]);
  expect([maySell(s(true, false), y, '1.9.0', '1.9.0'), maySell(s(true, true), n, '1.9.0', '1.9.0')]).toEqual([false, false]);
  expect([maySell(s(true, true), y, '1.8.9', '1.9.0'), maySell(s(true, true), y, '1.9.0', '')]).toEqual([false, false]);
});

// read as the website reads it (parseFlag in nitrite.argon)
const flag = (v: unknown) => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
// The first website whose train list shows the price in S$. Not released yet: no number = red on purpose.
const LIST_WEBSITE = '';
const websiteMay = (env: any, tag: string, pods: any, sells = true, least = '1.90.0') => !flag(env.ETS_ENGINE) || (pods.enabled === true && sells && flag(env.ETS_ENABLED) && newEnough(tag.slice(1), least));
test('the website sends orders to these pods only while they are on; production never', () => {
  const [stg, prod] = ['gitops/nitrite-staging/values/argon.yaml', 'gitops/nitrite/values/argon.yaml'].map(yaml);
  expect(websiteMay(stg.env, stg.image.tag, values, yaml('gitops/nitrite-staging/values/zinc.yaml').appSettings.Booking.OtherTrainTypes === true, LIST_WEBSITE)).toBe(true);
  expect(prod.env.ETS_ENGINE).toBeUndefined(); // staging builds on this file
  const on = { ETS_ENABLED: 'true', ETS_ENGINE: 'true' };
  expect(websiteMay(on, 'v1.90.0', { enabled: true })).toBe(true);
  expect(websiteMay({ ETS_ENABLED: 'true' }, 'v1.89.9', { enabled: false })).toBe(true);
  expect(websiteMay(on, 'v1.90.0', { enabled: false })).toBe(false);
  expect(websiteMay(on, 'v1.89.9', { enabled: true })).toBe(false);
  expect(websiteMay(on, 'v1.90.0', { enabled: true }, false)).toBe(false); // zinc would refuse every order
  expect(websiteMay({ ...on, ETS_ENGINE: 'yes' }, 'v1.90.0', { enabled: false })).toBe(false);
  expect(websiteMay({ ETS_ENGINE: ' TRUE ' }, 'v1.90.0', { enabled: true })).toBe(false); // no ETS pages at all
  expect(websiteMay(on, 'v1.90.0', { enabled: true }, true, '')).toBe(false); // no number yet
});

test('Secret: a key of its own, made-up login, nothing of the Shuttle but a number made from its key', () => {
  const es = yaml('gitops/nitrite-staging/secrets/ets/externalsecret.yaml');
  expect(es.spec.secretStoreRef.name).toBe('aws-ssm-staging');
  expect(es.spec.data).toEqual([{ secretKey: 'tinKey', remoteRef: { key: 'tin/ATOMI_ENCRYPTOR__KEY' } }]);
  const d = es.spec.target.template.data;
  expect(Object.keys(d).sort()).toEqual(['ATOMI_ETS__CONTACTNUMBER', 'ATOMI_ETS__EMAIL', 'ATOMI_ETS__KEY', 'ATOMI_ETS__PASSWORD']);
  expect(d.ATOMI_ETS__EMAIL).toEndWith('}}@ktmb.invalid');
  for (const v of Object.values<string>(d)) expect(v).toMatch(/^\{\{ printf "[^"]+: %s" \.tinKey \| sha256sum \| (trunc \d+|adler32sum) \}\}(@ktmb\.invalid)?$/); // no value stands here
  expect(d.ATOMI_ETS__KEY).toContain('trunc 32 '); // the programs want exactly 32
});

test.skipIf(!helm)('off = 0 pods, no HPA; on = ONE pod of each, never two at once', () => {
  const [o, n] = [both('enabled=false'), both()];
  for (const docs of [o, n]) expect(docs.filter((d) => d.kind === 'HorizontalPodAutoscaler')).toEqual([]);
  for (const [docs, count] of [[o, 0], [n, 1]] as const) {
    const p = pods(docs);
    expect(Object.keys(p).sort()).toEqual(NAMES);
    for (const k of NAMES) {
      expect([k, p[k].spec.replicas, p[k].spec.strategy]).toEqual([k, count, { type: 'Recreate' }]);
      // the old pod may take its whole time to end before the new one starts: not a failed rollout
      expect(p[k].spec.progressDeadlineSeconds ?? 600).toBeGreaterThan(p[k].spec.template.spec.terminationGracePeriodSeconds + 60);
    }
  }
});

test.skipIf(!helm)('time to end: what was paid is followed to its end', () => {
  const p = pods(both(...on));
  const grace = Object.fromEntries(NAMES.map((k) => [k, p[k].spec.template.spec.terminationGracePeriodSeconds]));
  expect(grace).toMatchObject({ 'ets-buyer': 660, 'ets-returner': 660, 'ets-recoverer': 660, 'ets-enricher': 90, 'ets-reserver': 40 });
});

test.skipIf(!helm)('one address, one account, one key and one set of train types in all pods', () => {
  const p = pods(both(...on));
  const key = { name: 'ets', key: 'ATOMI_ETS__KEY' };
  for (const k of NAMES.filter((x) => !['ets-poller', 'ets-reserver', 'play-ktmb'].includes(x))) {
    const e = env(p[k]);
    expect([k, e.ATOMI_ETS__KTMBURL, e.ATOMI_ETS__ACCOUNT, e.ATOMI_ETS__TRAINTYPES, e.ATOMI_ETS__SIGN]).toEqual([k, PLAY, 'play', values.ets.trainTypes, 'ets line']);
    if (k !== 'ets-counter') expect(e.ATOMI_ETS__KEY).toEqual(key);
  }
  const w = env(p['ets-poller']);
  expect([w.ATOMI_APP__SEARCHER__APP_URL, w.ATOMI_APP__SEARCHER__API_URL, w.ATOMI_APP__POLLER__ETS__ACCOUNT, w.ATOMI_APP__POLLER__ETS__TRAIN_TYPES, w.ATOMI_ZINC__REFUND_TRAIN_TYPES, w.ATOMI_APP__POLLER__ETS__SIGN]).toEqual([PLAY, PLAY, 'play', values.ets.trainTypes, values.ets.trainTypes, 'ets line']);
  expect(w.ATOMI_APP__POLLER__ETS__KEY).toEqual(key);
  const r = env(p['ets-reserver']);
  expect([r.ATOMI_KTMB__APP_URL, JSON.parse(r.ATOMI_RESERVER__ACCOUNTS), r.ATOMI_RESERVER__MAX_PODS]).toEqual([PLAY, [{ loginKey: 'play', number: '1' }], '1']);
  expect(r.ATOMI_ENCRYPTOR__KEY).toEqual(key); // not the Shuttle's
  expect(p['ets-reserver'].spec.template.spec.containers[0].args).toEqual(['run', 'ets']);
});

test.skipIf(!helm)('each pod gets the login data it needs and no more; no password of the Shuttle', () => {
  const p = pods(both(...on));
  const of = (k: string, secret: string) => Object.values(env(p[k])).filter((v: any) => v?.name === secret).map((v: any) => v.key.replace('ATOMI_ETS__', '')).sort();
  expect(Object.fromEntries(NAMES.map((k) => [k, of(k, 'ets')]))).toEqual({
    'ets-buyer': ['CONTACTNUMBER', 'EMAIL', 'KEY'], 'ets-counter': [], 'ets-enricher': ['EMAIL', 'KEY', 'PASSWORD'], 'ets-poller': ['KEY'],
    'ets-recoverer': ['EMAIL', 'KEY'], 'ets-reserver': ['KEY'], 'ets-returner': ['EMAIL', 'KEY', 'PASSWORD'], 'play-ktmb': ['EMAIL', 'PASSWORD'],
  });
  expect(of('play-ktmb', 'tin')).toEqual(['ATOMI_CACHE__STATE__PASSWORD']);
  const rules = (set: string[] = []) => pods(both(...on, ...set)) as any;
  for (const [k, d] of Object.entries<any>(rules())) expect([k, env(d).ATOMI_PLAYKTMB__RULES]).toEqual([k, k === 'play-ktmb' ? '9442=now' : undefined]);
  expect(env(rules(['ets.playRules='])['play-ktmb'])).not.toHaveProperty('ATOMI_PLAYKTMB__RULES');
  // tin starts no command without these two; the play KTMB never signs in to zinc, so not the real ones
  expect(env(p['play-ktmb'])).toMatchObject({ NITRITE_AUTH__CLIENT_ID: 'made-up', NITRITE_AUTH__CLIENT_SECRET: 'made-up' });
  for (const k of NAMES) {
    // no real account of KTMB, no login of the race: caches, zinc's sign-in and KTMB's public signature only
    for (const x of of(k, 'tin')) expect([k, x]).toEqual([k, expect.stringMatching(/^(ATOMI_CACHE__(MAIN|STATE|LIVE|STREAM)__PASSWORD|NITRITE_AUTH__\w+|ATOMI_KTMB__REQUESTSIGNATURE)$/)]);
    expect([k, [...new Set(Object.values(env(p[k])).filter((v: any) => v?.key).map((v: any) => v.name))].filter((n) => !['ets', 'tin'].includes(n as string))]).toEqual([k, []]);
    const c = p[k].spec.template.spec.containers[0];
    expect([k, c.envFrom, c.securityContext.readOnlyRootFilesystem, p[k].spec.template.spec.securityContext.runAsNonRoot]).toEqual([k, undefined, true, true]);
    const names = c.env.map((e: any) => e.name);
    expect([k, names.filter((n: string, i: number) => names.indexOf(n) !== i)]).toEqual([k, []]); // twice = the last one counts
    // an empty value here means a key Helm did not find (a key named `off` is `false` to it)
    for (const e of c.env) if (!e.valueFrom) expect([k, e.name, typeof e.value]).toEqual([k, e.name, 'string']);
  }
});

test.skipIf(!helm)("tickets to give back: this line's own queue, never the Shuttle's, and tin-terminator stays away from staging", () => {
  const p = pods(both(...on));
  const tag = yaml('gitops/nitrite-staging/values/tin.yaml').image.tag;
  const shuttle = [yaml(`gitops/charts/nitrite-tin/${tag}/charts/golang-chart/app/settings.yaml`).terminator.queueName, 'BookingTermination', 'terminator'];
  for (const k of NAMES.filter((x) => !['ets-poller', 'ets-reserver', 'play-ktmb'].includes(x))) {
    expect([k, env(p[k]).ATOMI_ETS__RETURNS]).toEqual([k, 'BookingTerminationTrains']);
    // no value of a pod is the name of a queue of the Shuttle, and none runs the Shuttle's command
    expect([k, Object.values(env(p[k])).filter((v) => shuttle.includes(v as string))]).toEqual([k, []]);
    expect(p[k].spec.template.spec.containers[0].command).toEqual(['/app/nitrite-tin', k]);
  }
  // what staging ends up with: its own value, else production's
  const [base, stg] = ['gitops/nitrite/values/tin.yaml', 'gitops/nitrite-staging/values/tin.yaml'].map((f) => yaml(f).terminator);
  expect(stg.enabled ?? base.enabled).toBe(false);
});

test.skipIf(!helm)('refused: the real KTMB, another account, another namespace, old programs, a second pod', () => {
  const bad: [string, string, string[], string?][] = [
    ['ets', 'play KTMB', ['ktmbUrl=https://online-api.ktmb.com.my']],
    ['ets', 'play KTMB', ['ktmbUrl=http://play-ktmb.nitrite.svc:8080']],
    ['ets', 'accounts', ['accounts[0].loginKey=other']],
    ['ets', 'accounts', ['accounts[1].loginKey=play']],
    ['ets', 'nitrite-staging only', [], 'nitrite'],
    ['ets', 'trainTypes', ['ets.trainTypes=shuttle']],
    ['ets', 'line', ['line=shuttle']],
    ['ets', 'only the four limits', ['settings.ATOMI_ETS__KTMBURL=https://online-api.ktmb.com.my']],
    ['ets', 'only the four limits', ['settings.ATOMI_KTMB__APP_URL=https://online-api.ktmb.com.my']], // the reserver reads the same file
    ['ets', '1.87.0', ['enabled=true', 'ets.tag=1.86.1']],
    ['ets', 'night needs', ['enabled=true', 'ets.tag=1.87.0', 'ets.trainTypes=ets\\,night']],
    ['ets', 'night needs', ['enabled=true', 'ets.tag=1.87.0', 'ets.trainTypes=night']],
    ['ets', 'night needs', ['enabled=true', 'ets.tag=1.87.1', 'ets.trainTypes=ets\\,night']],
    ['ets', 'pollerTag', ['ets.pollerTag=v1.32.1']],
    ['reserver', 'onePod', ['accounts[1].loginKey=b', 'several.maxPods=2']],
  ];
  for (const [chart, why, set, ns] of bad) {
    const r = render(chart, set, ns);
    expect([why, set, r.ok, r.err.includes(why)]).toEqual([why, set, false, true]);
  }
});

test.skipIf(!helm)('night: with a release whose play KTMB names the coach', () => {
  const p = pods(both('enabled=true', 'ets.tag=1.88.0', 'ets.trainTypes=ets\\,night'));
  expect(env(p['ets-buyer']).ATOMI_ETS__TRAINTYPES).toBe('ets,night');
});

test.skipIf(!helm)('network: the play KTMB talks to STATE only and hears only this line; poller and reserver have no way out', () => {
  const np = Object.fromEntries(both(...on).filter((d) => d.kind === 'NetworkPolicy').map((d) => [d.metadata.name, d.spec]));
  expect(np['play-ktmb'].ingress[0].from[0].podSelector.matchExpressions[0].values.sort()).toEqual(NAMES.filter((n) => n !== 'play-ktmb'));
  expect(np['ets-no-way-out'].podSelector.matchExpressions[0].values).toEqual(['ets-poller', 'ets-reserver']);
  for (const p of Object.values<any>(np)) {
    // the one rule without `to` is for names (DNS); no address block anywhere
    expect(p.egress.filter((e: any) => !e.to)).toEqual([{ ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }] }]);
    expect(JSON.stringify(p)).not.toContain('ipBlock');
  }
  // the labels the operator puts on the pods of the caches (spec.labels)
  const caches = docsOf(read('gitops/nitrite/data/dragonfly.yaml')).filter((d) => d.kind === 'Dragonfly').map((d) => d.spec.labels['durian.cloud/module']);
  for (const c of ['maincache', 'statecache', 'livecache', 'streamcache']) expect(caches).toContain(c);
});

test.skipIf(!helm)("tin's settings come from the ConfigMap of tin-cdc, which staging's tin has", () => {
  const tag = yaml('gitops/nitrite-staging/values/tin.yaml').image.tag;
  const r = Bun.spawnSync([helm!, 'template', 'tin', join(root, 'gitops/charts/nitrite-tin', tag), '-f', join(root, 'gitops/nitrite/values/tin.yaml'), '-f', join(root, 'gitops/nitrite-staging/values/tin.yaml')]);
  const cm = docsOf(r.stdout.toString()).find((d) => d.kind === 'ConfigMap' && d.metadata.name === yaml('gitops/charts/ets/values.yaml').ets.tinConfig);
  expect(Object.keys(cm?.data ?? {}).sort()).toEqual(['settings.raichu.yaml', 'settings.yaml']);
});
