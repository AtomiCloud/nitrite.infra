// Render every SnatcherSeal app the way Argo CD does, for BOTH environments
// (D19), into one file per app. No cluster, no credentials: public charts only.
//
//   bun scripts/render-envs.ts [outDir]          # default: .render/
//
// Reads the Application manifests (prod: gitops/clusters/raichu-emerald/nitrite.yaml,
// staging: .../staging/apps.yaml) and, per source:
//   - helm chart (OCI repo + chart, or a git repo + path) with its valueFiles,
//     "$values/..." resolved to THIS checkout, release name and namespace
//   - a path in THIS repo: kustomize if it has a kustomization.yaml, else the
//     plain YAML files
// External git charts (nitrite.zinc, tin, helium) are cloned shallow (over https, with a token when the repo is private: cloneEnv) at their targetRevision
// into <outDir>/.charts. Output: <outDir>/<env>/<app>.yaml.
// gitops/environments.test.ts checks the result (RENDER_DIR=<outDir>), CI runs
// kubeconform on it.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const THIS_REPO = 'git@github.com:AtomiCloud/nitrite.infra.git';

export const ENVS = {
  prod: 'gitops/clusters/raichu-emerald/nitrite.yaml',
  staging: 'gitops/clusters/raichu-emerald/staging/apps.yaml',
  // DEV (docs/DEV.md): its Applications are on main, its files are on the branch `ets`. On main the
  // directory gitops/nitrite-dev does not exist, so dev is only rendered where it exists (see DEV_DIR).
  dev: 'gitops/clusters/raichu-emerald/dev/apps.yaml',
  // one set for both environments, in its own namespace
  monitoring: 'gitops/clusters/raichu-emerald/monitoring.yaml',
} as const;
/** The files dev's Applications read. Absent on main: dev is then not rendered (and its tests skip). */
export const DEV_DIR = 'gitops/nitrite-dev';
/** The branch of THIS repo (and of nitrite.zinc) that dev follows. Only dev's Applications may name it. */
export const DEV_BRANCH = 'ets';

export const docsOf = (text: string): any[] =>
  text
    .split(/^---\s*$/m)
    .map((d) => Bun.YAML.parse(d))
    .filter((d) => d && typeof d === 'object');

export const appsOf = (env: keyof typeof ENVS): any[] =>
  docsOf(readFileSync(join(root, ENVS[env]), 'utf8')).filter((d) => d.kind === 'Application');

function run(cmd: string[], cwd = root): string {
  const p = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed:\n${p.stderr.toString()}`);
  return p.stdout.toString();
}

const at = (o: any, dotted: string): unknown => dotted.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);

/**
 * Drop REMOTE dependencies that our values switch off (condition false in the
 * last value file that sets it). Helm renders nothing for them, so the output
 * is the same, and CI does not have to pull them (Docker Hub rate-limits and
 * then 401s GitHub runners for e.g. bitnamicharts/postgresql, which zinc has off).
 */
function pruneDisabledRemoteDeps(chart: string, valueFiles: string[]): string[] {
  const file = join(chart, 'Chart.yaml');
  const c = Bun.YAML.parse(readFileSync(file, 'utf8')) as any;
  const values = valueFiles.map((f) => Bun.YAML.parse(readFileSync(f, 'utf8')) as any);
  const off = (cond?: string) =>
    !!cond &&
    cond.split(',').every((k) => {
      const set = values.map((v) => at(v, k.trim())).filter((x) => x !== undefined);
      return set.length > 0 && set[set.length - 1] === false;
    });
  const dropped = (c.dependencies ?? []).filter((d: any) => !String(d.repository).startsWith('file://') && off(d.condition));
  if (dropped.length === 0) return [];
  c.dependencies = c.dependencies.filter((d: any) => !dropped.includes(d));
  writeFileSync(file, JSON.stringify(c)); // JSON is YAML
  rmSync(join(chart, 'Chart.lock'), { force: true });
  return dropped.map((d: any) => d.alias ?? d.name);
}

/**
 * Environment for `git clone` of the one chart repo still cloned (zinc). Argo CD reads it with an ssh address and a deploy key. A render with
 * an ssh identity (CI with the zinc read key loaded into an ssh agent: SSH_AUTH_SOCK or GIT_SSH_COMMAND) clones by that ssh address as it is.
 * Without one (this laptop) the address is rewritten to https, and a token (RENDER_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN) is sent as a
 * header (never on the command line) when one is set. A public repo needs no token; a private repo needs a key or a token that can read it.
 */
export function cloneEnv(env: Record<string, string | undefined> = process.env, forceHttps = false): Record<string, string> {
  const token = env.RENDER_GITHUB_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN;
  const ssh = !forceHttps && !token && !!(env.SSH_AUTH_SOCK || env.GIT_SSH_COMMAND);
  const cfg: [string, string][] = ssh ? [] : [['url.https://github.com/.insteadOf', 'git@github.com:']];
  if (token) cfg.push(['http.https://github.com/.extraheader', `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  const out: Record<string, string> = { ...(env as Record<string, string>), GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: String(cfg.length) };
  cfg.forEach(([k, v], i) => ((out[`GIT_CONFIG_KEY_${i}`] = k), (out[`GIT_CONFIG_VALUE_${i}`] = v)));
  return out;
}

