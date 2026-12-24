// Contract between the provisioner and the rest of the GitOps tree: the Secret
// it writes, who reads it, who may touch it, and who rolls when it changes.
// Static checks on the committed YAML (no cluster).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { KEYS } from './provision';

const root = join(import.meta.dir, '../../../..');
const docs = (rel: string): any[] =>
  readFileSync(join(root, rel), 'utf8')
    .split(/^---\s*$/m)
    .map((d) => Bun.YAML.parse(d))
    .filter((d) => d && typeof d === 'object');
const find = (rel: string, kind: string, name: string) => {
  const d = docs(rel).find((x) => x.kind === kind && x.metadata?.name === name);
  if (!d) throw new Error(`${kind}/${name} not in ${rel}`);
  return d;
};

describe('Secret nitrite-logto-apps: never rendered by Argo', () => {
  test('no manifest in the repo renders it (an Argo sync would reset its data)', () => {
    const k = Bun.YAML.parse(readFileSync(join(root, 'gitops/nitrite/lithium/kustomization.yaml'), 'utf8')) as any;
    expect(k.resources.sort()).toEqual(['connect-grant.yaml', 'email-externalsecret.yaml', 'google-externalsecret.yaml', 'provisioner/job.yaml', 'provisioner/rbac.yaml', 'provisioner/seed-job.yaml']);
    expect(k.configMapGenerator[0].files).toEqual(['provisioner/provision.ts', 'provisioner/email-templates.ts', 'provisioner/phrases-ms.ts']);
    const all = Bun.spawnSync(['git', '-C', root, 'grep', '-l', '-E', 'name: nitrite-logto-apps$', '--', 'gitops']).stdout.toString().trim();
    expect(all).toBe('');
  });

  test('the seed hook creates it at wave -1 (before every reader), create-if-missing only', () => {
    const seed = find('gitops/nitrite/lithium/provisioner/seed-job.yaml', 'Job', 'lithium-logto-apps-seed');
    expect(seed.metadata.annotations['argocd.argoproj.io/hook']).toBe('Sync');
    expect(seed.metadata.annotations['argocd.argoproj.io/sync-wave']).toBe('-1');
    expect(seed.spec.template.spec.containers[0].command).toEqual(['bun', '/provisioner/provision.ts', 'seed']);
    expect(seed.spec.template.spec.serviceAccountName).toBe('lithium-provisioner');
  });

  test('nitrite-lithium no longer relies on ignoreDifferences for it', () => {
    const app = find('gitops/clusters/raichu-emerald/nitrite.yaml', 'Application', 'nitrite-lithium');
    expect(JSON.stringify(app.spec.ignoreDifferences ?? [])).not.toContain('nitrite-logto-apps');
    expect(app.spec.sources.some((x: any) => x.path === 'gitops/nitrite/lithium')).toBe(true);
  });
});

