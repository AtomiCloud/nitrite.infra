// The on-demand node cap (docs/COST.md "Peak size and the node cap"). That AWS
// lets us reach it is checked live by the terraform cluster plan
// (terraform/cluster/cost.tf, check "on_demand_vcpu_quota"), which reads the cap
// from the same NodePool file.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

test('the on-demand cap is 8 nodes of 2 vCPU (owner 2026-12-23): peak load fits, not more', () => {
  const pool = Bun.YAML.parse(readFileSync(join(import.meta.dir, 'platform/nodes/nodepool.yaml'), 'utf8')) as any;
  const cpu = Number(pool.spec.limits.cpu);
  const memoryGi = Number(/^(\d+)Gi$/.exec(pool.spec.limits.memory)?.[1]);
  expect(cpu).toBe(8 * 2);
  expect(memoryGi).toBeGreaterThanOrEqual(cpu * 2); // t3a.medium has 2 GiB per vCPU
});
