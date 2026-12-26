// The reserver in Rust (gitops/charts/reserver), in staging and production, both OFF: 0 pods until values/reserver.yaml says enabled.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const file = join(root, 'gitops/nitrite-staging/values/reserver.yaml');
const values = Bun.YAML.parse(readFileSync(file, 'utf8')) as any;
const helm = Bun.which('helm');
const render = (...set: string[]) => {
  const r = Bun.spawnSync([helm!, 'template', 'helium-reserver', join(root, 'gitops/charts/reserver'), '-f', file, ...set.flatMap((s) => ['--set', s])]);
  return { ok: r.success, err: r.stderr.toString(), docs: r.success ? docsOf(r.stdout.toString()) : [] };
};
// not in the order of the alphabet: the chart must not sort them
const two = ['accounts[0].loginKey=b', 'accounts[1].loginKey=a', 'several.maxPods=2', 'several.stopAfterWin=true'];
const on = ['enabled=true', 'image.tag=v0.0.0', 'ktmbUrl=https://ktmb.invalid'];

// tin of staging as Argo CD builds it: production's file is the base, staging's goes on top
const over = (a: any, b: any): any =>
  a && b && [a, b].every((x) => typeof x === 'object' && !Array.isArray(x)) ? { ...a, ...Object.fromEntries(Object.entries(b).map(([k, v]) => [k, k in a ? over(a[k], v) : v])) } : b;
const stagingTin = () => ['nitrite', 'nitrite-staging'].map((e) => Bun.YAML.parse(readFileSync(join(root, `gitops/${e}/values/tin.yaml`), 'utf8')) as any).reduce(over);

test('off, one pod at most, and a block of KTMB stops nothing by itself', () => {
  expect(values.enabled).toBe(false);
  expect(values.several).toEqual({ stopAfterWin: true, maxPods: 1 });
  expect(values.settings.ATOMI_RESERVER__STOP_ON_BLOCK).toBe('false');
  // names only: an account is never written with its mail or password
  for (const a of values.accounts) expect(Object.keys(a).filter((k) => !['loginKey', 'number'].includes(k))).toEqual([]);
  expect(JSON.stringify(values.accounts)).not.toContain('@');
});

test('the accounts are those of tin, in the order of tin: the first one has the plain keys of the login', () => {
  const yaml = (f: string) => Bun.YAML.parse(readFileSync(join(root, f), 'utf8')) as any;
  const tin = yaml('gitops/nitrite-staging/values/tin.yaml');
  const chart = yaml(`gitops/charts/nitrite-tin/${tin.image.tag}/charts/golang-chart/app/settings.yaml`);
  const keys = values.accounts.map((a: any) => a.loginKey);
  expect(keys[0]).toBe(tin.appSettings.ktmb?.loginKey ?? chart.ktmb.loginKey);
  expect(new Set(keys).size).toBe(keys.length);
  // The others of tin are in a Secret (with mails), so nobody can compare them here: the RUNBOOK has the command. But as long
  // as tin gets no such Secret it has one account, and more than one here would be made up.
  const wired = ['terraform/cluster/secrets.tf', 'gitops/nitrite/secrets/tin/externalsecret.yaml'].some((f) => readFileSync(join(root, f), 'utf8').includes('ATOMI_KTMB__MORE_ACCOUNTS'));
  if (!wired) expect(keys.length).toBe(1);
});

test.skipIf(!helm)('off = 0 pods and no HPA that could start one', () => {
  const { docs } = render();
  expect(docs.map((d) => d.kind)).toEqual(['Deployment']);
  expect(docs[0].spec.replicas).toBe(0);
});

test.skipIf(!helm)('on: the HPA alone decides how many, from 1 to the number of accounts', () => {
  const { docs } = render(...on, ...two);
  const [d, h] = ['Deployment', 'HorizontalPodAutoscaler'].map((k) => docs.find((x) => x.kind === k));
  expect(d.spec.replicas).toBeUndefined();
  expect([h.spec.minReplicas, h.spec.maxReplicas, h.spec.scaleTargetRef.name]).toEqual([1, 2, d.metadata.name]);
});

test.skipIf(!helm)('a pull secret is there only when it has a name', () => {
  const pull = (...set: string[]) => render(...on, ...set).docs[0].spec.template.spec.imagePullSecrets;
  expect(pull()).toBeUndefined();
  expect(pull('image.pullSecret=read-key')).toEqual([{ name: 'read-key' }]);
});

test('tin-reserver of staging reads the key that says which reserver calls, and its tin knows that key', () => {
  const yaml = (f: string) => Bun.YAML.parse(readFileSync(join(root, f), 'utf8')) as any;
  const tin = stagingTin();
  expect(tin.appSettings.reserver.engineKey).toBe('reserver:engine');
  for (const [name, m] of Object.entries<any>(tin)) if (m?.appSettings) expect([name, m.appSettings.reserver.engineKey]).toEqual([name, 'reserver:engine']);
  // an older tin would ignore the setting and go on calling beside Rust
  expect(yaml(`gitops/charts/nitrite-tin/${tin.image.tag}/charts/golang-chart/app/settings.yaml`).reserver.engineKey).toBe('');
  // another name of the keys here would mean another switch than the one tin reads
  expect(values.settings.ATOMI_RESERVER__NAMES__OWN).toBeUndefined();
});

const PROD = join(root, 'gitops/nitrite/values/reserver.yaml');
const prod = Bun.YAML.parse(readFileSync(PROD, 'utf8')) as any;

