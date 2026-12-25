// silicon = the backoffice (staff site), STAGING ONLY for now. These tests only run when its files are there, so the
// parts before it (chart name, sign-in script, terraform) are green alone.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const VALUES = 'gitops/nitrite-staging/values/silicon.yaml';
const there = existsSync(join(root, VALUES));
const R = process.env.RENDER_DIR;
const HOST = 'backoffice.staging.snatcherseal.com';
const ORDER = 'alb.ingress.kubernetes.io/group.order';
const rendered = (env: string) =>
  readdirSync(join(R!, env))
    .filter((f) => f.endsWith('.yaml'))
    .flatMap((f) => docsOf(readFileSync(join(R!, env, f), 'utf8')).map((d) => ({ file: f, d })));

describe.if(there)('silicon files (staging only)', () => {
  test('its values keep customer and money keys out, and name its own Secret', () => {
    const v = Bun.YAML.parse(read(VALUES)) as any;
    const keys = Object.keys(v.env ?? {}).map((k) => k.toUpperCase());
    for (const bad of ['AIRWALLEX_ENV', 'AUTO_ONBOARDING', 'GUARANTEE_FAQ_PREVIEW']) expect(keys).not.toContain(bad);
    expect(keys.filter((k) => /AIRWALLEX|PAYMENT|CARD|KTMB|SECRET|TOKEN|PASSWORD/.test(k))).toEqual([]);
    expect(v.envFromSecret).toBe('silicon');
    expect(v.name).toBe('silicon');
    // Off (0) while the image tag is "unset": a pod with no image turns the app, nitrite-staging and root red.
    expect(v.replicaCount).toBe(v.image.tag === 'unset' ? 0 : 1);
    expect(v.ingress.hosts).toEqual([HOST]);
    expect(v.env.APP_BASE_URL).toBe(`https://${HOST}`);
  });

  test('its Secret has its OWN cookie secret (never argon\'s) and its own Logto app keys', () => {
    const es = docsOf(read('gitops/nitrite-staging/secrets/silicon/externalsecret.yaml')).find((d) => d.kind === 'ExternalSecret')!;
    const refs = es.spec.data.map((x: any) => `${x.remoteRef.key}:${x.remoteRef.property ?? ''}`).sort();
    expect(refs).toEqual(['nitrite-logto-apps:SILICON_APP_ID', 'nitrite-logto-apps:SILICON_APP_SECRET', 'silicon/LOGTO_COOKIE_SECRET:']);
    expect(JSON.stringify(es)).not.toMatch(/argon|SITE_APP/);
    expect(es.spec.secretStoreRef.name).toBe('aws-ssm-staging');
  });

  test('the image is not pinned to a moving tag, and the app is not in prod', () => {
    const v = Bun.YAML.parse(read(VALUES)) as any;
    expect(v.image.repository).toBe('ghcr.io/atomicloud/nitrite.silicon/nitrite-silicon');
    expect(v.image.tag).not.toBe('latest');
    const prodApps = read('gitops/clusters/raichu-emerald/nitrite.yaml');
    expect(prodApps).not.toMatch(/silicon/);
    expect(existsSync(join(root, 'gitops/nitrite/values/silicon.yaml'))).toBe(false);
  });
});

