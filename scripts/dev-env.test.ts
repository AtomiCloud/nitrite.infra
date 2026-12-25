import { describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { argoGetArgs, argoSyncArgs, checkArgs, DEV_APPS, kubectlArgs, main, NS, readSwitch, Refused, root, setSwitch, stateOf, wipePlan } from './dev-env.ts';

const FILES = ['switch/values.yaml', 'switch/component/kustomization.yaml', 'switch/hooks/kustomization.yaml', 'secrets/zinc/kustomization.yaml', 'secrets/zinc/dev-switch.yaml', 'secrets/argon/kustomization.yaml', 'secrets/argon/dev-switch.yaml', 'switch/hooks-silicon/kustomization.yaml', 'secrets/silicon/kustomization.yaml', 'secrets/silicon/dev-switch.yaml'];
const copy = (to?: 'on' | 'off') => {
  const d = mkdtempSync(join(tmpdir(), 'dev-env-'));
  for (const f of FILES) {
    mkdirSync(join(d, 'gitops/nitrite-dev', f.split('/').slice(0, -1).join('/')), { recursive: true });
    cpSync(join(root, 'gitops/nitrite-dev', f), join(d, 'gitops/nitrite-dev', f));
    if (to) writeFileSync(join(d, 'gitops/nitrite-dev', f), setSwitch(readFileSync(join(d, 'gitops/nitrite-dev', f), 'utf8'), to === 'on'));
  }
  return d;
};
const read = (d: string) => FILES.map((f) => readFileSync(join(d, 'gitops/nitrite-dev', f), 'utf8'));
const io = (d: string, answer = '') => {
  const calls: { args: string[]; input?: string }[] = [];
  const out: string[] = [];
  return { calls, out, io: { kubectl: (a: string[], o?: any) => (calls.push({ args: a, input: o?.input }), 'yaml-of-secret'), ask: async () => answer, out: (s: string) => out.push(s), tf: () => 'SECRET-TOKEN-VALUE', cwd: d } };
};

describe('on / off', () => {
  test('on and off flip every switch line together, and back', async () => {
    const d = copy();
    for (const to of ['off', 'on', 'off'] as const) {
      await main([to], io(d).io);
      expect(stateOf(readSwitch(read(d)))).toBe(to);
    }
    expect(readSwitch(read(d)).replicas.length).toBe(4);
    expect(readSwitch(read(d)).flags.length).toBe(8 + 2 + 2 + 3); // 4 values + 4 hooks, 2 resources, 2 state markers; + silicon: 1 hook, 1 resource, 1 state marker
    rmSync(d, { recursive: true });
  });
  test('a half-edited switch reads as MIXED', () => {
    const t = read(copy());
    const now = stateOf(readSwitch(t)) === 'on';
    expect(stateOf(readSwitch([setSwitch(t[0], !now), ...t.slice(1)]))).toBe('MIXED'); // whichever way the branch is set
  });
  test('it refuses where the branch ets is not checked out', async () => {
    const d = mkdtempSync(join(tmpdir(), 'dev-env-'));
    await expect(main(['on'], io(d).io)).rejects.toThrow(/branch ets/);
  });
});

describe('refusals', () => {
  test('any other namespace, all namespaces, a context or kubeconfig flag', () => {
    for (const bad of [['-n', 'nitrite'], ['--namespace=nitrite-staging'], ['--namespace', 'default'], ['-A'], ['--all-namespaces'], ['--context', 'x'], ['--kubeconfig=/x']])
      expect(() => checkArgs(bad)).toThrow(Refused);
    expect(checkArgs(['-n', NS, '--cluster'])).toEqual(['--cluster']);
  });
  test('reset-db with another namespace changes nothing', async () => {
    for (const ns of ['nitrite', 'nitrite-staging', 'kube-system']) {
      const t = io(copy('on'), `wipe ${NS}`);
      await expect(main(['reset-db', '-n', ns], t.io)).rejects.toThrow(/refused: namespace/);
      expect(t.calls).toEqual([]);
    }
  });
  test('reset-db needs the exact words; nothing else is accepted', async () => {
    for (const a of ['', 'y', 'yes', 'wipe nitrite', 'wipe nitrite-staging', 'WIPE nitrite-dev']) {
      const t = io(copy('on'), a);
      await expect(main(['reset-db'], t.io)).rejects.toThrow(/not confirmed/);
      expect(t.calls).toEqual([]);
    }
  });
  // a cluster that behaves like the real one: remembers calls, Argo CD apps with an operation that starts when Sync is pressed
  const cluster = (opts: { pvc?: string; pvcAfter?: string; busyFor?: number; dropPress?: boolean } = {}) => {
    const calls: string[] = [];
    const order: string[] = [];
    const started: Record<string, number> = {};
    const busy: Record<string, number> = { 'nitrite-dev-lithium': opts.busyFor ?? 0, 'nitrite-dev-zinc': 0, 'nitrite-dev-silicon': 0 };
    let pvcGone = false;
    let refresh = 0;
    const kubectl = (a: string[]) => {
      const s = a.join(' ');
      calls.push(s);
      if (s.startsWith('get pvc')) return pvcGone ? opts.pvcAfter ?? '' : opts.pvc ?? 'dev-maindb-1 uid-old\n';
      if (s.startsWith('delete cluster')) pvcGone = true;
      if (s.startsWith('get job')) return '1';
      if (s.includes('refreshTime')) return String(++refresh);
      if (s.includes('conditions[0].status')) return 'True';
      return '';
    };
    const argoGet = (app: string, jp: string) => {
      if (jp.includes('.operation}')) return busy[app]-- > 0 ? 'map[sync:map[]]' : '';
      if (jp.includes('startedAt')) return String(started[app] ?? 0);
      return started[app] ? 'Succeeded' : '';
    };
    const argo = (app: string) => { order.push(app); if (!opts.dropPress) started[app] = (started[app] ?? 0) + 1; };
    return { calls, order, kubectl, argoGet, argo };
  };
  const base = (c: ReturnType<typeof cluster>, d: string) => ({ kubectl: c.kubectl, argoGet: c.argoGet, argo: c.argo, ask: async () => `wipe ${NS}`, out: () => {}, tf: () => '', cwd: d, now: () => 'T0', sleep: async () => {} }) as any;
  test('reset-db: the new Cluster first, then the Sync (only when no operation runs, and proven taken), then the Jobs, then the restart', async () => {
    const c = cluster({ busyFor: 3 });
    await main(['reset-db'], base(c, copy('on')));
    const i = (p: string) => c.calls.findIndex((x) => x.startsWith(p));
    expect(c.calls.some((x) => x.includes('atomi.cloud/service=lithium'))).toBe(true);
    expect(c.calls.some((x) => x.includes('durian.cloud/service=lithium'))).toBe(true);
    expect(i('delete cluster')).toBeLessThan(i('wait --for=condition=Ready'));
    expect(i('wait --for=condition=Ready')).toBeLessThan(i('annotate externalsecret zinc force-sync=T0'));
    expect(i('get job lithium-provisioner')).toBeLessThan(i('rollout restart deployment/zinc-api deployment/nitrite-argon deployment/nitrite-silicon'));
    // silicon's Secret is refreshed (annotated, and its refreshTime changed) BEFORE the restart, else the pod starts with the old Logto app id
    expect(i('annotate externalsecret silicon force-sync=')).toBeGreaterThan(i('get job lithium-provisioner'));
    expect(i('annotate externalsecret silicon force-sync=')).toBeLessThan(i('rollout restart deployment/zinc-api deployment/nitrite-argon deployment/nitrite-silicon'));
    expect(c.calls.filter((x, n) => x.includes('refreshTime') && n < i('rollout restart')).length).toBeGreaterThanOrEqual(2);
    expect(c.calls.some((x) => x.includes('lithium-test-user'))).toBe(false); // the password test user is gone: the test account is the fork's fixed code
    expect(c.order).toEqual(['nitrite-dev-lithium', 'nitrite-dev-zinc', 'nitrite-dev-silicon']);
    expect(c.calls.filter((x) => x.startsWith('rollout status')).length).toBe(3);
  });
  test('reset-db deletes an old disk by name + uid, and never the new Cluster\'s disk of the same name', async () => {
    const same = cluster({ pvc: 'dev-maindb-1 uid-old\n', pvcAfter: 'dev-maindb-1 uid-old\n' });
    await main(['reset-db'], base(same, copy('on')));
    expect(same.calls.filter((x) => x.startsWith('delete pvc dev-maindb-1'))).toHaveLength(1);
    const renewed = cluster({ pvc: 'dev-maindb-1 uid-old\n', pvcAfter: 'dev-maindb-1 uid-NEW\n' });
    await main(['reset-db'], base(renewed, copy('on')));
    expect(renewed.calls.filter((x) => x.startsWith('delete pvc'))).toEqual([]);
    expect(renewed.calls.some((x) => x.includes('-l cnpg.io/cluster'))).toBe(true); // only the read by label
    expect(renewed.calls.filter((x) => x.startsWith('delete') && x.includes('-l cnpg.io'))).toEqual([]);
  });
  test('reset-db says so (and restarts nothing) when the Sync press was not taken', async () => {
    const c = cluster({ dropPress: true });
    await expect(main(['reset-db'], base(c, copy('on')))).rejects.toThrow(/to be taken/);
    expect(c.calls.some((x) => x.startsWith('rollout restart'))).toBe(false);
  });
  test('every command carries -n nitrite-dev; other namespaces and apps are refused', () => {
    expect(() => kubectlArgs(['get', 'pods', '-A'])).toThrow(Refused);
    expect(() => kubectlArgs(['-n', 'nitrite', 'get', 'pods'])).toThrow(Refused);
    expect(kubectlArgs(['get', 'pods']).slice(0, 2)).toEqual(['-n', NS]);
    expect(() => argoGetArgs('root', '{.status}')).toThrow(Refused);
    expect(argoGetArgs('nitrite-dev-zinc', '{.operation}').slice(0, 5)).toEqual(['-n', 'argocd', 'get', 'application', 'nitrite-dev-zinc']);
    expect(wipePlan().every((s) => s[0] === 'delete' && s[1] === 'job')).toBe(true);
  });
  test('reset-db is refused while dev is OFF; the sync button knows only the five dev apps', async () => {
    const t = io(copy('off'), `wipe ${NS}`);
    await expect(main(['reset-db'], t.io)).rejects.toThrow(/not switched ON/);
    expect(t.calls).toEqual([]);
    for (const bad of ['nitrite', 'nitrite-staging', 'nitrite-dev-evil', 'root', 'platform-config']) expect(() => argoSyncArgs(bad)).toThrow(Refused);
    expect(argoSyncArgs('nitrite-dev-zinc').slice(0, 5)).toEqual(['-n', 'argocd', 'patch', 'application', 'nitrite-dev-zinc']);
  });
  test('seed: finds the test user, pipes the file to psql by stdin, refuses without a file or without the user', async () => {
    const t = io(copy('on'));
    t.io.kubectl = (a: string[], o?: any) => (t.calls.push({ args: a, input: o?.input }), a.includes('-tA') ? 'abc123xyz789\n' : '');
    await main(['seed', '--file', '/x/seed.sql'], { ...t.io, readFile: () => 'select :user_id;' } as any);
    const run = t.calls.find((c) => c.args.includes('-f'))!;
    expect(run.args).toContain('user_id=abc123xyz789');
    expect(run.input).toBe('select :user_id;');
    await expect(main(['seed'], t.io)).rejects.toThrow(/usage/);
    const none = io(copy('on'));
    none.io.kubectl = () => '';
    await expect(main(['seed', '--file', '/x'], { ...none.io, readFile: () => '' } as any)).rejects.toThrow(/not signed in/);
  });
  test('off prints the step that ends a stuck sync', async () => {
    const t = io(copy('on'));
    await main(['off'], t.io);
    expect(t.out.join('\n')).toContain('"phase":"Terminating"');
    expect(t.out.join('\n')).toContain('nitrite-dev-zinc');
  });
  test('an unknown command is refused', async () => {
    await expect(main(['delete-everything'], io(copy()).io)).rejects.toThrow(/usage/);
  });
});

describe('mail-secret', () => {
  test('the key goes by stdin only (a manifest built in memory): never in an argument or the output; "n" stops it; no key = refused', async () => {
    const t = io(copy(), 'y');
    t.io.tf = ((a: string[]) => (a.includes('ses_access_key_id') ? 'AKIA-NOT-A-REAL-ID' : 'SECRET-KEY-VALUE')) as any;
    await main(['mail-secret'], t.io);
    expect(JSON.stringify(t.calls.map((c) => c.args))).not.toMatch(/SECRET-KEY-VALUE|AKIA-NOT/);
    expect(t.out.join('\n')).not.toMatch(/SECRET-KEY-VALUE|AKIA-NOT/);
    const m = JSON.parse(t.calls[0].input!);
    expect(m.metadata).toEqual({ name: 'lithium-email', namespace: NS });
    expect(Buffer.from(m.data.SES_SECRET_ACCESS_KEY, 'base64').toString()).toBe('SECRET-KEY-VALUE');
    expect(t.calls[0].args).toEqual(['apply', '-f', '-']);
    const n = io(copy(), 'n');
    await expect(main(['mail-secret'], n.io)).rejects.toThrow(/not confirmed/);
    expect(n.calls).toEqual([]);
    const none = io(copy(), 'y');
    none.io.tf = (() => '') as any;
    await expect(main(['mail-secret'], none.io)).rejects.toThrow(/no key/);
    expect(none.calls).toEqual([]);
  });
  test('the old tunnel-secret command is gone', async () => {
    await expect(main(['tunnel-secret'], io(copy(), 'y').io)).rejects.toThrow(/usage/);
  });
});

describe('the repo itself', () => {
  test('DEV_APPS are the five Applications of dev/apps.yaml (no cloudflared)', () => {
    expect(DEV_APPS.length).toBe(5);
    const t = readFileSync(join(root, 'gitops/clusters/raichu-emerald/dev/apps.yaml'), 'utf8');
    // silicon's Application is on MAIN (PR 1): until that is merged and this branch rebased on it, the older file does not list it yet
    for (const a of DEV_APPS) if (a !== 'nitrite-dev-silicon' || t.includes('nitrite-dev-silicon')) expect(t).toContain(`name: ${a}`);
  });
  test('terraform/dev: no tunnel, no Access, no DNS CNAMEs of the site; no backend file; only the five resource kinds', () => {
    const tf = ['main.tf', 'outputs.tf', 'variables.tf', 'versions.tf'].map((f) => readFileSync(join(root, 'terraform/dev', f), 'utf8')).join('\n');
    expect(tf).not.toMatch(/tunnel|zero_trust|access_application|allowed_emails|cloudflare_dev_token/i);
    expect(Bun.spawnSync(['git', 'check-ignore', '-q', 'terraform/dev/backend.hcl'], { cwd: root }).exitCode).toBe(0); // generated by scripts/tf (holds the account id): never committed
    const kinds = [...tf.matchAll(/^resource "(\w+)" "(\w+)"/gm)].map((m) => `${m[1]}.${m[2]}`).sort();
    expect(kinds).toEqual(['aws_acm_certificate.backoffice', 'aws_acm_certificate.dev', 'aws_acm_certificate_validation.backoffice', 'aws_acm_certificate_validation.dev', 'aws_iam_access_key.logto_ses', 'aws_iam_user.logto_ses', 'aws_iam_user_policy.logto_ses', 'cloudflare_dns_record.acm_validation', 'cloudflare_dns_record.acm_validation_backoffice']);
    expect(tf).toMatch(/create_before_destroy = true/);
    expect(tf).toMatch(/validation_method\s*=\s*"DNS"/);
    expect(tf).toMatch(/actions\s*=\s*\["ses:SendEmail"\]/);
    expect(tf).not.toMatch(/"ses:(?!SendEmail|FromAddress)/);
  });
  test('no e-mail address, token or account id in terraform/dev', () => {
    for (const f of ['main.tf', 'outputs.tf', 'variables.tf', 'versions.tf']) {
      const t = readFileSync(join(root, 'terraform/dev', f), 'utf8');
      expect(t).not.toMatch(/[\w.+-]+@(?!example|snatcherseal\.com)[\w-]+\.(com|org|net|my|sg)\b/i); // the public sender is allowed
      expect(t).not.toMatch(/\b[0-9a-f]{32}\b/);
    }
  });
});
