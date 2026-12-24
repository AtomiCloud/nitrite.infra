// Node disks: 30 GiB instead of Auto Mode's 80 (docs/COST.md "Peak size and the node cap").
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (f: string) => Bun.YAML.parse(readFileSync(join(import.meta.dir, 'platform/nodes', f), 'utf8')) as any;

test('the pool uses our NodeClass, which differs from the built-in one only in disk size', () => {
  const nc = read('nodeclass.yaml');
  expect(read('nodepool.yaml').spec.template.spec.nodeClassRef).toEqual({ group: 'eks.amazonaws.com', kind: 'NodeClass', name: nc.metadata.name });
  expect(nc.metadata.name).not.toBe('default'); // EKS owns that name
  expect(nc.spec).toEqual({
    role: 'raichu-emerald-eks-node',
    subnetSelectorTerms: [{ tags: { 'kubernetes.io/cluster/raichu-emerald': 'shared', 'kubernetes.io/role/internal-elb': '1' } }],
    securityGroupSelectorTerms: [{ tags: { 'kubernetes.io/cluster/raichu-emerald': 'owned' } }],
    ephemeralStorage: { size: '30Gi', iops: 3000, throughput: 125 },
    networkPolicy: 'DefaultAllow',
    networkPolicyEventLogs: 'Disabled',
    snatPolicy: 'Random',
  });
});