describe('consumers', () => {
  // ExternalSecret -> the nitrite-logto-apps properties it must read
  const expected: Record<string, string[]> = {
    argon: ['SITE_APP_ID', 'SITE_APP_SECRET'],
    zinc: ['SITE_APP_ID', 'ZINC_CLIENT_ID', 'ZINC_CLIENT_SECRET'],
    tin: ['TIN_CLIENT_ID', 'TIN_CLIENT_SECRET'],
    helium: ['HELIUM_CLIENT_ID', 'HELIUM_CLIENT_SECRET'],
  };
  for (const [svc, props] of Object.entries(expected)) {
    test(`${svc} reads ${props.join(', ')} through the local store, and no Logto key from SSM`, () => {
      const es = find(`gitops/nitrite/secrets/${svc}/externalsecret.yaml`, 'ExternalSecret', svc);
      const refs = es.spec.data.filter((d: any) => d.remoteRef.key === 'nitrite-logto-apps');
      expect(refs.map((d: any) => d.remoteRef.property).sort()).toEqual([...props].sort());
      for (const r of refs) expect(r.sourceRef.storeRef).toEqual({ kind: 'SecretStore', name: 'local' });
      const ssm = es.spec.data.filter((d: any) => !d.sourceRef).map((d: any) => d.remoteRef.key);
      expect(ssm.filter((k: string) => /LOGTO_APP_|NITRITE_AUTH__CLIENT_|UserAudience/.test(k))).toEqual([]);
      // the template still turns the placeholder into EMPTY
      expect(JSON.stringify(es.spec.target.template.data)).toContain(`ne .`);
    });
  }

  test('zinc and argon roll on a change (Reloader label); tin never does (fence)', () => {
    for (const svc of ['zinc', 'argon']) {
      const es = find(`gitops/nitrite/secrets/${svc}/externalsecret.yaml`, 'ExternalSecret', svc);
      expect(es.spec.target.template.metadata.labels['durian.cloud/reload']).toBe('true');
    }
    const tin = find('gitops/nitrite/secrets/tin/externalsecret.yaml', 'ExternalSecret', 'tin');
    expect(tin.spec.target.template.metadata?.labels?.['durian.cloud/reload']).toBeUndefined();
    const reloader = find('gitops/clusters/raichu-emerald/platform.yaml', 'Application', 'reloader');
    const r = reloader.spec.source.helm.valuesObject.reloader;
    expect(r.namespaces).toContain('nitrite');
    expect(r.resourceLabelSelector).toBe('durian.cloud/reload=true');
  });

  test('the local store may read the Secret', () => {
    const role = find('gitops/platform/config/secrets.yaml', 'Role', 'eso-local-reader');
    expect(role.rules[0].resourceNames).toContain('nitrite-logto-apps');
  });
});

