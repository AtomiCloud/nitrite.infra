// Who gets into Grafana: the REAL Grafana image of the chart, with the settings the chart renders, and a made-up sign-in
// server in the place of ours (Logto). Only the sign-in's address is changed.
//   RENDER_DIR=.render bun test gitops/monitoring-login.test.ts     (needs docker and helm; skipped without, never in CI)
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const chart = join(import.meta.dir, 'charts/monitoring');
const values = Bun.YAML.parse(readFileSync(join(chart, 'values.yaml'), 'utf8')) as any;
const sh = (...cmd: string[]) => Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
const run = Boolean(process.env.RENDER_DIR) && sh('docker', 'version').exitCode === 0 && sh('helm', 'version').exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-login: CI must run this test (needs docker and helm)');

const pod = `monitoring-login-${process.pid}`;
const APP = { id: 'made-up-app', secret: 'made-up+secret/with=signs' };
const ADMIN = { name: 'made-up-inside-name', password: 'made-up-inside-password' };
const PUBLIC = 'https://grafana.snatcherseal.com';

// ------------------------------------------------------------------ the made-up sign-in server
type Person = Record<string, unknown>;
const codes = new Map<string, { person: Person; inIdToken: boolean; challenge: string; redirect: string }>();
const tokens = new Map<string, Person>();
const seen: string[] = [];
let lifetime = 3600;
const part = (x: unknown) => Buffer.from(JSON.stringify(x)).toString('base64url');
const server = run
  ? Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/oidc/token') {
          const form = new URLSearchParams(await req.text());
          const [id, secret] = Buffer.from(req.headers.get('authorization')?.replace('Basic ', '') ?? '', 'base64').toString().split(':').map(decodeURIComponent);
          const code = codes.get(form.get('code') ?? '');
          codes.delete(form.get('code') ?? '');
          const proof = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (id !== APP.id || secret !== APP.secret) return seen.push('wrong app'), Response.json({ error: 'invalid_client' }, { status: 401 });
          if (!code || proof !== code.challenge || form.get('redirect_uri') !== code.redirect) return seen.push('wrong code'), Response.json({ error: 'invalid_grant' }, { status: 400 });
          const access = crypto.randomUUID();
          const { roles, ...rest } = code.person;
          const all = 'roles' in code.person ? code.person : rest;
          tokens.set(access, code.inIdToken ? rest : all);
          const now = Math.floor(Date.now() / 1000);
          const claims = { iss: `http://${req.headers.get('host')}/oidc`, aud: APP.id, iat: now, exp: now + lifetime, ...(code.inIdToken ? all : rest) };
          return Response.json({ access_token: access, token_type: 'Bearer', expires_in: lifetime, scope: 'openid profile email roles', id_token: `${part({ alg: 'ES384', typ: 'JWT' })}.${part(claims)}.bWFkZS11cA` });
        }
        if (path === '/oidc/me') {
          const person = tokens.get(req.headers.get('authorization')?.replace('Bearer ', '') ?? '');
          return person ? Response.json(person) : new Response('', { status: 401 });
        }
        return new Response('', { status: 404 });
      },
    })
  : undefined;

