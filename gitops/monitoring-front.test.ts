// The door in front of Grafana, tried for real: the rendered nginx.conf in the pinned nginx image, with a made-up Grafana
// behind it that answers with what it received. Needs docker and helm; skipped without them, but never in CI.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const chart = join(import.meta.dir, 'charts/monitoring');
const sh = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe', env: process.env });
const render = (...set: string[]) => {
  const p = sh(['helm', 'template', 'monitoring', chart, '--namespace', 'monitoring', ...set.flatMap((s) => ['--set', s])]);
  if (p.exitCode !== 0) throw new Error(`helm: ${p.stderr}`);
  return (Bun.YAML.parse(p.stdout.toString()) as any[]).filter(Boolean);
};
const values = Bun.YAML.parse(await Bun.file(join(chart, 'values.yaml')).text()) as any;
const hasHelm = Bun.which('helm') !== null;
const run = Boolean(process.env.RENDER_DIR) && hasHelm && sh(['docker', 'version']).exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-front: CI must run this test (needs docker and helm)');

describe.skipIf(!hasHelm)('rendered', () => {
  const mine = (o: any) => /grafana/.test(o.metadata.name) && ['Ingress', 'Job', 'Secret', 'Role'].includes(o.kind);
  test('switch off: no public name, no sign-in app', () => {
    expect(render('grafana.enabled=false').filter(mine).map((o) => `${o.kind}/${o.metadata.name}`)).toEqual([]);
  });
  test('switch on: one Ingress, only to the front door, last in the shared group; one replica on staging spot servers', () => {
    const all = render('grafana.enabled=true');
    const ing = all.filter((o) => o.kind === 'Ingress');
    expect(ing.length).toBe(1);
    expect(ing[0].spec.rules.map((r: any) => r.host)).toEqual(['grafana.snatcherseal.com']);
    expect(ing[0].spec.rules[0].http.paths.map((p: any) => [p.path, p.backend.service.name, p.backend.service.port.number])).toEqual([['/', 'grafana-front', 8080]]);
    expect(ing[0].metadata.annotations['alb.ingress.kubernetes.io/group.order']).toBe('910'); // allowed: -1000 to 1000, else the whole shared group stops
    const d = all.find((o) => o.kind === 'Deployment' && o.metadata.name === 'grafana-front');
    expect(d.spec.replicas).toBe(1);
    expect(d.spec.template.spec.nodeSelector).toEqual({ 'karpenter.sh/nodepool': 'nitrite-spot' });
    expect(d.spec.template.spec.automountServiceAccountToken).toBe(false);
  });
  test('sign-in app: its account reaches ONE Secret; the Secret is written without data (the Job fills it); after everything that collects', () => {
    const all = render('grafana.enabled=true');
    const role = all.find((o) => o.kind === 'Role' && o.metadata.name === 'grafana-sign-in-app');
    expect(role.rules).toEqual([{ apiGroups: [''], resources: ['secrets'], resourceNames: ['grafana-logto-app'], verbs: ['get', 'patch'] }]);
    const sec = all.find((o) => o.kind === 'Secret' && o.metadata.name === 'grafana-logto-app');
    expect([sec.data, sec.stringData]).toEqual([undefined, undefined]);
    expect(all.find((o) => o.kind === 'Job' && o.metadata.name === 'grafana-sign-in-app').metadata.annotations['argocd.argoproj.io/sync-wave']).toBe('5');
  });
  test("production's numbers stay out while Grafana's sign-in is staging's", () => {
    if (values.grafana.signIn.namespace === 'nitrite-staging') expect(values.collect.nitrite.enabled).toBe(false);
  });
});

