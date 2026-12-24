#!/usr/bin/env bun
// DEV only (docs/DEV.md): restarts dev's argon and zinc ONCE the Logto provisioner has written the real app ids.
// A PostSync Job (job-restart.yaml, after the test user). Why: argon and zinc start as soon as the seed has written "__UNSET__";
// the provisioner writes the real ids minutes later, and Reloader does not watch nitrite-dev (and is not touched: it sits in root
// wave -5 on prod). Idempotent: a Deployment is restarted only when its pod template does not yet carry a stamp of the current ids.
// Needs: Secret argon + nitrite-logto-apps (get), Deployments zinc-api + nitrite-argon (get, patch): platform/config/dev.yaml (main).
// Never prints an id or a secret.
type Fetch = (url: string, init?: any) => Promise<Response>;
export const ANNOTATION = 'dev.atomi.cloud/restart-for';
export const DEPLOYMENTS = ['zinc-api', 'nitrite-argon'];
const b64 = (s: string | undefined) => (s ? Buffer.from(s, 'base64').toString('utf8') : '');
export const stamp = (id: string) => new Bun.CryptoHasher('sha256').update(id).digest('hex').slice(0, 12);

export async function run(api: (method: string, path: string, body?: any) => Promise<Response>, ns: string, sleep: (ms: number) => Promise<void>, tries: number, log: (m: string) => void) {
  let id = '';
  for (let i = 0; i < tries; i++) {
    const apps = await api('GET', `/api/v1/namespaces/${ns}/secrets/nitrite-logto-apps`);
    const argon = await api('GET', `/api/v1/namespaces/${ns}/secrets/argon`);
    if (apps.ok && argon.ok) {
      const want = b64(((await apps.json()) as any).data?.SITE_APP_ID);
      const have = b64(((await argon.json()) as any).data?.LOGTO_APP_ID);
      if (want && want !== '__UNSET__' && want === have) { id = want; break; }
    }
    await sleep(10_000);
  }
  if (!id) throw new Error('the Secret argon never got the provisioned Logto app id: not restarting');
  const s = stamp(id);
  for (const d of DEPLOYMENTS) {
    const cur = await api('GET', `/apis/apps/v1/namespaces/${ns}/deployments/${d}`);
    if (!cur.ok) throw new Error(`deployment ${d}: ${cur.status}`);
    const had = ((await cur.json()) as any).spec?.template?.metadata?.annotations?.[ANNOTATION];
    if (had === s) { log(`${d}: already restarted for these ids`); continue; }
    const r = await api('PATCH', `/apis/apps/v1/namespaces/${ns}/deployments/${d}`, { spec: { template: { metadata: { annotations: { [ANNOTATION]: s } } } } });
    if (!r.ok) throw new Error(`restart ${d}: ${r.status}`);
    log(`${d}: restarted`);
  }
}

if (import.meta.main) {
  const { readFileSync } = await import('node:fs');
  const dir = '/var/run/secrets/kubernetes.io/serviceaccount';
  const token = readFileSync(`${dir}/token`, 'utf8');
  const ca = readFileSync(`${dir}/ca.crt`, 'utf8');
  const ns = readFileSync(`${dir}/namespace`, 'utf8').trim();
  const api = (method: string, path: string, body?: any) =>
    fetch(`https://kubernetes.default.svc${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': method === 'PATCH' ? 'application/strategic-merge-patch+json' : 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), tls: { ca }, signal: AbortSignal.timeout(15_000) } as any);
  await run(api, ns, (ms) => new Promise((r) => setTimeout(r, ms)), 80, (m) => console.log(m)).catch((e) => { console.error(String(e.message ?? e)); process.exit(1); });
}
