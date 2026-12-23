// The node cap is one decision written in two places: the Karpenter NodePool
// limit (GitOps) and the AWS on-demand vCPU quota (terraform/cluster/cost.tf).
// If the quota is lower, Karpenter hits AWS first and pods wait.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (p: string) => readFileSync(join(import.meta.dir, '..', p), 'utf8');
const pool = Bun.YAML.parse(read('gitops/platform/nodes/nodepool.yaml')) as any;
const cpuCap = Number(pool.spec.limits.cpu);
const memoryCapGi = Number(/^(\d+)Gi$/.exec(pool.spec.limits.memory)?.[1]);

describe('node cap', () => {
  test('fits a full ticket release (15 nodes of 2 vCPU) plus one node being replaced', () => {
    expect(pool.spec.disruption.budgets).toEqual([{ nodes: '1' }]);
    expect(cpuCap).toBeGreaterThanOrEqual((15 + 1) * 2);
    expect(memoryCapGi).toBeGreaterThanOrEqual(cpuCap * 2); // t3a.medium has 2 GiB per vCPU
  });

  test('the AWS on-demand vCPU quota we ask for is not below the cap', () => {
    const block = /variable "on_demand_vcpu_quota" \{[\s\S]*?\n\}/.exec(read('terraform/cluster/cost.tf'))![0];
    expect(Number(/default\s*=\s*(\d+)/.exec(block)![1])).toBeGreaterThanOrEqual(cpuCap);
  });
});