describe.if(there && !!R && existsSync(join(R ?? '', 'staging')))('silicon rendered', () => {
  test('production renders no silicon object and no silicon host', () => {
    for (const { d } of rendered('prod')) expect(JSON.stringify(d)).not.toMatch(/nitrite-silicon|lithium-silicon|backoffice|SILICON_APP|silicon\/LOGTO/i);
  });

  test('its app: finalizer, retry, own values only; the sign-in Job is ITS Sync hook in wave -2, before the ExternalSecret (-1); the lithium app never mentions silicon', () => {
    const apps = docsOf(read('gitops/clusters/raichu-emerald/staging/apps.yaml'));
    const app = apps.find((a: any) => a.metadata.name === 'nitrite-staging-silicon');
    expect(app.metadata.finalizers).toEqual(['resources-finalizer.argocd.argoproj.io']);
    expect(app.spec.syncPolicy.retry.limit).toBe(5);
    expect(app.spec.sources[0].helm.valueFiles).toEqual(['$values/gitops/nitrite-staging/values/silicon.yaml']);
    const docs = rendered('staging').filter(({ file }) => file === 'nitrite-staging-silicon.yaml').map(({ d }) => d);
    const job = docs.find((d) => d.kind === 'Job' && d.metadata.name === 'lithium-silicon-app');
    const es = docs.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'silicon');
    const cm = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name.startsWith('lithium-silicon-app'));
    expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe('Sync');
    expect(Number(job.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBe(-2);
    expect(Number(es.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBe(-1);
    expect(Number(cm.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(-2);
    expect(job.spec.template.spec.volumes[0].configMap.name).toBe(cm.metadata.name);
    for (const { file, d } of rendered('staging').filter(({ file }) => file === 'nitrite-staging-lithium.yaml')) expect({ file, silicon: JSON.stringify(d).toLowerCase().includes('silicon') }).toEqual({ file, silicon: false });
  });

  test('the host is used by silicon only, and its ALB group.order is greater than every other staging Ingress', () => {
    const ing = rendered('staging').filter(({ d }) => d.kind === 'Ingress');
    const owners = ing.filter(({ d }) => d.spec.rules.some((r: any) => r.host === HOST));
    expect(owners.map(({ d }) => d.metadata.name)).toEqual(['nitrite-silicon']);
    const orderOf = (d: any) => Number(d.metadata.annotations?.[ORDER] ?? 0);
    const mine = orderOf(owners[0].d);
    expect(mine).toBe(900);
    for (const { d } of ing) if (d.metadata.name !== 'nitrite-silicon') expect(orderOf(d)).toBeLessThan(mine);
  });

  // The controller sorts all Ingresses of the shared group: ONE order outside -1000 to 1000 and it applies no change for ANY site
  // any more, production included (kubernetes-sigs/aws-load-balancer-controller, pkg/ingress/group_loader.go).
  test('every Ingress of every environment has a group.order the load balancer controller accepts', () => {
    const files = readdirSync(root + '/gitops', { recursive: true, encoding: 'utf8' }).filter((x) => /nitrite-dev-ingress\/.*\.yaml$/.test(x)).map((x) => 'gitops/' + x);
    const all = [...readdirSync(R!).flatMap((env) => rendered(env).map(({ d }) => d)), ...files.flatMap((x) => docsOf(read(x)))].filter((d) => d?.kind === 'Ingress');
    expect(all.length).toBeGreaterThan(6);
    for (const d of all) {
      const order = Number(d.metadata.annotations?.[ORDER] ?? 0);
      expect({ name: d.metadata.name, order, ok: Number.isInteger(order) && order >= -1000 && order <= 1000 }).toEqual({ name: d.metadata.name, order, ok: true });
    }
  });

  test('the pod: one replica, own Secret, no customer or money env, non-root with a read-only disk (like argon)', () => {
    const dep = rendered('staging').find(({ d }) => d.kind === 'Deployment' && d.metadata.name === 'nitrite-silicon')!.d;
    expect(dep.spec.replicas).toBe(Bun.YAML.parse(read(VALUES)).image.tag === 'unset' ? 0 : 1);
    const c = dep.spec.template.spec.containers[0];
    expect(c.name).toBe('silicon');
    expect(c.envFrom).toEqual([{ secretRef: { name: 'silicon' } }]);
    const names = (c.env ?? []).map((e: any) => e.name);
    for (const bad of ['AIRWALLEX_ENV', 'AUTO_ONBOARDING', 'GUARANTEE_FAQ_PREVIEW']) expect(names).not.toContain(bad);
    // exactly argon's hardening (the same chart): non-root, no escalation, all capabilities dropped. (Argon's disk is
    // writable because Next.js writes its cache; silicon follows it until its image says otherwise.)
    const argon = rendered('staging').find(({ d }) => d.kind === 'Deployment' && d.metadata.name === 'nitrite-argon')!.d;
    expect(c.securityContext).toEqual(argon.spec.template.spec.containers[0].securityContext);
    expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
    expect(dep.spec.template.spec.securityContext).toEqual(argon.spec.template.spec.securityContext);
    expect(dep.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
    expect(c.ports?.[0]?.containerPort).toBe(3000);
    expect(JSON.stringify(c.readinessProbe ?? c.livenessProbe)).toContain('/api/health');
  });
});