describe('provisioner Job + RBAC', () => {
  const job = find('gitops/nitrite/lithium/provisioner/job.yaml', 'Job', 'lithium-provisioner');
  const env = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value ?? e.valueFrom]));
  const role = find('gitops/nitrite/lithium/provisioner/rbac.yaml', 'Role', 'lithium-provisioner');

  test('PostSync hook, pinned image, non-root, read-only root fs', () => {
    expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe('PostSync');
    const c = job.spec.template.spec.containers[0];
    expect(c.image).toMatch(/^oven\/bun:[0-9.]+-alpine@sha256:[0-9a-f]{64}$/);
    expect(c.securityContext.readOnlyRootFilesystem).toBe(true);
    expect(job.spec.template.spec.securityContext.runAsNonRoot).toBe(true);
    expect(job.spec.template.spec.serviceAccountName).toBe('lithium-provisioner');
  });

  test('prod sign-up is open (SIGN_IN_MODE SignInAndRegister, owner decision 2026-12-17)', () => {
    // staging sets SignInAndRegister too in its overlay; gitops/environments.test.ts checks both rendered envs
    expect(env.SIGN_IN_MODE).toBe('SignInAndRegister');
  });

  test('email: both envs (owner prod batch 2026-12-21): EMAIL=ses + SES env from lithium-email; the base ExternalSecret reads the prod tree', () => {
    expect(env.EMAIL).toBe('ses');
    expect(env.EMAIL_FROM).toBe('noreply@snatcherseal.com');
    const es = find('gitops/nitrite/lithium/email-externalsecret.yaml', 'ExternalSecret', 'lithium-email');
    expect(es.metadata.namespace).toBe('nitrite');
    expect(es.spec.secretStoreRef).toEqual({ kind: 'ClusterSecretStore', name: 'aws-ssm' });
    expect(es.spec.data.map((d: any) => d.remoteRef.key).sort()).toEqual(['lithium/SES_ACCESS_KEY_ID', 'lithium/SES_SECRET_ACCESS_KEY']);
  });

  test('may get/patch its Secret by name, create (pinned by admission policy), patch the consumer ExternalSecrets', () => {
    expect(role.rules).toEqual([
      { apiGroups: [''], resources: ['secrets'], resourceNames: [env.TARGET_SECRET], verbs: ['get', 'patch'] },
      { apiGroups: [''], resources: ['secrets'], verbs: ['create'] },
      { apiGroups: ['external-secrets.io'], resources: ['externalsecrets'], resourceNames: env.CONSUMERS.split(','), verbs: ['patch'] },
    ]);
    const vap = find('gitops/platform/config/secrets.yaml', 'ValidatingAdmissionPolicy', 'lithium-provisioner-secret-create-only');
    const bind = find('gitops/platform/config/secrets.yaml', 'ValidatingAdmissionPolicyBinding', 'lithium-provisioner-secret-create-only');
    expect(vap.spec.matchConstraints.resourceRules[0]).toMatchObject({ resources: ['secrets'], operations: ['CREATE'] });
    expect(vap.spec.matchConditions[0].expression).toContain('system:serviceaccount:nitrite:lithium-provisioner');
    expect(vap.spec.validations[0].expression).toContain(`object.metadata.name == "${env.TARGET_SECRET}"`);
    expect(vap.spec.validations[1].expression).toContain("object.type == 'Opaque'");
    expect(bind.spec).toEqual({ policyName: vap.metadata.name, validationActions: ['Deny'] });
  });

  test('its ExternalSecret patch is held to the force-sync annotation (ValidatingAdmissionPolicy)', () => {
    const vap = find('gitops/platform/config/secrets.yaml', 'ValidatingAdmissionPolicy', 'lithium-provisioner-force-sync-only');
    const bind = find('gitops/platform/config/secrets.yaml', 'ValidatingAdmissionPolicyBinding', 'lithium-provisioner-force-sync-only');
    expect(vap.spec.failurePolicy).toBe('Fail');
    // prod (this Job) and staging (gitops/nitrite-staging/lithium, same SA name)
    const sa = job.spec.template.spec.serviceAccountName;
    expect(vap.spec.matchConditions[0].expression).toBe(
      `request.userInfo.username in ["system:serviceaccount:${job.metadata.namespace}:${sa}", "system:serviceaccount:nitrite-staging:${sa}", "system:serviceaccount:nitrite-dev:${sa}"]`,
    );
    // ...and each may only touch its OWN namespace
    expect(vap.spec.validations[0].expression).toBe(`request.userInfo.username == "system:serviceaccount:" + request.namespace + ":${sa}"`);
    expect(bind.spec.matchResources.namespaceSelector.matchExpressions[0].values).toEqual([job.metadata.namespace, "nitrite-staging", "nitrite-dev"]);
    expect(vap.spec.matchConstraints.resourceRules[0].resources).toEqual(['externalsecrets']);
    expect(vap.spec.validations.map((v: any) => v.expression)).toContain('object.spec == oldObject.spec');
    expect(bind.spec.policyName).toBe(vap.metadata.name);
    expect(bind.spec.validationActions).toEqual(['Deny']);
  });

  test('a failed provisioner run is retried by Argo', () => {
    const app = find('gitops/clusters/raichu-emerald/nitrite.yaml', 'Application', 'nitrite-lithium');
    expect(app.spec.syncPolicy.retry.limit).toBeGreaterThan(0);
  });

  test('bootstrap key: generated in-cluster, fixed 21-char id, wired into the chart and the Job', () => {
    const es = find('gitops/nitrite/data/secrets.yaml', 'ExternalSecret', 'lithium-bootstrap-m2m');
    expect(es.spec.refreshPolicy).toBe('CreatedOnce');
    expect(es.spec.target.template.data.LOGTO_M2M_APP_ID).toMatch(/^[a-z0-9]{21}$/);
    expect(es.spec.dataFrom[0].rewrite[0].regexp.target).toBe('LOGTO_M2M_APP_SECRET');
    const values = Bun.YAML.parse(readFileSync(join(root, 'gitops/nitrite/values/lithium.yaml'), 'utf8')) as any;
    expect(values.bootstrap.enable).toBe(true);
    expect(values.bootstrap.masterKeySecret).toBe('lithium-bootstrap-m2m');
    expect(env.LOGTO_M2M_APP_ID.secretKeyRef).toEqual({ name: 'lithium-bootstrap-m2m', key: 'LOGTO_M2M_APP_ID' });
    expect(env.LOGTO_M2M_APP_SECRET.secretKeyRef).toEqual({ name: 'lithium-bootstrap-m2m', key: 'LOGTO_M2M_APP_SECRET' });
  });
});
