import { describe, expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_NAME, ID_KEY, SECRET_KEY, backofficeUrl, main } from './silicon-app';

const URL = 'https://backoffice.staging.snatcherseal.com';

/** In-memory Logto (applications + secrets) and Kubernetes Secret, behind one fetch. */
function world(opts: { apps?: any[]; secret?: Record<string, string> | null } = {}) {
  const apps: any[] = opts.apps ?? [];
  const secrets: Record<string, any[]> = {};
  let sec: Record<string, string> | null = opts.secret === undefined ? { SITE_APP_ID: 'site-id' } : opts.secret;
  const calls: string[] = [];
  const fetch = async (url: string, init: any = {}) => {
    const m = init.method ?? 'GET';
    const p = url.replace(/^https?:\/\/[^/]+/, '');
    calls.push(`${m} ${p}`);
    const j = (o: any, status = 200) => new Response(JSON.stringify(o), { status });
    if (p === '/oidc/token') return j({ access_token: 'tok' });
    if (p.startsWith('/api/applications?')) return j(apps);
    if (p === '/api/applications' && m === 'POST') {
      const a = { id: `app${apps.length + 1}`.padEnd(20, 'x'), ...JSON.parse(init.body) };
      apps.push(a);
      return j(a);
    }
    let mm = p.match(/^\/api\/applications\/([^/]+)$/);
    if (mm && m === 'PATCH') {
      const a = apps.find((x) => x.id === mm![1]);
      Object.assign(a, JSON.parse(init.body));
      return j(a);
    }
    mm = p.match(/^\/api\/applications\/([^/]+)\/secrets$/);
    if (mm && m === 'GET') return j(secrets[mm[1]] ?? []);
    if (mm && m === 'POST') {
      const s = { value: `secret-of-${mm[1]}`, createdAt: 1 };
      (secrets[mm[1]] ??= []).push(s);
      return j(s);
    }
    if (p.startsWith('/api/v1/namespaces/nitrite-staging/secrets/nitrite-logto-apps')) {
      if (m === 'GET') return sec ? j({ data: Object.fromEntries(Object.entries(sec).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) }) : j({}, 404);
      if (m === 'PATCH') {
        for (const [k, v] of Object.entries(JSON.parse(init.body).data as Record<string, string>)) (sec ??= {})[k] = Buffer.from(v, 'base64').toString();
        return j({});
      }
    }
    return j({ error: p }, 500);
  };
  return { apps, calls, fetch, secret: () => sec };
}
const env = () => {
  const sa = mkdtempSync(join(tmpdir(), 'sa-'));
  writeFileSync(join(sa, 'token'), 't');
  writeFileSync(join(sa, 'namespace'), 'nitrite-staging');
  return { BACKOFFICE_URL: URL, LOGTO_ENDPOINT: 'http://lithium/', LOGTO_M2M_APP_ID: 'm', LOGTO_M2M_APP_SECRET: 's', KUBE_API: 'https://kube', SA_DIR: sa };
};
const writes = (c: string[]) => c.filter((x) => !x.startsWith('GET') && !x.startsWith('POST /oidc/token'));

describe('silicon-app (staging only)', () => {
  test('address: https, no path, trailing slash removed; required', () => {
    expect(backofficeUrl({ BACKOFFICE_URL: URL + '/' })).toBe(URL);
    for (const bad of [undefined, '', 'http://x.example.com', 'backoffice.example.com', URL + '/x']) expect(() => backofficeUrl({ BACKOFFICE_URL: bad })).toThrow(/BACKOFFICE_URL/);
  });

  test('first run: Traditional app with its own callback, secret written under SILICON_* only; the other keys stay', async () => {
    const w = world();
    const lines: string[] = [];
    await main(env(), w.fetch as any, (m) => lines.push(m));
    const a = w.apps.find((x) => x.name === APP_NAME);
    expect(a.type).toBe('Traditional');
    expect(a.oidcClientMetadata).toEqual({ redirectUris: [URL + '/callback'], postLogoutRedirectUris: [URL] });
    expect(a.customClientMetadata.corsAllowedOrigins).toEqual([URL]);
    expect(w.secret()![ID_KEY]).toBe(a.id);
    expect(w.secret()![SECRET_KEY]).toBe(`secret-of-${a.id}`);
    expect(w.secret()!.SITE_APP_ID).toBe('site-id');
    expect(lines.join('\n')).not.toContain(a.id); // never an id or secret in the log
    expect(lines.join('\n')).not.toContain('secret-of');
  });

  test('rerun: nothing is written; a changed address updates the app', async () => {
    const w = world();
    await main(env(), w.fetch as any, () => {});
    w.calls.length = 0;
    await main(env(), w.fetch as any, () => {});
    expect(writes(w.calls)).toEqual([]);
    await main({ ...env(), BACKOFFICE_URL: 'https://other.example.com' }, w.fetch as any, () => {});
    expect(w.apps[0].oidcClientMetadata.redirectUris).toEqual(['https://other.example.com/callback']);
  });

  test('refuses: the app exists as another type, two apps of that name, or the Secret is missing', async () => {
    await expect(main(env(), world({ apps: [{ id: 'a'.repeat(20), name: APP_NAME, type: 'MachineToMachine' }] }).fetch as any, () => {})).rejects.toThrow(/expected Traditional/);
    const two = [1, 2].map((i) => ({ id: String(i).repeat(20), name: APP_NAME, type: 'Traditional' }));
    await expect(main(env(), world({ apps: two }).fetch as any, () => {})).rejects.toThrow(/ambiguous/);
    await expect(main(env(), world({ secret: null }).fetch as any, () => {})).rejects.toThrow(/not found/);
  });
});
