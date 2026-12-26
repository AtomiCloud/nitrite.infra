// The step "kubeconform" of the job gitops fetches CRD schemas from the internet. A fetch that fails must not make the check red
// for good, and an invalid file must never be tried away. No network: kubeconform and sleep are stubs that count their calls.
import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const file = readFileSync(join(root, '.github/workflows/secrets.yaml'), 'utf8');
const step = (Bun.YAML.parse(file) as any).jobs.gitops.steps.find((s: any) => String(s.name).startsWith('kubeconform ('));

const SUMMARY = (valid: number, invalid: number, errors: number) => `Summary: 40 resources found in 9 files - Valid: ${valid}, Invalid: ${invalid}, Errors: ${errors}, Skipped: 3`;

/** runs the step's text with a kubeconform that answers from a list (one answer per try: [exit code, last line]) */
function run(answers: [number, string][]): { code: number; tries: number; pauses: string[]; cacheFlag: string; out: string } {
  const dir = mkdtempSync(join(tmpdir(), 'kubeconform-step-'));
  try {
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [i, [code, line]] of answers.entries()) writeFileSync(join(dir, `answer-${i}`), `${code}\n${line}\n`);
    writeFileSync(join(bin, 'kubeconform'), `#!/bin/bash
n=$(cat "${dir}/count" 2>/dev/null || echo 0)
echo $((n + 1)) > "${dir}/count"
echo "$@" | grep -o -e '-cache [^ ]*' > "${dir}/cache-flag"
{ read -r code; read -r line; } < "${dir}/answer-$n"
echo "$line"
exit "$code"
`);
    writeFileSync(join(bin, 'sleep'), `#!/bin/bash\necho "$1" >> "${dir}/pauses"\n`);
    chmodSync(join(bin, 'kubeconform'), 0o755);
    chmodSync(join(bin, 'sleep'), 0o755);
    mkdirSync(join(dir, 'work'));
    const r = Bun.spawnSync(['bash', '-e', '-c', step.run], { cwd: join(dir, 'work'), env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, HOME: dir }, stdout: 'pipe', stderr: 'pipe' });
    const read = (n: string) => { try { return readFileSync(join(dir, n), 'utf8'); } catch { return ''; } };
    return { code: r.exitCode ?? -1, tries: Number(read('count').trim() || 0), pauses: read('pauses').split('\n').filter(Boolean), cacheFlag: read('cache-flag').trim(), out: r.stdout.toString() };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the kubeconform step of the GitHub workflow', () => {
  test('all fine on the first try: green, no pause, the schemas go to a folder of the runner\'s temp folder', () => {
    const r = run([[0, SUMMARY(37, 0, 0)]]);
    expect([r.code, r.tries, r.pauses]).toEqual([0, 1, []]);
    expect(r.cacheFlag).toMatch(/^-cache .+\/schemas$/);
  });
  test('the first try has download errors and no invalid file, the second is fine: green after one pause of 10 s', () => {
    const r = run([[1, SUMMARY(34, 0, 3)], [0, SUMMARY(37, 0, 0)]]);
    expect([r.code, r.tries, r.pauses]).toEqual([0, 2, ['10']]);
  });
  test('errors twice, fine at the third: pauses of 10 s and 30 s, green', () => {
    const r = run([[1, SUMMARY(34, 0, 3)], [1, SUMMARY(36, 0, 1)], [0, SUMMARY(37, 0, 0)]]);
    expect([r.code, r.tries, r.pauses]).toEqual([0, 3, ['10', '30']]);
  });
  test('errors three times: red, after three tries and not more', () => {
    const r = run([[1, SUMMARY(34, 0, 3)], [1, SUMMARY(34, 0, 3)], [1, SUMMARY(34, 0, 3)]]);
    expect([r.code, r.tries, r.pauses]).toEqual([1, 3, ['10', '30']]);
  });
  test('an invalid file: red after ONE try, never tried away (also when there are download errors besides)', () => {
    for (const line of [SUMMARY(36, 1, 0), SUMMARY(33, 1, 3)]) {
      const r = run([[1, line], [0, SUMMARY(37, 0, 0)]]);
      expect([line, r.code, r.tries, r.pauses]).toEqual([line, 1, 1, []]);
    }
  });
  test('no summary line at all (kubeconform itself broke): red after ONE try', () => {
    const r = run([[2, 'kubeconform: unknown flag'], [0, SUMMARY(37, 0, 0)]]);
    expect([r.code, r.tries, r.pauses]).toEqual([2, 1, []]);
  });
  test('the step does not use a cache or upload action (the guard of ci-zinc-key.test.ts stays as it is)', () => {
    expect(JSON.stringify(step)).not.toMatch(/actions\/cache|upload-artifact/);
  });
});
