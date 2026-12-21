// Provisioner logic against an in-memory fake of the Logto Management API and
// the Kubernetes API (no network, no cluster). The real Logto 1.46 run is in
// the PR notes (docker); these pin the idempotency and delivery rules.
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASE_KEYS,
  KEYS,
  keysFor,
  zincAppFromEnv,
  Kube,
  Logto,
  M2M_JWT_SCRIPT,
  PENDING,
  SIGN_IN_CSS,
  SIGN_IN_CSS_LIGHT,
  signInAssetsFromEnv,
  UNSET,
  USER_JWT_SCRIPT,
  SES_CONNECTOR_ID,
  GOOGLE_CONNECTOR_ID,
  GOOGLE_FACTORY_ID,
  googleFromEnv,
  googleSpec,
  SMTP_CONNECTOR_ID,
  checkIdentityArn,
  deliver,
  desired,
  emailFromEnv,
  ensureSecret,
  main,
  reconcile,
  signInPolicyFromEnv,
  testAccountFromEnv,
  logtoI18nFromEnv,
  deepMerge,
  TEST_ACCOUNT_NAME,
} from './provision';

// zinc's app ON (staging); the ZINC_APP=off tests use WANT_NO_ZINC
const WANT = desired('https://api.snatcherseal.com', 'https://snatcherseal.com/', 'SignIn', null, { zincApp: true });
const WANT_NO_ZINC = desired('https://api.snatcherseal.com', 'https://snatcherseal.com/');
let seq = 0;
const nid = () => `id${String(++seq).padStart(19, '0')}`;

type Call = { method: string; path: string; body?: any };

/** In-memory Logto Management API (only what the provisioner uses). */
class FakeLogto {
  // Logto ships its own Management API resource; its only scope is `all`
  resources: any[] = [{ id: 'mgmt-res', name: 'Logto Management API', indicator: 'https://default.logto.app/api', isDefault: false }];
  scopes: Record<string, any[]> = { 'mgmt-res': [{ id: 'mgmt-all', name: 'all' }] };
  roles: any[] = [{ id: 'mgmt-role', name: 'Logto Management API access', type: 'MachineToMachine' }];
  roleScopes: Record<string, string[]> = {};
  apps: any[] = [{ id: 'bootstrapm2m', name: 'Bootstrap M2M', type: 'MachineToMachine' }];
  appRoles: Record<string, string[]> = {};
  secrets: Record<string, any[]> = {};
  jwt: Record<string, any> = {};
  connectors: any[] = [];
  sesWorks = true; // the connector test route: false = SES rejects (unverified domain, bad key)
  tests: any[] = [];
  hideSocial = new Set<string>(); // test seam: a connector Logto does not see (yet) for this target
  // Logto OSS seed: open registration, Logto's own colour
  // as Logto 1.46 ships (GET /api/sign-in-exp on a fresh tenant)
  sie: any = {
    signInMode: 'SignInAndRegister',
    color: { primaryColor: '#6139F6', isDarkModeEnabled: false, darkPrimaryColor: '#8768F8' },
    signUp: {},
    socialSignInConnectorTargets: [],
    socialSignIn: {},
    termsOfUseUrl: null,
    privacyPolicyUrl: null,
    agreeToTermsPolicy: 'Automatic',
    branding: { logoUrl: 'https://logto.io/logo.svg', darkLogoUrl: 'https://logto.io/logo-dark.svg' },
    customCss: null,
  };
  appSie: Record<string, any> = {};
  users: any[] = [];
  userRoles: Record<string, any[]> = {};
  phrases: Record<string, any> = {};
  emailTemplates: any[] = [];
  calls: Call[] = [];
  m2m = { id: 'bootstrapm2m', secret: 'boot-secret' };

  addApp(a: any, secretValue = `sec-${a.name}-${nid()}`) {
    const app = { id: nid(), oidcClientMetadata: { redirectUris: [], postLogoutRedirectUris: [] }, customClientMetadata: {}, ...a };
    this.apps.push(app);
    this.secrets[app.id] = [{ name: 'Default secret', value: secretValue, createdAt: 1, expiresAt: null }];
    return app;
  }

  writes() {
    return this.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/oidc'));
  }

  fetch = async (url: string, init: any = {}): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    const json = (v: any, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/oidc/.well-known/openid-configuration') return json({ issuer: 'x' });
    if (u.pathname === '/oidc/token') {
      this.calls.push({ method, path: '/oidc/token' });
      const [id, secret] = Buffer.from(String(init.headers.authorization).slice(6), 'base64').toString().split(':');
      const form = new URLSearchParams(String(init.body));
      if (id !== this.m2m.id || secret !== this.m2m.secret) return json({ error: 'invalid_client' }, 401);
      if (form.get('resource') !== 'https://default.logto.app/api' || form.get('scope') !== 'all') return json({ error: 'invalid_target' }, 400);
      return json({ access_token: 'mgmt-token' });
    }
    expect(init.headers.authorization).toBe('Bearer mgmt-token');
    const path = u.pathname.replace(/^\/api/, '');
    this.calls.push({ method, path, body });
    const page = Number(u.searchParams.get('page') ?? 1);
    const size = Number(u.searchParams.get('page_size') ?? 20);
    const paged = (xs: any[]) => json(xs.slice((page - 1) * size, page * size));
    let m: RegExpMatchArray | null;

    if (path === '/resources' && method === 'GET') return paged(this.resources);
    if (path === '/resources' && method === 'POST') {
      const r = { id: nid(), isDefault: false, ...body };
      this.resources.push(r);
      return json(r, 201);
    }
    if ((m = path.match(/^\/resources\/([^/]+)\/is-default$/)) && method === 'PATCH') {
      for (const r of this.resources) r.isDefault = r.id === m[1] && body.isDefault;
      return json(this.resources.find((r) => r.id === m![1]));
    }
    if ((m = path.match(/^\/resources\/([^/]+)\/scopes$/))) {
      const list = (this.scopes[m[1]] ??= []);
      if (method === 'GET') return paged(list);
      const s = { id: nid(), ...body };
      list.push(s);
      return json(s, 201);
    }
    if (path === '/roles' && method === 'GET') return paged(this.roles);
    if (path === '/roles' && method === 'POST') {
      if (this.roles.some((r) => r.name === body.name)) return json({ code: 'role.name_in_use' }, 422);
      const r = { id: nid(), ...body };
      this.roles.push(r);
      return json(r, 200);
    }
    if ((m = path.match(/^\/roles\/([^/]+)\/scopes$/))) {
      const have = (this.roleScopes[m[1]] ??= []);
      if (method === 'GET') return paged(have.map((id) => ({ id })));
      have.push(...body.scopeIds);
      return json([], 201);
    }
    if (path === '/applications' && method === 'GET') return paged(this.apps);
    if (path === '/applications' && method === 'POST') return json(this.addApp(body), 200);
    if ((m = path.match(/^\/applications\/([^/]+)$/)) && method === 'PATCH') {
      const a = this.apps.find((x) => x.id === m![1]);
      Object.assign(a, body);
      return json(a);
    }
    if ((m = path.match(/^\/roles\/([^/]+)\/applications$/)) && method === 'GET') {
      const roleId = m[1];
      return paged(this.apps.filter((a) => (this.appRoles[a.id] ?? []).includes(roleId)).map((a) => ({ id: a.id, name: a.name })));
    }
    if ((m = path.match(/^\/applications\/([^/]+)\/roles$/))) {
      const have = (this.appRoles[m[1]] ??= []);
      if (method === 'GET') return paged(have.map((id) => ({ id })));
      have.push(...body.roleIds);
      return json(null, 201);
    }
    if ((m = path.match(/^\/applications\/([^/]+)\/secrets$/))) {
      const list = (this.secrets[m[1]] ??= []);
      if (method === 'GET') return json(list);
      const s = { name: body.name, value: `new-${nid()}`, createdAt: 2, expiresAt: null };
      list.push(s);
      return json(s, 201);
    }
    if (path === '/connectors' && method === 'GET') return json(this.connectors);
    if ((m = path.match(/^\/connectors\/([^/]+)\/test$/)) && method === 'POST') {
      this.tests.push({ factoryId: m[1], ...body });
      return this.sesWorks ? new Response(null, { status: 204 }) : json({ code: 'connector.invalid_response' }, 400);
    }
    if (path === '/connectors' && method === 'POST') {
      const c = { id: nid(), type: body.connectorId === SES_CONNECTOR_ID || body.connectorId === SMTP_CONNECTOR_ID ? 'Email' : 'Social', ...body };
      // Logto 1.46 (routes/connector/index.ts): a new email connector REPLACES the old one in one step
      if (c.type === 'Email') this.connectors = this.connectors.filter((x) => x.type !== 'Email');
      this.connectors.push(c);
      return json(c, 200);
    }
    if ((m = path.match(/^\/connectors\/([^/]+)$/)) && method === 'PATCH') {
      const c = this.connectors.find((x) => x.id === m![1]);
      Object.assign(c, body);
      return json(c);
    }
    if (path === '/sign-in-exp') {
      if (method === 'GET') return json(this.sie);
      // Logto refuses an email sign-up identifier without an email connector
      if (body.signUp?.secondaryIdentifiers?.some((x: any) => x.identifier === 'email') && !this.connectors.some((c) => c.type === 'Email')) {
        return json({ code: 'sign_in_experiences.enabled_connector_not_found' }, 400);
      }
      // ... and, like the real PATCH /sign-in-exp, a social target without a connector is
      // DROPPED silently (200, no error): the provisioner must read the result back
      const sieBody = { ...body };
      if (body.socialSignInConnectorTargets) {
        sieBody.socialSignInConnectorTargets = body.socialSignInConnectorTargets.filter((t: string) => !this.hideSocial.has(t) && this.connectors.some((c) => c.type === 'Social' && c.connectorId.replace(/-universal$/, '') === t));
      }
      Object.assign(this.sie, sieBody);
      return json(this.sie);
    }
    if ((m = path.match(/^\/applications\/([^/]+)\/sign-in-experience$/))) {
      if (method === 'GET') return this.appSie[m[1]] ? json(this.appSie[m[1]]) : json({ code: 'entity.not_exists_with_id' }, 404);
      this.appSie[m[1]] = { applicationId: m[1], color: {}, branding: {}, ...body };
      return json(this.appSie[m[1]], 201);
    }
    if (path === '/users' && method === 'GET') {
      // only the exact primary-email search the provisioner uses (Logto: case-insensitive)
      expect(u.searchParams.get('mode.primaryEmail')).toBe('exact');
      const want = String(u.searchParams.get('search.primaryEmail')).toLowerCase();
      return json(this.users.filter((x) => String(x.primaryEmail).toLowerCase() === want));
    }
    if (path === '/users' && method === 'POST') {
      const x = { id: nid(), customData: {}, ...body };
      this.users.push(x);
      return json(x, 200);
    }
    if ((m = path.match(/^\/users\/([^/]+)\/roles$/)) && method === 'GET') return json(this.userRoles[m[1]] ?? []);
    if ((m = path.match(/^\/custom-phrases\/([^/]+)$/))) {
      // Logto validates the tag against its own list: Malay is ms-MY, never ms
      if (!['en', 'ms-MY', 'zh-CN'].includes(m[1])) return json({ code: 'guard.invalid_input' }, 400);
      if (method === 'GET') return this.phrases[m[1]] ? json({ languageTag: m[1], translation: this.phrases[m[1]] }) : json({ code: 'entity.not_found' }, 404);
      this.phrases[m[1]] = body;
      return json({ languageTag: m[1], translation: body });
    }
    if (path === '/email-templates' && method === 'GET') return json(this.emailTemplates);
    if (path === '/email-templates' && method === 'PUT') {
      for (const t of body.templates) {
        this.emailTemplates = this.emailTemplates.filter((x) => !(x.languageTag === t.languageTag && x.templateType === t.templateType));
        this.emailTemplates.push({ id: nid(), ...t });
      }
      return json(body.templates);
    }
    if ((m = path.match(/^\/users\/([^/]+)\/custom-data$/)) && method === 'PATCH') {
      const x = this.users.find((y) => y.id === m![1]);
      x.customData = body.customData;
      return json(x.customData);
    }
    if ((m = path.match(/^\/configs\/jwt-customizer\/([a-z-]+)$/))) {
      if (method === 'GET') return this.jwt[m[1]] ? json(this.jwt[m[1]]) : json({ code: 'entity.not_found' }, 404);
      this.jwt[m[1]] = body;
      return json(body);
    }
    return json({ code: 'not_found' }, 404);
  };
}

