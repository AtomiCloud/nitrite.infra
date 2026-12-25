// The sign-in (Logto) chart is a copy inside this repo, one directory per version in use: Argo CD no longer pulls it from the
// public package on ghcr (the code repo goes private). Offline checks: every file matches CHECKSUMS, every Application names a copy
// that exists with the same version, no Application reads the chart from ghcr. Update with scripts/vendor-lithium.
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const BASE = join(root, 'gitops/charts/aldehyde-lithium');
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const versions = () => readdirSync(BASE).filter((f) => statSync(join(BASE, f)).isDirectory()).sort();
const apps = () =>
  ['nitrite.yaml', 'staging/apps.yaml', 'dev/apps.yaml']
    .map((f) => `gitops/clusters/raichu-emerald/${f}`)
    .flatMap((f) => docsOf(readFileSync(join(root, f), 'utf8')).map((d) => ({ f, d })))
    .filter(({ d }) => d?.kind === 'Application');
const lithiumSources = () => apps().flatMap(({ f, d }) => (d.spec.sources ?? [d.spec.source]).filter((s: any) => /aldehyde-lithium/.test(String(s.path ?? s.chart ?? ''))).map((s: any) => ({ f, app: d.metadata.name, s })));

describe('the vendored lithium chart', () => {
  test('every file of every version matches CHECKSUMS, and CHECKSUMS names nothing else', () => {
    const want = readFileSync(join(BASE, 'CHECKSUMS'), 'utf8').trim().split('\n').map((l) => l.split('  ') as [string, string]);
    const have = versions().flatMap((v) => walk(join(BASE, v))).map((p) => [createHash('sha256').update(readFileSync(p)).digest('hex'), relative(BASE, p)] as const);
    expect(want.length).toBeGreaterThan(100);
    expect(have.map((h) => h.join('  ')).sort()).toEqual(want.map((w) => w.join('  ')).sort());
  });

  test('each directory is the chart of its own version (Chart.yaml version = appVersion = directory name)', () => {
    for (const v of versions()) {
      const c = Bun.YAML.parse(readFileSync(join(BASE, v, 'Chart.yaml'), 'utf8')) as any;
      expect({ v, name: c.name, version: c.version, appVersion: c.appVersion }).toEqual({ v, name: 'aldehyde-lithium', version: v, appVersion: v });
    }
  });

  test('prod, staging and dev each name a copy that exists; no Application reads the chart from ghcr; no copy is unused', () => {
    const used = new Set<string>();
    const found = lithiumSources();
    expect(found.map((x) => x.app).sort()).toEqual(['nitrite-dev-lithium', 'nitrite-lithium', 'nitrite-staging-lithium']);
    for (const { app, s } of found) {
      expect({ app, repo: s.repoURL, chart: s.chart }).toEqual({ app, repo: 'git@github.com:AtomiCloud/nitrite.infra.git', chart: undefined });
      expect(existsSync(join(root, s.path, 'Chart.yaml'))).toBe(true);
      used.add(s.path.split('/').pop());
    }
    expect([...used].sort()).toEqual(versions());
    for (const { f } of apps()) expect(readFileSync(join(root, f), 'utf8')).not.toContain('ghcr.io/atomicloud/aldehyde.lithium');
  });
});
