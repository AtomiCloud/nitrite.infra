// Argo CD reads this repo (nitrite.infra) with a read-only SSH key, not anonymously (the repo becomes private).
// One address everywhere: an Application, the root Application, its `$values` partner and terraform/platform's Secret must agree.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const walk = (d: string): string[] => readdirSync(join(root, d)).flatMap((f) => (statSync(join(root, d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));

/** Repos that are (or become) private: Argo CD may only read them with a key (ssh address). Add a repo here when it goes private. */
const PRIVATE_REPOS = ['nitrite.infra'];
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
    expect(tf).toContain('sshPrivateKey = data.aws_ssm_parameter.argocd_repo_key.value');
    expect(tf).toMatch(/depends_on\s*=\s*\[helm_release\.argocd, kubernetes_secret_v1\.argocd_repo_infra\]/);
  });
});
