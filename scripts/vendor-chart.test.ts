// scripts/vendor-chart: never blesses a damaged copy; sees a path in quotes (offline operations only).
import { beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');
let t: string;
const run = (args: string[]) => Bun.spawnSync([join(t, 'scripts/vendor-chart'), ...args], { cwd: t, stdout: 'pipe', stderr: 'pipe' });
const out = (p: ReturnType<typeof run>) => p.stdout.toString() + p.stderr.toString();
const sums = () => readFileSync(join(t, 'gitops/charts/nitrite-tin/CHECKSUMS'), 'utf8');
const apps = (a: string) => writeFileSync(join(t, 'gitops/clusters/raichu-emerald/nitrite.yaml'), a);

beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), 'vc-'));
  mkdirSync(join(t, 'scripts'));
  cpSync(join(repo, 'scripts/vendor-chart'), join(t, 'scripts/vendor-chart'));
  chmodSync(join(t, 'scripts/vendor-chart'), 0o755);
  mkdirSync(join(t, 'gitops/clusters/raichu-emerald'), { recursive: true });
  for (const v of ['1.0.0', '2.0.0']) { mkdirSync(join(t, 'gitops/charts/nitrite-tin', v), { recursive: true }); writeFileSync(join(t, 'gitops/charts/nitrite-tin', v, 'Chart.yaml'), `name: root-chart\nversion: ${v}\n`); }
  apps('a:\n  path: gitops/charts/nitrite-tin/1.0.0\nb:\n  path: gitops/charts/nitrite-tin/2.0.0\n');
  expect(run(['--prune']).exitCode).toBe(0); // writes CHECKSUMS of a healthy tree
});

describe('vendor-chart', () => {
  test('a damaged copy is not blessed: --remove / --prune of ANOTHER version refuse and leave CHECKSUMS as it was', () => {
    const before = sums();
    writeFileSync(join(t, 'gitops/charts/nitrite-tin/1.0.0/Chart.yaml'), 'name: root-chart\nversion: 1.0.0\n# hand edit\n');
    expect(run(['--check', 'tin']).exitCode).toBe(1);
    const rm = run(['tin', '--remove', '2.0.0']);
    expect(rm.exitCode).toBe(1);
    expect(out(rm)).toContain('differs from its CHECKSUMS');
    apps('a:\n  path: gitops/charts/nitrite-tin/1.0.0\n');
    const pr = run(['--prune']);
    expect(pr.exitCode).toBe(1);
    expect(sums()).toBe(before);
    expect(run(['--check', 'tin']).exitCode).toBe(1); // still red: not made green by the run
  });
  test('a healthy tree: remove and prune work, and a damaged copy of the version that is itself removed does not block', () => {
    writeFileSync(join(t, 'gitops/charts/nitrite-tin/2.0.0/Chart.yaml'), 'damaged\n');
    expect(run(['tin', '--remove', '2.0.0']).exitCode).toBe(0);
    expect(run(['--check', 'tin']).exitCode).toBe(0);
  });
  test('a path in quotes counts: its copy is not pruned', () => {
    apps('a:\n  path: "gitops/charts/nitrite-tin/1.0.0"\nb:\n  path: \'gitops/charts/nitrite-tin/2.0.0\' # c\n');
    const p = run(['--prune']);
    expect(p.exitCode).toBe(0);
    expect(out(p)).not.toContain('removed');
    expect(run(['--check', 'tin']).exitCode).toBe(0);
  });
});
