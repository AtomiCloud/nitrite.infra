#!/usr/bin/env bun
// The one tool for the DEV environment (docs/DEV.md). Everything it can touch is namespace nitrite-dev
// (and, for the sync buttons only, the five Applications nitrite-dev-* in argocd).
//
//   scripts/dev-env on | off        edit the switch (gitops/nitrite-dev/switch/ and the secrets dirs): replicas 1/0, Postgres
//                                   hibernation, database hooks, env Secrets. Edits FILES only; you commit and push to branch ets.
//   scripts/dev-env status          the switch as written, and (with --cluster) the pods, read-only
//   scripts/dev-env reset-db        wipe dev's Postgres (both databases) and bring dev back working. Asks first.
//   scripts/dev-env seed [--file F] test passengers for the test user (zinc's scripts/dev/seed-passengers.sql, run twice = fine)
//   scripts/dev-env mail-secret     put terraform/dev's SES key into Secret `lithium-email` (Logto's sign-in codes) without showing it
//
// It refuses any other namespace, and any wipe or write it cannot prove is for nitrite-dev. It never pushes,
// never prints a secret, and never touches staging or prod. Tests: scripts/dev-env.test.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const NS = 'nitrite-dev';
export const root = resolve(import.meta.dir, '..');
const SWITCH_FILES = [
  'gitops/nitrite-dev/switch/values.yaml',
  'gitops/nitrite-dev/switch/component/kustomization.yaml',
  'gitops/nitrite-dev/switch/hooks/kustomization.yaml',
  'gitops/nitrite-dev/switch/hooks-silicon/kustomization.yaml',
  'gitops/nitrite-dev/secrets/zinc/kustomization.yaml',
  'gitops/nitrite-dev/secrets/zinc/dev-switch.yaml',
  'gitops/nitrite-dev/secrets/argon/kustomization.yaml',
  'gitops/nitrite-dev/secrets/argon/dev-switch.yaml',
  'gitops/nitrite-dev/secrets/silicon/kustomization.yaml',
  'gitops/nitrite-dev/secrets/silicon/dev-switch.yaml',
];
export const DEV_APPS = ['nitrite-dev-data', 'nitrite-dev-lithium', 'nitrite-dev-zinc', 'nitrite-dev-argon', 'nitrite-dev-silicon'];

export class Refused extends Error {}

