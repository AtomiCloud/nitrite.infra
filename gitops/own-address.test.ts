// The temporary staging server with its own public address (gitops/platform/nodes/own-address.yaml).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const file = (f: string) => (Bun.YAML.parse(readFileSync(join(import.meta.dir, 'platform/nodes', f), 'utf8')) as any[]).filter(Boolean);
const [nodeClass, pool] = file('own-address.yaml');
const pinned = file('pinned.yaml');

test('the same as the pinned pool, but one server in the public subnet with an address of its own', () => {
  const { subnetSelectorTerms, advancedNetworking, ...rest } = nodeClass.spec;
  const { subnetSelectorTerms: _, ...same } = pinned[0].spec;
  expect(rest).toEqual(same); // also: the security group that only lets the cluster in
  expect(advancedNetworking).toEqual({ associatePublicIPAddress: true });
  expect(subnetSelectorTerms).toEqual([{ tags: { 'kubernetes.io/cluster/raichu-emerald': 'shared', 'kubernetes.io/role/elb': '1' } }]);
  expect(pool.spec.limits).toEqual({ cpu: '4' });
  // the pinned servers fill up first, so only the last test pod comes here
  expect(pinned[1].spec.weight).toBeGreaterThan(pool.spec.weight ?? 0);
});

test('no prod pod, nothing by accident, and gone after the test', () => {
  expect(pool.spec.template.spec.taints).toEqual(pinned[1].spec.template.spec.taints);
  expect(pool.spec.template.spec.requirements).toEqual(pinned[1].spec.template.spec.requirements);
  expect(Date.now(), 'the speed test is over: delete own-address.yaml and this test').toBeLessThan(Date.parse('2026-12-26T00:00:00-08:00'));
});
