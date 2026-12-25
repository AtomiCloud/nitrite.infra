// Dragonfly caches (docs/CACHE-LATENCY.md): versions, and never a CPU limit.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const render = process.env.RENDER_DIR ?? '.render';
const caches = (f: string) =>
  (Bun.YAML.parse(readFileSync(join(import.meta.dir, '..', render, f), 'utf8')) as any[]).filter((d) => d?.kind === 'Dragonfly');
const envs = { prod: caches('prod/nitrite-data.yaml'), staging: caches('staging/nitrite-staging-data.yaml') };
const helpers = (d: any): any[] => [...(d.spec.initContainers ?? []), ...(d.spec.additionalContainers ?? [])];

for (const [env, dfs] of Object.entries(envs)) {
  test(`${env}: four caches, each with a CPU request and NO CPU limit (a limit pauses the cache mid-burst)`, () => {
    expect(dfs.map((d) => d.metadata.name).sort()).toEqual(['tin-livecache', 'tin-statecache', 'zinc-maincache', 'zinc-streamcache']);
    for (const d of dfs) {
      expect(d.spec.resources.requests.cpu).toMatch(/^\d+m$/);
      for (const c of [d.spec, ...helpers(d)]) expect(c.resources.limits.cpu).toBeUndefined();
      // the caches that keep snapshots must keep their cleaner, or the volume fills up
      expect(helpers(d).map((c) => c.name).filter((n) => n === 'snapshot-pruner').length).toBe(d.spec.snapshot ? 1 : 0);
    }
  });
}

test('staging: every cache and its helper containers run v2.2.1; only tin-livecache asks for 250m', () => {
  for (const d of envs.staging) {
    expect(d.spec.image).toBe('docker.dragonflydb.io/dragonflydb/dragonfly:v2.2.1');
    for (const c of helpers(d)) expect(c.image).toBe(d.spec.image);
    expect(d.spec.resources.requests.cpu).toBe(d.metadata.name === 'tin-livecache' ? '250m' : '50m');
  }
});

test("prod: zinc's two caches run v2.2.1 and ask for what they use; tin's two follow with tin", () => {
  for (const d of envs.prod.filter((x) => x.metadata.name.startsWith("zinc-"))) {
    expect(d.spec.image).toBe("docker.dragonflydb.io/dragonflydb/dragonfly:v2.2.1");
    for (const c of helpers(d)) expect(c.image).toBe(d.spec.image);
    expect(d.spec.resources.requests).toEqual({ cpu: "50m", memory: "64Mi" });
  }
});