describe.skipIf(!run)('real nginx, attacks from outside', () => {
  const name = `front-test-${process.pid}-${Date.now()}`;
  let base = '';
  const behind = Bun.serve({
    port: 0,
    hostname: '0.0.0.0',
    fetch: async (r) => (new URL(r.url).pathname === '/slow' && (await Bun.sleep(700)), Response.json({ path: new URL(r.url).pathname + new URL(r.url).search, headers: Object.fromEntries(r.headers) }, { headers: { 'x-frame-options': 'SAMEORIGIN' } })),
  });
  // like the load balancer: the visitor's real address comes last
  const visit = (path: string, ip: string, init: RequestInit = {}) => fetch(base + path, { redirect: 'manual', ...init, headers: { ...(init.headers as any), 'x-forwarded-for': [(init.headers as any)?.['x-forwarded-for'], ip].filter(Boolean).join(', ') } });

  beforeAll(async () => {
    // in the test the request comes from docker's own gateway, as in the cluster from the load balancer
    const gateway = sh(['docker', 'network', 'inspect', 'bridge', '-f', '{{(index .IPAM.Config 0).Gateway}}']).stdout.toString().trim();
    const conf = render('grafana.enabled=true', `grafana.front.vpcCidr=${gateway}/32`).find((o) => o.kind === 'ConfigMap' && o.metadata.name === 'grafana-front').data['nginx.conf'];
    const dir = mkdtempSync(join(tmpdir(), 'front-'));
    chmodSync(dir, 0o755); // nginx runs as another user
    writeFileSync(join(dir, 'nginx.conf'), conf.replace('cluster.local:3000;', `cluster.local:${behind.port};`));
    const p = sh(['docker', 'run', '-d', '--name', name, '--read-only', '--tmpfs', '/tmp', '--user', '101:101', '--cap-drop', 'ALL', '--add-host', 'grafana-behind-front.monitoring.svc.cluster.local:host-gateway', '-v', `${dir}:/conf:ro`, '-p', '127.0.0.1::8080', values.grafana.front.image, 'nginx', '-g', 'daemon off;', '-c', '/conf/nginx.conf']);
    if (p.exitCode !== 0) throw new Error(`docker run: ${p.stderr}`);
    base = `http://127.0.0.1:${sh(['docker', 'port', name, '8080/tcp']).stdout.toString().trim().split('\n')[0]!.split(':').pop()}`;
    for (let i = 0; i < 60; i++) {
      if (await fetch(`${base}/front-health`).then((r) => r.ok, () => false)) return;
      await Bun.sleep(250);
    }
    throw new Error(`nginx did not start: ${sh(['docker', 'logs', name]).stderr}`);
  }, 90_000);
  afterAll(() => {
    sh(['docker', 'rm', '-f', '-v', name]);
    behind.stop(true);
  });

  test('a normal page goes through, with the session cookie, https and the real address; what a visitor claims as his address is ignored', async () => {
    const r = await visit('/d/success?from=now-6h', '203.0.113.7', { headers: { cookie: 'grafana_session=x', 'x-forwarded-for': '1.2.3.4' } });
    const j: any = await r.json();
    expect(r.status).toBe(200);
    expect(j.path).toBe('/d/success?from=now-6h');
    expect([j.headers.cookie, j.headers['x-forwarded-proto'], j.headers['x-real-ip'], j.headers['x-forwarded-for']]).toEqual(['grafana_session=x', 'https', '203.0.113.7', '203.0.113.7']);
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('x-robots-tag')).toContain('noindex');
  });
  test('every header that could be a login is taken away', async () => {
    const bad = { authorization: 'Basic YWRtaW46YWRtaW4=', 'x-webauth-user': 'admin', 'x-webauth-email': 'a@example.com', 'x-webauth-role': 'Admin', 'x-jwt-assertion': 'x', 'cf-access-jwt-assertion': 'x', 'x-access-token': 'x', 'x-grafana-id': 'x', 'x-id-token': 'x', 'proxy-authorization': 'Basic x' };
    const j: any = await (await visit('/api/user', '203.0.113.8', { headers: bad })).json();
    for (const k of Object.keys(bad)) expect([k, j.headers[k]]).toEqual([k, undefined]);
  });
  test('closed paths never reach Grafana, also written in a strange way', async () => {
    for (const p of ['/metrics', '//metrics', '/METRICS', '/%6detrics', '/x/../metrics', '/public-dashboards/abc', '/api/public/dashboards/abc', '/api/snapshots', '/api/snapshots/', '/dashboard/snapshot/abc', '/render/d/x', '/swagger', '/api/admin/settings', '/api/serviceaccounts/search', '/api/auth/keys', '/api/user/password/reset', '/api/login/passwordless/start', '/bootdata', '/verify', '/signup', '/invite/abc', '/user/password/reset', '/api/datasources/proxy/uid/numbers/api/v1/admin/tsdb/delete_series'])
      expect([p, (await visit(p, '203.0.113.9')).status]).toEqual([p, 404]);
  });
  test('login: the way to our sign-in is open, a password is refused', async () => {
    expect((await visit('/login', '203.0.113.10')).status).toBe(200);
    expect(((await (await visit('/login/generic_oauth?code=c&state=s', '203.0.113.10')).json()) as any).path).toBe('/login/generic_oauth?code=c&state=s');
    expect((await visit('/login', '203.0.113.10', { method: 'POST', body: '{"user":"admin","password":"admin"}' })).status).toBe(403);
  });
  test('a page that is open when the session ends may ask, and so finds the way back to the sign-in', async () => {
    expect((await visit('/api/login/ping', '203.0.113.15')).status).toBe(200);
  });
  test('one browser page with 36 requests open at once, twice from one office: nothing refused', async () => {
    const all = await Promise.all(Array.from({ length: 72 }, (_, i) => visit(`/slow?${i}`, '203.0.113.16').then((r) => r.status)));
    expect(all.filter((s) => s !== 200)).toEqual([]);
  });
  test("asking for numbers and muting an alarm (POST) works", async () => {
    for (const p of ['/api/ds/query', '/api/alertmanager/grafana/api/v2/silences']) expect((await visit(p, '203.0.113.11', { method: 'POST', body: '{}' })).status).toBe(200);
  });
  test('too many from ONE address: refused; another address is not touched; the one-time code is in no log', async () => {
    const many = await Promise.all(Array.from({ length: 60 }, () => visit('/login?code=never-in-a-log', '203.0.113.12').then((r) => r.status)));
    expect(many.filter((s) => s === 429).length).toBeGreaterThan(20);
    expect((await visit('/login', '203.0.113.13')).status).toBe(200);
    const pages = [];
    for (let i = 0; i < 24; i++) pages.push(...(await Promise.all(Array.from({ length: 20 }, () => visit('/public/build/x.js', '203.0.113.14').then((r) => r.status)))));
    expect(pages.slice(0, 200).every((s) => s === 200)).toBe(true); // a first page load with all its files
    expect(pages.filter((s) => s === 429).length).toBeGreaterThan(20);
    const log = sh(['docker', 'logs', name]);
    expect(log.stdout.toString() + log.stderr.toString()).not.toContain('never-in-a-log');
  }, 60_000);
});
