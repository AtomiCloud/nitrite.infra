// scripts/set-image-tags vendors the chart of tin / helium / lithium by itself (scripts/vendor-chart, here a STUB that records its calls).
import { beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '..');
let t: string;
const run = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync([join(t, 'scripts/set-image-tags'), ...args], { cwd: t, env: { ...process.env, ...env } as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
const out = (p: ReturnType<typeof run>) => p.stdout.toString() + p.stderr.toString();
const apps = () => readFileSync(join(t, 'gitops/clusters/raichu-emerald/staging/apps.yaml'), 'utf8');
const calls = () => (existsSync(join(t, 'calls')) ? readFileSync(join(t, 'calls'), 'utf8').trim().split('\n') : []);

beforeEach(() => {
  t = mkdtempSync(join(tmpdir(), 'sit-'));
  mkdirSync(join(t, 'scripts'));
  cpSync(join(repo, 'scripts/set-image-tags'), join(t, 'scripts/set-image-tags'));
  // the stub: records the call, makes the directory like the real one would, and --prune is recorded only
  writeFileSync(join(t, 'scripts/vendor-chart'), `#!/usr/bin/env bash\ncase "$1" in --check) [[ "$FAIL_CHECK" == 1 ]] && exit 1; exit 0;; esac\necho "$*" >> "$(dirname "$0")/../calls"\ncase "$1" in --prune) exit 0;; esac\n[[ "$2" == --remove ]] && exit 0\ncase "$1" in tin) d=nitrite-tin;; helium) d=nitrite-helium;; lithium) d=aldehyde-lithium;; esac\n[[ "$FAIL" == 1 || "$FAIL_ON" == "$1" ]] && exit 1\nmkdir -p "$(dirname "$0")/../gitops/charts/$d/$2"; touch "$(dirname "$0")/../gitops/charts/$d/$2/Chart.yaml"\n`);
  for (const f of ['set-image-tags', 'vendor-chart']) chmodSync(join(t, 'scripts', f), 0o755);
  mkdirSync(join(t, 'gitops/nitrite-staging/values'), { recursive: true });
  mkdirSync(join(t, 'gitops/clusters/raichu-emerald/staging'), { recursive: true });
  writeFileSync(join(t, 'gitops/nitrite-staging/values/tin.yaml'), 'image:\n  tag: 1.0.0 # image-tag:tin\n');
  writeFileSync(join(t, 'gitops/nitrite-staging/values/silicon.yaml'), 'image:\n  tag: v1.0.0 # image-tag:silicon (scripts/set-image-tags --env staging)\n');
  writeFileSync(join(t, 'gitops/clusters/raichu-emerald/staging/apps.yaml'), 'a:\n  path: gitops/charts/nitrite-tin/1.0.0\nb:\n  path: gitops/charts/aldehyde-lithium/v1.6.0 # note\n');
  for (const [d, v] of [['nitrite-tin', '1.0.0'], ['aldehyde-lithium', 'v1.6.0']]) { mkdirSync(join(t, 'gitops/charts', d!, v!), { recursive: true }); writeFileSync(join(t, 'gitops/charts', d!, v!, 'Chart.yaml'), ''); }
});

describe('set-image-tags and the vendored charts', () => {
  test('a release: vendors the published chart, points the Application at it, prunes', () => {
    const p = run(['tin=1.2.3']);
    expect(p.exitCode).toBe(0);
    expect(calls()).toEqual(['tin 1.2.3', '--prune']);
    expect(apps()).toContain('path: gitops/charts/nitrite-tin/1.2.3\n');
    expect(readFileSync(join(t, 'gitops/nitrite-staging/values/tin.yaml'), 'utf8')).toContain('tag: 1.2.3');
  });
  test('lithium: the version with its v, comment kept', () => {
    expect(run(['lithium=1.9.0']).exitCode).toBe(0);
    expect(calls()[0]).toBe('lithium v1.9.0');
    expect(apps()).toContain('path: gitops/charts/aldehyde-lithium/v1.9.0 # note');
  });
  test('a copy that already exists is not fetched again', () => {
    expect(run(['tin=1.0.0']).exitCode).toBe(0);
    expect(calls()).toEqual(['--prune']);
  });
  test('a build that was never published: needs your checkout, builds from the commit (sha6), chart version 0.0.0-<tag>', () => {
    const none = run(['tin=abc123-feature'], { FAIL: '1' });
    expect(none.exitCode).toBe(1);
    expect(out(none)).toContain('VENDOR_TIN_CHECKOUT');
    const p = run(['tin=abc123-feature'], { VENDOR_TIN_CHECKOUT: '/some/checkout' });
    expect(p.exitCode).toBe(0);
    expect(calls().pop()).toBe('--prune');
    expect(calls().filter((c) => c.startsWith('tin'))).toContain('tin 0.0.0-abc123-feature --from-git /some/checkout abc123 --app-version abc123-feature');
    expect(apps()).toContain('path: gitops/charts/nitrite-tin/0.0.0-abc123-feature\n');
  });

  const tinYaml = () => readFileSync(join(t, 'gitops/nitrite-staging/values/tin.yaml'), 'utf8');
  test('all or nothing (I): a chart that cannot be fetched leaves the values and the Application as they were', () => {
    const before = [tinYaml(), apps()];
    const p = run(['tin=9.9.9'], { FAIL: '1' });
    expect(p.exitCode).toBe(1);
    expect([tinYaml(), apps()]).toEqual(before);
  });
  test('all or nothing (I): a later unknown service writes nothing for the earlier ones; the first one fetched is taken back', () => {
    const before = [tinYaml(), apps()];
    expect(run(['tin=1.2.3', 'tinn=1']).exitCode).toBe(1);
    expect([tinYaml(), apps()]).toEqual(before);
    expect(calls()).toEqual([]); // not even fetched: every name is checked first
    const p = run(['tin=1.2.3', 'lithium=9.9.9'], { FAIL_ON: 'lithium' });
    expect(p.exitCode).toBe(1);
    expect([tinYaml(), apps()]).toEqual(before);
    expect(calls()).toContain('tin --remove 1.2.3'); // the copy this run fetched is removed again
  });
  test('a tag with an underscore works (K): chart version 0.0.0-a-b, the tag stays in the values and as appVersion', () => {
    const p = run(['tin=abc123-my_branch'], { VENDOR_TIN_CHECKOUT: '/co' });
    expect(p.exitCode).toBe(0);
    expect(calls()).toContain('tin 0.0.0-abc123-my-branch --from-git /co abc123 --app-version abc123-my_branch');
    expect(apps()).toContain('path: gitops/charts/nitrite-tin/0.0.0-abc123-my-branch\n');
    expect(tinYaml()).toContain('tag: abc123-my_branch');
  });
  test('silicon (L) is known in staging: its mark in values/silicon.yaml is rewritten', () => {
    const p = run(['silicon=v1.2.0']);
    expect(p.exitCode).toBe(0);
    expect(readFileSync(join(t, 'gitops/nitrite-staging/values/silicon.yaml'), 'utf8')).toContain('tag: v1.2.0 # image-tag:silicon');
    expect(out(p)).not.toContain('not in the gitops yet');
  });
  test('a service with no mark in the values (argon here) still says it is not in the gitops: nothing is written, exit 0', () => {
    const p = run(['argon=1.0.0']);
    expect(p.exitCode).toBe(0);
    expect(out(p)).toContain('not in the gitops yet');
  });
  test('a damaged vendored copy (J): refused BEFORE any write, even for a service with no chart (zinc)', () => {
    writeFileSync(join(t, 'gitops/nitrite-staging/values/zinc.yaml'), 'image:\n  tag: 1.0.0 # image-tag:zinc\n');
    const before = [tinYaml(), apps(), readFileSync(join(t, 'gitops/nitrite-staging/values/zinc.yaml'), 'utf8')];
    for (const args of [['zinc=1.2.3'], ['tin=1.2.3']]) {
      const p = run(args, { FAIL_CHECK: '1' });
      expect(p.exitCode).toBe(1);
      expect(out(p)).toContain('Nothing was written');
      expect([tinYaml(), apps(), readFileSync(join(t, 'gitops/nitrite-staging/values/zinc.yaml'), 'utf8')]).toEqual(before);
      expect(calls()).toEqual([]); // nothing fetched, no prune
    }
  });
  test('an Application path in quotes is found and kept in quotes', () => {
    writeFileSync(join(t, 'gitops/clusters/raichu-emerald/staging/apps.yaml'), 'a:\n  path: "gitops/charts/nitrite-tin/1.0.0"\n');
    expect(run(['tin=1.2.3']).exitCode).toBe(0);
    expect(apps()).toContain('path: "gitops/charts/nitrite-tin/1.2.3"');
  });
});