/** Every marked line: `# switch` (replicas 0/1, hibernation opposite), `# switch-v on=A off=B` (a value), `# switch-r` (a resource listed or commented out). */
export function setSwitch(text: string, on: boolean): string {
  const n = on ? '1' : '0';
  return text
    .replace(/^(\s*(?:\w+: |value: ))\d( # switch.*)$/gm, `$1${n}$2`)
    .replace(/^(\s*(?:- )?[\w.~\/-]+: )("?)(\w+)("?)( # switch-v on=(\S+) off=(\S+))$/gm, (_m, a, q1, _v, q2, c, onv, offv) => `${a}${q1}${on ? onv : offv}${q2}${c}`)
    .replace(/^(\s*)(?:# )?(- \S+ # switch-r)$/gm, (_m, ind, rest) => `${ind}${on ? '' : '# '}${rest}`)
    .replace(/(cnpg\.io\/hibernation: ")(on|off)(" \} # switch)/g, `$1${on ? 'off' : 'on'}$3`);
}
export function readSwitch(texts: string[]): { replicas: string[]; hibernation: string[]; flags: string[] } {
  const all = texts.join('\n');
  return {
    replicas: [...all.matchAll(/^\s*(?:\w+: |value: )(\d) # switch/gm)].map((m) => m[1]),
    flags: [
      ...[...all.matchAll(/^\s*(?:- )?[\w.~\/-]+: "?(\w+)"? # switch-v on=(\S+) off=(\S+)$/gm)].map((m) => (m[1] === m[2] ? 'on' : m[1] === m[3] ? 'off' : '?')),
      ...[...all.matchAll(/^\s*(# )?- \S+ # switch-r$/gm)].map((m) => (m[1] ? 'off' : 'on')),
    ],
    hibernation: [...all.matchAll(/cnpg\.io\/hibernation: "(on|off)" \} # switch/g)].map((m) => m[1]),
  };
}
export function stateOf(s: { replicas: string[]; hibernation: string[]; flags: string[] }): 'on' | 'off' | 'MIXED' {
  const r = new Set(s.replicas);
  const f = new Set(s.flags);
  if (r.size === 1 && s.hibernation.length === 1 && f.size === 1) {
    if (r.has('1') && s.hibernation[0] === 'off' && f.has('on')) return 'on';
    if (r.has('0') && s.hibernation[0] === 'on' && f.has('off')) return 'off';
  }
  return 'MIXED';
}

/** The namespace flags a person may pass: only nitrite-dev. Anything that widens the reach is refused. */
export function checkArgs(args: string[]): string[] {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-A' || a === '--all-namespaces') throw new Refused('refused: all namespaces');
    if (a === '-n' || a === '--namespace' || a.startsWith('--namespace=') || a.startsWith('-n=')) {
      const v = a.includes('=') ? a.split('=')[1] : args[++i];
      if (v !== NS) throw new Refused(`refused: namespace "${v}" (this tool only touches ${NS})`);
      continue;
    }
    if (a === '--context' || a.startsWith('--context=') || a === '--kubeconfig' || a.startsWith('--kubeconfig=')) throw new Refused('refused: choose the cluster with the scripts/ss kubeconfig, not a flag');
    rest.push(a);
  }
  return rest;
}

/** Every kubectl call this tool makes goes through here: it ALWAYS carries `-n nitrite-dev`. */
export type Kubectl = (args: string[], opts?: { input?: string; quiet?: boolean }) => string;
export const kubectlArgs = (args: string[]) => {
  if (args.some((a) => a === '-n' || a === '--namespace' || a === '-A' || a === '--all-namespaces' || a.startsWith('--namespace='))) throw new Refused('internal: a namespace was given twice');
  return ['-n', NS, ...args];
};
/** The only thing this tool does in argocd: press Sync on one of the five dev apps. Any other name is refused. */
export const argoSyncArgs = (app: string) => {
  if (!DEV_APPS.includes(app)) throw new Refused(`refused: "${app}" is not a dev app`);
  return ['-n', 'argocd', 'patch', 'application', app, '--type', 'merge', '-p', JSON.stringify({ operation: { sync: { prune: true }, initiatedBy: { username: 'dev-env' } } })];
};
/** What ends a sync that is stuck waiting on a hook: terminate its operation. Printed, never run from here. */
export const terminateSteps = () => DEV_APPS.map((a) => `scripts/ss kubectl -n argocd patch application ${a} --type merge -p '{"status":{"operationState":{"phase":"Terminating"}}}'`);

/** Read-only: one field of one of the five dev Applications. */
export const argoGetArgs = (app: string, jsonpath: string) => {
  if (!DEV_APPS.includes(app)) throw new Refused(`refused: "${app}" is not a dev app`);
  return ['-n', 'argocd', 'get', 'application', app, '-o', `jsonpath=${jsonpath}`];
};
/** The Jobs go with the database. The Cluster and its disks are handled in reset-db (by name + uid). */
export function wipePlan(): string[][] {
  // The chart's own Jobs carry atomi.cloud/service=lithium (the ones we write: durian.cloud/service=lithium): both go, so that
  // the next sync runs setup / migrate / bootstrap again on the new, empty Logto database.
  return [
    ['delete', 'job', '-l', 'durian.cloud/service=lithium', '--ignore-not-found'],
    ['delete', 'job', '-l', 'atomi.cloud/service=lithium', '--ignore-not-found'],
    ['delete', 'job', 'zinc-migration', '--ignore-not-found'],
  ];
}

type IO = {
  kubectl: Kubectl;
  argo?: (app: string) => void;
  ask: (q: string) => Promise<string>;
  out: (s: string) => void;
  tf: (args: string[]) => string;
  cwd?: string;
  now?: () => string;
  argoGet?: (app: string, jsonpath: string) => string;
  sleep?: (ms: number) => Promise<void>;
  readFile?: (p: string) => string;
};

export async function main(argv: string[], io: IO) {
  const [cmd, ...rest0] = argv;
  const rest = checkArgs(rest0);
  const base = io.cwd ?? root;
  const files = SWITCH_FILES.map((f) => join(base, f));
  const need = () => {
    if (!files.every(existsSync)) throw new Refused('gitops/nitrite-dev/switch/ is not here: dev lives on the branch ets (git switch ets)');
  };
  const argo = io.argo ?? (() => {});
  switch (cmd) {
    case 'on':
    case 'off': {
      need();
      for (const f of files) writeFileSync(f, setSwitch(readFileSync(f, 'utf8'), cmd === 'on'));
      io.out(`dev switch written: ${cmd}. Nothing is pushed.\nNext: git diff, commit, push the branch ets; Argo CD does the rest.`);
      if (cmd === 'on') io.out('First time? Run scripts/dev-env mail-secret BEFORE the push (Logto\'s sign-in mail needs the key; without it the provisioner fails clearly).');
      else io.out(`OFF must win. If a sync is still waiting on a hook of the old ON commit (a migration that keeps failing), end it:\n  ${terminateSteps().join('\n  ')}\n(Each Job has a deadline of ~15 min, so it ends by itself in the end.)`);
      return;
    }
    case 'status': {
      need();
      const s = readSwitch(files.map((f) => readFileSync(f, 'utf8')));
      io.out(`switch (as written on this branch): ${stateOf(s)}  [replica lines ${s.replicas.join(',')}; hibernation ${s.hibernation.join(',')}; flags ${s.flags.length}]`);
      if (rest.includes('--cluster')) io.out(io.kubectl(['get', 'pods,cluster.postgresql.cnpg.io,dragonfly', '-o', 'wide']));
      return;
    }
    case 'reset-db': {
      need();
      if (stateOf(readSwitch(files.map((f) => readFileSync(f, 'utf8')))) !== 'on') throw new Refused('refused: dev is not switched ON on this branch (nothing to wipe; use `on` first)');
      io.out(`This WIPES dev's Postgres (zinc's and Logto's databases, namespace ${NS}) and makes it again empty, then brings zinc and Logto back.\nTest users and made-up data come back by themselves; nothing else is touched.`);
      const a = await io.ask(`type "wipe ${NS}" to go on: `);
      if (a.trim() !== `wipe ${NS}`) throw new Refused('not confirmed: nothing was changed');
      const sleep = io.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
      const get = io.argoGet ?? (() => '');
      const poll = async (what: string, ok: () => boolean, tries: number) => {
        for (let i = 0; i < tries; i++) { if (ok()) return; await sleep(5000); }
        throw new Refused(`gave up waiting: ${what}. Nothing else was changed; look at the app in Argo CD.`);
      };
      const kube = (args: string[]) => { try { return io.kubectl(args, { quiet: true }); } catch { return ''; } };
      // 1. the old disks, remembered by NAME + UID: Argo CD may make the new Cluster (and a disk of the same name) before we get there
      const pvcs = () => kube(['get', 'pvc', '-l', 'cnpg.io/cluster=dev-maindb', '-o', 'jsonpath={range .items[*]}{.metadata.name} {.metadata.uid}{"\\n"}{end}']).split('\n').map((l) => l.trim().split(' ')).filter((x) => x.length === 2 && x[0] && x[1]);
      const oldPvcs = pvcs();
      io.kubectl(['delete', 'cluster.postgresql.cnpg.io', 'dev-maindb', '--wait=true', '--timeout=300s']);
      for (const [name, uid] of oldPvcs) {
        const cur = pvcs().find((x) => x[0] === name);
        if (cur && cur[1] === uid) io.kubectl(['delete', 'pvc', name, '--ignore-not-found', '--wait=true', '--timeout=120s']); // the same disk still: delete it. A new uid = the new Cluster's: leave it.
      }
      for (const step of wipePlan()) io.kubectl(step);
      // 2. the new Cluster (Argo CD selfHeal makes it) must be ready; then zinc gets the new password
      const now = (io.now ?? (() => new Date().toISOString()))();
      await poll('the new Postgres cluster to be ready', () => { try { io.kubectl(['wait', '--for=condition=Ready', 'cluster.postgresql.cnpg.io/dev-maindb', '--timeout=10s'], { quiet: true }); return true; } catch { return false; } }, 180);
      io.kubectl(['annotate', 'externalsecret', 'zinc', `force-sync=${now}`, '--overwrite']);
      // 3. press Sync only when no operation runs (a press while Argo CD heals the deleted Jobs is dropped), PROVE it was taken
      //    (the operation's start time changed), and wait until it is over: the hooks (connect-grant, provisioner, test user) are part of it.
      for (const app of ['nitrite-dev-lithium', 'nitrite-dev-zinc', 'nitrite-dev-silicon']) { // silicon last: its sign-in step makes its Logto app in the NEW Logto
        await poll(`no running operation on ${app}`, () => get(app, '{.operation}').trim() === '' && get(app, '{.status.operationState.phase}').trim() !== 'Running', 180);
        const before = get(app, '{.status.operationState.startedAt}').trim();
        argo(app);
        await poll(`the Sync pressed on ${app} to be taken`, () => get(app, '{.status.operationState.startedAt}').trim() !== before, 24);
        await poll(`the Sync of ${app} to finish`, () => ['Succeeded', 'Failed', 'Error'].includes(get(app, '{.status.operationState.phase}').trim()), 360);
        const phase = get(app, '{.status.operationState.phase}').trim();
        if (phase !== 'Succeeded') throw new Refused(`the Sync of ${app} ended ${phase}: dev is NOT back; look at it in Argo CD`);
      }
      // 4. the NEW Jobs ran on the new database (the old ones were deleted above): then argon and zinc start again with the new ids
      for (const job of ['lithium-provisioner']) await poll(`Job ${job} to succeed`, () => kube(['get', 'job', job, '-o', 'jsonpath={.status.succeeded}']).trim() === '1', 120);
      // silicon's Logto app has a NEW id after the wipe: refresh its ExternalSecret now (it would only do so every 5 minutes) and wait until it has, THEN restart
      const refreshed = () => kube(['get', 'externalsecret', 'silicon', '-o', 'jsonpath={.status.refreshTime}']).trim();
      const refreshedBefore = refreshed(); // the cluster's own clock: wait until it CHANGES (no clock of this computer involved)
      io.kubectl(['annotate', 'externalsecret', 'silicon', `force-sync=${(io.now ?? (() => new Date().toISOString()))()}`, '--overwrite']);
      await poll('the ExternalSecret silicon to be refreshed', () => refreshed() !== refreshedBefore && kube(['get', 'externalsecret', 'silicon', '-o', 'jsonpath={.status.conditions[0].status}']).trim() === 'True', 60);
      io.kubectl(['rollout', 'restart', 'deployment/zinc-api', 'deployment/nitrite-argon', 'deployment/nitrite-silicon']); // Reloader does not watch nitrite-dev
      for (const d of ['zinc-api', 'nitrite-argon', 'nitrite-silicon']) io.kubectl(['rollout', 'status', `deployment/${d}`, '--timeout=300s']);
      io.out('Wiped and back: new Postgres, Sync of nitrite-dev-lithium, nitrite-dev-zinc and nitrite-dev-silicon taken and finished, provisioner Job done, zinc, argon and silicon restarted. Check: scripts/dev-env status --cluster');
      return;
    }
    case 'seed': {
      // test passengers for the test account (zinc repo: scripts/dev/seed-passengers.sql, run as psql <db> -v user_id=<Logto user id> -f <file>; safe twice)
      const i = rest.indexOf('--file');
      const file = i >= 0 ? rest[i + 1] : process.env.ZINC_SEED_PASSENGERS;
      if (!file) throw new Refused('usage: scripts/dev-env seed --file <path to zinc scripts/dev/seed-passengers.sql> (the test account audit@snatcherseal.com must have signed in once, code 123456)');
      const sql = (io.readFile ?? ((p) => readFileSync(p, 'utf8')))(file);
      const id = io.kubectl(['exec', 'dev-maindb-1', '-c', 'postgres', '--', 'psql', '-d', 'logto', '-tA', '-c', "select id from users where primary_email = 'audit@snatcherseal.com'"], { quiet: true }).trim();
      if (!/^[A-Za-z0-9_-]{6,40}$/.test(id)) throw new Refused('the test account audit@snatcherseal.com has not signed in to dev\'s Logto yet: sign in once (code 123456), then run seed again');
      io.kubectl(['exec', '-i', 'dev-maindb-1', '-c', 'postgres', '--', 'psql', '-d', 'nitrite-zinc', '-v', `user_id=${id}`, '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: sql, quiet: true });
      io.out('Test passengers written for the test account (running it again is fine).');
      return;
    }
    case 'mail-secret': {
      const a = await io.ask(`Put terraform/dev's SES key into Secret lithium-email in ${NS}? (y/N) `);
      if (a.trim().toLowerCase() !== 'y') throw new Refused('not confirmed: nothing was changed');
      const id = io.tf(['dev', 'output', '-raw', 'ses_access_key_id']).trim();
      const secret = io.tf(['dev', 'output', '-raw', 'ses_secret_access_key']).trim();
      if (!id || !secret) throw new Refused('terraform gave no key (apply terraform/dev first)');
      // the key goes by stdin into kubectl (a manifest built in memory); it is never put in an argument, a file or the output
      const manifest = JSON.stringify({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'lithium-email', namespace: NS }, type: 'Opaque', data: { SES_ACCESS_KEY_ID: Buffer.from(id).toString('base64'), SES_SECRET_ACCESS_KEY: Buffer.from(secret).toString('base64') } });
      io.kubectl(['apply', '-f', '-'], { input: manifest, quiet: true });
      io.out('Secret lithium-email written (the key was not shown). The provisioner reads it at the next sync.');
      return;
    }
    default:
      throw new Refused('usage: scripts/dev-env on | off | status [--cluster] | reset-db | seed --file F | mail-secret');
  }
}

if (import.meta.main || process.argv[1]?.endsWith('/dev-env')) {
  const run = (cmd: string[], input?: string, quiet = false) => {
    const p = Bun.spawnSync(cmd, { cwd: root, stdin: input === undefined ? 'inherit' : new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe' });
    if (p.exitCode !== 0) throw new Error(`${cmd.slice(0, 4).join(' ')} failed${quiet ? '' : `:\n${p.stderr.toString().slice(0, 500)}`}`);
    return p.stdout.toString();
  };
  const kube = process.env.DEV_ENV_KUBECTL ? process.env.DEV_ENV_KUBECTL.split(' ') : [join(root, 'scripts/ss'), 'kubectl'];
  main(process.argv.slice(2), {
    kubectl: (args, o) => run([...kube, ...kubectlArgs(args)], o?.input, o?.quiet),
    argoGet: (app, jp) => run([...kube, ...argoGetArgs(app, jp)], undefined, true),
    argo: (app) => void run([...kube, ...argoSyncArgs(app)], undefined, true),
    ask: async (q) => {
      process.stdout.write(q);
      for await (const line of console) return line;
      return '';
    },
    out: (s) => console.log(s),
    tf: (args) => run([join(root, 'scripts/tf'), ...args], undefined, true),
  }).catch((e) => {
    console.error(e instanceof Refused ? e.message : `dev-env: ${(e as Error).message}`);
    process.exit(e instanceof Refused ? 2 : 1);
  });
}