/** In-memory Kubernetes API: one Secret + a few ExternalSecrets. */
class FakeKube {
  secret: Record<string, string> | undefined;
  annotations: Record<string, string> = {};
  createdLabels: Record<string, string> | undefined;
  failing = new Set<string>(); // ExternalSecrets whose PATCH answers 500
  rv = 1; // the Secret's resourceVersion: bumped on every write, checked when a PATCH names one
  beforePatch?: () => void; // test seam: another writer acting between our GET and our PATCH
  externalSecrets: Record<string, Record<string, string>> = {};
  calls: Call[] = [];
  constructor(initial?: Record<string, string>, es: string[] = ['zinc', 'argon', 'helium']) {
    if (initial) this.secret = Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, Buffer.from(v).toString('base64')]));
    for (const e of es) this.externalSecrets[e] = {};
  }
  plain() {
    return Object.fromEntries(Object.entries(this.secret ?? {}).map(([k, v]) => [k, Buffer.from(v, 'base64').toString()]));
  }
  fetch = async (url: string, init: any = {}): Promise<Response> => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({ method, path: u.pathname, body });
    expect(init.headers.authorization).toBe('Bearer sa-token');
    const json = (v: any, status = 200) => new Response(JSON.stringify(v), { status });
    if (u.pathname === '/api/v1/namespaces/nitrite/secrets' && method === 'POST') {
      if (this.secret) return json({}, 409);
      expect(body.type).toBe('Opaque');
      expect(body.metadata.name).toBe('nitrite-logto-apps');
      this.secret = { ...body.data };
      this.rv = 1;
      this.createdLabels = body.metadata.labels;
      return json(body, 201);
    }
    if (u.pathname === '/api/v1/namespaces/nitrite/secrets/nitrite-logto-apps') {
      if (!this.secret) return json({}, 404);
      if (method === 'GET') return json({ data: this.secret, metadata: { annotations: { ...this.annotations }, resourceVersion: String(this.rv) } });
      if (this.beforePatch) {
        const hook = this.beforePatch;
        this.beforePatch = undefined;
        hook();
      }
      if (body.metadata?.resourceVersion && body.metadata.resourceVersion !== String(this.rv)) return json({ reason: 'Conflict' }, 409);
      this.rv++;
      expect(init.headers['content-type']).toBe('application/merge-patch+json');
      if (body.data) Object.assign(this.secret, body.data);
      for (const [k, v] of Object.entries((body.metadata?.annotations ?? {}) as Record<string, string | null>)) {
        if (v === null) delete this.annotations[k];
        else this.annotations[k] = v;
      }
      return json({});
    }
    const m = u.pathname.match(/^\/apis\/external-secrets\.io\/v1\/namespaces\/nitrite\/externalsecrets\/([^/]+)$/);
    if (m && method === 'PATCH') {
      if (this.failing.has(m[1])) return json({}, 500);
      if (!this.externalSecrets[m[1]]) return json({}, 404);
      Object.assign(this.externalSecrets[m[1]], body.metadata.annotations);
      return json({});
    }
    return json({}, 403); // anything else: the Role does not allow it
  };
}

const placeholder = () => Object.fromEntries(KEYS.map((k) => [k, UNSET]));
const quiet = () => {
  const lines: string[] = [];
  return { lines, log: (m: string) => lines.push(m) };
};

