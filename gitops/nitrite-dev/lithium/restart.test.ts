import { describe, expect, test } from 'bun:test';
import { ANNOTATION, DEPLOYMENTS, run, stamp } from './restart';

const mk = (argonId: string, appId: string, annotated: string[] = []) => {
  const calls: string[] = [];
  const j = (b: any, s = 200) => new Response(JSON.stringify(b), { status: s });
  const e = (s: string) => Buffer.from(s).toString('base64');
  const api = async (method: string, path: string) => {
    calls.push(`${method} ${path}`);
    if (path.endsWith('/secrets/nitrite-logto-apps')) return j({ data: { SITE_APP_ID: e(appId) } });
    if (path.endsWith('/secrets/argon')) return j({ data: { LOGTO_APP_ID: e(argonId) } });
    const d = path.split('/').pop()!;
    if (method === 'GET') return j({ spec: { template: { metadata: { annotations: annotated.includes(d) ? { [ANNOTATION]: stamp(appId) } : {} } } } });
    return j({});
  };
  return { api, calls };
};
describe('restart after the provisioner', () => {
  test('restarts both once argon holds the provisioned id, and only then', async () => {
    const t = mk('abc', 'abc');
    await run(t.api, 'nitrite-dev', async () => {}, 3, () => {});
    expect(t.calls.filter((c) => c.startsWith('PATCH')).map((c) => c.split('/').pop())).toEqual(DEPLOYMENTS);
  });
  test('waits while argon still has the old or unset id, then gives up without a restart', async () => {
    for (const have of ['', 'old-id']) {
      const t = mk(have, 'new-id');
      await expect(run(t.api, 'nitrite-dev', async () => {}, 3, () => {})).rejects.toThrow(/never got/);
      expect(t.calls.some((c) => c.startsWith('PATCH'))).toBe(false);
    }
    const u = mk('__UNSET__', '__UNSET__');
    await expect(run(u.api, 'nitrite-dev', async () => {}, 2, () => {})).rejects.toThrow();
  });
  test('is idempotent: a deployment that already carries the stamp is left alone; the stamp is not the id', async () => {
    const t = mk('abc', 'abc', ['zinc-api']);
    await run(t.api, 'nitrite-dev', async () => {}, 3, () => {});
    expect(t.calls.filter((c) => c.startsWith('PATCH')).map((c) => c.split('/').pop())).toEqual(['nitrite-argon']);
    expect(stamp('abc')).not.toContain('abc');
  });
});
