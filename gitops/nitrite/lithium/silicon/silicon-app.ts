// STAGING ONLY. Makes the Logto sign-in app "nitrite-silicon" (the staff site, silicon) and puts its id and secret
// into Secret nitrite-logto-apps (keys SILICON_APP_ID / SILICON_APP_SECRET). A small script of its own, so the shared
// provisioner (gitops/nitrite/lithium/provisioner, also used by production) is not touched at all.
// Idempotent: matched by name; a rerun with nothing to change writes nothing. Never prints an id, a secret or a token.
// Production day: fold this into provision.ts (BACKOFFICE_URL) and delete this directory (RUNBOOK "silicon").
import { readFileSync } from 'node:fs';

type Json = any;
type Fetch = (input: string, init?: RequestInit & { tls?: { ca?: string } }) => Promise<Response>;
type Log = (msg: string) => void;
export const APP_NAME = 'nitrite-silicon';
export const ID_KEY = 'SILICON_APP_ID';
export const SECRET_KEY = 'SILICON_APP_SECRET';
const MGMT = 'https://default.logto.app/api';

/** BACKOFFICE_URL: the staff site's address, no path. Required here (this Job only exists to make that app). */
export function backofficeUrl(env: Record<string, string | undefined>): string {
  const v = (env.BACKOFFICE_URL ?? '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+$/.test(v)) throw new Error('BACKOFFICE_URL must be an https address like https://backoffice.example.com');
  return v;
}

const sameSet = (a: string[] = [], b: string[] = []) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

class Api {
  constructor(private endpoint: string, private token: string, private f: Fetch) {}
  async req(method: string, path: string, body?: unknown): Promise<Json> {
    const r = await this.f(`${this.endpoint}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const txt = await r.text();
    if (!r.ok) throw new Error(`${method} ${path.replace(/\/[0-9a-z]{16,}/g, '/<id>')} -> ${r.status}`); // never the body
    return txt ? JSON.parse(txt) : null;
  }
}

async function token(endpoint: string, id: string, secret: string, f: Fetch, log: Log, tries = 30, delayMs = 10_000): Promise<string> {
  let last = '';
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await f(`${endpoint}/oidc/token`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')}`,
        },
        body: new URLSearchParams({ grant_type: 'client_credentials', resource: MGMT, scope: 'all' }),
        signal: AbortSignal.timeout(15_000),
      });
      if (r.ok) {
        const t = (await r.json()) as Json;
        if (typeof t.access_token === 'string') return t.access_token;
        last = 'no access_token in the response';
      } else last = `status ${r.status}`;
    } catch (e) {
      last = (e as Error).name;
    }
    if (i < tries) {
      log(`Management API token not yet (${last}); retry ${i}/${tries}`);
      await Bun.sleep(delayMs);
    }
  }
  throw new Error(`no Management API token: ${last}`);
}

/** Make or update the app; returns its id and one usable secret. */
export async function ensureApp(api: Api, url: string, log: Log, now = Date.now()): Promise<{ id: string; secret: string }> {
  const apps = (await api.req('GET', '/applications?page=1&page_size=100')) as Json[];
  const hits = apps.filter((a) => a.name === APP_NAME);
  if (hits.length > 1) throw new Error(`${hits.length} applications named "${APP_NAME}": ambiguous, delete the extra one by hand`);
  const oidc = { redirectUris: [`${url}/callback`], postLogoutRedirectUris: [url] };
  let app = hits[0];
  if (!app) {
    app = await api.req('POST', '/applications', {
      name: APP_NAME,
      type: 'Traditional',
      description: 'SnatcherSeal backoffice (silicon), staff only',
      oidcClientMetadata: oidc,
      customClientMetadata: { corsAllowedOrigins: [url] },
    });
    log(`created application ${APP_NAME}`);
  } else {
    if (app.type !== 'Traditional') throw new Error(`application "${APP_NAME}" exists as ${app.type}, expected Traditional: fix by hand`);
    const cur = app.oidcClientMetadata ?? {};
    const patch: Json = {};
    if (!sameSet(cur.redirectUris, oidc.redirectUris) || !sameSet(cur.postLogoutRedirectUris, oidc.postLogoutRedirectUris)) patch.oidcClientMetadata = { ...cur, ...oidc };
    const custom = app.customClientMetadata ?? {};
    if (!sameSet(custom.corsAllowedOrigins, [url])) patch.customClientMetadata = { ...custom, corsAllowedOrigins: [url] };
    if (Object.keys(patch).length > 0) {
      app = await api.req('PATCH', `/applications/${app.id}`, patch);
      log(`updated application ${APP_NAME}: ${Object.keys(patch).join(', ')}`);
    }
  }
  const secrets = (await api.req('GET', `/applications/${app.id}/secrets`)) as Json[];
  const valid = secrets.filter((s) => s.value && (s.expiresAt == null || s.expiresAt > now)).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  let secret = valid[0]?.value;
  if (!secret) {
    log(`app ${APP_NAME}: no usable secret, creating one`);
    secret = (await api.req('POST', `/applications/${app.id}/secrets`, { name: `silicon-${now}` })).value;
  }
  return { id: app.id, secret };
}

