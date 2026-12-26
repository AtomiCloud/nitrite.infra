// silicon = the backoffice (staff site), production and staging: a full values file each; its sign-in Job and Secret: production's are the base.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const values = (env: 'prod' | 'staging') => Bun.YAML.parse(read(`gitops/nitrite${env === 'prod' ? '' : '-staging'}/values/silicon.yaml`)) as any;
const ENVS = [
  { env: 'prod', host: 'backoffice.snatcherseal.com', site: 'https://snatcherseal.com', order: 800, ns: 'nitrite', app: 'nitrite-silicon', store: 'aws-ssm' },
  { env: 'staging', host: 'backoffice.staging.snatcherseal.com', site: 'https://staging.snatcherseal.com', order: 900, ns: 'nitrite-staging', app: 'nitrite-staging-silicon', store: 'aws-ssm-staging' },
] as const;
const R = process.env.RENDER_DIR;
const ORDER = 'alb.ingress.kubernetes.io/group.order';
const rendered = (env: string) =>
  readdirSync(join(R!, env))
    .filter((f) => f.endsWith('.yaml'))
    .flatMap((f) => docsOf(readFileSync(join(R!, env, f), 'utf8')).map((d) => ({ file: f, d })));

describe('silicon files', () => {
  test('its values keep customer and money keys out, name its own Secret, and pin an image', () => {
    const v = values('prod');
    const keys = [...Object.keys(v.env), ...Object.keys(values('staging').env)].map((k) => k.toUpperCase());
    for (const bad of ['AIRWALLEX_ENV', 'AUTO_ONBOARDING', 'GUARANTEE_FAQ_PREVIEW']) expect(keys).not.toContain(bad);
    expect(keys.filter((k) => /AIRWALLEX|PAYMENT|CARD|KTMB|SECRET|TOKEN|PASSWORD/.test(k))).toEqual([]);
    expect([v.name, v.envFromSecret, v.replicaCount]).toEqual(['silicon', 'silicon', 1]);
    expect(v.image.repository).toBe('ghcr.io/atomicloud/nitrite.silicon/nitrite-silicon');
    for (const { env } of ENVS) expect(values(env).image.tag).toMatch(/^v\d+\.\d+\.\d+$/); // never latest
  });

  test('ETS staff pages: staging only (their Stop button stops only the zinc of its own site)', () => {
    expect(values('prod').env.ETS_PAGES).toBe('false'); // the site shows them only for exactly "true"
    expect(values('staging').env.ETS_PAGES).toBe('true');
  });

  test('two full files, the same except names, version, ETS pages and the place in the load balancer', () => {
    const [p, s] = [values('prod'), values('staging')];
    for (const v of [p, s]) expect([v.name, v.image.repository, v.envFromSecret]).toEqual(['silicon', 'ghcr.io/atomicloud/nitrite.silicon/nitrite-silicon', 'silicon']); // each by itself: without them the chart renders the website
    s.image.tag = p.image.tag;
    s.env.ETS_PAGES = p.env.ETS_PAGES;
    s.ingress.annotations[ORDER] = p.ingress.annotations[ORDER];
    expect(JSON.parse(JSON.stringify(s).replaceAll('staging.snatcherseal.com', 'snatcherseal.com').replaceAll('.nitrite-staging.svc', '.nitrite.svc'))).toEqual(p);
  });

  // Who may come in is decided in the site itself (role admin or owner, src/lib/auth/viewer.ts; its own tests hold that), and no setting
  // can open it: only these reach the pod. AUTH_MOCK* and SILICON_PERF_BUILD are the test doors of its code (dead in a release image).
  test('exactly these settings reach the pod, none of them a door around the sign-in', () => {
    const known = ['APP_BASE_URL', 'CUSTOMER_SITE_URL', 'ERROR_PORTAL_URL', 'ETS_PAGES', 'KEEP_ALIVE_TIMEOUT', 'LOGTO_API_RESOURCE', 'LOGTO_API_SCOPES', 'LOGTO_ENDPOINT', 'ZINC_API_URL'];
    expect(Object.keys({ ...values('prod').env, ...values('staging').env }).sort()).toEqual(known);
  });
});

