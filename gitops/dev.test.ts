// DEV (docs/DEV.md): namespace nitrite-dev for the long-running branch `ets`. Static checks of the
// part that lives on main (the Argo CD project, the Applications, the quota and the policies).
// The rendered output of dev's files (they live on the branch ets) is checked in
// gitops/dev-rendered.test.ts.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEV_BRANCH, docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const file = (p: string) => docsOf(readFileSync(join(root, p), 'utf8'));
const get = (docs: any[], kind: string, name: string) => {
  const d = docs.find((x) => x.kind === kind && x.metadata.name === name);
  if (!d) throw new Error(`${kind}/${name} missing`);
  return d;
};
const main = file('gitops/clusters/raichu-emerald/dev.yaml');
const kids = file('gitops/clusters/raichu-emerald/dev/apps.yaml');
const config = file('gitops/platform/config/dev.yaml');
const nodes = file('gitops/platform/nodes/dev.yaml');
const project = get(main, 'AppProject', 'nitrite-dev');
const apps = kids.filter((d) => d.kind === 'Application');
const parent = get(main, 'Application', 'nitrite-dev');
const THIS = 'git@github.com:AtomiCloud/nitrite.infra.git';

describe('the Argo CD project', () => {
  test('writes only to nitrite-dev, nothing cluster-wide, three sources, and a WHITELIST of namespaced kinds', () => {
    expect(project.spec.destinations).toEqual([{ server: 'https://kubernetes.default.svc', namespace: 'nitrite-dev' }]);
    expect(project.spec.clusterResourceWhitelist).toEqual([]);
    expect(project.spec.clusterResourceBlacklist).toBeUndefined();
    expect(project.spec.namespaceResourceBlacklist).toBeUndefined(); // a whitelist, not a blacklist
    expect(project.spec.sourceRepos).toEqual([THIS, 'git@github.com:AtomiCloud/nitrite.zinc.git']);
    const listed = project.spec.namespaceResourceWhitelist.map((r: any) => `${r.group}/${r.kind}`).sort();
    for (const never of ['SecretStore', 'ClusterSecretStore', 'PushSecret', 'Ingress', 'TargetGroupBinding', 'ResourceQuota', 'LimitRange', 'NetworkPolicy', 'PodDisruptionBudget'])
      expect(listed.filter((k: string) => k.endsWith('/' + never))).toEqual([]);
    expect(listed.length).toBeGreaterThan(8);
  });

  test('the whitelist has no rbac kind, SecretStore or PushSecret; the rights of the Jobs are on main (platform/config/dev.yaml)', () => {
    const kinds = project.spec.namespaceResourceWhitelist.map((r: any) => r.kind);
    for (const k of ['Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding', 'SecretStore', 'ClusterSecretStore', 'PushSecret']) expect(kinds).not.toContain(k);
    for (const n of ['lithium-provisioner', 'dev-restart']) for (const k of ['ServiceAccount', 'Role', 'RoleBinding']) expect(get(config, k, n).metadata.namespace).toBe('nitrite-dev');
    const role = get(config, 'Role', 'dev-restart').rules;
    expect(role.flatMap((r: any) => r.resources).sort()).toEqual(['deployments', 'secrets']);
    for (const r of role) expect(r.resourceNames).toBeDefined(); // by name, never a free get/patch
  });

  test('retry: refresh true (a retry takes the newest commit of ets, so OFF wins) and a sensible limit', () => {
    for (const n of ['lithium', 'zinc', 'argon', 'silicon']) {
      const r = get(kids, 'Application', 'nitrite-dev-' + n).spec.syncPolicy.retry;
      expect(r.refresh).toBe(true);
      expect(r.limit).toBeGreaterThanOrEqual(3);
    }
  });

  test('a Service with externalIPs, NodePort or LoadBalancer is refused in nitrite-dev only (failurePolicy Fail)', () => {
    const p = get(nodes, 'ValidatingAdmissionPolicy', 'dev-service-guard');
    expect(p.spec.failurePolicy).toBe('Fail');
    expect(p.spec.matchConstraints.resourceRules[0].resources).toEqual(['services']);
    const cel = p.spec.validations.map((v: any) => v.expression).join(' ');
    for (const w of ['externalIPs', 'ClusterIP']) expect(cel).toContain(w);
    expect(cel).toContain('alb.ingress.kubernetes.io/');
    for (const w of ['NodePort', 'LoadBalancer']) expect(p.spec.validations.map((v: any) => v.message).join(' ')).toContain(w);
    const b = get(nodes, 'ValidatingAdmissionPolicyBinding', 'dev-service-guard');
    expect(b.spec.validationActions).toEqual(['Deny']);
    expect(b.spec.matchResources.namespaceSelector.matchLabels).toEqual({ 'kubernetes.io/metadata.name': 'nitrite-dev' });
  });

  test('the Job deadline leaves CNPG\'s own Jobs (label cnpg.io/cluster) alone', () => {
    const c = get(nodes, 'MutatingAdmissionPolicy', 'dev-job-deadline').spec.matchConditions.map((m: any) => m.expression).join(' ');
    expect(c).toContain('cnpg.io/cluster');
  });

  test('every Job of nitrite-dev gets a deadline by a policy on main, bound to nitrite-dev only', () => {
    const p = get(nodes, 'MutatingAdmissionPolicy', 'dev-job-deadline');
    expect(p.spec.matchConstraints.resourceRules[0].resources).toEqual(['jobs']);
    expect(p.spec.mutations[0].jsonPatch.expression).toContain('/spec/activeDeadlineSeconds');
    const b = get(nodes, 'MutatingAdmissionPolicyBinding', 'dev-job-deadline');
    expect(b.spec.matchResources.namespaceSelector.matchLabels).toEqual({ 'kubernetes.io/metadata.name': 'nitrite-dev' });
  });

  test('ONE parent app on main in the LAST root wave, children in their own folder on main', () => {
    expect(parent.spec.project).toBe('default');
    expect(parent.spec.source.targetRevision).toBe('main');
    expect(parent.spec.source.path).toBe('gitops/clusters/raichu-emerald/dev');
    expect(Number(parent.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeGreaterThan(10); // staging's parent is 10, prod 0-3
    expect(main.filter((d) => d.kind === 'Application').map((a) => a.metadata.name)).toEqual(['nitrite-dev']);
    for (const a of apps) for (const s of a.spec.sources ?? [a.spec.source]) if (s.repoURL === THIS && s.path) expect(s.path).not.toBe('gitops/clusters/raichu-emerald/dev'); // the branch cannot rewrite its own children
  });

  test('every dev Application is in the project, in nitrite-dev, and follows the branch ets (and only dev does); zinc stands on ONE commit while dev is closed', () => {
    expect(apps.map((a) => a.metadata.name).sort()).toEqual(['nitrite-dev-argon', 'nitrite-dev-data', 'nitrite-dev-lithium', 'nitrite-dev-silicon', 'nitrite-dev-zinc']);
    for (const a of apps) {
      expect(a.spec.project).toBe('nitrite-dev');
      expect(a.spec.destination).toEqual({ server: 'https://kubernetes.default.svc', namespace: 'nitrite-dev' });
      expect(a.metadata.labels['durian.cloud/environment']).toBe('dev');
      for (const s of a.spec.sources ?? [a.spec.source]) {
        if (s.repoURL === THIS) expect({ app: a.metadata.name, rev: s.targetRevision }).toEqual({ app: a.metadata.name, rev: DEV_BRANCH });
        // a full sha, never the branch: a push to it would start zinc's migration against a database that is off
        if (s.repoURL.endsWith('nitrite.zinc.git')) expect(s.targetRevision).toMatch(/^[0-9a-f]{40}$/);
        expect(project.spec.sourceRepos).toContain(s.repoURL);
      }
    }
    // no other Application anywhere reads the branch ets
    for (const f of ['gitops/clusters/raichu-emerald/nitrite.yaml', 'gitops/clusters/raichu-emerald/staging/apps.yaml', 'gitops/clusters/raichu-emerald/platform.yaml'])
      expect(readFileSync(join(root, f), 'utf8')).not.toMatch(/targetRevision: ets\b/);
  });

  test('the parent comes after every prod and staging wave; the project before the parent', () => {
    expect(Number(parent.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeGreaterThan(10);
    expect(Number(project.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(Number(parent.metadata.annotations['argocd.argoproj.io/sync-wave']));
  });
});

describe('namespace, quota and priority', () => {
  const ns = get(config, 'Namespace', 'nitrite-dev');
  test('the namespace says dev, and every namespaced object of the file is in it', () => {
    expect(ns.metadata.labels['durian.cloud/environment']).toBe('dev');
    for (const d of config.filter((x) => x.metadata.namespace !== undefined)) expect({ n: d.metadata.name, ns: d.metadata.namespace }).toEqual({ n: d.metadata.name, ns: 'nitrite-dev' });
  });
  test('quota: 12 pods, 1200m CPU, 3Gi memory, no load balancer, 2 volumes of 10Gi', () => {
    expect(get(config, 'ResourceQuota', 'dev').spec.hard).toEqual({
      pods: '12',
      'requests.cpu': '1200m',
      'requests.memory': '3072Mi',
      'services.loadbalancers': '0',
      'services.nodeports': '0',
      persistentvolumeclaims: '2',
      'requests.storage': '10Gi',
    });
    expect(get(config, 'LimitRange', 'dev').spec.limits[0].max).toEqual({ cpu: '2', memory: '1Gi' });
    const lr = get(config, 'LimitRange', 'dev').spec.limits[0];
    expect([lr.defaultRequest.memory, lr.default.memory]).toEqual(['64Mi', '512Mi']); // the lithium chart's Jobs rely on these
  });
  test('dev-low is below everything and never evicts', () => {
    const p = get(config, 'PriorityClass', 'dev-low');
    expect(p.value).toBeLessThan(0);
    expect(p.preemptionPolicy).toBe('Never');
    expect(p.globalDefault).toBe(false);
  });
  test('the namespace forbids privileged pods, hostPath and host networking (baseline), and main owns it', () => {
    expect(get(config, 'Namespace', 'nitrite-dev').metadata.labels['pod-security.kubernetes.io/enforce']).toBe('baseline');
  });
  test('no ClusterSecretStore of prod or staging accepts nitrite-dev; the two provisioner policies cover dev', () => {
    const secrets = file('gitops/platform/config/secrets.yaml').concat(file('gitops/platform/config/staging.yaml'));
    const stores = secrets.filter((d) => d.kind === 'ClusterSecretStore');
    expect(stores.length).toBeGreaterThanOrEqual(2);
    for (const s of stores) {
      expect(s.spec.conditions?.[0]?.namespaces).toBeDefined(); // no store without a namespace list
      expect(s.spec.conditions[0].namespaces).not.toContain('nitrite-dev');
    }
    for (const n of ['lithium-provisioner-force-sync-only', 'lithium-provisioner-secret-create-only']) expect(JSON.stringify(secrets.find((d) => d.kind === 'ValidatingAdmissionPolicy' && d.metadata.name === n))).toContain('nitrite-dev:lithium-provisioner');
  });
  test('the secret store is the in-cluster one: no ClusterSecretStore, no AWS', () => {
    expect(config.some((d) => d.kind === 'ClusterSecretStore')).toBe(false);
    expect(JSON.stringify(config)).not.toMatch(/aws|ssm/i.source.replace('aws', 'aws(?!\\.)'));
    expect(get(config, 'SecretStore', 'local').spec.provider.kubernetes.remoteNamespace).toBe('nitrite-dev');
  });
});

describe('spot and priority policies', () => {
  const spot = file('gitops/platform/nodes/spot.yaml');
  const only = (b: any) => b.spec.matchResources.namespaceSelector.matchLabels['kubernetes.io/metadata.name'];
  test('force-spot also covers nitrite-dev through a NEW binding; its own objects are not changed', () => {
    const b = get(spot, 'MutatingAdmissionPolicyBinding', 'dev-on-spot');
    expect([b.spec.policyName, only(b)]).toEqual(['force-spot', 'nitrite-dev']);
    expect(only(get(spot, 'MutatingAdmissionPolicyBinding', 'staging-on-spot'))).toBe('nitrite-staging');
  });
  test('every dev pod is given dev-low, and a pod without it or without spot is refused (never on-demand)', () => {
    expect(only(get(nodes, 'MutatingAdmissionPolicyBinding', 'dev-low-priority'))).toBe('nitrite-dev');
    const g = get(nodes, 'ValidatingAdmissionPolicy', 'dev-pods-guard');
    expect(g.spec.failurePolicy).toBe('Fail'); // force-spot's is Ignore: this is what makes dev stop instead of landing on-demand
    const b = get(nodes, 'ValidatingAdmissionPolicyBinding', 'dev-pods-guard');
    expect([b.spec.validationActions, only(b)]).toEqual([['Deny'], 'nitrite-dev']);
    const text = g.spec.validations.map((v: any) => v.expression.replace(/\s+/g, ' ')).join(' | ');
    expect(text).toContain("'karpenter.sh/capacity-type'");
    expect(text).toContain("== 'spot'");
    expect(text).toContain("== 'dev-low'");
    const mut: string = get(nodes, 'MutatingAdmissionPolicy', 'dev-low-priority').spec.mutations[0].jsonPatch.expression;
    for (const f of ['/spec/priorityClassName', 'path: "/spec/priority"', '/spec/preemptionPolicy']) expect(mut).toContain(f); // the Priority plugin refuses a pod whose class, number and policy disagree
    expect(mut).toContain('Never');
  });
});
