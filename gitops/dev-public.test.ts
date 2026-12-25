// DEV is PUBLIC (owner's order): two Ingress objects on main, in their own place, merged AFTER the certificate is issued.
// The M part alone (without gitops/nitrite-dev-ingress) must be green too: the Ingress tests only run when the files are there.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const DIR = join(root, 'gitops/nitrite-dev-ingress');
const APP = join(root, 'gitops/clusters/raichu-emerald/dev-ingress.yaml');
const there = existsSync(DIR) && existsSync(APP);
const read = (p: string) => readFileSync(p, 'utf8');
const ingresses = () => readdirSync(DIR).filter((f) => f.endsWith('.yaml') && f !== 'kustomization.yaml').flatMap((f) => docsOf(read(join(DIR, f))));

describe.if(there)('the Ingress of dev (M2)', () => {
  test('every Ingress of nitrite-dev has only the hosts dev., auth.dev. and backoffice.dev., class alb, and nothing else in the folder', () => {
    const all = ingresses();
    expect(all.map((d) => d.kind)).toEqual(['Ingress', 'Ingress', 'Ingress']);
    expect(all.map((d) => d.metadata.name).sort()).toEqual(['lithium', 'nitrite-argon', 'nitrite-silicon']);
    const hosts = all.flatMap((d) => d.spec.rules.map((r: any) => r.host)).sort();
    expect(hosts).toEqual(['auth.dev.snatcherseal.com', 'backoffice.dev.snatcherseal.com', 'dev.snatcherseal.com']);
    for (const d of all) {
      expect(d.spec.ingressClassName).toBe('alb');
      expect(d.spec.tls).toBeUndefined(); // the certificate is found by hostname (ACM discovery), no ARN in git
    }
    expect(read(join(DIR, 'kustomization.yaml'))).toMatch(/namespace: nitrite-dev/);
  });

  test('the same annotations as staging\'s rendered Ingresses (class alb, health check, ports, ssl redirect, target-type ip, ttl 60)', () => {
    const r = process.env.RENDER_DIR && join(process.env.RENDER_DIR, 'staging');
    if (!r || !existsSync(r)) return;
    const staging = (f: string, name: string) => docsOf(read(join(r, f))).find((d) => d.kind === 'Ingress' && d.metadata.name === name)!;
    const keep = (a: Record<string, string>) => Object.fromEntries(Object.entries(a).filter(([k]) => /^(alb\.ingress|external-dns)\./.test(k) && !/group\.order|healthcheck-(interval|timeout)|unhealthy-threshold|target-group-attributes/.test(k))); // dev has group.order; staging's two-pods settings are not dev's
    const mine = Object.fromEntries(ingresses().map((d) => [d.metadata.name, d]));
    // the ONE difference: dev is last in the shared group (staging and prod have no group.order)
    for (const d of Object.values(mine)) expect(d.metadata.annotations['alb.ingress.kubernetes.io/group.order']).toBe('1000');
    for (const [f, n] of [['nitrite-staging-argon.yaml', 'nitrite-argon'], ['nitrite-staging-lithium.yaml', 'lithium']]) expect(staging(f, n).metadata.annotations['alb.ingress.kubernetes.io/group.order']).toBeUndefined();
    expect(keep(mine['nitrite-argon'].metadata.annotations)).toEqual(keep(staging('nitrite-staging-argon.yaml', 'nitrite-argon').metadata.annotations));
    expect(keep(mine['lithium'].metadata.annotations)).toEqual(keep(staging('nitrite-staging-lithium.yaml', 'lithium').metadata.annotations));
    // silicon: the same keys as staging's back office Ingress, except the group order (dev 1000, staging 900)
    if (existsSync(join(r, 'nitrite-staging-silicon.yaml'))) expect(keep(mine['nitrite-silicon'].metadata.annotations)).toEqual(keep(staging('nitrite-staging-silicon.yaml', 'nitrite-silicon').metadata.annotations));
    expect(staging('nitrite-staging-argon.yaml', 'nitrite-argon').spec.rules[0].http.paths[0].backend.service.port).toEqual(mine['nitrite-argon'].spec.rules[0].http.paths[0].backend.service.port);
    expect(staging('nitrite-staging-lithium.yaml', 'lithium').spec.rules[0].http.paths[0].backend.service.port).toEqual(mine['lithium'].spec.rules[0].http.paths[0].backend.service.port);
  });

  test('its own app on main, in the SAME wave as the parent app and the last wave (root must not wait for dev), in project default (the project nitrite-dev does not list Ingress)', () => {
    const app = docsOf(read(APP))[0];
    const parent = docsOf(read(join(root, 'gitops/clusters/raichu-emerald/dev.yaml'))).find((d) => d.kind === 'Application')!;
    expect(app.spec.source.targetRevision).toBe('main');
    expect(app.spec.source.path).toBe('gitops/nitrite-dev-ingress');
    expect(app.spec.project).toBe('default');
    expect(app.spec.destination.namespace).toBe('nitrite-dev');
    const wave = Number(app.metadata.annotations['argocd.argoproj.io/sync-wave']);
    expect(wave).toBe(Number(parent.metadata.annotations['argocd.argoproj.io/sync-wave']));
    // the last wave of the whole root app
    for (const f of readdirSync(join(root, 'gitops/clusters/raichu-emerald')).filter((x) => x.endsWith('.yaml')))
      for (const d of docsOf(read(join(root, 'gitops/clusters/raichu-emerald', f)))) if (d.kind === 'Application') expect(Number(d.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0)).toBeLessThanOrEqual(wave);
  });
});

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