// ------------------------------------------------------------------ a browser: keeps its cookies, follows nothing by itself
let grafana = '';
class Browser {
  cookies = new Map<string, string>();
  async go(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
    const r = await fetch(`${grafana}${path}`, { ...init, headers, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) {
      const [, name, value] = c.match(/^([^=]+)=([^;]*)/)!;
      if (value && !/max-age=0/i.test(c)) this.cookies.set(name!, value);
      else this.cookies.delete(name!);
    }
    return r;
  }
  /** the way to the sign-in and back, as this person */
  async signIn(person: Person, { inIdToken = true, change = (back: URLSearchParams) => back } = {}) {
    const out = await this.go('/login/generic_oauth');
    const to = new URL(out.headers.get('location')!);
    const code = crypto.randomUUID();
    codes.set(code, { person, inIdToken, challenge: to.searchParams.get('code_challenge') ?? '', redirect: to.searchParams.get('redirect_uri') ?? '' });
    const back = change(new URLSearchParams({ code, state: to.searchParams.get('state')! }));
    return { to, back: await this.go(`/login/generic_oauth?${back}`) };
  }
  me = async () => {
    const r = await this.go('/api/user');
    return r.ok ? ((await r.json()) as any) : r.status;
  };
  role = async () => {
    const r = await this.go('/api/user/orgs');
    return r.ok ? ((await r.json()) as any[]).map((o) => o.role).join() : r.status;
  };
}
const inside = (path: string, init: RequestInit = {}) => fetch(`${grafana}${path}`, { ...init, headers: { authorization: `Basic ${btoa(`${ADMIN.name}:${ADMIN.password}`)}`, 'content-type': 'application/json' } });
const accounts = async () => ((await (await inside('/api/users?perpage=1000')).json()) as any[]).map((u) => u.email).sort();
let n = 0;
const person = (roles?: unknown, more: Person = {}): Person => ({ sub: `made-up-${++n}`, name: `Made Up ${n}`, email: `made-up-${n}@example.com`, email_verified: true, ...(roles === undefined ? {} : { roles }), ...more });

let home = '';
let config: Record<string, Record<string, string>> = {};
beforeAll(async () => {
  if (!run) return;
  const r = sh('helm', 'template', 'monitoring', chart, '--namespace', 'monitoring', '--set', 'grafana.enabled=true');
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  const g = docsOf(r.stdout.toString()).find((d) => d.kind === 'Grafana')!.spec;
  config = g.config;
  // the operator writes it like this (its controllers/config/grafana_ini.go)
  const ini = Object.entries(config).map(([section, keys]) => `[${section}]\n${Object.entries(keys).map(([k, v]) => `${k} = ${v}`).join('\n')}\n`).join('\n');
  expect(ini.match(/https:\/\/auth\.staging\.snatcherseal\.com/g)!.length).toBe(4);
  home = mkdtempSync(join(tmpdir(), 'sign-in-'));
  chmodSync(home, 0o755);
  writeFileSync(join(home, 'grafana.ini'), ini.replaceAll('https://auth.staging.snatcherseal.com', `http://127.0.0.1:${server!.port}`));
  const free = Bun.serve({ port: 0, fetch: () => new Response('') });
  const port = free.port;
  await free.stop(true);
  const env = { GF_SECURITY_ADMIN_USER: ADMIN.name, GF_SECURITY_ADMIN_PASSWORD: ADMIN.password, GF_AUTH_GENERIC_OAUTH_CLIENT_ID: APP.id, GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET: APP.secret, GF_SERVER_HTTP_ADDR: '127.0.0.1', GF_SERVER_HTTP_PORT: String(port), GF_PLUGINS_PREINSTALL_DISABLED: 'true' };
  const up = sh('docker', 'run', '-d', '--name', pod, '--network', 'host', '-v', `${home}/grafana.ini:/etc/grafana/grafana.ini:ro`, ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]), `grafana/grafana:${g.version}`);
  if (up.exitCode !== 0) throw new Error(up.stderr.toString());
  grafana = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 360; i++) {
    if (await fetch(`${grafana}/api/health`).then((x) => x.ok, () => false)) return;
    await Bun.sleep(500);
  }
  throw new Error(`Grafana does not start: ${sh('docker', 'logs', '--tail', '20', pod).stdout}`);
}, 240_000);
afterAll(() => {
  if (!run) return;
  sh('docker', 'rm', '-f', '-v', pod);
  server!.stop(true);
  if (home) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!run)('the real Grafana', () => {
  test('a visitor is sent to our sign-in at once, with everything it needs', async () => {
    const b = new Browser();
    const first = await b.go('/');
    expect([first.status, first.headers.get('location')]).toEqual([302, '/login']);
    const login = await b.go('/login');
    expect([login.status, login.headers.get('location')]).toEqual([307, '/login/generic_oauth?redirectTo='] as any);
    const { to } = await b.signIn(person());
    expect(`${to.origin}${to.pathname}`).toBe(`http://127.0.0.1:${server!.port}/oidc/auth`);
    expect(Object.fromEntries(['client_id', 'redirect_uri', 'response_type', 'scope', 'code_challenge_method'].map((k) => [k, to.searchParams.get(k)]))).toEqual({
      client_id: APP.id, redirect_uri: `${PUBLIC}/login/generic_oauth`, response_type: 'code', scope: 'openid profile email roles', code_challenge_method: 'S256',
    });
    expect(to.searchParams.get('state')!.length).toBeGreaterThan(20);
  });

  // the roles in the login's own token, or only at /oidc/me: Grafana reads both
  for (const inIdToken of [true, false]) {
    const where = inIdToken ? 'in the token' : 'at /oidc/me';
    test.each([['owner', ['owner']], ['admin', ['admin']], ['both', ['admin', 'owner']], ['one of several', ['tester', 'owner']]])(`IN, as Editor: %s (${where})`, async (_, roles) => {
      const b = new Browser();
      const p = person(roles);
      const { back } = await b.signIn(p, { inIdToken });
      expect([back.status, back.headers.get('location')]).toEqual([302, '/']);
      const me = await b.me();
      expect([me.email, me.isGrafanaAdmin, await b.role()]).toEqual([p.email, false, 'Editor']);
    });

    test.each<[string, unknown]>([
      ['no roles at all', undefined], ['an empty list', []], ['null', null], ['a customer', ['customer']],
      ['superowner', ['superowner']], ['administrator', ['administrator']], ['Owner with a capital', ['Owner']], ['both names in one', ['owner,admin']],
      ['a plain text superowner', 'superowner'], ['a plain text owner', 'owner'], ['true', true], ['an object', { owner: true }], ['a list in a list', [['owner']]],
    ])(`REFUSED, and no account is made: %s (${where})`, async (_, roles) => {
      const b = new Browser();
      const p = person(roles, { role: 'Admin', groups: ['owner'], grafana_admin: true, is_admin: true });
      const { back } = await b.signIn(p, { inIdToken });
      expect(back.headers.get('location')).toMatch(/^\/login/);
      expect([await b.me(), b.cookies.has('grafana_session')]).toEqual([401, false]);
      expect(await accounts()).not.toContain(p.email as string);
    });
  }

  test('who loses the role is refused at the next login', async () => {
    const p = person(['admin']);
    await new Browser().signIn(p);
    expect(await accounts()).toContain(p.email as string);
    for (const roles of [[], undefined, ['customer']]) {
      const b = new Browser();
      await b.signIn({ ...p, roles });
      expect(await b.me()).toBe(401);
    }
  });

  test('the same e-mail address is not the same person: nobody takes over an account', async () => {
    const p = person(['owner']);
    const first = new Browser();
    await first.signIn(p);
    const other = new Browser();
    await other.signIn(person(['admin'], { email: p.email }));
    expect(await other.me()).toBe(401);
    const thief = new Browser(); // the login that is there for the inside
    await thief.signIn(person(['admin'], { email: 'admin@localhost', username: ADMIN.name, preferred_username: ADMIN.name, login: ADMIN.name }));
    const me = await thief.me();
    expect(me === 401 || (me.isGrafanaAdmin === false && me.id !== 1)).toBe(true);
    expect((await first.me()).email).toBe(p.email);
  });

  test('an answer of the sign-in counts once, only in the browser that asked, and only whole', async () => {
    const without = async (change: (b: URLSearchParams) => URLSearchParams) => {
      const b = new Browser();
      await b.signIn(person(['owner']), { change });
      return b.me();
    };
    expect(await without((b) => (b.set('state', 'made-up'), b))).toBe(401);
    expect(await without((b) => (b.delete('state'), b))).toBe(401);
    expect(await without((b) => (b.set('code', 'made-up'), b))).toBe(401);
    // the finished answer, opened in another browser
    let answer = '';
    const b = new Browser();
    await b.signIn(person(['owner']), { change: (x) => ((answer = x.toString()), new URLSearchParams({ error: 'x' })) });
    const other = new Browser();
    await other.go('/login/generic_oauth');
    await other.go(`/login/generic_oauth?${answer}`);
    expect(await other.me()).toBe(401);
  });

  test('no other way in: form, sign-up, invitation, headers, tokens in the address, other services, public pages', async () => {
    const json = (body: unknown, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const b = new Browser();
    // even with the RIGHT name and password the form is closed
    const form = await b.go('/login', json({ user: ADMIN.name, password: ADMIN.password }));
    expect([form.status, ((await form.json()) as any).message, b.cookies.has('grafana_session')]).toEqual([400, 'BadRequest', false]); // 200 "Logged in" when disable_login_form is false
    const closed: [string, RequestInit?][] = [
      ['/api/user/signup', json({ email: 'x@example.com' })],
      ['/api/user/signup/step2', json({ email: 'x@example.com', username: 'x', password: 'made-up-password-1' })],
      ['/api/user/password/send-reset-email', json({ userOrEmail: ADMIN.name })],
      ['/api/user/invite/complete', json({ inviteCode: 'x', email: 'x@example.com', username: 'x', password: 'made-up-password-1' })],
      ['/api/login/passwordless/start', json({ email: 'x@example.com' })],
      ['/api/snapshots', json({ dashboard: {} })],
      ['/api/snapshots/made-up'], ['/api/public/dashboards/00000000000000000000000000000000'], ['/metrics'],
      ['/api/user'], ['/api/search'], ['/api/datasources'], ['/api/org/users'], ['/api/dashboards/uid/polling'], ['/api/v1/provisioning/alert-rules'], ['/api/datasources/proxy/uid/numbers/api/v1/query?query=up'],
    ];
    for (const [path, init] of closed) {
      const r = await b.go(path, init);
      expect([path, r.status >= 400 || /^\/login/.test(r.headers.get('location') ?? '')]).toEqual([path, true]);
    }
    const token = `${part({ alg: 'none' })}.${part({ sub: ADMIN.name, email: 'admin@localhost', roles: ['owner'] })}.`;
    for (const headers of [{ 'X-WEBAUTH-USER': ADMIN.name }, { 'X-JWT-Assertion': token }, { 'Cf-Access-Jwt-Assertion': token }, { authorization: `Bearer ${token}` }, { 'X-Grafana-Id': token }, { 'X-Access-Token': token }, { authorization: `Basic ${btoa(`${ADMIN.name}:wrong`)}` }, { authorization: `Basic ${btoa('admin:admin')}` }, { 'X-Forwarded-For': '127.0.0.1' }] as Record<string, string>[]) {
      expect([Object.keys(headers)[0], (await b.go('/api/user', { headers })).status]).toEqual([Object.keys(headers)[0], 401]);
    }
    expect((await b.go(`/api/user?auth_token=${token}`)).status).toBe(401);
    for (const other of ['github', 'google', 'gitlab', 'azuread', 'okta', 'grafana_com']) {
      const r = await b.go(`/login/${other}`);
      expect([other, r.status >= 400 || /^\/login/.test(r.headers.get('location') ?? '')]).toEqual([other, true]);
    }
    // strangers are not told which version runs (the source of the login page still says it: Grafana has no switch for that)
    const version = values.grafana.version;
    for (const path of ['/api/health', '/api/frontend/settings']) expect([path, (await (await b.go(path)).text()).includes(version)]).toEqual([path, false]);
    expect(b.cookies.has('grafana_session')).toBe(false);
  });

  test('an Editor manages no people, logins or data sources', async () => {
    const b = new Browser();
    await b.signIn(person(['owner']));
    const post = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    for (const [path, init] of [['/api/users'], ['/api/admin/settings'], ['/api/org/invites', post({ loginOrEmail: 'x@example.com', role: 'Admin' })], ['/api/serviceaccounts', post({ name: 'x', role: 'Editor' })], ['/api/datasources', post({ name: 'x', type: 'prometheus', access: 'proxy', url: 'http://127.0.0.1' })], ['/api/v1/sso-settings/generic_oauth']] as [string, RequestInit?][]) {
      expect([path, (await b.go(path, init)).status]).toEqual([path, 403]);
    }
  });

  test('the session: its cookie is closed to scripts and to http; signing out ends it at our sign-in too', async () => {
    const b = new Browser();
    const { back } = await b.signIn(person(['admin']));
    const cookie = back.headers.getSetCookie().find((c) => c.startsWith('grafana_session='))!;
    for (const word of ['HttpOnly', 'Secure', 'SameSite=Lax']) expect(cookie).toContain(word);
    const out = await b.go('/logout');
    const to = new URL(out.headers.get('location')!);
    expect([to.pathname, to.searchParams.get('post_logout_redirect_uri'), Boolean(to.searchParams.get('id_token_hint'))]).toEqual(['/oidc/session/end', PUBLIC, true]);
    expect(await b.me()).toBe(401);
    expect([config.auth!.login_maximum_lifetime_duration, config.auth!.login_maximum_inactive_lifetime_duration]).toEqual(['8h', '1h']);
  });

  test('somebody can be put out at once, with the inside login', async () => {
    const b = new Browser();
    await b.signIn(person(['admin']));
    const { id } = await b.me();
    expect((await inside(`/api/admin/users/${id}/logout`, { method: 'POST' })).status).toBe(200);
    expect(await b.me()).toBe(401);
  });

  test('a login lasts longer than the token of our sign-in (we ask for no new one)', async () => {
    lifetime = 2;
    const b = new Browser();
    await b.signIn(person(['owner']));
    lifetime = 3600;
    await Bun.sleep(4_000);
    expect((await b.me()).email).toMatch(/^made-up-/);
  });

  test('the inside login still works for the operator and for an emergency (the nginx in front never lets it through)', async () => {
    expect((await inside('/api/org')).status).toBe(200);
    expect(seen).toEqual(['wrong code']); // the one made-up code above
  });
});
