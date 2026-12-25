// The reserver in Rust (gitops/charts/reserver), staging only and OFF: 0 pods until values/reserver.yaml says enabled.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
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
const two = ['accounts[0].loginKey=a', 'accounts[1].loginKey=b', 'autoscaling.maxReplicas=2'];

test('off, and as many pods at most as there are accounts', () => {
  expect(values.enabled).toBe(false);
  expect(values.autoscaling.maxReplicas).toBe(values.accounts.length);
  // names only: an account is never written with its mail or password
  for (const a of values.accounts) expect(Object.keys(a).filter((k) => !['loginKey', 'number'].includes(k))).toEqual([]);
  expect(JSON.stringify(values.accounts)).not.toContain('@');
  expect(existsSync(join(root, 'gitops/nitrite/values/reserver.yaml'))).toBe(false);
});

test.skipIf(!helm)('off = 0 pods and no HPA that could start one', () => {
  const { docs } = render();
  expect(docs.map((d) => d.kind)).toEqual(['Deployment']);
  expect(docs[0].spec.replicas).toBe(0);
});

test.skipIf(!helm)('on: the HPA alone decides how many, from 1 to the number of accounts', () => {
  const { docs } = render('enabled=true', ...two);
  const [d, h] = ['Deployment', 'HorizontalPodAutoscaler'].map((k) => docs.find((x) => x.kind === k));
  expect(d.spec.replicas).toBeUndefined();
  expect([h.spec.minReplicas, h.spec.maxReplicas, h.spec.scaleTargetRef.name]).toEqual([1, 2, d.metadata.name]);
  for (const bad of [['autoscaling.maxReplicas=3'], ['autoscaling.minReplicas=3']]) expect(render('enabled=true', ...two, ...bad).ok).toBe(false);
});

test.skipIf(!helm)('pod: 40 s to end, different servers, no root, and of Secret tin only what it needs', () => {
  const spec = render('enabled=true', ...two).docs[0].spec.template.spec;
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
  expect(JSON.parse(env.ATOMI_RESERVER__ACCOUNTS).map((a: any) => a.loginKey)).toEqual(['a', 'b']);
  expect(env.ATOMI_RESERVER__MAX_PODS).toBe('2');
});