/**
 * One revision of a git repo in `dir`: a branch or a tag, or a commit by its full sha (`git clone --branch` refuses a sha, so that one is
 * fetched by itself). Never another revision instead: what cannot be fetched is an error, and nothing is left behind.
 */
export function cloneAt(repoURL: string, rev: string, dir: string): void {
  const sha = /^[0-9a-f]{40}$/.test(rev);
  const clone = (forceHttps: boolean) => {
    const env = cloneEnv(process.env, forceHttps);
    for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k]; // inside a git hook they point at THIS repo
    const steps = sha
      ? [['init', '-q', dir], ['-C', dir, 'fetch', '-q', '--depth', '1', repoURL, rev], ['-C', dir, 'checkout', '-q', '--detach', rev]]
      : [['clone', '-q', '--depth', '1', '--branch', rev, repoURL, dir]];
    let p!: { exitCode: number; stderr: Buffer };
    for (const s of steps) if ((p = Bun.spawnSync(['git', ...s], { env, stdout: 'pipe', stderr: 'pipe' })).exitCode !== 0) break;
    return p;
  };
  let p = clone(false);
  if (p.exitCode !== 0 && !process.env.RENDER_SSH_ONLY) {
    rmSync(dir, { recursive: true, force: true });
    p = clone(true); // an ssh agent without a key for this repo: try https (public repos, or with a token). RENDER_SSH_ONLY=1 (CI with the zinc read key) turns this off
  }
  if (p.exitCode === 0) return;
  rmSync(dir, { recursive: true, force: true }); // else the next run would take the half for the whole
  throw new Error(`git clone ${repoURL} @ ${rev} failed (a private repo needs an ssh key in an agent, or RENDER_GITHUB_TOKEN / GH_TOKEN that can read it):\n${p.stderr.toString().replace(/AUTHORIZATION: basic \S+/g, 'AUTHORIZATION: basic ***')}`);
}

export function gitChart(cache: string, repoURL: string, rev: string, path: string, valueFiles: string[]): string {
  // Canonical clone, never modified. Each set of value files gets its OWN working
  // copy (keyed by their contents), because pruning edits Chart.yaml: one env's
  // pruning must never hide a dependency another env (or a later edit) enables.
  const canon = join(cache, `${repoURL.replace(/[^A-Za-z0-9]+/g, '_')}@${rev}`);
  if (!existsSync(canon)) cloneAt(repoURL, rev, canon);
  const key = createHash('sha256').update(valueFiles.map((f) => `${f}\0${readFileSync(f, 'utf8')}`).join('\0')).digest('hex').slice(0, 12);
  const dir = `${canon}__${key}`;
  if (!existsSync(dir)) cpSync(canon, dir, { recursive: true });
  // Like Argo CD (reposerver, helm template first, `helm dependency build` ONLY for a MISSING dependency): whatever `charts/` the repo committed is used as it
  // is, and the dependencies are pulled only when charts/ is empty. So a stale committed archive shows up in the render, as it would in the cluster
  // (gitops/git-chart-deps.test.ts refuses such a chart).
  const chart = join(dir, path);
  if (!existsSync(join(chart, 'charts')) || readdirSync(join(chart, 'charts')).length === 0) {
    const dropped = pruneDisabledRemoteDeps(chart, valueFiles);
    if (dropped.length) console.error(`${repoURL}/${path}: not pulling disabled dependencies ${dropped.join(', ')}`);
    // Registries (Docker Hub) rate-limit CI runners (429): retry with backoff.
    for (let i = 1; ; i++) {
      try {
        run(['helm', 'dependency', 'update', '--skip-refresh', chart]);
        break;
      } catch (e) {
        // Never leave a partial dependency set behind: a later run would see a
        // non-empty charts/ and render with missing dependencies.
        rmSync(join(chart, 'charts'), { recursive: true, force: true });
        if (i >= 4 || !/429|Too Many Requests|401|Unauthorized|timeout|EOF/i.test(String(e))) {
          rmSync(dir, { recursive: true, force: true }); // next run starts from a fresh copy
          throw e;
        }
        console.error(`helm dependency build: attempt ${i} failed (rate limit?), retrying in ${15 * i}s`);
        Bun.sleepSync(15_000 * i);
      }
    }
  }
  return chart;
}

