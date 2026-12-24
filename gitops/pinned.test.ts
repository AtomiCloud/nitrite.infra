// Pinned CPUs for staging's reserver and pollers (gitops/platform/nodes/pinned.yaml).
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const file = (f: string) => docsOf(readFileSync(join(import.meta.dir, 'platform/nodes', f), 'utf8'));
const pinned = file('pinned.yaml');
const nodeClass = pinned.find((d) => d.kind === 'NodeClass')!;
const pool = pinned.find((d) => d.kind === 'NodePool')!;
const values = (key: string) => pool.spec.template.spec.requirements.find((r: any) => r.key === key)?.values;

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
  expect(values('karpenter.sh/capacity-type')).toEqual(['spot']); // what force-spot selects
});

test('one server of 4 CPUs, same zone as the volumes, no burstable or flex types, gone when empty', () => {
  expect(pool.spec.limits).toEqual({ cpu: '4' });
  expect(values('eks.amazonaws.com/instance-cpu')).toEqual(['4']);
  const main = file('nodepool.yaml')[0].spec.template.spec.requirements;
  expect(values('topology.kubernetes.io/zone')).toEqual(main.find((r: any) => r.key === 'topology.kubernetes.io/zone').values);
  const families = values('eks.amazonaws.com/instance-family');
  expect(families.length).toBeGreaterThan(4); // few types = spot runs out sooner
  for (const f of families) expect(f).toMatch(/^c\d[a-z]?$/);
  expect(pool.spec.disruption).toEqual({ consolidationPolicy: 'WhenEmpty', consolidateAfter: '30s', budgets: [{ nodes: '1' }] });
});
