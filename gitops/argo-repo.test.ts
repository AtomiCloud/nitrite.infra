// Argo CD reads this repo (nitrite.infra) with a read-only SSH key, not anonymously (the repo becomes private).
// One address everywhere: an Application, the root Application, its `$values` partner and terraform/platform's Secret must agree.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cloneEnv, docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const walk = (d: string): string[] => readdirSync(join(root, d)).flatMap((f) => (statSync(join(root, d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));

/** Repos that are (or become) private: Argo CD may only read them with a key (ssh address). Add a repo here when it goes private. */
const PRIVATE_REPOS = ['nitrite.infra', 'nitrite.zinc', 'nitrite.tin', 'nitrite.helium'];
const SSH = 'git@github.com:AtomiCloud/nitrite.infra.git';
const sourcesOf = (app: any): any[] => app.spec?.sources ?? (app.spec?.source ? [app.spec.source] : []);
const apps = () =>
  walk('gitops/clusters')
    .filter((f) => f.endsWith('.yaml'))
    .flatMap((f) => docsOf(read(f)).map((d) => ({ f, d })))
    .filter(({ d }) => d?.kind === 'Application');
const rootApp = () => docsOf(read('gitops/bootstrap/root.yaml'))[0];

describe('Argo CD reads the private repos with a key', () => {
  test('no https address of a private repo is left in any Argo source, project, repository list or the root Application', () => {
    const files = [...walk('gitops/clusters'), 'gitops/bootstrap/root.yaml', 'gitops/bootstrap/argocd-values.yaml'].filter((f) => f.endsWith('.yaml'));
    for (const f of files) for (const r of PRIVATE_REPOS) expect({ f, https: new RegExp(`https://github\\.com/AtomiCloud/${r.replace('.', '\\.')}`).test(read(f)) }).toEqual({ f, https: false });
    for (const { d } of apps()) for (const s of sourcesOf(d)) for (const r of PRIVATE_REPOS) expect(String(s.repoURL)).not.toContain(`https://github.com/AtomiCloud/${r}`);
  });

  test('every git source of a private repo is an ssh address with its own Secret (key) in terraform/platform', () => {
    const tf = read('terraform/platform/main.tf');
    const seen = new Set<string>();
    for (const { d } of apps()) for (const s of sourcesOf(d)) for (const r of PRIVATE_REPOS) if (String(s.repoURL).includes(r)) seen.add(String(s.repoURL));
    expect([...seen].sort()).toEqual(PRIVATE_REPOS.map((r) => `git@github.com:AtomiCloud/${r}.git`).sort());
    for (const url of seen) expect(tf).toContain(`"${url}"`.replace('git@github.com:AtomiCloud/nitrite.infra.git', 'git@github.com:AtomiCloud/nitrite.infra.git'));
  });

  test('no Application reads one of our own charts from a published package on ghcr (the packages can go): only third parties and the lithium chart are packages', () => {
    for (const { d } of apps()) for (const s of sourcesOf(d)) expect({ app: d.metadata.name, repo: String(s.repoURL) }).not.toEqual({ app: d.metadata.name, repo: expect.stringMatching(/^ghcr\.io\/atomicloud\/nitrite\./) });
    // tin and helium: a git path at a release tag "v<image tag>" (the marker set-image-tags moves)
    for (const f of ['gitops/clusters/raichu-emerald/nitrite.yaml', 'gitops/clusters/raichu-emerald/staging/apps.yaml'])
      for (const svc of ['tin', 'helium']) expect(read(f)).toMatch(new RegExp(`repoURL: git@github\\.com:AtomiCloud/nitrite\\.${svc}\\.git\\n\\s+targetRevision: v\\d+\\.\\d+\\.\\d+ # chart-ref:${svc}\\b[^\\n]*\\n\\s+path: infra/root_chart`));
  });

  test('every source of this repo, the root Application and terraform/platform use the very same ssh address', () => {
    const own = apps().flatMap(({ f, d }) => sourcesOf(d).filter((s) => /nitrite\.infra/.test(String(s.repoURL))).map((s) => ({ f, app: d.metadata.name, url: s.repoURL })));
    expect(own.length).toBeGreaterThan(30);
    for (const o of own) expect(o.url).toBe(SSH);
    expect(rootApp().spec.source.repoURL).toBe(SSH);
    expect(read('terraform/platform/main.tf')).toContain(`infra_repo = "${SSH}"`);
  });

  test('every app that reads values through $values has exactly one ref source, and it is this repo with the ssh address', () => {
    for (const { d } of apps()) {
      const src = sourcesOf(d);
      if (!src.some((s) => (s.helm?.valueFiles ?? []).some((v: string) => v.startsWith('$values/')))) continue;
      const refs = src.filter((s) => s.ref === 'values');
      expect({ app: d.metadata.name, refs: refs.map((r) => r.repoURL) }).toEqual({ app: d.metadata.name, refs: [SSH] });
      // a path source of this repo (chart or kustomize dir) uses the same address as that ref
      for (const s of src.filter((s) => s.path && /nitrite\.infra/.test(String(s.repoURL)))) expect(s.repoURL).toBe(refs[0].repoURL);
    }
  });

  test('the key: Argo CD keeps its own GitHub host keys, and the Secret has the repository label', () => {
    expect(read('gitops/bootstrap/argocd-values.yaml')).not.toMatch(/knownHosts|ssh:\s*\n\s*knownHosts/);
    const tf = read('terraform/platform/main.tf');
    expect(tf).toContain('"argocd.argoproj.io/secret-type" = "repository"');
    expect(tf).toContain('sshPrivateKey = data.aws_ssm_parameter.argocd_repo_key[each.key].value');
    // the Secrets exist before Argo CD is asked to read anything, and the root Application waits for them
    expect(tf).toMatch(/resource "kubernetes_secret_v1" "argocd_repo"[\s\S]*?depends_on = \[helm_release\.argocd\]\n\}/);
    expect(tf).toMatch(/resource "helm_release" "root"[\s\S]*?depends_on = \[helm_release\.argocd, kubernetes_secret_v1\.argocd_repo\]/);
  });

  test('terraform/platform makes one Secret per repo Argo reads (infra, zinc, tin, helium; not argon), each with its own key from SSM', () => {
    const tf = read('terraform/platform/main.tf');
    const repos = [...tf.matchAll(/^\s+(\w+)\s+= \{ url = ([^,]+), ssm = "([A-Z_]+)" \}/gm)].map((m) => ({ k: m[1], url: m[2], ssm: m[3] }));
    expect(repos.map((r) => r.k)).toEqual(['infra', 'zinc', 'tin', 'helium']);
    expect(repos.map((r) => r.ssm)).toEqual(['REPO_KEY', 'REPO_KEY_ZINC', 'REPO_KEY_TIN', 'REPO_KEY_HELIUM']);
    expect(tf).not.toMatch(/nitrite\.argon/);
    // each key is made by the cluster stack, in the prod tree
    const ssm = read('terraform/cluster/ssm.tf');
    for (const r of repos) expect(ssm).toContain(`"argocd/${r.ssm}"`);
    // and Argo CD's own repository list names none of them (the Secrets are the only way in)
    expect(read('gitops/bootstrap/argocd-values.yaml')).not.toMatch(/github\.com\/AtomiCloud\/nitrite\.(zinc|tin|helium|argon)/);
  });

  test('a render reads the ssh addresses over https, with the token in the git config (never on the command line)', () => {
    const anon = cloneEnv({ PATH: 'p' });
    expect(anon.GIT_CONFIG_COUNT).toBe('1');
    expect([anon.GIT_CONFIG_KEY_0, anon.GIT_CONFIG_VALUE_0]).toEqual(['url.https://github.com/.insteadOf', 'git@github.com:']);
    const withToken = cloneEnv({ PATH: 'p', GH_TOKEN: 'secret-token' });
    expect(withToken.GIT_CONFIG_COUNT).toBe('2');
    expect(withToken.GIT_CONFIG_VALUE_1).toBe(`AUTHORIZATION: basic ${Buffer.from('x-access-token:secret-token').toString('base64')}`);
    expect(read('scripts/render-envs.ts')).not.toMatch(/'clone'[^\n]*(token|TOKEN)/);
  });
});
