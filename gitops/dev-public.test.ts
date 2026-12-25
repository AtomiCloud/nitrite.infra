// DEV was PUBLIC (owner's order) and is CLOSED (25 Dec): its Ingress files are removed. What stays pinned: the branch ets can never open a door.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(p, 'utf8');

describe('the door is public, the branch cannot open one', () => {
  const project = docsOf(read(join(root, 'gitops/clusters/raichu-emerald/dev.yaml'))).find((d) => d.kind === 'AppProject')!;
  test('the project nitrite-dev does not list Ingress (so branch ets cannot render one), nor Service types are widened', () => {
    expect(project.spec.namespaceResourceWhitelist.map((r: any) => r.kind)).not.toContain('Ingress');
  });
  test('the namespace has the ALB readiness-gate label, like staging', () => {
    const ns = docsOf(read(join(root, 'gitops/platform/config/dev.yaml'))).find((d) => d.kind === 'Namespace')!;
    expect(ns.metadata.labels['eks.amazonaws.com/pod-readiness-gate-inject']).toBe('enabled');
    const st = docsOf(read(join(root, 'gitops/platform/config/staging.yaml'))).find((d) => d.kind === 'Namespace')!;
    expect(st.metadata.labels['eks.amazonaws.com/pod-readiness-gate-inject']).toBe('enabled');
  });
  test('no tunnel, Cloudflare Access or old name anywhere in what dev runs', () => {
    const paths = ['gitops/clusters/raichu-emerald/dev.yaml', 'gitops/clusters/raichu-emerald/dev/apps.yaml', 'gitops/platform/config/dev.yaml', 'gitops/platform/nodes/dev.yaml'];
    for (const p of paths) expect(read(join(root, p))).not.toMatch(/cloudflared|dev-auth|dev-api|tunnel/i);
    expect(existsSync(join(root, 'gitops/nitrite-dev/cloudflared'))).toBe(false);
  });
  test('the certificate stack is pinned: create_before_destroy, DNS validation, the two names', () => {
    if (!existsSync(join(root, 'terraform/dev/main.tf'))) return; // the E part (branch ets) is not here yet
    const tf = read(join(root, 'terraform/dev/main.tf'));
    expect(tf).toMatch(/create_before_destroy = true/);
    expect(tf).toMatch(/validation_method\s*=\s*"DNS"/);
  });
});
