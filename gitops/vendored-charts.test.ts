// The deploy charts of tin, helium and the sign-in (lithium) are copies inside this repo, one directory per version in use, with their
// dependencies built and a checksum list (scripts/vendor-chart). Argo CD reads them from here and never from the service repos (private,
// and Argo only builds a dependency when it is MISSING, so a stale archive committed there would be used as it is). Offline checks.
import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const CHARTS = [
  { chart: 'tin', dir: 'nitrite-tin', name: 'root-chart', apps: ['nitrite-tin', 'nitrite-staging-tin'] },
  { chart: 'helium', dir: 'nitrite-helium', name: 'root-chart', apps: ['nitrite-helium', 'nitrite-staging-helium'] },
  { chart: 'lithium', dir: 'aldehyde-lithium', name: 'aldehyde-lithium', apps: ['nitrite-lithium', 'nitrite-staging-lithium', 'nitrite-dev-lithium'] },
] as const;
const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const versions = (dir: string) => readdirSync(join(root, 'gitops/charts', dir)).filter((f) => statSync(join(root, 'gitops/charts', dir, f)).isDirectory()).sort();
const apps = () =>
  ['nitrite.yaml', 'staging/apps.yaml', 'dev/apps.yaml']
    .map((f) => `gitops/clusters/raichu-emerald/${f}`)
    .flatMap((f) => docsOf(readFileSync(join(root, f), 'utf8')).map((d) => ({ f, d })))
    .filter(({ d }) => d?.kind === 'Application');
const THIS = 'git@github.com:AtomiCloud/nitrite.infra.git';

describe.each(CHARTS)('the vendored $chart chart', ({ dir, name, apps: appNames }) => {
  const base = join(root, 'gitops/charts', dir);
  test('every file of every version matches CHECKSUMS, and CHECKSUMS names nothing else', () => {
    const want = readFileSync(join(base, 'CHECKSUMS'), 'utf8').trim().split('\n').map((l) => l.split('  ') as [string, string]);
    const have = versions(dir).flatMap((v) => walk(join(base, v))).map((p) => [createHash('sha256').update(readFileSync(p)).digest('hex'), relative(base, p)] as const);
    expect(want.length).toBeGreaterThan(30);
    expect(have.map((h) => h.join('  ')).sort()).toEqual(want.map((w) => w.join('  ')).sort());
  });

  test('each directory is the chart of its own version, with its dependencies already inside charts/', () => {
    for (const v of versions(dir)) {
      const c = Bun.YAML.parse(readFileSync(join(base, v, 'Chart.yaml'), 'utf8')) as any;
      expect({ v, name: c.name, version: c.version }).toEqual({ v, name, version: v });
      // a dependency that is built here (so Argo CD has nothing MISSING to build): one directory or archive per dependency name
      for (const d of c.dependencies ?? []) {
        expect({ v, dep: d.name, there: readdirSync(join(base, v, 'charts')).some((f) => f === d.name || f.startsWith(`${d.name}-`)) }).toEqual({ v, dep: d.name, there: true });
      }
    }
  });

  test('the Applications name a copy that exists (this repo, main or ets for dev), none reads the chart from a package, and no copy is unused', () => {
    const found = apps().flatMap(({ d }) => (d.spec.sources ?? [d.spec.source]).filter((s: any) => String(s.path ?? '').startsWith(`gitops/charts/${dir}/`)).map((s: any) => ({ app: d.metadata.name, s })));
    expect(found.map((x) => x.app).sort()).toEqual([...appNames].sort());
    const used = new Set<string>();
    for (const { app, s } of found) {
      expect({ app, repo: s.repoURL, chart: s.chart }).toEqual({ app, repo: THIS, chart: undefined });
      expect(existsSync(join(root, s.path, 'Chart.yaml'))).toBe(true);
      used.add(s.path.split('/').pop());
    }
    expect([...used].sort()).toEqual(versions(dir));
  });
});

test('no Application reads tin, helium or the sign-in chart from a service repo or a ghcr package', () => {
  for (const { d } of apps())
    for (const s of d.spec.sources ?? [d.spec.source]) {
      const url = String(s.repoURL);
      expect({ app: d.metadata.name, url }).not.toEqual({ app: d.metadata.name, url: expect.stringMatching(/nitrite\.(tin|helium)|aldehyde\.lithium|sulfoxide/) });
    }
});