describe.if(!!R && existsSync(join(R ?? '', 'staging')))('silicon rendered', () => {
  for (const { env, host, site, order, ns, app, store } of ENVS) {
    const docs = () => rendered(env).filter(({ file }) => file === `${app}.yaml`).map(({ d }) => d);
    const one = (kind: string, name: string) => docs().find((d) => d.kind === kind && d.metadata.name === name);

    test(`${env}: its Secret has its OWN cookie secret (never argon's) and its own Logto app keys, from its own SSM tree`, () => {
      const es = one('ExternalSecret', 'silicon');
      const refs = es.spec.data.map((x: any) => `${x.remoteRef.key}:${x.remoteRef.property ?? ''}`).sort();
      expect(refs).toEqual(['nitrite-logto-apps:SILICON_APP_ID', 'nitrite-logto-apps:SILICON_APP_SECRET', 'silicon/LOGTO_COOKIE_SECRET:']);
      expect(JSON.stringify(es)).not.toMatch(/argon|SITE_APP/);
      expect([es.metadata.namespace, es.spec.secretStoreRef.name]).toEqual([ns, store]);
    });

    test(`${env}: its app: finalizer, retry; the sign-in Job is ITS Sync hook in wave -2, before the ExternalSecret (-1); the lithium app never mentions silicon`, () => {
      const a = docsOf(read(`gitops/clusters/raichu-emerald/${env === 'prod' ? 'nitrite' : 'staging/apps'}.yaml`)).find((x: any) => x.metadata.name === app);
      expect(a.metadata.finalizers).toEqual(['resources-finalizer.argocd.argoproj.io']);
      expect(a.spec.syncPolicy.retry.limit).toBe(5);
      expect(a.spec.sources.flatMap((x: any) => x.helm?.valueFiles ?? [])).toEqual([`$values/gitops/${ns}/values/silicon.yaml`]);
      const job = one('Job', 'lithium-silicon-app');
      const cm = docs().find((d) => d.kind === 'ConfigMap' && d.metadata.name.startsWith('lithium-silicon-app'));
      expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe('Sync');
      expect(Number(job.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBe(-2);
      expect(Number(one('ExternalSecret', 'silicon').metadata.annotations['argocd.argoproj.io/sync-wave'])).toBe(-1);
      expect(Number(cm.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(-2);
      expect(job.spec.template.spec.volumes[0].configMap.name).toBe(cm.metadata.name);
      const jobEnv = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
      expect([jobEnv.LOGTO_ENDPOINT, jobEnv.BACKOFFICE_URL]).toEqual([`http://lithium.${ns}.svc`, `https://${host}`]);
      for (const { d } of rendered(env).filter(({ file }) => file === app.replace('silicon', 'lithium') + '.yaml')) expect(JSON.stringify(d).toLowerCase()).not.toContain('silicon');
    });

    test(`${env}: the host is used by silicon only, behind the customer sites in the load balancer (order ${order})`, () => {
      const ing = rendered(env).filter(({ d }) => d.kind === 'Ingress');
      const owners = ing.filter(({ d }) => d.spec.rules.some((r: any) => r.host === host));
      expect(owners.map(({ d }) => d.metadata.name)).toEqual(['nitrite-silicon']);
      const orderOf = (d: any) => Number(d.metadata.annotations?.[ORDER] ?? 0);
      expect(orderOf(owners[0]!.d)).toBe(order);
      for (const { d } of ing) if (d.metadata.name !== 'nitrite-silicon') expect(orderOf(d)).toBeLessThan(order);
    });

    test(`${env}: the pod: one replica, own Secret, its own addresses, no customer or money env, hardened like argon`, () => {
      const dep = one('Deployment', 'nitrite-silicon');
      expect(dep.spec.replicas).toBe(1);
      const c = dep.spec.template.spec.containers[0];
      expect(c.name).toBe('silicon');
      expect(c.envFrom).toEqual([{ secretRef: { name: 'silicon' } }]);
      const e = Object.fromEntries((c.env ?? []).map((x: any) => [x.name, x.value]));
      expect(Object.keys(e).filter((k) => !['LANDSCAPE', 'OTEL_RESOURCE_ATTRIBUTES', 'POD_NAME', 'POD_UID'].includes(k)).sort()).toEqual(Object.keys(values('prod').env).sort());
      expect(e.ETS_PAGES).toBe(env === 'staging' ? 'true' : 'false');
      expect([e.LOGTO_ENDPOINT, e.LOGTO_API_RESOURCE]).toEqual([site.replace('https://', 'https://auth.'), site.replace('https://', 'https://api.')]);
      expect([e.APP_BASE_URL, e.CUSTOMER_SITE_URL, e.ZINC_API_URL]).toEqual([`https://${host}`, site, `http://zinc-api.${ns}.svc.cluster.local`]);
      const argon = rendered(env).find(({ d }) => d.kind === 'Deployment' && d.metadata.name === 'nitrite-argon')!.d;
      expect(c.securityContext).toEqual(argon.spec.template.spec.containers[0].securityContext);
      expect(c.securityContext.allowPrivilegeEscalation).toBe(false);
      expect(dep.spec.template.spec.securityContext).toEqual(argon.spec.template.spec.securityContext);
      expect(dep.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
      expect(c.ports?.[0]?.containerPort).toBe(3000);
      expect(JSON.stringify(c.readinessProbe ?? c.livenessProbe)).toContain('/api/health');
    });
  }

  test('production: these 6 objects and nothing else; no password is made in the cluster for it, and no other app\'s Secret is written in git', () => {
    const own = rendered('prod').filter(({ file }) => file === 'nitrite-silicon.yaml').map(({ d }) => `${d.kind}/${d.metadata.name.replace(/^(lithium-silicon-app)-[a-z0-9]{10}$/, '$1')}`);
    expect(own.sort()).toEqual(['ConfigMap/lithium-silicon-app', 'Deployment/nitrite-silicon', 'ExternalSecret/silicon', 'Ingress/nitrite-silicon', 'Job/lithium-silicon-app', 'Service/nitrite-silicon']);
  });

  test('its cookie key is terraform\'s own one per environment, and the site of the customers has another', () => {
    const ssm = read('terraform/cluster/ssm.tf');
    for (const [tree, ns] of [['', ''], ['staging:', 'staging_']])
      for (const s of ['silicon', 'argon']) expect(ssm).toMatch(new RegExp(`"${tree}${s}/LOGTO_COOKIE_SECRET"\\s*= \\{ length = 48, derived = \\["${ns}${s}", "logto_cookie_secret"\\] \\}`));
  });

  // The controller sorts all Ingresses of the shared group: ONE order outside -1000 to 1000 and it applies no change for ANY site
  // any more, production included (kubernetes-sigs/aws-load-balancer-controller, pkg/ingress/group_loader.go).
  test('every Ingress of every environment has a group.order the load balancer controller accepts', () => {
    const all = [...readdirSync(R!).flatMap((env) => rendered(env).map(({ d }) => d))].filter((d) => d?.kind === 'Ingress');
    expect(all.length).toBeGreaterThan(6);
    for (const d of all) {
      const order = Number(d.metadata.annotations?.[ORDER] ?? 0);
      expect({ name: d.metadata.name, order, ok: Number.isInteger(order) && order >= -1000 && order <= 1000 }).toEqual({ name: d.metadata.name, order, ok: true });
    }
  });
});
