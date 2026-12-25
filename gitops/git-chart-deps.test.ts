// Charts that Argo CD reads by git path must not carry committed archives of their file:// dependencies (see scripts/chart-deps.ts).
// zinc (its release tag, cloned by the render) and the charts of THIS repo that are not vendored copies (those are checked by checksums).
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileDependencyArchives } from '../scripts/chart-deps';

const root = join(import.meta.dir, '..');

describe('fileDependencyArchives', () => {
  const chart = (files: string[]) => {
    const d = mkdtempSync(join(tmpdir(), 'chart-'));
    writeFileSync(join(d, 'Chart.yaml'), 'name: root\ndependencies:\n  - name: golang-chart\n    version: 0.1.0\n    repository: file://../consumer_chart\n  - name: bromine\n    version: 1.8.0\n    repository: oci://ghcr.io/x\n');
    mkdirSync(join(d, 'charts'));
    for (const f of files) writeFileSync(join(d, 'charts', f), '');
    return d;
  };
  test('finds a committed archive of a file:// dependency (what tin v1.66.0 and v1.76.0 have)', () => {
    expect(fileDependencyArchives(chart(['golang-chart-0.1.0.tgz', 'bromine-1.8.0.tgz']))).toEqual(['golang-chart-0.1.0.tgz']);
  });
  test('a chart without such an archive passes (a remote dependency may be there; a missing charts/ too)', () => {
    expect(fileDependencyArchives(chart(['bromine-1.8.0.tgz']))).toEqual([]);
    expect(fileDependencyArchives(mkdtempSync(join(tmpdir(), 'chart-')))).toEqual([]);
  });
});

describe('what Argo CD reads by git path', () => {
  test('the charts of this repo that are not vendored copies have no committed file:// dependency archive', () => {
    for (const c of ['argon', 'monitoring', 'quote']) expect({ c, found: fileDependencyArchives(join(root, 'gitops/charts', c)) }).toEqual({ c, found: [] });
  });

  test('the zinc chart (cloned by the render, at the pinned tag) has none either', () => {
    const cache = process.env.RENDER_DIR ? join(process.env.RENDER_DIR, '.charts') : '';
    if (!cache || !existsSync(cache)) return; // needs the render (RENDER_DIR); CI sets it
    const clones = readdirSync(cache).filter((d) => /nitrite_zinc_git@[^_]+$/.test(d));
    expect(clones.length).toBeGreaterThan(0);
    for (const c of clones) expect({ c, found: fileDependencyArchives(join(cache, c, 'infra/root_chart')) }).toEqual({ c, found: [] });
  });

  test('the render behaves like Argo CD: it never throws away a committed charts/, and pulls dependencies only when charts/ is empty', () => {
    const src = require('node:fs').readFileSync(join(root, 'scripts/render-envs.ts'), 'utf8') as string;
    expect(src).not.toMatch(/rmSync\(join\(dir, path, 'charts'\)/);
    expect(src).toMatch(/if \(!existsSync\(join\(chart, 'charts'\)\) \|\| readdirSync\(join\(chart, 'charts'\)\)\.length === 0\)/);
  });
});