test('production: off, no address of KTMB, and the settings of staging', () => {
  expect([prod.enabled, prod.ktmbUrl]).toEqual([false, '']);
  expect(prod).toEqual({ ...values, enabled: false, ktmbUrl: '', image: prod.image });
  expect(prod.image.tag).toMatch(/^v\d+\.\d+\.\d+$/); // each environment moves its image by itself
});

// What `enabled` needs in production's tin. Pure, so that the day somebody says enabled is tested today.
const missing = (tin: any, reserver: any): string[] => [
  ...(Bun.semver.order(String(tin.image.tag), '1.82.0') < 0 ? ['tin 1.82.0: an older one ignores the key and calls beside Rust'] : []),
  ...(tin.appSettings.reserver?.engineKey === 'reserver:engine' ? [] : ['reserver.engineKey']),
  ...(reserver.several.stopAfterWin && tin.appSettings.buyer?.reportHolds !== true ? ['buyer.reportHolds'] : []),
];
test('production: enabled only beside a tin that knows which reserver calls', () => {
  const tin = Bun.YAML.parse(readFileSync(join(root, 'gitops/nitrite/values/tin.yaml'), 'utf8')) as any;
  if (prod.enabled) expect(missing(tin, prod)).toEqual([]);
  expect(missing({ image: { tag: '1.66.0' }, appSettings: {} }, prod)).toHaveLength(3);
  const good = { image: { tag: '1.82.0' }, appSettings: { reserver: { engineKey: 'reserver:engine' }, buyer: { reportHolds: true } } };
  expect(missing(good, prod)).toEqual([]);
  expect(missing({ ...good, image: { tag: '1.9.0' } }, prod)).toHaveLength(1); // numbers, not letters
});

test.skipIf(!helm)('production: 0 pods, no HPA, no address, and every key it reads is in Secret tin of production', () => {
  const r = Bun.spawnSync([helm!, 'template', 'helium-reserver', join(root, 'gitops/charts/reserver'), '-f', PROD]);
  expect(r.success).toBe(true);
  const docs = docsOf(r.stdout.toString());
  expect(docs.map((d) => [d.kind, d.spec.replicas])).toEqual([['Deployment', 0]]);
  const env = docs[0].spec.template.spec.containers[0].env;
  expect(env.find((e: any) => e.name === 'ATOMI_KTMB__APP_URL').value || '').toBe('');
  const es = Bun.YAML.parse(readFileSync(join(root, 'gitops/nitrite/secrets/tin/externalsecret.yaml'), 'utf8')) as any;
  const has = [es].flat().flatMap((d: any) => (d?.spec?.data ?? []).map((x: any) => x.secretKey));
  for (const e of env.filter((x: any) => x.valueFrom)) expect(has).toContain(e.valueFrom.secretKeyRef.key);
});

test.skipIf(!helm)('the values for several accounts belong together: a mix is refused', () => {
  const bad: [string, string[]][] = [
    ['maxPods', [...two, 'several.maxPods=3']],
    ['maxPods', ['several.maxPods=2', 'several.stopAfterWin=true']],
    ['maxPods', ['several.maxPods=0']],
    ['stopAfterWin', [...two, 'several.stopAfterWin=false']],
    ['stopAfterWin', [...two, 'several.stopAfterWin=false', 'several.maxPods=1']],
    ['minReplicas', [...two, 'autoscaling.minReplicas=3']],
    ['ktmbUrl', ['enabled=true', 'image.tag=v0.0.0']],
    ['image.tag', ['image.tag=']],
    ['not from settings', ['settings.ATOMI_RESERVER__MAX_PODS=5']],
  ];
  for (const [why, set] of bad) {
    const r = render(...set);
    expect([r.ok, r.err.includes(why)]).toEqual([false, true]);
  }
  // one pod for all accounts is fine
  expect(render(...two, 'several.maxPods=1').ok).toBe(true);
});

test('stopAfterWin needs the buyer that says which holds it has', () => {
  const tin = stagingTin();
  if (values.several.stopAfterWin) expect(tin.appSettings.buyer?.reportHolds).toBe(true);
});

test.skipIf(!helm)('pod: 40 s to end, different servers, no root, and of Secret tin only what it needs', () => {
  const spec = render(...on, ...two).docs[0].spec.template.spec;
  expect(spec.terminationGracePeriodSeconds).toBe(40);
  expect(spec.topologySpreadConstraints).toMatchObject([{ maxSkew: 1, minDomains: 2, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'DoNotSchedule' }]);
  const [c] = spec.containers;
  expect([spec.securityContext.runAsNonRoot, c.securityContext.readOnlyRootFilesystem, spec.automountServiceAccountToken]).toEqual([true, true, false]);
  expect(c.envFrom).toBeUndefined();
  const secret = c.env.filter((e: any) => e.valueFrom).map((e: any) => e.valueFrom.secretKeyRef.key).sort();
  expect(secret).toEqual([
    'ATOMI_CACHE__LIVE__PASSWORD', 'ATOMI_CACHE__MAIN__PASSWORD', 'ATOMI_CACHE__STATE__PASSWORD', 'ATOMI_CACHE__STREAM__PASSWORD',
    'ATOMI_ENCRYPTOR__KEY', 'ATOMI_KTMB__REQUESTSIGNATURE',
  ]);
  const env = Object.fromEntries(c.env.map((e: any) => [e.name, e.value]));
  expect(JSON.parse(env.ATOMI_RESERVER__ACCOUNTS).map((a: any) => a.loginKey)).toEqual(['b', 'a']);
  expect(env.ATOMI_RESERVER__STOP_ON_BLOCK).toBe('false');
  expect(env.ATOMI_RESERVER__MAX_PODS).toBe('2');
});