describe('reconcile (Logto)', () => {
  test('fresh Logto: creates everything zinc/argon/tin/helium need', async () => {
    const f = new FakeLogto();
    const { log } = quiet();
    const creds = await reconcile(new Logto('http://lithium', 'mgmt-token', f.fetch as any), WANT, log);

    const res = f.resources.find((r) => r.indicator === 'https://api.snatcherseal.com');
    expect(res.isDefault).toBe(true);
    const tinScope = f.scopes[res.id].find((s) => s.name === 'tin');
    const role = (n: string) => f.roles.find((r) => r.name === n);
    expect(role('tin').type).toBe('MachineToMachine');
    expect(role('admin').type).toBe('User');
    expect(role('owner').type).toBe('User');
    expect(f.roleScopes[role('tin').id]).toEqual([tinScope.id]);

    const app = (n: string) => f.apps.find((a) => a.name === n);
    expect(app('nitrite-site').type).toBe('Traditional');
    expect(app('nitrite-site').oidcClientMetadata).toEqual({
      redirectUris: ['https://snatcherseal.com/callback'],
      postLogoutRedirectUris: ['https://snatcherseal.com'],
    });
    expect(app('nitrite-site').customClientMetadata).toEqual({ corsAllowedOrigins: ['https://snatcherseal.com'] });
    for (const n of ['nitrite-tin', 'nitrite-helium']) {
      expect(app(n).type).toBe('MachineToMachine');
      expect(f.appRoles[app(n).id]).toEqual([role('tin').id]);
    }
    expect(f.appRoles[app('nitrite-site').id]).toBeUndefined();
    // zinc: M2M app whose only role grants the Management API scope (Logto OSS has only `all`), nothing of ours
    expect(role('zinc-user-delete').type).toBe('MachineToMachine');
    expect(f.roleScopes[role('zinc-user-delete').id]).toEqual(['mgmt-all']);
    expect(app('nitrite-zinc').type).toBe('MachineToMachine');
    expect(f.appRoles[app('nitrite-zinc').id]).toEqual([role('zinc-user-delete').id]);
    expect(f.roleScopes[role('tin').id]).not.toContain('mgmt-all');
    // the built-in Management API resource is never created, renamed or made default
    expect(f.resources.filter((r) => r.indicator === 'https://default.logto.app/api')).toEqual([
      { id: 'mgmt-res', name: 'Logto Management API', indicator: 'https://default.logto.app/api', isDefault: false },
    ]);
    expect(f.jwt['access-token']).toEqual({ script: USER_JWT_SCRIPT });
    expect(f.jwt['client-credentials']).toEqual({ script: M2M_JWT_SCRIPT });
    expect(f.sie.signInMode).toBe('SignIn'); // no self-registration by default
    expect(f.sie.color).toEqual({ primaryColor: '#15295A', isDarkModeEnabled: true, darkPrimaryColor: '#C5CAD3' });
    expect(f.sie.branding).toEqual({
      logoUrl: 'https://snatcherseal.com/brand/logo-384.webp',
      darkLogoUrl: 'https://snatcherseal.com/brand/logo-384.webp',
      favicon: 'https://snatcherseal.com/icon.png',
      darkFavicon: 'https://snatcherseal.com/icon.png',
    });
    expect(f.sie.customCss).toBe(SIGN_IN_CSS);
    expect({ t: f.sie.termsOfUseUrl, p: f.sie.privacyPolicyUrl, a: f.sie.agreeToTermsPolicy }).toEqual({
      t: 'https://snatcherseal.com/terms',
      p: 'https://snatcherseal.com/privacy',
      a: 'ManualRegistrationOnly',
    });
    expect(f.appSie[app('nitrite-site').id].displayName).toBe('SnatcherSeal');
    expect(f.appSie[app('nitrite-tin').id]).toBeUndefined();

    expect(creds).toEqual({
      SITE_APP_ID: app('nitrite-site').id,
      SITE_APP_SECRET: f.secrets[app('nitrite-site').id][0].value,
      TIN_CLIENT_ID: app('nitrite-tin').id,
      TIN_CLIENT_SECRET: f.secrets[app('nitrite-tin').id][0].value,
      HELIUM_CLIENT_ID: app('nitrite-helium').id,
      HELIUM_CLIENT_SECRET: f.secrets[app('nitrite-helium').id][0].value,
      ZINC_CLIENT_ID: app('nitrite-zinc').id,
      ZINC_CLIENT_SECRET: f.secrets[app('nitrite-zinc').id][0].value,
    });
  });

  test('zinc role: a Logto without the Management API resource (or its scope) is refused, nothing guessed', async () => {
    const noRes = new FakeLogto();
    noRes.resources = [];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', noRes.fetch as any), WANT, () => {})).rejects.toThrow(
      /Management API resource https:\/\/default\.logto\.app\/api not found/,
    );
    const noScope = new FakeLogto();
    noScope.scopes['mgmt-res'] = [];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', noScope.fetch as any), WANT, () => {})).rejects.toThrow(
      /Management API scope "all" \(role zinc-user-delete\) not found/,
    );
    expect(noScope.roles.some((r) => r.name === 'zinc-user-delete')).toBe(false);
  });

  test('zinc role/app are privileged: an adopted one with extra grants is refused, no creds delivered', async () => {
    // extra scope on an adopted zinc-user-delete role
    const a = new FakeLogto();
    a.resources.push({ id: 'ours', name: 'x', indicator: 'https://api.snatcherseal.com', isDefault: true });
    a.scopes['ours'] = [{ id: 'tin-scope', name: 'tin' }];
    a.roles.push({ id: 'zrole', name: 'zinc-user-delete', type: 'MachineToMachine' });
    a.roleScopes['zrole'] = ['tin-scope'];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', a.fetch as any), WANT, () => {})).rejects.toThrow(
      /role "zinc-user-delete" holds 1 scope\(s\) we do not grant/,
    );
    expect(a.roleScopes['zrole']).toEqual(['tin-scope']); // nothing granted on top
    // extra role on an adopted nitrite-zinc app
    const b = new FakeLogto();
    const zapp = b.addApp({ name: 'nitrite-zinc', type: 'MachineToMachine', description: 'zinc API: deletes the Logto user when an account is erased' });
    b.appRoles[zapp.id] = ['mgmt-role'];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', b.fetch as any), WANT, () => {})).rejects.toThrow(
      /application "nitrite-zinc" holds 1 role\(s\) we do not assign/,
    );
    // an EMPTY pre-existing zinc-user-delete role already held by another app: refused before any scope is granted
    const d = new FakeLogto();
    d.roles.push({ id: 'zrole2', name: 'zinc-user-delete', type: 'MachineToMachine' });
    const other = d.addApp({ name: 'unrelated-worker', type: 'MachineToMachine' });
    d.appRoles[other.id] = ['zrole2'];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', d.fetch as any), WANT, () => {})).rejects.toThrow(
      /role "zinc-user-delete" is held by 1 application\(s\) we do not assign it to/,
    );
    expect(d.roleScopes['zrole2'] ?? []).toEqual([]); // never escalated
    // a pre-existing nitrite-zinc app we did not make (different description): refused, its role never escalated
    const e = new FakeLogto();
    e.roles.push({ id: 'zrole3', name: 'zinc-user-delete', type: 'MachineToMachine' });
    const fake = e.addApp({ name: 'nitrite-zinc', type: 'MachineToMachine', description: 'made by hand' });
    e.appRoles[fake.id] = ['zrole3'];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', e.fetch as any), WANT, () => {})).rejects.toThrow(
      /application "nitrite-zinc" exists but was not made by this provisioner/,
    );
    expect(e.roleScopes['zrole3'] ?? []).toEqual([]);
    // our own-looking nitrite-zinc (same description) holding an EMPTY zinc-user-delete AND another role:
    // refused BEFORE the role gets the Management API scope (its existing secret would get `all` at once)
    const h = new FakeLogto();
    h.roles.push({ id: 'zrole4', name: 'zinc-user-delete', type: 'MachineToMachine' });
    const ours = h.addApp({ name: 'nitrite-zinc', type: 'MachineToMachine', description: 'zinc API: deletes the Logto user when an account is erased' });
    h.appRoles[ours.id] = ['zrole4', 'mgmt-role'];
    await expect(reconcile(new Logto('http://l', 'mgmt-token', h.fetch as any), WANT, () => {})).rejects.toThrow(
      /application "nitrite-zinc" holds 1 role\(s\) we do not assign/,
    );
    expect(h.roleScopes['zrole4'] ?? []).toEqual([]);
    // our own app from an earlier run (same description) holding the role is fine: a rerun is a no-op
    const g = new FakeLogto();
    await reconcile(new Logto('http://l', 'mgmt-token', g.fetch as any), WANT, () => {});
    g.calls = [];
    await reconcile(new Logto('http://l', 'mgmt-token', g.fetch as any), WANT, () => {});
    expect(g.writes()).toEqual([]);
    // non-privileged objects keep the old, additive adoption (a hand-added extra scope on tin is left alone)
    const c = new FakeLogto();
    c.roles.push({ id: 'trole', name: 'tin', type: 'MachineToMachine' });
    c.roleScopes['trole'] = ['mgmt-all'];
    await reconcile(new Logto('http://l', 'mgmt-token', c.fetch as any), WANT, () => {});
    expect(c.roleScopes['trole']).toContain('mgmt-all');
  });

  test('zinc role: MGMT_RESOURCE override is honoured', async () => {
    const f = new FakeLogto();
    f.resources[0].indicator = 'https://admin.example/api';
    const want = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', null, { mgmtResource: 'https://admin.example/api', zincApp: true });
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});
    const role = f.roles.find((r) => r.name === 'zinc-user-delete');
    expect(f.roleScopes[role.id]).toEqual(['mgmt-all']);
  });

  test('rerun: no writes at all, no duplicates, same creds', async () => {
    const f = new FakeLogto();
    const first = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    const counts = [f.resources.length, f.roles.length, f.apps.length];
    f.calls = [];
    const api = new Logto('http://l', 'mgmt-token', f.fetch as any);
    const second = await reconcile(api, WANT, () => {});
    expect(second).toEqual(first);
    expect(f.writes()).toEqual([]);
    expect(api.writes).toBe(0);
    expect([f.resources.length, f.roles.length, f.apps.length]).toEqual(counts);
  });

  test('SIGN_IN_MODE flip touches only the mode; app branding set by hand is kept', async () => {
    const f = new FakeLogto();
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    const site = f.apps.find((a) => a.name === 'nitrite-site');
    f.appSie[site.id].branding = { logoUrl: 'https://snatcherseal.com/logo.svg' };
    f.calls = [];
    const open = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister');
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), open, () => {});
    expect(f.writes()).toEqual([{ method: 'PATCH', path: '/sign-in-exp', body: { signInMode: 'SignInAndRegister' } }]);
    // colour compare is case-insensitive (Logto may store lower case)
    f.sie.color.primaryColor = '#15295a';
    f.calls = [];
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), open, () => {});
    expect(f.writes()).toEqual([]);
    // display name drift: PUT keeps the other app-level fields
    f.appSie[site.id].displayName = 'old';
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), open, () => {});
    expect(f.appSie[site.id].branding).toEqual({ logoUrl: 'https://snatcherseal.com/logo.svg' });
    expect(f.appSie[site.id].displayName).toBe('SnatcherSeal');
  });

  test('terms: per-env URLs from SITE_URL; drift patches only the field that differs', async () => {
    const stg = desired('https://api.staging.snatcherseal.com', 'https://staging.snatcherseal.com/', 'SignIn');
    expect(stg.experience.terms).toEqual({
      termsOfUseUrl: 'https://staging.snatcherseal.com/terms',
      privacyPolicyUrl: 'https://staging.snatcherseal.com/privacy',
      agreeToTermsPolicy: 'ManualRegistrationOnly',
    });
    const f = new FakeLogto();
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    f.sie.agreeToTermsPolicy = 'Automatic'; // someone flipped it in the console
    f.sie.supportEmail = 'help@example.com'; // other console settings are left alone
    f.calls = [];
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    expect(f.writes()).toEqual([{ method: 'PATCH', path: '/sign-in-exp', body: { agreeToTermsPolicy: 'ManualRegistrationOnly' } }]);
    expect(f.sie.supportEmail).toBe('help@example.com');
  });

  test('branding: per-env logo/favicon from SITE_URL; drift patches only what differs', async () => {
    const stg = desired('https://api.staging.snatcherseal.com', 'https://staging.snatcherseal.com', 'SignIn');
    expect(Object.values(stg.experience.branding).every((u) => u.startsWith('https://staging.snatcherseal.com/'))).toBe(true);
    const f = new FakeLogto();
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    f.sie.customCss = '/* edited in the console */';
    f.sie.branding = { ...f.sie.branding, favicon: 'https://example.com/x.png' };
    f.calls = [];
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    expect(f.writes()).toEqual([
      { method: 'PATCH', path: '/sign-in-exp', body: { branding: WANT.experience.branding, customCss: SIGN_IN_CSS } },
    ]);
  });

  test('the sign-in CSS is host-agnostic and only loads https resources (page CSP)', () => {
    expect(SIGN_IN_CSS).not.toMatch(/snatcherseal\.com|staging/);
    for (const m of SIGN_IN_CSS.matchAll(/url\(([^)]*)\)/g)) expect(m[1]).toMatch(/^'https:\/\//);
    // hooks it relies on (Logto 1.46): stable classes + theme selectors
    for (const hook of ['.logto_main-content', '.logto_branding-header', 'html[data-theme=light] body', 'html[data-theme=dark] body'])
      expect(SIGN_IN_CSS).toContain(hook);
  });

  test('SIGN_IN_ASSETS: classic (default, prod) is unchanged; light swaps in the small logo, favicon and font faces', () => {
    expect(signInAssetsFromEnv({})).toBe('classic');
    expect(signInAssetsFromEnv({ SIGN_IN_ASSETS: 'light' })).toBe('light');
    expect(() => signInAssetsFromEnv({ SIGN_IN_ASSETS: 'on' })).toThrow(/SIGN_IN_ASSETS must be one of/);

    const classic = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn');
    expect(desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', null, { signInAssets: 'classic' }).experience).toEqual(classic.experience);
    expect(classic.experience.customCss).toBe(SIGN_IN_CSS);
    expect(classic.experience.branding.favicon).toBe('https://snatcherseal.com/icon.png');

    const light = desired('https://api.staging.snatcherseal.com', 'https://staging.snatcherseal.com/', 'SignIn', null, { signInAssets: 'light' });
    expect(light.experience.branding).toEqual({
      logoUrl: 'https://staging.snatcherseal.com/brand/logo-192.webp',
      darkLogoUrl: 'https://staging.snatcherseal.com/brand/logo-192.webp',
      favicon: 'https://staging.snatcherseal.com/brand/logo-96.webp',
      darkFavicon: 'https://staging.snatcherseal.com/brand/logo-96.webp',
    });
    expect(light.experience.customCss).toBe(SIGN_IN_CSS_LIGHT);
  });

  test('the light sign-in CSS has no render-blocking @import and keeps every hook of the classic one', () => {
    expect(SIGN_IN_CSS_LIGHT).not.toMatch(/@import/);
    expect(SIGN_IN_CSS_LIGHT).not.toMatch(/snatcherseal\.com|staging/);
    for (const m of SIGN_IN_CSS_LIGHT.matchAll(/url\(([^)]*)\)/g)) expect(m[1]).toMatch(/^'https:\/\/fonts\.gstatic\.com\//);
    expect(SIGN_IN_CSS_LIGHT.match(/@font-face/g)).toHaveLength(2);
    expect(SIGN_IN_CSS_LIGHT).toContain('font-display: swap');
    // everything after the fonts is the classic sheet (one title weight changes: Bricolage ships one weight, 800)
    const body = (css: string) => css.slice(css.indexOf('html[data-theme=light] body, html[data-theme=dark] body {'));
    expect(body(SIGN_IN_CSS_LIGHT)).toBe(body(SIGN_IN_CSS).replace('--font-title-3: 700', '--font-title-3: 800'));
  });

  test('an unknown SIGN_IN_MODE is refused', () => {
    expect(() => desired('https://a', 'https://s', 'Open')).toThrow(/SIGN_IN_MODE must be one of/);
  });

  test('adopts objects made by hand (RUNBOOK 6 of old) and fixes only what differs', async () => {
    const f = new FakeLogto();
    const site = f.addApp({ name: 'nitrite-site', type: 'Traditional', oidcClientMetadata: { redirectUris: ['https://old/callback'], postLogoutRedirectUris: ['https://snatcherseal.com'], backchannelLogoutUri: 'keep' } }, 'hand-site');
    const tin = f.addApp({ name: 'nitrite-tin', type: 'MachineToMachine' }, 'hand-tin');
    f.roles.push({ id: 'hand-admin', name: 'admin', type: 'User' });
    const creds = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    expect(f.apps.filter((a) => a.name === 'nitrite-site')).toHaveLength(1);
    expect(f.roles.filter((r) => r.name === 'admin')).toHaveLength(1);
    expect(site.oidcClientMetadata).toEqual({
      redirectUris: ['https://snatcherseal.com/callback'],
      postLogoutRedirectUris: ['https://snatcherseal.com'],
      backchannelLogoutUri: 'keep',
    });
    expect(creds.SITE_APP_ID).toBe(site.id);
    expect(creds.SITE_APP_SECRET).toBe('hand-site'); // existing secret kept: no rotation
    expect(creds.TIN_CLIENT_SECRET).toBe('hand-tin');
  });

  test('expired secret is skipped and a new one is made; the oldest valid wins', async () => {
    const f = new FakeLogto();
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    const tin = f.apps.find((a) => a.name === 'nitrite-tin');
    f.secrets[tin.id] = [{ name: 'old', value: 'expired', createdAt: 1, expiresAt: 5 }];
    const a = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {}, 10);
    expect(a.TIN_CLIENT_SECRET).toMatch(/^new-/);
    f.secrets[tin.id].push({ name: 'later', value: 'later', createdAt: 9, expiresAt: null });
    const b = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {}, 10);
    expect(b.TIN_CLIENT_SECRET).toBe(a.TIN_CLIENT_SECRET);
  });

  test('refuses ambiguity and type clashes instead of guessing', async () => {
    const f = new FakeLogto();
    f.addApp({ name: 'nitrite-tin', type: 'MachineToMachine' });
    f.addApp({ name: 'nitrite-tin', type: 'MachineToMachine' });
    await expect(reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {})).rejects.toThrow(/2 applications named "nitrite-tin"/);

    const g = new FakeLogto();
    g.addApp({ name: 'nitrite-helium', type: 'Traditional' });
    await expect(reconcile(new Logto('http://l', 'mgmt-token', g.fetch as any), WANT, () => {})).rejects.toThrow(/exists as Traditional/);

    const h = new FakeLogto();
    h.roles.push({ id: 'x', name: 'tin', type: 'User' });
    await expect(reconcile(new Logto('http://l', 'mgmt-token', h.fetch as any), WANT, () => {})).rejects.toThrow(/role "tin" exists as User/);
  });

  test('pages through long lists (more than one page of apps)', async () => {
    const f = new FakeLogto();
    for (let i = 0; i < 230; i++) f.addApp({ name: `other-${i}`, type: 'SPA' });
    const site = f.addApp({ name: 'nitrite-site', type: 'Traditional' }, 'late-site');
    const creds = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT, () => {});
    expect(creds.SITE_APP_ID).toBe(site.id);
    expect(f.apps.filter((a) => a.name === 'nitrite-site')).toHaveLength(1);
  });
});