class Kube {
  constructor(private base: string, private tok: string, private ns: string, private f: Fetch, private ca?: string) {}
  private call(method: string, body?: unknown) {
    return this.f(`${this.base}/api/v1/namespaces/${this.ns}/secrets/${this.name}${method === 'PATCH' ? '?fieldManager=lithium-silicon-app' : ''}`, {
      method,
      headers: { authorization: `Bearer ${this.tok}`, accept: 'application/json', ...(body ? { 'content-type': 'application/merge-patch+json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      ...(this.ca ? { tls: { ca: this.ca } } : {}),
    });
  }
  name = '';
  async get(name: string): Promise<Record<string, string>> {
    this.name = name;
    const r = await this.call('GET');
    if (r.status === 404) throw new Error(`Secret ${name} not found: the provisioner makes it first`);
    if (!r.ok) throw new Error(`GET secret ${name} -> ${r.status}`);
    const s = (await r.json()) as Json;
    return Object.fromEntries(Object.entries((s.data ?? {}) as Record<string, string>).map(([k, v]) => [k, Buffer.from(v, 'base64').toString('utf8')]));
  }
  async patch(name: string, values: Record<string, string>): Promise<void> {
    this.name = name;
    const data = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Buffer.from(v, 'utf8').toString('base64')]));
    const r = await this.call('PATCH', { data });
    if (!r.ok) throw new Error(`PATCH secret ${name} -> ${r.status}`);
  }
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  f: Fetch = fetch,
  log: Log = (m) => console.log(`[silicon-app] ${m}`),
): Promise<void> {
  const url = backofficeUrl(env);
  const endpoint = (env.LOGTO_ENDPOINT || 'http://lithium').replace(/\/+$/, '');
  const target = env.TARGET_SECRET || 'nitrite-logto-apps';
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };
  const tok = await token(endpoint, need('LOGTO_M2M_APP_ID'), need('LOGTO_M2M_APP_SECRET'), f, log, Number(env.TOKEN_TRIES || 30), Number(env.TOKEN_DELAY_MS || 10_000));
  const { id, secret } = await ensureApp(new Api(endpoint, tok, f), url, log);
  const sa = env.SA_DIR || '/var/run/secrets/kubernetes.io/serviceaccount';
  const kube = new Kube(
    env.KUBE_API || `https://${need('KUBERNETES_SERVICE_HOST')}:${env.KUBERNETES_SERVICE_PORT || '443'}`,
    readFileSync(`${sa}/token`, 'utf8').trim(),
    env.NAMESPACE || readFileSync(`${sa}/namespace`, 'utf8').trim(),
    f,
    env.KUBE_API ? undefined : readFileSync(`${sa}/ca.crt`, 'utf8'),
  );
  const cur = await kube.get(target);
  if (cur[ID_KEY] === id && cur[SECRET_KEY] === secret) log(`Secret ${target}: already up to date`);
  else {
    await kube.patch(target, { [ID_KEY]: id, [SECRET_KEY]: secret });
    log(`Secret ${target}: wrote ${ID_KEY}, ${SECRET_KEY}`);
  }
  log('done');
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[silicon-app] FAILED: ${(e as Error).message}`);
    process.exit(1);
  });
}
