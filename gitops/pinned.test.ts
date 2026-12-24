// Pinned CPUs for staging's reserver and pollers (gitops/platform/nodes/pinned.yaml).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const file = (f: string) => docsOf(readFileSync(join(import.meta.dir, 'platform/nodes', f), 'utf8'));
const pinned = file('pinned.yaml');
const nodeClass = pinned.find((d) => d.kind === 'NodeClass')!;
const pool = pinned.find((d) => d.kind === 'NodePool')!;

test('own NodeClass: the shared one plus static CPUs, nothing else', () => {
  expect(pinned.map((d) => d.kind)).toEqual(['NodeClass', 'NodePool']);
  const shared = file('nodeclass.yaml')[0];
  expect(nodeClass.metadata.name).toBe('nitrite-pinned');
  expect(shared.spec.advancedCompute).toBeUndefined(); // changing the shared class replaces every prod node
  expect(nodeClass.spec).toEqual({ ...shared.spec, advancedCompute: { kubelet: { cpuManager: { policy: 'static' } } } });
  expect(pool.spec.template.spec.nodeClassRef).toEqual({ group: 'eks.amazonaws.com', kind: 'NodeClass', name: 'nitrite-pinned' });
});

test('nothing lands there by accident: the spot taint keeps prod out, the pinned taint the rest of staging', () => {
  expect(pool.spec.template.spec.taints).toEqual([
    { key: 'durian.cloud/spot', value: 'true', effect: 'NoSchedule' }, // guard no-spot-in-prod refuses prod pods that tolerate it
    { key: 'durian.cloud/pinned', value: 'true', effect: 'NoSchedule' },
  ]);
  expect(pool.spec.template.metadata.labels['durian.cloud/pinned']).toBe('true');
});

test('servers of 4 CPUs (two until 26 December, for the poller speed test), same zone as the volumes, no burstable or flex types, gone when empty', () => {
  expect(pool.spec.limits).toEqual({ cpu: '8' });
  expect(pool.spec.template.spec.expireAfter).toBe('480h');
  expect(pool.spec.template.spec.requirements).toEqual([
    { key: 'karpenter.sh/capacity-type', operator: 'In', values: ['spot'] }, // what force-spot selects
    { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['ap-southeast-1b'] },
    { key: 'eks.amazonaws.com/instance-family', operator: 'In', values: ['c5', 'c5a', 'c6a', 'c6i', 'c7i', 'c7a', 'c8i'] },
    { key: 'eks.amazonaws.com/instance-cpu', operator: 'In', values: ['4'] },
    { key: 'kubernetes.io/arch', operator: 'In', values: ['amd64'] },
  ]);
  expect(pool.spec.disruption).toEqual({ consolidationPolicy: 'WhenEmpty', consolidateAfter: '30s', budgets: [{ nodes: '1' }] });
});
