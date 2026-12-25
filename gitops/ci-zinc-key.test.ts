// The GitHub job `gitops` reads zinc with its OWN read-only key (not Argo's). The secret may appear in exactly one step, as that step's env,
// and the step must handle it the way the RUNBOOK ("CI key for zinc") says. No cluster, no network: ssh and bun are stubs.
import { describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const file = readFileSync(join(root, '.github/workflows/secrets.yaml'), 'utf8');
const wf = Bun.YAML.parse(file) as any;
const STEP = 'Render both environments';
const steps = (job: string): any[] => wf.jobs[job].steps;
const secretSteps = Object.entries<any>(wf.jobs).flatMap(([job, j]) => (j.steps as any[]).filter((s) => JSON.stringify(s).includes('ZINC_READ_KEY')).map((s) => ({ job, name: s.name })));

describe('the zinc read key in the GitHub workflow', () => {
  test('the secret is named in exactly one step: "Render both environments" of the job gitops, as that step\'s env only', () => {
    expect(secretSteps).toEqual([{ job: 'gitops', name: STEP }]);
    expect((file.match(/secrets\.ZINC_READ_KEY/g) ?? []).length).toBe(1);
    const step = steps('gitops').find((s) => s.name === STEP);
    expect(step.env).toEqual({ ZINC_READ_KEY: '${{ secrets.ZINC_READ_KEY }}' });
    // not the job, not the workflow, not an action's `with`
    expect(JSON.stringify({ ...wf, jobs: undefined })).not.toContain('ZINC_READ_KEY');
    for (const [name, j] of Object.entries<any>(wf.jobs)) expect(JSON.stringify({ ...j, steps: undefined }), name).not.toContain('ZINC_READ_KEY');
    for (const s of steps('gitops')) if (s.uses) expect(JSON.stringify(s)).not.toContain('ZINC_READ_KEY');
  });
  test('never pull_request_target; the secret is not printed or traced', () => {
    expect(Object.keys(wf.on)).not.toContain('pull_request_target');
    expect(file.replace(/#[^\n]*/g, '')).not.toContain('pull_request_target');
    const run: string = steps('gitops').find((s) => s.name === STEP).run;
    expect(run).not.toMatch(/set -[a-z]*x/);
    expect(run.split('\n').filter((l) => /\$\{?ZINC_READ_KEY/.test(l) && /echo|printf/.test(l) && !l.includes('> "$key"'))).toEqual([]);
  });
  test('600 file under RUNNER_TEMP, IdentitiesOnly, pinned github.com host key, removed at the end', () => {
    const run: string = steps('gitops').find((s) => s.name === STEP).run;
    expect(run).toContain('umask 077');
    expect(run).toContain('$RUNNER_TEMP/');
    expect(run).toContain('IdentitiesOnly=yes');
    expect(run).toContain('StrictHostKeyChecking=yes');
    expect(run).toContain('UserKnownHostsFile=');
    expect(run).toMatch(/github\.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl/);
    expect(run).toMatch(/trap 'rm -f [^']*' EXIT/);
  });
  test('the key is gone from the environment before bun runs, and the actions before the key step are pinned to a full sha', () => {
    const run: string = steps('gitops').find((s) => s.name === STEP).run;
    expect(run.indexOf('unset ZINC_READ_KEY')).toBeGreaterThan(run.indexOf('GIT_SSH_COMMAND='));
    expect(run.indexOf('unset ZINC_READ_KEY')).toBeLessThan(run.indexOf('bun scripts/render-envs.ts'));
    const list = steps('gitops');
    for (const s of list.slice(0, list.findIndex((x) => x.name === STEP))) if (s.uses) expect(s.uses, s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });
  test('nothing in the workflow uploads or caches files: infra is PUBLIC and .render/.charts holds zinc\'s whole source after the render', () => {
    const uses = Object.values<any>(wf.jobs).flatMap((j) => j.steps.map((s: any) => String(s.uses ?? '')));
    for (const u of uses) expect(u).not.toMatch(/upload-artifact|actions\/cache|upload-pages|cache-save|release/i);
    expect(file.replace(/#[^\n]*/g, '')).not.toMatch(/upload-artifact|actions\/cache|gh release|gh run upload|curl[^\n]*(-T|--upload-file|-F)/);
    for (const j of Object.values<any>(wf.jobs)) for (const s of j.steps) if (s.with) expect(Object.keys(s.with)).not.toContain('cache');
  });
  test('the test step downloads nothing: no git clone, no key, no token in any step after the render', () => {
    const list = steps('gitops');
    const after = list.slice(list.findIndex((s) => s.name === STEP) + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const s of after) expect(JSON.stringify(s)).not.toMatch(/git clone|GIT_SSH_COMMAND|RENDER_GITHUB_TOKEN|GH_TOKEN|ZINC_READ_KEY/);
  });

  test('the render has no https way back when RENDER_SSH_ONLY is set (a failed ssh read must fail, not pass through the public address)', () => {
    expect(readFileSync(join(root, 'scripts/render-envs.ts'), 'utf8')).toMatch(/if \(p\.exitCode !== 0 && !process\.env\.RENDER_SSH_ONLY\) \{[\s\S]*?p = clone\(true\)/);
  });

  // run the step's script with stubs
  const runStep = (key: string, ssh: string, bunExit = '0') => {
    const t = mkdtempSync(join(tmpdir(), 'zk-'));
    const bin = join(t, 'bin'), rt = join(t, 'rt'), work = join(t, 'work');
    for (const d of [bin, rt, work, join(work, 'scripts')]) mkdirSync(d);
    writeFileSync(join(bin, 'ssh'), `#!/usr/bin/env bash\necho "$*" >> "${t}/ssh-args"\nstat -c %a "$2" > "${t}/key-mode"\ncp "$2" "${t}/key-copy"\n${ssh}\n`);
    writeFileSync(join(bin, 'bun'), `#!/usr/bin/env bash\necho "$GIT_SSH_COMMAND|$RENDER_SSH_ONLY|$ZINC_READ_KEY" > "${t}/bun-env"\nc=.render/.charts/g_nitrite_zinc_git@main; mkdir -p $c/infra/root_chart $c/App $c/.git; echo y > $c/infra/root_chart/Chart.yaml; echo x > $c/App/Secret.cs; echo z > $c/.git/config\nc2=.render/.charts/g_other_git@main; mkdir -p $c2; echo o > $c2/keep\nexit "${'$'}{BUN_EXIT:-0}"\n`);
    chmodSync(join(bin, 'ssh'), 0o755); chmodSync(join(bin, 'bun'), 0o755);
    const script = steps('gitops').find((s) => s.name === STEP).run as string;
    const p = Bun.spawnSync(['bash', '-c', script], { cwd: work, env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: rt, ZINC_READ_KEY: key, HOME: t, BUN_EXIT: bunExit }, stdout: 'pipe', stderr: 'pipe' });
    return { p, t, rt, out: p.stdout.toString() + p.stderr.toString() };
  };
  test('with the key: 600 file, ssh -i it with IdentitiesOnly, GitHub must name nitrite.zinc, ssh-only render, files removed, key not in the log', () => {
    const r = runStep('FAKE-KEY-BODY', `echo "Hi AtomiCloud/nitrite.zinc! You've successfully authenticated, but GitHub does not provide shell access." >&2; exit 1`);
    expect(r.p.exitCode).toBe(0);
    expect(readFileSync(join(r.t, 'key-mode'), 'utf8').trim()).toBe('600');
    expect(readFileSync(join(r.t, 'key-copy'), 'utf8')).toBe('FAKE-KEY-BODY\n');
    expect(readFileSync(join(r.t, 'ssh-args'), 'utf8')).toContain('IdentitiesOnly=yes');
    const [gsc, only, leaked] = readFileSync(join(r.t, 'bun-env'), 'utf8').trim().split('|');
    expect(leaked ?? '').toBe(''); // bun (and helm, kubectl under it) get no ZINC_READ_KEY
    expect(gsc).toContain('IdentitiesOnly=yes');
    expect(only).toBe('1');
    expect(r.out).toContain('authenticated by ssh as the deploy key of AtomiCloud/nitrite.zinc');
    expect(r.out).not.toContain('FAKE-KEY-BODY');
    expect(existsSync(join(r.rt, 'zinc_read_key'))).toBe(false); // removed
    expect(existsSync(join(r.rt, 'zinc_known_hosts'))).toBe(false);
  });
  test('when the step ends, ONLY zinc\'s chart is left of its clone, also when the render fails; other clones stay', () => {
    for (const [key, exit] of [['K', '0'], ['K', '3'], ['', '0'], ['', '3']] as const) {
      const r = runStep(key, 'echo "Hi AtomiCloud/nitrite.zinc! ok" >&2; exit 1', exit);
      expect(r.p.exitCode, `${key}/${exit}`).toBe(exit === '0' ? 0 : 3);
      const c = join(r.t, 'work/.render/.charts/g_nitrite_zinc_git@main');
      expect(readFileSync(join(c, 'infra/root_chart/Chart.yaml'), 'utf8')).toBe('y\n');
      expect(existsSync(join(c, 'App'))).toBe(false);
      expect(existsSync(join(c, '.git'))).toBe(false);
      expect(existsSync(c + '.keep')).toBe(false);
      expect(existsSync(join(r.t, 'work/.render/.charts/g_other_git@main/keep'))).toBe(true);
      expect(existsSync(join(r.rt, 'zinc_read_key'))).toBe(false);
    }
  });
  test('with a key that GitHub does not tie to nitrite.zinc (wrong repo, no access): the step fails and nothing renders', () => {
    const r = runStep('K', `echo "Hi AtomiCloud/other! You've successfully authenticated" >&2; exit 1`);
    expect(r.p.exitCode).not.toBe(0);
    expect(existsSync(join(r.t, 'bun-env'))).toBe(false);
    expect(existsSync(join(r.rt, 'zinc_read_key'))).toBe(false);
  });
  test('without the key (a fork\'s pull request): no ssh, no ssh-only, the public way, no login', () => {
    const r = runStep('', 'exit 9');
    expect(r.p.exitCode).toBe(0);
    expect(existsSync(join(r.t, 'ssh-args'))).toBe(false);
    expect(readFileSync(join(r.t, 'bun-env'), 'utf8').trim()).toBe('||');
    expect(existsSync(join(r.rt, 'zinc_read_key'))).toBe(false);
    expect(r.out).toContain('without a login');
  });
});