describe('deliver (Kubernetes)', () => {
  const creds = Object.fromEntries(KEYS.map((k) => [k, `v-${k}`])) as any;

  test('placeholder -> real values, then force-sync the consumers that exist', async () => {
    const k = new FakeKube(placeholder());
    const r = await deliver(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', creds, ['zinc', 'argon', 'tin', 'helium'], () => {}, '123');
    expect(k.plain()).toEqual(creds);
    expect(r.changed).toEqual([...KEYS]);
    expect(r.synced).toEqual(['zinc', 'argon', 'helium']); // tin not synced yet: skipped, not an error
    expect(k.externalSecrets.zinc['force-sync']).toBe('123');
    expect(k.annotations[PENDING]).toBeUndefined(); // all delivered: nothing owed
  });

  test('a failed force-sync stays owed and the next run finishes it (CodeRabbit PR 22)', async () => {
    const k = new FakeKube(placeholder());
    k.failing.add('argon');
    const kube = new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any);
    await expect(deliver(kube, 'nitrite-logto-apps', creds, ['zinc', 'argon', 'helium'], () => {}, '1')).rejects.toThrow(/force-sync failed for argon/);
    expect(k.plain()).toEqual(creds); // values written
    expect(k.annotations[PENDING]).toBe('argon'); // only argon still owed
    expect(k.externalSecrets.zinc['force-sync']).toBe('1');

    // retry (Job backoff or the next sync): data equal, but argon is owed
    k.failing.clear();
    const lines: string[] = [];
    const r = await deliver(kube, 'nitrite-logto-apps', creds, ['zinc', 'argon', 'helium'], (m) => lines.push(m), '2');
    expect(r).toEqual({ changed: [], synced: ['argon'] });
    expect(k.externalSecrets.argon['force-sync']).toBe('2');
    expect(k.externalSecrets.zinc['force-sync']).toBe('1'); // not re-synced
    expect(k.annotations[PENDING]).toBeUndefined();
    // and then truly idle
    k.calls = [];
    await deliver(kube, 'nitrite-logto-apps', creds, ['zinc', 'argon', 'helium'], () => {}, '3');
    expect(k.calls.map((c) => c.method)).toEqual(['GET']);
  });

  test('unchanged values: no write, no force-sync (nothing rolls)', async () => {
    const k = new FakeKube(creds);
    const r = await deliver(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', creds, ['zinc', 'argon'], () => {});
    expect(r).toEqual({ changed: [], synced: [] });
    expect(k.calls.map((c) => c.method)).toEqual(['GET']);
  });

  test('one rotated secret: only that key is reported, consumers re-synced', async () => {
    const k = new FakeKube(creds);
    const r = await deliver(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', { ...creds, TIN_CLIENT_SECRET: 'rotated' }, ['zinc'], () => {});
    expect(r.changed).toEqual(['TIN_CLIENT_SECRET']);
    expect(r.synced).toEqual(['zinc']);
    expect(k.plain().TIN_CLIENT_SECRET).toBe('rotated');
  });

  test('deliver alone never creates the Secret (ensureSecret does, first)', async () => {
    const k = new FakeKube(undefined);
    await expect(deliver(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', creds, [], () => {})).rejects.toThrow(/not found/);
    expect(k.calls.some((c) => c.method === 'POST')).toBe(false);
  });
});

describe('ensureSecret (seed hook: Argo never renders the Secret)', () => {
  const kube = (k: FakeKube) => new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any);

  test('missing: created Opaque with "__UNSET__" in every key', async () => {
    const k = new FakeKube(undefined);
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', () => {}, KEYS)).toBe('created');
    expect(k.plain()).toEqual(placeholder());
    expect(k.createdLabels?.['durian.cloud/service']).toBe('lithium');
  });

  test('present with real values: NOTHING written (every sync is a no-op)', async () => {
    const real = Object.fromEntries(KEYS.map((x) => [x, `real-${x}`]));
    const k = new FakeKube(real);
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', () => {}, KEYS)).toBe('present');
    expect(k.calls.map((c) => c.method)).toEqual(['GET']);
    expect(k.plain()).toEqual(real);
  });

  test('present from an older release (no ZINC_* keys): adds ONLY the missing keys as "__UNSET__", values untouched', async () => {
    const old = Object.fromEntries(KEYS.filter((x) => !x.startsWith('ZINC_')).map((x) => [x, `real-${x}`]));
    const k = new FakeKube(old);
    const { lines, log } = quiet();
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', log, KEYS)).toBe('filled');
    expect(k.plain()).toEqual({ ...old, ZINC_CLIENT_ID: UNSET, ZINC_CLIENT_SECRET: UNSET });
    const patch = k.calls.find((c) => c.method === 'PATCH')!;
    expect(Object.keys(patch.body.data).sort()).toEqual(['ZINC_CLIENT_ID', 'ZINC_CLIENT_SECRET']);
    // guarded by the version it read, and no annotation touched
    expect(patch.body.metadata).toEqual({ resourceVersion: '1' });
    for (const v of Object.values(old)) expect(lines.join('\n')).not.toContain(v);
    // the next sync is a pure read again
    k.calls = [];
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', () => {}, KEYS)).toBe('present');
    expect(k.calls.map((c) => c.method)).toEqual(['GET']);
  });

  test('present but still Argo-tracked (the PR 22 Secret): drops ONLY the Argo annotations, data untouched', async () => {
    const real = Object.fromEntries(KEYS.map((x) => [x, `real-${x}`]));
    const k = new FakeKube(real);
    k.annotations = {
      'argocd.argoproj.io/tracking-id': 'nitrite-lithium:/Secret:nitrite/nitrite-logto-apps',
      'argocd.argoproj.io/sync-wave': '-1',
      'argocd.argoproj.io/sync-options': 'ServerSideApply=true,Prune=false',
      'keep.me/too': 'yes',
    };
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', () => {}, KEYS)).toBe('untracked');
    expect(k.annotations).toEqual({ 'keep.me/too': 'yes' });
    expect(k.plain()).toEqual(real);
    const patch = k.calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body.data).toBeUndefined();
    // and the next sync is a pure read
    k.calls = [];
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', () => {}, KEYS)).toBe('present');
    expect(k.calls.map((c) => c.method)).toEqual(['GET']);
  });

  test('race: created by someone else meanwhile (409) is fine', async () => {
    const k = new FakeKube(undefined);
    const orig = k.fetch;
    let first = true;
    k.fetch = async (url: string, init: any = {}) => {
      if (first && (init.method ?? 'GET') === 'GET') {
        first = false;
        k.secret = { SITE_APP_ID: Buffer.from('x').toString('base64') }; // appears right after our GET
        return new Response('{}', { status: 404 });
      }
      return orig(url, init);
    };
    // re-read after the 409: the other writer's value stays, only the keys it lacks are added
    expect(await ensureSecret(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', () => {}, KEYS)).toBe('filled');
    expect(k.plain()).toEqual({ ...placeholder(), SITE_APP_ID: 'x' });
  });

  test('race: the provisioner fills the new keys between our GET and PATCH: its values win, never "__UNSET__"', async () => {
    const old = Object.fromEntries(KEYS.filter((x) => !x.startsWith('ZINC_')).map((x) => [x, `real-${x}`]));
    const k = new FakeKube(old);
    k.beforePatch = () => {
      k.secret!.ZINC_CLIENT_ID = Buffer.from('zinc-id').toString('base64');
      k.secret!.ZINC_CLIENT_SECRET = Buffer.from('zinc-secret').toString('base64');
      k.rv++;
    };
    const { lines, log } = quiet();
    expect(await ensureSecret(kube(k), 'nitrite-logto-apps', log, KEYS)).toBe('present');
    expect(k.plain()).toEqual({ ...old, ZINC_CLIENT_ID: 'zinc-id', ZINC_CLIENT_SECRET: 'zinc-secret' });
    expect(lines).toContain('Secret nitrite-logto-apps changed meanwhile; re-reading it');
  });

  test('a Secret that keeps changing under us: gives up after 5 tries with a clear error, writes nothing', async () => {
    const k = new FakeKube({ SITE_APP_ID: 'x' });
    const orig = k.fetch;
    k.fetch = async (url: string, init: any = {}) => {
      if ((init.method ?? 'GET') === 'PATCH') return new Response('{}', { status: 409 });
      return orig(url, init);
    };
    await expect(ensureSecret(new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any), 'nitrite-logto-apps', () => {}, KEYS)).rejects.toThrow(
      /kept changing while being seeded \(5 tries\)/,
    );
    expect(k.plain()).toEqual({ SITE_APP_ID: 'x' });
  });
});

describe('main (end to end, fakes)', () => {
  test('fresh run then rerun; logs never hold a secret, id or token', async () => {
    const f = new FakeLogto();
    const k = new FakeKube(placeholder());
    const sa = mkdtempSync(join(tmpdir(), 'sa-'));
    writeFileSync(join(sa, 'token'), 'sa-token\n');
    writeFileSync(join(sa, 'namespace'), 'nitrite');
    writeFileSync(join(sa, 'ca.crt'), 'CA');
    const both = async (url: string, init: any) => (url.startsWith('https://kube') ? k.fetch(url, init) : f.fetch(url, init));
    const env = {
      LOGTO_ENDPOINT: 'http://lithium/',
      API_RESOURCE: 'https://api.snatcherseal.com',
      SITE_URL: 'https://snatcherseal.com',
      LOGTO_M2M_APP_ID: 'bootstrapm2m',
      LOGTO_M2M_APP_SECRET: 'boot-secret',
      KUBE_API: 'https://kube',
      SA_DIR: sa,
      ZINC_APP: 'on',
    };
    const { lines, log } = quiet();
    await main(env, both as any, log, 'seed'); // sync 1, wave -1 (Secret exists already here)
    await main(env, both as any, log, 'provision'); // sync 1, PostSync
    expect(Object.values(k.plain()).every((v) => v !== UNSET)).toBe(true);
    expect(k.plain().TIN_CLIENT_ID).toBe(f.apps.find((a) => a.name === 'nitrite-tin').id);

    const { lines: again, log: log2 } = quiet();
    k.calls = [];
    await main(env, both as any, log2, 'seed'); // sync 2
    await main(env, both as any, log2, 'provision');
    expect(again).toContain('Logto reconciled (0 write(s))');
    expect(again).toContain('Secret nitrite-logto-apps already up to date');
    expect(k.calls.filter((c) => c.method !== 'GET')).toEqual([]);

    const secretish = [...Object.values(k.plain()), 'boot-secret', 'mgmt-token', 'sa-token'];
    for (const line of [...lines, ...again]) for (const s of secretish) expect(line.includes(s)).toBe(false);
  });

  test('wrong bootstrap secret: fails with the reason, never the secret', async () => {
    const f = new FakeLogto();
    const { lines, log } = quiet();
    const env = { API_RESOURCE: 'https://api.snatcherseal.com', SITE_URL: 'https://snatcherseal.com', LOGTO_M2M_APP_ID: 'bootstrapm2m', LOGTO_M2M_APP_SECRET: 'WRONG-secret' };
    const { mgmtToken } = await import('./provision');
    await expect(mgmtToken('http://l', env.LOGTO_M2M_APP_ID, env.LOGTO_M2M_APP_SECRET, 'https://default.logto.app/api', f.fetch as any, log, 2, 1)).rejects.toThrow(/status 401 invalid_client/);
    expect(lines.join('\n')).not.toContain('WRONG-secret');
  });
});

describe('email sign-up (EMAIL=ses)', () => {
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', KEY);
  const run = (f: FakeLogto, want = ON) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('EMAIL off (default): connectors and sign-up methods are never touched', async () => {
    const f = new FakeLogto();
    f.sie.signUp = { identifiers: ['username'], password: true, verify: false };
    await run(f, WANT);
    expect(f.calls.some((c) => c.path.startsWith('/connectors'))).toBe(false);
    expect(f.sie.signUp).toEqual({ identifiers: ['username'], password: true, verify: false });
  });

  test('fresh: a test send, then the SES connector, then username + password + verified email', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(f.tests).toEqual([{ factoryId: 'aws-ses-mail', email: 'success@simulator.amazonses.com', config: ON.email!.connector.config }]);
    expect(f.connectors).toHaveLength(1);
    const c = f.connectors[0];
    expect(c.connectorId).toBe('aws-ses-mail');
    expect(c.config).toMatchObject({ accessKeyId: KEY.accessKeyId, accessKeySecret: KEY.secretAccessKey, region: 'ap-southeast-1', emailAddress: 'SnatcherSeal <noreply@snatcherseal.com>' });
    const w = f.writes().map((x) => `${x.method} ${x.path}`);
    expect(w.indexOf('POST /connectors/aws-ses-mail/test')).toBeGreaterThanOrEqual(0);
    expect(w.indexOf('POST /connectors/aws-ses-mail/test')).toBeLessThan(w.indexOf('POST /connectors'));
    expect(w.indexOf('POST /connectors')).toBeLessThan(w.lastIndexOf('PATCH /sign-in-exp'));
    expect(f.sie.signUp).toEqual({ identifiers: ['username'], password: true, verify: true, secondaryIdentifiers: [{ identifier: 'email', verify: true }] });
    expect(f.sie.signIn.methods.map((m: any) => m.identifier)).toEqual(['username', 'email']);
    expect(f.sie.forgotPasswordMethods).toEqual(['EmailVerificationCode']);
  });

  test('SES not working (domain not verified, bad key): the run FAILS and Logto is left exactly as it was', async () => {
    const f = new FakeLogto();
    f.sesWorks = false;
    await expect(run(f)).rejects.toThrow(/SES test send failed .*were NOT changed/);
    expect(f.connectors).toEqual([]);
    expect(f.writes().filter((x) => x.path === '/sign-in-exp')).toEqual([]);
  });

  test('EMAIL=connector: connector only, sign-up untouched; flipping to ses tests again, then enforces', async () => {
    const f = new FakeLogto();
    f.sie.signUp = { identifiers: ['username'], password: true, verify: false };
    const stage = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { ...KEY, enforce: false });
    await run(f, stage);
    expect(f.connectors).toHaveLength(1);
    expect(f.tests).toHaveLength(1);
    expect(f.sie.signUp).toEqual({ identifiers: ['username'], password: true, verify: false });
    f.calls = [];
    await run(f, stage);
    expect(f.writes()).toEqual([]);
    await run(f);
    expect(f.tests).toHaveLength(2);
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/aws-ses-mail/test', 'PATCH /sign-in-exp']);
    expect(f.sie.signUp.secondaryIdentifiers).toEqual([{ identifier: 'email', verify: true }]);
  });

  test('rerun: no writes; a rotated key patches only the connector config', async () => {
    const f = new FakeLogto();
    await run(f);
    f.calls = [];
    await run(f);
    expect(f.writes()).toEqual([]);
    const rotated = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { ...KEY, secretAccessKey: 'ses-secret-value-0002' });
    await run(f, rotated);
    expect(f.writes().map((x) => `${x.method} ${x.path.replace(/id\d+/, ':id')}`)).toEqual(['POST /connectors/aws-ses-mail/test', 'PATCH /connectors/:id']);
    expect(f.tests.at(-1).config.accessKeySecret).toBe('ses-secret-value-0002'); // the NEW key is tested
    expect(f.connectors[0].config.accessKeySecret).toBe('ses-secret-value-0002');
  });

  test('another email connector set up by hand: refuse, never replace it silently', async () => {
    const f = new FakeLogto();
    f.connectors.push({ id: 'x', connectorId: 'smtp', type: 'Email', config: {} });
    await expect(run(f)).rejects.toThrow(/another email connector \(smtp\)/);
  });

  test('templates: every Logto usage type, branded per env, code or link filled by Logto', () => {
    const stg = desired('https://api.staging.snatcherseal.com', 'https://staging.snatcherseal.com', 'SignIn', KEY);
    const t = stg.email!.connector.config.templates;
    expect(t.map((x) => x.usageType).sort()).toEqual(
      ['BindMfa', 'BindNewIdentifier', 'ForgotPassword', 'Generic', 'MfaVerification', 'OrganizationInvitation', 'Register', 'SignIn', 'UserPermissionValidation'],
    );
    for (const x of t) {
      expect(x.content).toContain(x.usageType === 'OrganizationInvitation' ? '{{link}}' : '{{code}}');
      expect(x.content).toContain('https://staging.snatcherseal.com/brand/logo-384.webp');
      expect(x.content).not.toContain('https://snatcherseal.com/');
      expect(x.subject).toContain('SnatcherSeal');
    }
  });

  test('emailFromEnv: off = null; a missing, placeholder or half key FAILS; bad values refused', () => {
    expect(emailFromEnv({})).toBeNull();
    expect(emailFromEnv({ EMAIL: 'off', SES_ACCESS_KEY_ID: UNSET })).toBeNull();
    for (const mode of ['connector', 'ses']) {
      expect(() => emailFromEnv({ EMAIL: mode, SES_ACCESS_KEY_ID: UNSET, SES_SECRET_ACCESS_KEY: UNSET, EMAIL_FROM: 'noreply@snatcherseal.com' })).toThrow(/no SES key/);
      expect(() => emailFromEnv({ EMAIL: mode, EMAIL_FROM: 'noreply@snatcherseal.com' })).toThrow(/no SES key/);
      expect(() => emailFromEnv({ EMAIL: mode, SES_ACCESS_KEY_ID: 'a', EMAIL_FROM: 'noreply@snatcherseal.com' })).toThrow(/no SES key/);
    }
    expect(() => emailFromEnv({ EMAIL: 'bogus' })).toThrow(/EMAIL must be/);
    expect(() => emailFromEnv({ EMAIL: 'ses', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b' })).toThrow(/EMAIL_FROM is required/);
    expect(emailFromEnv({ EMAIL: 'connector', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', EMAIL_FROM: 'noreply@snatcherseal.com' })!.enforce).toBe(false);
    const ok = emailFromEnv({ EMAIL: 'ses', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', EMAIL_FROM: 'noreply@snatcherseal.com', EMAIL_FROM_NAME: 'SnatcherSeal Staging' })!;
    expect(ok.region).toBe('ap-southeast-1');
    expect(ok.enforce).toBe(true);
    expect(ok.testTo).toBe('success@simulator.amazonses.com');
    expect(() => desired('https://a', 'https://s', 'SignIn', { ...ok, from: 'SnatcherSeal <x@y.z>' })).toThrow(/bare address/);
  });

  test('main with EMAIL=ses: logs never hold the SES key', async () => {
    const f = new FakeLogto();
    const k = new FakeKube(placeholder());
    const sa = mkdtempSync(join(tmpdir(), 'sa-'));
    writeFileSync(join(sa, 'token'), 'sa-token\n');
    writeFileSync(join(sa, 'namespace'), 'nitrite');
    writeFileSync(join(sa, 'ca.crt'), 'CA');
    const both = async (url: string, init: any) => (url.startsWith('https://kube') ? k.fetch(url, init) : f.fetch(url, init));
    const env = {
      API_RESOURCE: 'https://api.snatcherseal.com',
      SITE_URL: 'https://snatcherseal.com',
      LOGTO_M2M_APP_ID: 'bootstrapm2m',
      LOGTO_M2M_APP_SECRET: 'boot-secret',
      KUBE_API: 'https://kube',
      SA_DIR: sa,
      EMAIL: 'ses',
      SES_ACCESS_KEY_ID: KEY.accessKeyId,
      SES_SECRET_ACCESS_KEY: KEY.secretAccessKey,
      EMAIL_FROM: KEY.from,
    };
    const { lines, log } = quiet();
    await main(env, both as any, log, 'provision');
    expect(f.connectors).toHaveLength(1);
    expect(lines.join('\n')).toContain('created email connector aws-ses-mail');
    expect(lines.join('\n')).toContain('SES test send ok (mailbox simulator)');
    for (const line of lines) for (const s of [KEY.accessKeyId, KEY.secretAccessKey]) expect(line.includes(s)).toBe(false);
  });
});

describe('Google sign-in (GOOGLE=on)', () => {
  const G = { clientId: '123456789012-abcdefghijklmnop.apps.googleusercontent.com', clientSecret: 'GOCSPX-fake-google-secret-0001' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', null, { google: G });
  const run = (f: FakeLogto, want = ON) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('GOOGLE off (default): no connector call, social settings never touched', async () => {
    const f = new FakeLogto();
    f.sie.socialSignInConnectorTargets = ['github'];
    f.sie.socialSignIn = { automaticAccountLinking: false };
    await run(f, WANT);
    expect(f.calls.some((c) => c.path.startsWith('/connectors'))).toBe(false);
    expect(f.sie.socialSignInConnectorTargets).toEqual(['github']);
    expect(f.sie.socialSignIn).toEqual({ automaticAccountLinking: false });
    expect(WANT.google).toBeNull();
  });

  test('fresh: connector created with the FIXED id `google` (callback /callback/google), scope, then the sign-in page lists it with account linking', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(f.connectors).toHaveLength(1);
    const c = f.connectors[0];
    expect(c.id).toBe(GOOGLE_CONNECTOR_ID);
    expect(c.id).toBe('google');
    expect(c.connectorId).toBe(GOOGLE_FACTORY_ID);
    expect(c.config).toEqual({ clientId: G.clientId, clientSecret: G.clientSecret, scope: 'openid email profile' });
    const post = f.writes().find((x) => x.method === 'POST' && x.path === '/connectors')!;
    expect(post.body.id).toBe('google'); // the id is sent, never left to Logto's random one
    const w = f.writes().map((x) => `${x.method} ${x.path}`);
    expect(w.indexOf('POST /connectors')).toBeLessThan(w.lastIndexOf('PATCH /sign-in-exp'));
    expect(f.sie.socialSignInConnectorTargets).toEqual(['google']);
    expect(f.sie.socialSignIn).toEqual({ automaticAccountLinking: true });
  });

  test('idempotent: a rerun writes nothing', async () => {
    const f = new FakeLogto();
    await run(f);
    f.calls = [];
    await run(f);
    expect(f.writes()).toEqual([]);
  });

  test('a rotated client secret is PATCHed in, console-set extras (prompts) are kept', async () => {
    const f = new FakeLogto();
    await run(f);
    f.connectors[0].config.prompts = ['select_account'];
    f.calls = [];
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', null, { google: { ...G, clientSecret: 'GOCSPX-rotated-0002' } }));
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual([`PATCH /connectors/google`]);
    expect(f.connectors[0].config).toEqual({ clientId: G.clientId, clientSecret: 'GOCSPX-rotated-0002', scope: 'openid email profile', prompts: ['select_account'] });
  });

  test('other social targets stay, in order; google is appended once', async () => {
    const f = new FakeLogto();
    f.sie.socialSignInConnectorTargets = ['github'];
    f.sie.socialSignIn = { skipRequiredIdentifiers: true };
    // the real Logto refuses a target without its connector: it is there
    f.connectors.push({ id: 'gh', connectorId: 'github-universal', type: 'Social', config: {} });
    await run(f);
    expect(f.sie.socialSignInConnectorTargets).toEqual(['github', 'google']);
    expect(f.sie.socialSignIn).toEqual({ skipRequiredIdentifiers: true, automaticAccountLinking: true });
  });

  test('Logto silently dropping the social target is NOT a green run', async () => {
    const f = new FakeLogto();
    f.hideSocial.add('google');
    await expect(run(f)).rejects.toThrow(/did not keep Google on the sign-in page/);
  });

  test('a Google connector made by hand (random id = wrong callback) is refused, never replaced', async () => {
    const f = new FakeLogto();
    f.connectors.push({ id: 'k3j9x8w7v6u5', connectorId: GOOGLE_FACTORY_ID, type: 'Social', config: { clientId: 'x', clientSecret: 'y' } });
    await expect(run(f)).rejects.toThrow(/another id .*not \/callback\/google/);
    expect(f.writes().filter((x) => x.path.startsWith('/connectors') || x.path === '/sign-in-exp')).toEqual([]);
  });

  test('another connector holding the id `google` is refused', async () => {
    const f = new FakeLogto();
    f.connectors.push({ id: 'google', connectorId: 'github-universal', type: 'Social', config: {} });
    await expect(run(f)).rejects.toThrow(/id google \(github-universal\) is not the Google connector/);
  });

  test('googleFromEnv: default off; on without a real client FAILS before anything is read from Logto', () => {
    expect(googleFromEnv({})).toBeNull();
    expect(googleFromEnv({ GOOGLE: 'off', GOOGLE_CLIENT_ID: UNSET })).toBeNull();
    for (const env of [
      { GOOGLE: 'on' },
      { GOOGLE: 'on', GOOGLE_CLIENT_ID: UNSET, GOOGLE_CLIENT_SECRET: UNSET },
      { GOOGLE: 'on', GOOGLE_CLIENT_ID: G.clientId },
      { GOOGLE: 'on', GOOGLE_CLIENT_ID: G.clientId, GOOGLE_CLIENT_SECRET: UNSET },
      { GOOGLE: 'on', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: G.clientSecret },
    ]) {
      expect(() => googleFromEnv(env)).toThrow(/GOOGLE=on but Secret lithium-google has no Google OAuth client/);
    }
    expect(() => googleFromEnv({ GOOGLE: 'yes' })).toThrow(/GOOGLE must be on or off/);
    expect(googleFromEnv({ GOOGLE: 'on', GOOGLE_CLIENT_ID: ` ${G.clientId}\n`, GOOGLE_CLIENT_SECRET: `${G.clientSecret}\n` })).toEqual(G);
  });

  test('bad values are refused: not a Google client id, whitespace in the secret', () => {
    expect(() => googleSpec({ clientId: 'not-a-client-id', clientSecret: 's' })).toThrow(/does not look like a Google OAuth client id/);
    expect(() => googleSpec({ clientId: G.clientId, clientSecret: 'a b' })).toThrow(/whitespace/);
    expect(() => googleSpec({ clientId: G.clientId, clientSecret: '' })).toThrow(/empty/);
    expect(googleSpec(G).config.scope).toBe('openid email profile');
  });

  test('main: GOOGLE=on without creds fails before Logto is even called; with creds, logs never hold the client id or secret', async () => {
    const f = new FakeLogto();
    const k = new FakeKube(placeholder());
    const sa = mkdtempSync(join(tmpdir(), 'sa-'));
    writeFileSync(join(sa, 'token'), 'sa-token\n');
    writeFileSync(join(sa, 'namespace'), 'nitrite');
    writeFileSync(join(sa, 'ca.crt'), 'CA');
    const both = async (url: string, init: any) => (url.startsWith('https://kube') ? k.fetch(url, init) : f.fetch(url, init));
    const base = {
      API_RESOURCE: 'https://api.snatcherseal.com',
      SITE_URL: 'https://snatcherseal.com',
      LOGTO_M2M_APP_ID: 'bootstrapm2m',
      LOGTO_M2M_APP_SECRET: 'boot-secret',
      KUBE_API: 'https://kube',
      SA_DIR: sa,
      GOOGLE: 'on',
    };
    await expect(main({ ...base, GOOGLE_CLIENT_ID: UNSET, GOOGLE_CLIENT_SECRET: UNSET }, both as any, () => {}, 'provision')).rejects.toThrow(/GOOGLE=on but/);
    expect(f.calls).toEqual([]);
    expect(k.calls).toEqual([]);
    const { lines, log } = quiet();
    await main({ ...base, GOOGLE_CLIENT_ID: G.clientId, GOOGLE_CLIENT_SECRET: G.clientSecret }, both as any, log, 'provision');
    expect(f.connectors.map((c) => c.id)).toEqual(['google']);
    expect(lines.join('\n')).toContain('created Google connector (id google)');
    for (const line of lines) for (const s of [G.clientId, G.clientSecret]) expect(line.includes(s)).toBe(false);
  });
});

describe('email sign-up via SES identity delegation (SES_IDENTITY_ARN)', () => {
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const ARN = 'arn:aws:ses:ap-southeast-1:123456789012:identity/snatcherseal.com';
  const run = (f: FakeLogto, want: ReturnType<typeof desired>) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('unset: the connector config has NO emailAddressIdentityArn key (today\'s config, unchanged)', () => {
    const w = desired('https://a', 'https://s.example', 'SignIn', KEY);
    expect('emailAddressIdentityArn' in w.email!.connector.config).toBe(false);
    expect(Object.keys(w.email!.connector.config).sort()).toEqual(['accessKeyId', 'accessKeySecret', 'emailAddress', 'region', 'templates']);
  });

  test('set: passed through as the connector\'s emailAddressIdentityArn, tested, written, rerun = 0 writes', async () => {
    const want = desired('https://a', 'https://s.example', 'SignIn', { ...KEY, identityArn: ARN });
    expect((want.email!.connector.config as any).emailAddressIdentityArn).toBe(ARN);
    const f = new FakeLogto();
    await run(f, want);
    expect(f.tests[0].config.emailAddressIdentityArn).toBe(ARN);
    expect(f.connectors[0].config.emailAddressIdentityArn).toBe(ARN);
    f.calls = [];
    await run(f, want);
    expect(f.writes()).toEqual([]);
  });

  test('validation: arn shape, partition, 12 digits, identity/, and region == SES_REGION; the ARN is never echoed', () => {
    expect(() => checkIdentityArn(ARN, 'ap-southeast-1')).not.toThrow();
    expect(() => checkIdentityArn('arn:aws-cn:ses:cn-north-1:123456789012:identity/a@b.cn', 'cn-north-1')).not.toThrow();
    for (const bad of [
      'snatcherseal.com',
      'arn:aws:ses:ap-southeast-1:12345:identity/snatcherseal.com',
      'arn:aws:ses:ap-southeast-1:123456789012:configuration-set/x',
      'arn:aws:s3:ap-southeast-1:123456789012:identity/x',
      'arn:aws:ses:ap-southeast-1:123456789012:identity/',
      'arn:aws:ses:ap-southeast-1:123456789012:identity/a b',
    ]) {
      expect(() => checkIdentityArn(bad, 'ap-southeast-1')).toThrow(/SES_IDENTITY_ARN/);
    }
    let msg = '';
    try {
      checkIdentityArn(ARN, 'us-east-1');
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/region must equal SES_REGION/);
    expect(msg).not.toContain('123456789012');
  });

  test('emailFromEnv: SES_IDENTITY_ARN is optional, validated against SES_REGION, ignored by smtp', () => {
    const base = { EMAIL: 'ses', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', EMAIL_FROM: 'noreply@snatcherseal.com' };
    expect((emailFromEnv(base) as any).identityArn).toBeUndefined();
    expect((emailFromEnv({ ...base, SES_IDENTITY_ARN: ARN }) as any).identityArn).toBe(ARN);
    expect(() => desired('https://a', 'https://s.example', 'SignIn', emailFromEnv({ ...base, SES_IDENTITY_ARN: ARN, SES_REGION: 'us-east-1' }))).toThrow(/region must equal/);
    expect(() => desired('https://a', 'https://s.example', 'SignIn', emailFromEnv({ ...base, SES_IDENTITY_ARN: 'nope' }))).toThrow(/SES_IDENTITY_ARN must look like/);
  });
});

describe('email sign-up via SMTP (EMAIL=smtp | EMAIL=connector + EMAIL_PROVIDER=smtp)', () => {
  const SMTP = { provider: 'smtp' as const, host: 'smtp.example.test', port: 587, username: 'smtp-user-0001', password: 'smtp-pass-value-0001', secure: false, from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal', testTo: 'qa-inbox@example.test' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', SMTP);
  const run = (f: FakeLogto, want = ON) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});
  const envOk = { EMAIL: 'smtp', SMTP_HOST: SMTP.host, SMTP_PORT: '587', SMTP_USERNAME: SMTP.username, SMTP_PASSWORD: SMTP.password, EMAIL_FROM: SMTP.from, EMAIL_TEST_TO: SMTP.testTo };

  test('connector config follows the Logto 1.46 SMTP guard: host, port, auth, fromEmail, html templates, STARTTLS required', () => {
    const c = ON.email!.connector;
    expect(c.connectorId).toBe('simple-mail-transfer-protocol');
    expect(c.config).toMatchObject({
      host: 'smtp.example.test',
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: SMTP.username, pass: SMTP.password },
      fromEmail: 'SnatcherSeal <noreply@snatcherseal.com>',
    });
    const t = (c.config as any).templates as any[];
    // the same branded templates as SES, every usage type, as html
    const ses = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal' });
    expect(t.map((x) => x.usageType).sort()).toEqual(ses.email!.connector.config.templates.map((x) => x.usageType).sort());
    for (const x of t) {
      expect(x.contentType).toBe('text/html');
      const same = ses.email!.connector.config.templates.find((y) => y.usageType === x.usageType)!;
      expect(x.subject).toBe(same.subject);
      expect(x.content).toBe(same.content);
    }
    // TLS from the start: no requireTLS key (secure covers it)
    const tls = desired('https://a', 'https://s.example', 'SignIn', { ...SMTP, port: 465, secure: true }).email!.connector.config as any;
    expect(tls.secure).toBe(true);
    expect('requireTLS' in tls).toBe(false);
  });

  test('fresh: test send to EMAIL_TEST_TO, then the SMTP connector, then username + password + verified email', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(f.tests).toEqual([{ factoryId: 'simple-mail-transfer-protocol', email: 'qa-inbox@example.test', config: ON.email!.connector.config }]);
    expect(f.connectors).toHaveLength(1);
    expect(f.connectors[0].connectorId).toBe('simple-mail-transfer-protocol');
    expect(f.connectors[0].config).toEqual(ON.email!.connector.config);
    const w = f.writes().map((x) => `${x.method} ${x.path}`);
    expect(w.indexOf('POST /connectors/simple-mail-transfer-protocol/test')).toBeGreaterThanOrEqual(0);
    expect(w.indexOf('POST /connectors/simple-mail-transfer-protocol/test')).toBeLessThan(w.indexOf('POST /connectors'));
    expect(w.indexOf('POST /connectors')).toBeLessThan(w.lastIndexOf('PATCH /sign-in-exp'));
    expect(f.sie.signUp).toEqual({ identifiers: ['username'], password: true, verify: true, secondaryIdentifiers: [{ identifier: 'email', verify: true }] });
    expect(f.sie.forgotPasswordMethods).toEqual(['EmailVerificationCode']);
  });

  test('rerun: ZERO writes (no test send either); a rotated password tests the NEW config then patches only the connector', async () => {
    const f = new FakeLogto();
    await run(f);
    f.calls = [];
    f.tests = [];
    await run(f);
    expect(f.writes()).toEqual([]);
    expect(f.tests).toEqual([]);
    const rotated = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { ...SMTP, password: 'smtp-pass-value-0002' });
    await run(f, rotated);
    expect(f.writes().map((x) => `${x.method} ${x.path.replace(/id\d+/, ':id')}`)).toEqual(['POST /connectors/simple-mail-transfer-protocol/test', 'PATCH /connectors/:id']);
    expect(f.tests.at(-1).config.auth.pass).toBe('smtp-pass-value-0002');
    expect(f.connectors[0].config.auth.pass).toBe('smtp-pass-value-0002');
  });

  test('test send fails on a FRESH tenant: the run FAILS before ANY write (not even the API resource or JWT claims)', async () => {
    const f = new FakeLogto();
    f.sesWorks = false;
    await expect(run(f)).rejects.toThrow(/SMTP test send failed/);
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/simple-mail-transfer-protocol/test']);
  });

  test('another provider\'s connector without opt-in: refused before ANY write on a fresh tenant', async () => {
    const f = new FakeLogto();
    f.connectors.push({ id: 'x', connectorId: SES_CONNECTOR_ID, type: 'Email', config: {} });
    await expect(run(f)).rejects.toThrow(/another email connector/);
    expect(f.writes()).toEqual([]);
  });

  test('another writer installs the other provider\'s connector while the test send runs: refused, never replaced', async () => {
    const f = new FakeLogto();
    const orig = f.fetch;
    f.fetch = (async (url: string, init: any) => {
      const r = await orig(url, init);
      if (String(url).endsWith('/test')) f.connectors.push({ id: 'late', connectorId: SES_CONNECTOR_ID, type: 'Email', config: { late: true } });
      return r;
    }) as any;
    await expect(run(f)).rejects.toThrow(/another email connector \(aws-ses-mail\)/);
    expect(f.connectors).toEqual([{ id: 'late', connectorId: SES_CONNECTOR_ID, type: 'Email', config: { late: true } }]);
    expect(f.writes().filter((x) => x.path === '/connectors' || x.path === '/sign-in-exp')).toEqual([]);
  });

  test('replace opted in: a THIRD provider appearing during the test send is not overwritten', async () => {
    const f = new FakeLogto();
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal' }));
    const swap = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', emailFromEnv({ ...envOk, EMAIL_REPLACE_CONNECTOR: 'true' }));
    const orig = f.fetch;
    f.fetch = (async (url: string, init: any) => {
      const r = await orig(url, init);
      if (String(url).endsWith('/test')) f.connectors = [{ id: 'third', connectorId: 'some-third-provider', type: 'Email', config: {} }];
      return r;
    }) as any;
    f.calls = [];
    await expect(run(f, swap)).rejects.toThrow(/email connector changed in Logto while reconciling/);
    expect(f.connectors.map((c) => c.connectorId)).toEqual(['some-third-provider']);
    expect(f.writes().filter((x) => x.path === '/connectors' || x.path === '/sign-in-exp')).toEqual([]);
  });

  test('SES keeps its order: a failed SES test still comes AFTER the resource/role/app/JWT steps (unchanged); SMTP comes BEFORE them', async () => {
    const SESKEY = { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal' };
    const ses = new FakeLogto();
    ses.sesWorks = false;
    await expect(run(ses, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', SESKEY))).rejects.toThrow(/SES test send failed/);
    const w = ses.writes().map((x) => `${x.method} ${x.path}`);
    expect(w).toContain('POST /resources');
    expect(w.at(-1)).toBe('POST /connectors/aws-ses-mail/test');
    const smtp = new FakeLogto();
    smtp.sesWorks = false;
    await expect(run(smtp)).rejects.toThrow(/SMTP test send failed/);
    expect(smtp.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/simple-mail-transfer-protocol/test']);
  });

  test('EMAIL off: the sign-in experience is read fresh at the end, so a console edit mid-run is still corrected', async () => {
    const f = new FakeLogto();
    await run(f, WANT_NO_ZINC); // SignIn
    f.calls = [];
    const orig = f.fetch;
    f.fetch = (async (url: string, init: any) => {
      if (String(url).includes('/configs/jwt-customizer/') && init?.method === 'GET') f.sie.signInMode = 'SignInAndRegister';
      return orig(url, init);
    }) as any;
    await run(f, WANT_NO_ZINC);
    expect(f.sie.signInMode).toBe('SignIn');
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['PATCH /sign-in-exp']);
  });

  test('Logto changes under us after the preflight: an UNTESTED connector or sign-up change is never written late', async () => {
    const only = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { ...SMTP, enforce: false });
    // 1. connector config changed by someone else between the preflight read and the write
    let f = new FakeLogto();
    await run(f, only);
    f.calls = [];
    f.tests = [];
    let orig = f.fetch;
    f.fetch = (async (url: string, init: any) => {
      if (String(url).includes('/roles?') && init?.method === 'GET') f.connectors[0].config = { ...f.connectors[0].config, host: 'other.example.test' };
      return orig(url, init);
    }) as any;
    await expect(run(f, only)).rejects.toThrow(/email connector changed in Logto while reconciling.*rerun/);
    expect(f.writes().filter((x) => x.path.startsWith('/connectors'))).toEqual([]);
    expect(f.tests).toEqual([]);
    // 2. sign-up methods changed by someone else (verification switched off) between the preflight and the sign-in patch
    f = new FakeLogto();
    await run(f);
    f.calls = [];
    orig = f.fetch;
    f.fetch = (async (url: string, init: any) => {
      if (String(url).includes('/configs/jwt-customizer/') && init?.method === 'GET') f.sie.signUp = { identifiers: ['username'], password: true, verify: false };
      return orig(url, init);
    }) as any;
    await expect(run(f)).rejects.toThrow(/sign-in experience changed in Logto while reconciling.*NOT changed/);
    expect(f.writes().filter((x) => x.path === '/sign-in-exp')).toEqual([]);
  });

  test('test send fails: the run FAILS, Logto is left exactly as it was (no connector, no sign-up change)', async () => {
    const f = new FakeLogto();
    f.sesWorks = false;
    await expect(run(f)).rejects.toThrow(/SMTP test send failed .*were NOT changed/);
    expect(f.connectors).toEqual([]);
    expect(f.writes().filter((x) => x.path === '/sign-in-exp' || x.path === '/connectors')).toEqual([]);
    // and the error never carries the password
    try {
      await run(f);
    } catch (e) {
      expect((e as Error).message).not.toContain(SMTP.password);
    }
  });

  test('EMAIL=connector + EMAIL_PROVIDER=smtp: connector only, sign-up untouched; flipping to EMAIL=smtp tests again, then enforces', async () => {
    const f = new FakeLogto();
    f.sie.signUp = { identifiers: ['username'], password: true, verify: false };
    const only = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', emailFromEnv({ ...envOk, EMAIL: 'connector', EMAIL_PROVIDER: 'smtp' }));
    expect(only.email!.enforce).toBe(false);
    await run(f, only);
    expect(f.connectors).toHaveLength(1);
    expect(f.sie.signUp).toEqual({ identifiers: ['username'], password: true, verify: false });
    f.calls = [];
    await run(f, only);
    expect(f.writes()).toEqual([]);
    await run(f);
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/simple-mail-transfer-protocol/test', 'PATCH /sign-in-exp']);
    expect(f.sie.signUp.secondaryIdentifiers).toEqual([{ identifier: 'email', verify: true }]);
  });

  test('missing, placeholder or half creds, or no EMAIL_TEST_TO: throws before Logto is touched', async () => {
    for (const mode of [{ EMAIL: 'smtp' }, { EMAIL: 'connector', EMAIL_PROVIDER: 'smtp' }]) {
      const e = { ...envOk, ...mode };
      expect(emailFromEnv(e)).not.toBeNull();
      for (const k of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USERNAME', 'SMTP_PASSWORD']) {
        expect(() => emailFromEnv({ ...e, [k]: '   ' })).toThrow(/missing or a placeholder/);
        expect(() => emailFromEnv({ ...e, [k]: ` ${UNSET}\n` })).toThrow(/missing or a placeholder/);
        expect(() => emailFromEnv({ ...e, [k]: undefined })).toThrow(/missing or a placeholder.*Logto left unchanged/);
        expect(() => emailFromEnv({ ...e, [k]: '' })).toThrow(/missing or a placeholder/);
        expect(() => emailFromEnv({ ...e, [k]: UNSET })).toThrow(/missing or a placeholder/);
      }
      expect(() => emailFromEnv({ ...e, EMAIL_TEST_TO: undefined })).toThrow(/needs EMAIL_TEST_TO/);
      expect(() => emailFromEnv({ ...e, EMAIL_TEST_TO: '  ' })).toThrow(/needs EMAIL_TEST_TO/);
      expect(() => emailFromEnv({ ...e, EMAIL_FROM: undefined })).toThrow(/EMAIL_FROM is required/);
    }
    expect(() => desired('https://a', 'https://s.example', 'SignIn', emailFromEnv({ ...envOk, EMAIL_TEST_TO: 'not-an-address' }))).toThrow(/needs EMAIL_TEST_TO/);
    expect(() => emailFromEnv({ ...envOk, SMTP_PORT: 'abc' })).toThrow(/SMTP_PORT must be/);
    expect(() => emailFromEnv({ ...envOk, SMTP_PORT: '70000' })).toThrow(/SMTP_PORT must be/);
    expect(() => emailFromEnv({ ...envOk, SMTP_SECURE: 'yes' })).toThrow(/SMTP_SECURE must be/);
    // the SES key is irrelevant to smtp, an SES-only env still fails for smtp
    expect(() => emailFromEnv({ EMAIL: 'smtp', SES_ACCESS_KEY_ID: 'a', SES_SECRET_ACCESS_KEY: 'b', EMAIL_FROM: SMTP.from, EMAIL_TEST_TO: SMTP.testTo })).toThrow(/SMTP_HOST/);
    // main: a missing credential means no Logto call at all
    const f = new FakeLogto();
    await expect(
      main({ API_RESOURCE: 'https://a', SITE_URL: 'https://s.example', LOGTO_M2M_APP_ID: 'bootstrapm2m', LOGTO_M2M_APP_SECRET: 'x', ...envOk, SMTP_PASSWORD: UNSET }, f.fetch as any, () => {}, 'provision'),
    ).rejects.toThrow(/missing or a placeholder/);
    expect(f.calls).toEqual([]);
  });

  test('env parsing: secure defaults to true only for port 465; EMAIL_PROVIDER conflicts and typos are refused', () => {
    expect((emailFromEnv(envOk) as any).secure).toBe(false);
    expect((emailFromEnv({ ...envOk, SMTP_PORT: '465' }) as any).secure).toBe(true);
    expect((emailFromEnv({ ...envOk, SMTP_PORT: '2465', SMTP_SECURE: 'true' }) as any).secure).toBe(true);
    expect((emailFromEnv({ ...envOk, SMTP_PORT: '465', SMTP_SECURE: 'false' }) as any).secure).toBe(false);
    expect(emailFromEnv({ ...envOk, EMAIL_PROVIDER: 'smtp' })!.enforce).toBe(true);
    expect(() => emailFromEnv({ ...envOk, EMAIL_PROVIDER: 'ses' })).toThrow(/conflicts with EMAIL_PROVIDER/);
    expect(() => emailFromEnv({ ...envOk, EMAIL: 'connector', EMAIL_PROVIDER: 'smpt' })).toThrow(/EMAIL_PROVIDER must be/);
    expect(() => emailFromEnv({ ...envOk, EMAIL_REPLACE_CONNECTOR: 'yes' })).toThrow(/EMAIL_REPLACE_CONNECTOR must be/);
  });

  test('another email connector (SES): refused unless EMAIL_REPLACE_CONNECTOR=true; refusal changes nothing', async () => {
    const f = new FakeLogto();
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal' }));
    const before = JSON.stringify(f.connectors);
    f.calls = [];
    await expect(run(f)).rejects.toThrow(/another email connector \(aws-ses-mail\).*EMAIL_REPLACE_CONNECTOR=true/);
    expect(f.writes()).toEqual([]);
    expect(JSON.stringify(f.connectors)).toBe(before);
  });

  test('EMAIL_REPLACE_CONNECTOR=true: test send FIRST (fail = SES connector stays), then one swap; rerun = 0 writes', async () => {
    const f = new FakeLogto();
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal' }));
    const swap = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', emailFromEnv({ ...envOk, EMAIL_REPLACE_CONNECTOR: 'true' }));
    expect(swap.email!.replaceConnector).toBe(true);
    const ses = JSON.stringify(f.connectors);
    f.sesWorks = false;
    await expect(run(f, swap)).rejects.toThrow(/SMTP test send failed/);
    expect(JSON.stringify(f.connectors)).toBe(ses); // SES connector untouched
    f.sesWorks = true;
    f.calls = [];
    await run(f, swap);
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/simple-mail-transfer-protocol/test', 'POST /connectors']);
    expect(f.connectors.map((c) => c.connectorId)).toEqual(['simple-mail-transfer-protocol']); // exactly one email connector
    f.calls = [];
    await run(f, swap); // the flag may stay set: nothing to replace any more
    expect(f.writes()).toEqual([]);
  });

  test('EMAIL_REPLACE_CONNECTOR is harmless when nothing else exists, and does not weaken the SES path', async () => {
    const f = new FakeLogto();
    const w = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', { accessKeyId: 'a', secretAccessKey: 'b', region: 'ap-southeast-1', from: SMTP.from, fromName: 'SnatcherSeal', replaceConnector: true });
    await run(f, w);
    expect(f.connectors).toHaveLength(1);
    expect(f.connectors[0].connectorId).toBe(SES_CONNECTOR_ID);
    expect(f.writes().filter((x) => x.method === 'DELETE')).toEqual([]);
  });

  test('main with EMAIL=smtp: logs never hold the password, the username or the test mailbox', async () => {
    const f = new FakeLogto();
    const k = new FakeKube(placeholder());
    const sa = mkdtempSync(join(tmpdir(), 'sa-'));
    writeFileSync(join(sa, 'token'), 'sa-token\n');
    writeFileSync(join(sa, 'namespace'), 'nitrite');
    writeFileSync(join(sa, 'ca.crt'), 'CA');
    const both = async (url: string, init: any) => (url.startsWith('https://kube') ? k.fetch(url, init) : f.fetch(url, init));
    const env = { API_RESOURCE: 'https://api.snatcherseal.com', SITE_URL: 'https://snatcherseal.com', LOGTO_M2M_APP_ID: 'bootstrapm2m', LOGTO_M2M_APP_SECRET: 'boot-secret', KUBE_API: 'https://kube', SA_DIR: sa, ...envOk };
    const { lines, log } = quiet();
    await main(env, both as any, log, 'provision');
    expect(f.connectors).toHaveLength(1);
    expect(lines.join('\n')).toContain('created email connector simple-mail-transfer-protocol');
    expect(lines.join('\n')).toContain('SMTP test send ok (EMAIL_TEST_TO)');
    for (const line of lines) for (const s of [SMTP.password, SMTP.username, SMTP.testTo]) expect(line.includes(s)).toBe(false);
  });
});

describe('ZINC_APP (staging on, prod off until the owner approves the batch)', () => {
  test('off: no zinc role, no nitrite-zinc app, no ZINC_* creds; a rerun writes nothing', async () => {
    const f = new FakeLogto();
    const creds = await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT_NO_ZINC, () => {});
    expect(f.roles.some((r) => r.name === 'zinc-user-delete')).toBe(false);
    expect(f.apps.some((a) => a.name === 'nitrite-zinc')).toBe(false);
    expect(Object.keys(creds).sort()).toEqual([...BASE_KEYS].sort());
    // the Management API resource is not even read when no role needs it
    expect(f.calls.some((c) => c.path === '/resources/mgmt-res/scopes')).toBe(false);
    f.calls = [];
    await reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), WANT_NO_ZINC, () => {});
    expect(f.writes()).toEqual([]);
  });

  test('off: seed and deliver never add or touch ZINC_* keys (prod Secret stays exactly as it is)', async () => {
    const real = Object.fromEntries(BASE_KEYS.map((x) => [x, `real-${x}`]));
    const k = new FakeKube(real);
    const kube = new Kube('https://k', 'sa-token', 'nitrite', k.fetch as any);
    expect(await ensureSecret(kube, 'nitrite-logto-apps', () => {}, keysFor(false))).toBe('present');
    expect(await ensureSecret(kube, 'nitrite-logto-apps', () => {})).toBe('present'); // the default is off
    const r = await deliver(kube, 'nitrite-logto-apps', real as any, ['zinc'], () => {});
    expect(r.changed).toEqual([]);
    expect(k.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(k.plain()).toEqual(real);
  });

  test('ZINC_APP parsing: default off, only on/off accepted', () => {
    expect(zincAppFromEnv({})).toBe(false);
    expect(zincAppFromEnv({ ZINC_APP: 'off' })).toBe(false);
    expect(zincAppFromEnv({ ZINC_APP: 'on' })).toBe(true);
    expect(() => zincAppFromEnv({ ZINC_APP: 'yes' })).toThrow(/ZINC_APP must be on or off/);
  });
});

describe('SIGN_IN_POLICY=code (staging: every sign-in is an email code or Google)', () => {
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const CODE = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', KEY, { signInPolicy: 'code' });
  const run = (f: FakeLogto, want = CODE) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('parsing: default password, only password/code accepted', () => {
    expect(signInPolicyFromEnv({})).toBe('password');
    expect(signInPolicyFromEnv({ SIGN_IN_POLICY: 'code' })).toBe('code');
    expect(() => signInPolicyFromEnv({ SIGN_IN_POLICY: 'otp' })).toThrow(/SIGN_IN_POLICY must be one of/);
  });

  test('code needs a required email (EMAIL=ses|smtp): off or connector-only is refused', () => {
    expect(() => desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', null, { signInPolicy: 'code' })).toThrow(/SIGN_IN_POLICY=code needs EMAIL/);
    expect(() => desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', { ...KEY, enforce: false } as any, { signInPolicy: 'code' })).toThrow(/SIGN_IN_POLICY=code needs EMAIL/);
  });

  test('sign-in is email code only (no password anywhere), sign-up is email + code', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(f.sie.signIn.methods).toEqual([{ identifier: 'email', password: false, verificationCode: true, isPasswordPrimary: false }]);
    expect(f.sie.signUp).toEqual({ identifiers: ['email'], password: false, verify: true, secondaryIdentifiers: [] });
    expect(f.sie.forgotPasswordMethods).toEqual([]);
    f.calls = [];
    await run(f);
    expect(f.writes()).toEqual([]); // idempotent
  });

  test('switching an env from password to code changes only the methods (after a test send)', async () => {
    const f = new FakeLogto();
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignInAndRegister', KEY));
    expect(f.sie.signIn.methods.map((m: any) => m.identifier)).toEqual(['username', 'email']);
    f.calls = [];
    await run(f);
    expect(f.writes().map((x) => `${x.method} ${x.path}`)).toEqual(['POST /connectors/aws-ses-mail/test', 'PATCH /sign-in-exp']);
    expect(Object.keys(f.writes()[1]!.body).sort()).toEqual(['forgotPasswordMethods', 'signIn', 'signUp']);
  });
});

describe('TEST_ACCOUNT_* (the one audit / app-store review account)', () => {
  const T = { email: 'audit@snatcherseal.com' };
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', KEY, { testAccount: T, signInPolicy: 'code' });

  test('needs SIGN_IN_POLICY=code (the code-only user would be asked for a username and locked out)', () => {
    expect(() => desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', KEY, { testAccount: T })).toThrow(/needs SIGN_IN_POLICY=code/);
  });
  const run = (f: FakeLogto, want = ON) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('parsing: both or neither, the address must be on the domain', () => {
    expect(testAccountFromEnv({})).toBeNull();
    expect(testAccountFromEnv({ TEST_ACCOUNT_EMAIL: ' Audit@SnatcherSeal.com ', TEST_ACCOUNT_DOMAIN: 'snatcherseal.com' })).toEqual(T);
    expect(() => testAccountFromEnv({ TEST_ACCOUNT_EMAIL: 'audit@snatcherseal.com' })).toThrow(/set together/);
    expect(() => testAccountFromEnv({ TEST_ACCOUNT_DOMAIN: 'snatcherseal.com' })).toThrow(/set together/);
    expect(() => testAccountFromEnv({ TEST_ACCOUNT_EMAIL: 'audit@gmail.com', TEST_ACCOUNT_DOMAIN: 'snatcherseal.com' })).toThrow(/on TEST_ACCOUNT_DOMAIN/);
    expect(() => testAccountFromEnv({ TEST_ACCOUNT_EMAIL: 'audit@evil-snatcherseal.com', TEST_ACCOUNT_DOMAIN: 'snatcherseal.com' })).toThrow(/on TEST_ACCOUNT_DOMAIN/);
  });

  test('off (default): no user is read or written', async () => {
    const f = new FakeLogto();
    await run(f, WANT);
    expect(f.calls.some((c) => c.path.startsWith('/users'))).toBe(false);
  });

  test('fresh: creates the user, flags it, no roles; a rerun writes nothing', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(f.users).toHaveLength(1);
    expect(f.users[0]).toMatchObject({ primaryEmail: 'audit@snatcherseal.com', name: TEST_ACCOUNT_NAME, customData: { testAccount: true } });
    f.calls = [];
    await run(f);
    expect(f.writes()).toEqual([]);
  });

  test('adopts an existing user (any case), keeps its other custom data', async () => {
    const f = new FakeLogto();
    f.users.push({ id: 'u1', primaryEmail: 'AUDIT@snatcherseal.com', customData: { note: 'kept' } });
    await run(f);
    expect(f.users).toHaveLength(1);
    expect(f.users[0].customData).toEqual({ note: 'kept', testAccount: true });
  });

  test('refuses a test account user that holds any role (never admin or staff)', async () => {
    const f = new FakeLogto();
    f.users.push({ id: 'u1', primaryEmail: 'audit@snatcherseal.com', customData: {} });
    f.userRoles.u1 = [{ id: 'r', name: 'admin' }];
    await expect(run(f)).rejects.toThrow(/holds 1 role\(s\)/);
    expect(f.users[0].customData).toEqual({});
  });
});

describe('LOGTO_I18N (Malay sign-in pages + localized emails)', () => {
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', KEY, { i18n: true });
  const run = (f: FakeLogto, want = ON) => reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), want, () => {});

  test('parsing: default off, only on/off', () => {
    expect(logtoI18nFromEnv({})).toBe(false);
    expect(logtoI18nFromEnv({ LOGTO_I18N: 'on' })).toBe(true);
    expect(() => logtoI18nFromEnv({ LOGTO_I18N: 'yes' })).toThrow(/LOGTO_I18N must be on or off/);
  });

  test('off (default): phrases and email templates are never read', async () => {
    const f = new FakeLogto();
    await run(f, WANT);
    expect(f.calls.some((c) => c.path.startsWith('/custom-phrases') || c.path.startsWith('/email-templates'))).toBe(false);
  });

  test('on: Malay phrases (ms-MY) + 27 email templates; the connector fallback is the new English look; a rerun writes nothing', async () => {
    const f = new FakeLogto();
    await run(f);
    expect(Object.keys(f.phrases)).toEqual(['ms-MY']);
    expect(f.emailTemplates).toHaveLength(27);
    expect(new Set(f.emailTemplates.map((t) => t.languageTag))).toEqual(new Set(['en', 'ms-MY', 'zh-CN']));
    const en = f.emailTemplates.find((t) => t.languageTag === 'en' && t.templateType === 'SignIn');
    const conn = f.connectors[0].config.templates.find((t: any) => t.usageType === 'SignIn');
    expect(conn.content).toBe(en.details.content);
    f.calls = [];
    await run(f);
    expect(f.writes()).toEqual([]);
  });

  test('phrases set elsewhere (console) stay; ours win on the same key', async () => {
    const f = new FakeLogto();
    f.phrases['ms-MY'] = { custom_only: 'kept', action: { sign_in: 'lama' } };
    await run(f);
    expect(f.phrases['ms-MY'].custom_only).toBe('kept');
    expect(f.phrases['ms-MY'].action.sign_in).not.toBe('lama');
  });

  test('templates provisioned before (i18n off, the old look) are REPLACED when i18n turns on', async () => {
    const f = new FakeLogto();
    // today's state: the connector carries the old templates; one stale per-language template exists too
    await run(f, desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', KEY, {}));
    const oldConn = f.connectors[0].config.templates.find((t: any) => t.usageType === 'SignIn').content;
    f.emailTemplates = [{ languageTag: 'en', templateType: 'SignIn', details: { subject: 'old', content: oldConn, contentType: 'text/html' } }];
    await run(f);
    const want = ON.i18n!.emailTemplates.find((t) => t.languageTag === 'en' && t.templateType === 'SignIn')!;
    const conn = f.connectors[0].config.templates.find((t: any) => t.usageType === 'SignIn');
    expect(conn.content).not.toBe(oldConn);
    expect(conn.content).toBe(want.details.content);
    const live = f.emailTemplates.filter((t) => t.languageTag === 'en' && t.templateType === 'SignIn');
    expect(live).toHaveLength(1);
    expect(live[0].details).toEqual(want.details);
  });

  test('only a changed email template is written', async () => {
    const f = new FakeLogto();
    await run(f);
    f.emailTemplates[0].details = { ...f.emailTemplates[0].details, subject: 'edited by hand' };
    f.calls = [];
    await run(f);
    const puts = f.writes().filter((x) => x.path === '/email-templates');
    expect(puts).toHaveLength(1);
    expect(puts[0]!.body.templates).toHaveLength(1);
  });

  test('deepMerge: b wins, a-only keys stay, arrays replace', () => {
    expect(deepMerge({ a: 1, n: { x: 1, y: 2 }, l: [1] }, { n: { y: 3 }, l: [2] })).toEqual({ a: 1, n: { x: 1, y: 3 }, l: [2] });
  });
});

describe('TEST_ACCOUNT_*: drift', () => {
  const KEY = { accessKeyId: 'AKIAEXAMPLEKEY000001', secretAccessKey: 'ses-secret-value-0001', region: 'ap-southeast-1', from: 'noreply@snatcherseal.com', fromName: 'SnatcherSeal' };
  const ON = desired('https://api.snatcherseal.com', 'https://snatcherseal.com', 'SignIn', KEY, { testAccount: { email: 'audit@snatcherseal.com' }, signInPolicy: 'code' });
  test('fails when the test user has a password or a linked identity (it signs in by code only)', async () => {
    for (const extra of [{ hasPassword: true }, { identities: { google: { userId: 'g' } } }]) {
      const f = new FakeLogto();
      f.users.push({ id: 'u1', primaryEmail: 'audit@snatcherseal.com', customData: { testAccount: true }, ...extra });
      await expect(reconcile(new Logto('http://l', 'mgmt-token', f.fetch as any), ON, () => {})).rejects.toThrow(/password or a linked social identity/);
    }
  });
});
