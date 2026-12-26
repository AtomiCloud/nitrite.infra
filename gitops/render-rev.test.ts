// scripts/render-envs.ts renders a git chart at EXACTLY the revision an app names, or fails. No network: a repo made here.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitChart } from '../scripts/render-envs';

const t = mkdtempSync(join(tmpdir(), 'rev-'));
afterAll(() => rmSync(t, { recursive: true, force: true }));
const repo = join(t, 'repo');
const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))) as Record<string, string>;
const git = (...a: string[]) => {
  const p = Bun.spawnSync(['git', '-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { env: clean, stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return p.stdout.toString().trim();
};
const commit = (word: string) => {
  mkdirSync(join(repo, 'chart/charts/dep'), { recursive: true }); // with its dependency there, helm is not asked
  writeFileSync(join(repo, 'chart/charts/dep/Chart.yaml'), 'name: dep\n');
  writeFileSync(join(repo, 'chart/Chart.yaml'), `name: ${word}\n`);
  git('add', '-A');
  git('commit', '-qm', word);
  return git('rev-parse', 'HEAD');
};
mkdirSync(repo);
git('init', '-q', '-b', 'main');
const old = commit('old');
commit('newer');
git('checkout', '-q', '-b', 'other');
commit('other');
git('checkout', '-q', 'main');
const chart = (rev: string) => readFileSync(join(gitChart(join(t, 'cache'), `file://${repo}`, rev, 'chart', []), 'Chart.yaml'), 'utf8').trim();
mkdirSync(join(t, 'cache'));

test('a full sha is that commit, also one no branch stands on; a branch is that branch', () => {
  expect(chart(old)).toBe('name: old');
  expect(chart('other')).toBe('name: other');
  expect(chart('main')).toBe('name: newer');
});

test('a sha or branch that is not there is an error, never main instead, and a second run fails too', () => {
  for (const rev of ['0123456789012345678901234567890123456789', 'nobody'])
    for (let i = 0; i < 2; i++) {
      expect(() => chart(rev), rev).toThrow(`@ ${rev} failed`);
      expect(existsSync(join(t, 'cache', `${`file://${repo}`.replace(/[^A-Za-z0-9]+/g, '_')}@${rev}`))).toBe(false);
    }
});