// The fields this renderer reproduces. Anything else Argo CD would apply (inline helm values/valuesObject/parameters,
// kustomize or directory options...) would make the render differ from the cluster, so it fails loudly instead.
export const SUPPORTED_SOURCE_FIELDS = ['repoURL', 'targetRevision', 'path', 'chart', 'ref', 'helm'];
export const SUPPORTED_HELM_FIELDS = ['releaseName', 'valueFiles'];
// This repo's files (paths and the $values ref) are read from THIS checkout, so they must track main: a pin or
// rollback to another revision, or a $values ref to another repo, is not what the checkout shows.
export const unsupportedSourceFields = (src: any, thisRepoRev = 'main'): string[] => [
  ...Object.keys(src ?? {}).filter((k) => !SUPPORTED_SOURCE_FIELDS.includes(k)),
  ...Object.keys(src?.helm ?? {}).filter((k) => !SUPPORTED_HELM_FIELDS.includes(k)).map((k) => `helm.${k}`),
  ...(src?.ref && src.repoURL !== THIS_REPO ? [`ref ${src.ref} from another repo`] : []),
  ...(src?.repoURL === THIS_REPO && src.targetRevision !== thisRepoRev ? [`targetRevision ${src.targetRevision} (this repo must be ${thisRepoRev})`] : []),
];

// Argo CD also merges .argocd-source.yaml / .argocd-source-<app>.yaml from a git source's directory (parameter
// overrides). The renderer does not, so such a file would make the render differ from the cluster: refuse it.
export const argocdSourceOverrides = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => /^\.argocd-source(-.+)?\.ya?ml$/.test(f)) : [];
const refuseOverrides = (dir: string, what: string) => {
  const found = argocdSourceOverrides(dir);
  if (found.length) throw new Error(`render-envs cannot reproduce Argo CD override files ${found.join(', ')} in ${what}`);
  return dir;
};

function renderSource(src: any, ns: string, cache: string, dev = false): string {
  const unsupported = unsupportedSourceFields(src, dev ? DEV_BRANCH : 'main');
  if (unsupported.length) throw new Error(`render-envs cannot reproduce source fields ${unsupported.join(', ')} of ${src.repoURL}`);
  if (src.ref && !src.path && !src.chart) return ''; // the $values ref
  const valuePaths: string[] = (src.helm?.valueFiles ?? []).map((f: string) => join(root, f.replace(/^\$values\//, '')));
  const valueArgs = valuePaths.flatMap((f) => ['-f', f]);
  const helm = (chart: string, extra: string[] = []) =>
    run(['helm', 'template', src.helm?.releaseName ?? 'release', chart, '--namespace', ns, ...extra, ...valueArgs]);
  if (src.chart) {
    // OCI: repoURL ghcr.io/<org>/<repo>, chart <name>
    return helm(`oci://${src.repoURL}/${src.chart}`, ['--version', String(src.targetRevision)]);
  }
  if (src.repoURL === THIS_REPO) {
    const dir = refuseOverrides(join(root, src.path), src.path);
    if (src.helm || existsSync(join(dir, 'Chart.yaml'))) return helm(dir);
    if (existsSync(join(dir, 'kustomization.yaml'))) return run(['kubectl', 'kustomize', dir]);
    return readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .sort()
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n---\n');
  }
  return helm(refuseOverrides(gitChart(cache, src.repoURL, src.targetRevision, src.path, valuePaths), `${src.repoURL} ${src.path}`));
}

export function renderAll(out: string): Record<string, string[]> {
  const cache = join(out, '.charts');
  mkdirSync(cache, { recursive: true });
  const done: Record<string, string[]> = {};
  for (const env of Object.keys(ENVS) as (keyof typeof ENVS)[]) {
    const dir = join(out, env);
    if (env === 'dev' && !existsSync(join(root, DEV_DIR))) {
      rmSync(dir, { recursive: true, force: true }); // main: dev's files live on the branch ets
      continue;
    }
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    done[env] = [];
    for (const app of appsOf(env)) {
      const ns = app.spec.destination.namespace;
      const sources = app.spec.sources ?? [app.spec.source];
      const text = sources.map((s: any) => renderSource(s, ns, cache, env === 'dev')).filter(Boolean).join('\n---\n');
      writeFileSync(join(dir, `${app.metadata.name}.yaml`), text);
      done[env].push(app.metadata.name);
    }
  }
  return done;
}

if (import.meta.main) {
  const out = resolve(process.argv[2] ?? join(root, '.render'));
  const done = renderAll(out);
  for (const [env, apps] of Object.entries(done)) console.log(`${env}: ${apps.join(', ')} -> ${join(out, env)}`);
}
