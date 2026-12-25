// DEV (docs/DEV.md): the rendered output of dev's Applications (they read the files of the branch `ets`).
//   bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test gitops/dev-rendered.test.ts
// Skipped where gitops/nitrite-dev does not exist (main), exactly like the render itself.
// What it proves: nothing of prod or staging, nothing of KTMB, Airwallex, mail, S3 or AWS is in dev; no way
// in except the Ingress on main; every pod has memory requests + limits and is not privileged; the on/off lines agree.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEV_DIR, docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const dir = process.env.RENDER_DIR && join(process.env.RENDER_DIR, 'dev');
const there = Boolean(dir && existsSync(dir) && existsSync(join(root, DEV_DIR)));

// the switch as written (scripts/dev-env): dev is committed OFF and is only turned on by a commit of its own
const on = existsSync(join(root, DEV_DIR, 'switch/values.yaml')) && /^replicaCount: 1 # switch/m.test(readFileSync(join(root, DEV_DIR, 'switch/values.yaml'), 'utf8'));
const files = () => readdirSync(dir!).map((f) => ({ app: f.replace(/\.yaml$/, ''), text: readFileSync(join(dir!, f), 'utf8') }));
const all = () => files().flatMap((f) => docsOf(f.text).map((d) => ({ app: f.app, d })));
/** Everything but the provisioner's script (its e-mail templates say "KTMB" in a tagline; it is code, not a setting). */
const settingsText = () =>
  files()
    .map((f) => f.text.split(/^---$/m).filter((c) => !(/kind: ConfigMap/.test(c) && /name: lithium-provisioner-/.test(c))).join('\n---\n'))
    .join('\n');
const podSpecs = () =>
  all().flatMap(({ app, d }) => {
    const t = d.kind === 'Deployment' || d.kind === 'StatefulSet' ? d.spec.template : d.kind === 'Job' ? d.spec.template : d.kind === 'CronJob' ? d.spec.jobTemplate.spec.template : null;
    if (t) return [{ app, name: d.metadata.name, kind: d.kind, spec: t.spec }];
    // operators make the pods of these two: their containers are described in the custom resource
    if (d.kind === 'Dragonfly') return [{ app, name: d.metadata.name, kind: d.kind, spec: { containers: [{ name: 'dragonfly', resources: d.spec.resources }, ...(d.spec.additionalContainers ?? [])] } }];
    if (d.kind === 'Cluster') return [{ app, name: d.metadata.name, kind: d.kind, spec: { containers: [{ name: 'postgres', resources: d.spec.resources }] } }];
    return [];
  });

describe.if(there)('rendered dev', () => {
  test('dev renders only kinds the project whitelists, and its ExternalSecrets name only the store "local" (in the render AND in the source files)', () => {
    const project = docsOf(readFileSync(join(root, 'gitops/clusters/raichu-emerald/dev.yaml'), 'utf8')).find((d) => d.kind === 'AppProject')!;
    const listed = new Set(project.spec.namespaceResourceWhitelist.map((r: any) => `${r.group}/${r.kind}`));
    const apiGroup = (d: any) => String(d.apiVersion).includes('/') ? String(d.apiVersion).split('/')[0] : '';
    const rendered = new Set(all().map(({ d }) => `${apiGroup(d)}/${d.kind}`));
    expect([...rendered].filter((k) => !listed.has(k))).toEqual([]);
    // and the whitelist holds nothing dev does not use (a smaller door)
    expect([...listed].filter((k) => !rendered.has(k as string))).toEqual(['external-secrets.io/ExternalSecret'].filter((k) => !rendered.has(k)));
    for (const sub of ['zinc', 'argon', 'silicon']) for (const d of docsOf(readFileSync(join(root, DEV_DIR, 'secrets', sub, 'externalsecret.yaml'), 'utf8'))) {
      expect(d.spec.secretStoreRef).toEqual({ kind: 'SecretStore', name: 'local' });
      for (const e of d.spec.data ?? []) expect(e.sourceRef?.storeRef?.kind ?? 'SecretStore').toBe('SecretStore');
    }
  });

  test('the five apps render, in namespace nitrite-dev only', () => {
    expect(files().map((f) => f.app).sort()).toEqual(['nitrite-dev-argon', 'nitrite-dev-data', 'nitrite-dev-lithium', 'nitrite-dev-silicon', 'nitrite-dev-zinc']);
    for (const { app, d } of all()) {
      // namespaced objects either name the namespace or (Helm) leave it to the Application's destination
      if (d.metadata?.namespace !== undefined) expect({ app, kind: d.kind, ns: d.metadata.namespace }).toEqual({ app, kind: d.kind, ns: 'nitrite-dev' });
      expect(d.kind).not.toBe('Namespace');
      expect(d.kind).not.toMatch(/^Cluster(Role|RoleBinding|SecretStore)$|^(Mutating|Validating)/);
    }
  });

  test('the pods are exactly the planned ones (and the quota has room for them)', () => {
    const deployments = all().filter((x) => x.d.kind === 'Deployment').map((x) => x.d.metadata.name).sort();
    expect(deployments).toEqual(['lithium', 'lithium-maincache', 'nitrite-argon', 'nitrite-silicon', 'zinc-api']);
    expect(all().filter((x) => x.d.kind === 'Cluster').map((x) => x.d.metadata.name)).toEqual(['dev-maindb']);
    expect(all().filter((x) => x.d.kind === 'Dragonfly').map((x) => x.d.metadata.name)).toEqual(['dev-cache']);
    // none of: tin, helium, quote, oracle, pinned pools, telemetry
    const requests = (kind: string, mem: boolean) => podSpecs()
      .filter((p) => p.kind === 'Deployment' || p.kind === 'Cluster' || p.kind === 'Dragonfly')
      .flatMap((p) => p.spec.containers)
      .map((c: any) => (mem ? c.resources.requests.memory : c.resources.requests.cpu))
      .map((v: string) => (v.endsWith('Mi') ? Number(v.slice(0, -2)) : v.endsWith('m') ? Number(v.slice(0, -1)) : Number(v) * 1000));
    const cpu = requests('', false).reduce((a, b) => a + b, 0);
    const mem = requests('', true).reduce((a, b) => a + b, 0);
    expect(cpu).toBeLessThanOrEqual(450); // the quota is 1200m: room for a rolling update + hook Jobs
    expect(mem).toBeLessThanOrEqual(1650); // the quota is 3072Mi
  });

  test('no prod, no staging: no host, namespace, store, bucket or in-cluster URL of the other two', () => {
    const t = settingsText().replace(/[\w.+-]+@snatcherseal\.com/g, "").replace(/(value|domain): "?snatcherseal\.com"?/g, ""); // the test account domain is the one of staging
    expect(t).not.toMatch(/nitrite-staging/);
    expect(t).not.toMatch(/\.nitrite\.svc|namespace: nitrite\s*$/m);
    for (const host of ['snatcherseal.com', 'staging.snatcherseal.com', 'auth.snatcherseal.com', 'api.snatcherseal.com', 'auth.staging.snatcherseal.com', 'api.staging.snatcherseal.com'])
      expect(t).not.toMatch(new RegExp(`(?<![\\w.@-])(https?://)?${host.replace(/\./g, '\\.')}(?![\\w-])`));
    expect(t).not.toMatch(/snatcherseal-nitrite|nitrite-raichu-(store|staging|backup)|zinc-maindb|lithium-maindb-rw|zinc-maincache|zinc-streamcache|tin-|helium-/);
    // the only snatcherseal.com names are dev's (the sender noreply@snatcherseal.com and the test account are shared with staging)
    const names = new Set([...t.matchAll(/[\w.-]*snatcherseal\.com/g)].map((m) => m[0]));
    expect([...names].filter((n) => !['dev.snatcherseal.com', 'auth.dev.snatcherseal.com', 'api.dev.snatcherseal.com', 'backoffice.dev.snatcherseal.com'].includes(n))).toEqual([]);
  });

  test('no KTMB (address, account, login), no Airwallex key, no zinc mail, no S3 bucket, no AWS key in git', () => {
    const t = settingsText();
    expect(t).not.toMatch(/ktmb\.com\.my/i);
    expect(t).not.toMatch(/ktmb[_-]?(account|login|user|pass|session|prod|token)|ATOMI_Ktmb|NITRITE_Ktmb|KTMB__/i);
    expect(t).not.toMatch(/AKIA[0-9A-Z]{16}|sk_(live|test)_|-----BEGIN/); // no key of any kind; the Secret keys we set are EMPTY or come from the cluster
    // read from the source: while OFF the ExternalSecret is left out of the render
    const zincEs = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/zinc/externalsecret.yaml'), 'utf8'))[0].spec.target.template.data;
    expect([zincEs.ATOMI_BlockStorage__MAIN__AccessKey, zincEs.ATOMI_BlockStorage__MAIN__SecretKey]).toEqual(['dev-no-storage', 'dev-no-storage-not-a-key']); // stand-ins: zinc will not start with neither keys nor AWS credentials
    expect(Object.keys(zincEs).filter((k) => /Airwallex__(ApiKey|ClientId|WebhookKey)/.test(k))).toEqual([]);
    expect(t).not.toMatch(/amazonaws\.com|email-smtp|\bTransport:\s*Ses|smtp\.|aws-ssm|ssm:|eks\.amazonaws\.com\/role-arn|pod-identity|arn:aws/i);
    // the only SES_ names are Logto's two, read from the Secret lithium-email (never a value in git)
    expect([...new Set([...t.matchAll(/\bSES_[A-Z_]+/g)].map((m) => m[0]))].sort()).toEqual(['SES_ACCESS_KEY_ID', 'SES_REGION', 'SES_SECRET_ACCESS_KEY']);
    for (const { d } of all()) {
      if (d.kind === 'ServiceAccount') expect(Object.keys(d.metadata.annotations ?? {}).filter((k) => /eks\.amazonaws|role-arn|irsa/i.test(k))).toEqual([]);
      if (d.kind === 'ExternalSecret') {
        expect(d.spec.secretStoreRef?.kind ?? 'SecretStore').toBe('SecretStore');
        for (const e of [...(d.spec.data ?? []), ...(d.spec.dataFrom ?? [])]) expect(e.sourceRef?.storeRef?.kind ?? 'SecretStore').toBe('SecretStore');
      }
    }
    // settings that must be OFF in the zinc output: money, mail, storage, telemetry
    const zinc = files().find((f) => f.app === 'nitrite-dev-zinc')!.text;
    expect(zinc).toMatch(/Landscape: pichu/);
    expect(zinc).toMatch(/Ets:\s*\n\s*Buying:\s*\n(?:\s*\w+: \w+\n){4}\s*Enabled: true\s*\n\s*Source: ktmb/);
    expect(zinc).toMatch(/ErrorPortal:\s*\n\s*Url: https:\/\/errors\.atomi\.cloud/); // set explicitly: the pichu base has none
    const argon = all().find((x) => x.d.kind === 'Deployment' && x.d.metadata.name === 'nitrite-argon')!.d;
    expect(argon.spec.template.spec.containers[0].env.find((e: any) => e.name === 'ETS_ENABLED')?.value).toBe('true');
    expect(zinc).not.toMatch(/Airwallex:\s*\n\s*Enabled: true/);
    expect(zinc).not.toMatch(/Notification:\s*\n\s*AllowAnyRecipient: true/);
  });

  test('no way in from the branch: no Ingress (it is on main), no LoadBalancer or NodePort Service, no externalIPs, no hostPort', () => {
    for (const { app, d } of all()) {
      expect({ app, kind: d.kind }).not.toEqual({ app, kind: 'Ingress' });
      if (d.kind === 'Service') {
        expect({ n: d.metadata.name, t: d.spec.type ?? 'ClusterIP' }).toEqual({ n: d.metadata.name, t: 'ClusterIP' });
        expect(d.spec.externalIPs).toBeUndefined();
        expect(Object.keys(d.metadata.annotations ?? {}).filter((k) => k.startsWith('alb.ingress.kubernetes.io/'))).toEqual([]); // dev-service-guard would refuse it
      }
    }
    for (const p of podSpecs()) for (const c of p.spec.containers) for (const port of c.ports ?? []) expect(port.hostPort).toBeUndefined();
    // the Ingress on main (gitops/nitrite-dev-ingress) points at Services of exactly these names and ports
    const svc = (n: string) => all().find((x) => x.d.kind === 'Service' && x.d.metadata.name === n)?.d;
    expect(svc('nitrite-argon')!.spec.ports.some((p: any) => p.name === 'http')).toBe(true);
    expect(svc('lithium')!.spec.ports.some((p: any) => p.port === 80)).toBe(true);
    expect(svc('nitrite-silicon')!.spec.ports.some((p: any) => p.name === 'http')).toBe(true); // the back office's Ingress (main) names this Service
    expect(svc('zinc-api')).toBeDefined(); // reached inside the cluster only: no Ingress names it
  });

  test('every pod: memory requests AND limits on every container, nothing privileged, no host access', () => {
    const missing: string[] = [];
    for (const p of podSpecs()) {
      expect(p.spec.hostNetwork).toBeUndefined();
      expect(p.spec.hostPID).toBeUndefined();
      for (const c of [...(p.spec.initContainers ?? []), ...p.spec.containers]) {
        // the lithium chart's three Jobs have no resources value: the LimitRange (64Mi / 512Mi) gives them both (gitops/dev.test.ts)
        if (/^lithium-(bootstrap-m2m|migrate|setup)/.test(p.name) && !c.resources) continue;
        if (!c.resources?.requests?.memory || !c.resources?.limits?.memory) missing.push(`${p.kind}/${p.name}/${c.name}`);
        expect(c.securityContext?.privileged).not.toBe(true);
      }
    }
    expect(missing).toEqual([]);
  });

  test('every pod gets PriorityClass dev-low: set on the pods we can, and the rest by the policy that also refuses a pod without it', () => {
    // CNPG names it in its spec; the charts have no such value, so the policy dev-low-priority
    // adds it on the way in and dev-pods-guard (failurePolicy Fail) refuses any pod without it (gitops/dev.test.ts)
    const cl = all().find((x) => x.d.kind === 'Cluster')!.d;
    expect(cl.spec.priorityClassName).toBe('dev-low');
    for (const p of podSpecs()) expect(p.spec.priorityClassName === undefined || p.spec.priorityClassName === 'dev-low').toBe(true);
  });

  test('no tunnel and no Secret made by hand except lithium-email (Logto\'s SES key): nothing in dev is named cloudflared', () => {
    expect(all().filter((x) => /cloudflared/i.test(JSON.stringify(x.d)))).toEqual([]);
    for (const { d } of all()) if (d.kind === 'ExternalSecret') expect(d.spec.target.name).not.toBe('lithium-email');
  });

  test('one Postgres: 1 instance, 5Gi, no backup, no PDB, hibernation switch; two databases', () => {
    const cl = all().find((x) => x.d.kind === 'Cluster')!.d;
    expect([cl.spec.instances, cl.spec.storage.size, cl.spec.enablePDB, cl.spec.plugins, cl.spec.backup]).toEqual([1, '5Gi', false, undefined, undefined]);
    expect(all().filter((x) => ['ScheduledBackup', 'ObjectStore', 'PodDisruptionBudget'].includes(x.d.kind))).toEqual([]);
    expect(cl.metadata.annotations['cnpg.io/hibernation']).toMatch(/^(on|off)$/);
    expect(all().filter((x) => x.d.kind === 'Database').map((x) => [x.d.spec.name, x.d.spec.owner])).toEqual([['logto', 'logto']]);
    expect(cl.spec.bootstrap.initdb).toEqual({ database: 'nitrite-zinc', owner: 'zinc' });
  });

  test('dev renders NO Role / RoleBinding: the provisioner\'s and the restart Job\'s rights are in platform/config/dev.yaml (main)', () => {
    expect(all().filter((x) => ['Role', 'RoleBinding', 'ClusterRole', 'ClusterRoleBinding'].includes(x.d.kind)).map((x) => x.d.metadata.name)).toEqual([]);
    expect(all().filter((x) => x.d.kind === 'ServiceAccount' && x.d.metadata.name === 'lithium-provisioner')).toEqual([]);
    for (const j of all().filter((x) => x.d.kind === 'Job')) {
      const sa = j.d.spec.template.spec.serviceAccountName;
      if (sa) expect(['lithium-provisioner', 'dev-restart', 'lithium', 'default']).toContain(sa);
    }
  });

  test('Logto: wired like staging (sign-in codes by SES, sign-up open, test account, zinc app), no Google; zinc sends no mail; the SES key is never in git', () => {
    const job = all().find((x) => x.d.kind === 'Job' && x.d.metadata.name === 'lithium-provisioner')!.d;
    const envList = job.spec.template.spec.containers[0].env;
    const env = Object.fromEntries(envList.map((e: any) => [e.name, e.value ?? '(secret)']));
    expect([env.SIGN_IN_MODE, env.EMAIL, env.GOOGLE, env.SIGN_IN_POLICY, env.ZINC_APP, env.LOGTO_I18N, env.SIGN_IN_ASSETS]).toEqual(['SignInAndRegister', 'ses', 'off', 'code', 'on', 'on', 'light']);
    expect([env.EMAIL_FROM, env.EMAIL_FROM_NAME, env.SES_REGION, env.TEST_ACCOUNT_EMAIL, env.TEST_ACCOUNT_DOMAIN]).toEqual(['noreply@snatcherseal.com', 'SnatcherSeal Dev', 'ap-southeast-1', 'audit@snatcherseal.com', 'snatcherseal.com']);
    expect(Object.keys(env).filter((k) => /^GOOGLE_/.test(k))).toEqual([]);
    for (const k of ['SES_ACCESS_KEY_ID', 'SES_SECRET_ACCESS_KEY']) expect(envList.find((e: any) => e.name === k).valueFrom.secretKeyRef.name).toBe('lithium-email');
    expect(all().filter((x) => x.d.kind === 'ExternalSecret' && /^lithium-(email|google)$/.test(x.d.metadata.name))).toEqual([]); // the key is made by `dev-env mail-secret`, not read from SSM
    // the password test user is gone; the test account is the fork's fixed code
    expect(all().filter((x) => x.d.kind === 'Job' && /test-user/.test(x.d.metadata.name))).toEqual([]);
    const l = Bun.YAML.parse(readFileSync(join(root, DEV_DIR, 'values/lithium.yaml'), 'utf8')) as any;
    expect(l.app.testAccount).toEqual({ email: 'audit@snatcherseal.com', domain: 'snatcherseal.com' });
    expect(l.app.endpoint).toBe('https://auth.dev.snatcherseal.com');
    // zinc's own mail (booking notices) stays OFF: only Logto's sign-in codes are sent
    const zinc = files().find((f) => f.app === 'nitrite-dev-zinc')!.text;
    expect(zinc).toMatch(/Notification:[\s\S]{0,40}Enabled: false/);
    const zes = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/zinc/externalsecret.yaml'), 'utf8'))[0].spec.target.template.data;
    expect([zes.ATOMI_Notification__Enabled, zes.ATOMI_Notification__AllowAnyRecipient]).toEqual(['false', 'false']);
    // Caylie: the ETS switches. argon: ETS_ENABLED, ARGON_TEST_SITE, ARGON_NOINDEX all "true".
    const aenv = Object.fromEntries(all().find((x) => x.d.kind === 'Deployment' && x.d.metadata.name === 'nitrite-argon')!.d.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect([aenv.ETS_ENABLED, aenv.ARGON_TEST_SITE, aenv.ARGON_NOINDEX]).toEqual(['true', 'true', 'true']);
    // zinc by env needs the ATOMI_ prefix (without it the setting is silently off) ...
    const zenv = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/zinc/externalsecret.yaml'), 'utf8'))[0].spec.target.template.data;
    expect([zenv.ATOMI_Ets__Enabled, zenv.ATOMI_Ets__Source]).toEqual(['true', 'ktmb']);
    expect(Object.keys(zenv).filter((k) => /Ets__/i.test(k) && !k.startsWith('ATOMI_'))).toEqual([]);
    // ... and the YAML settings put Ets at the ROOT of the settings (beside ErrorPortal), in the api's ConfigMap
    const cm = all().find((x) => x.d.kind === 'ConfigMap' && x.d.metadata.name === 'zinc-api-config')!.d;
    const settings = Object.values(cm.data as Record<string, string>).map((v) => Bun.YAML.parse(v) as any).find((s) => s && typeof s === 'object' && s.ErrorPortal)!;
    // Buying (orders for REAL tickets): the decided limits in RM; turning it on is a commit that changes this line too
    expect(settings.Ets).toEqual({ Enabled: true, Source: 'ktmb', Buying: { Enabled: false, MaxFare: 140, MaxPerDay: 150, MaxTotal: 150 } });
    // CONSUMERS = exactly the ExternalSecrets the provisioner's Role (on main) may patch: any other name is a 403 and fails every run
    const role = docsOf(readFileSync(join(root, 'gitops/platform/config/dev.yaml'), 'utf8')).find((d) => d.kind === 'Role' && d.metadata.name === 'lithium-provisioner')!;
    const allowed = role.rules.find((r: any) => r.resources.includes('externalsecrets')).resourceNames;
    expect(String(env.CONSUMERS).split(',').sort()).toEqual([...allowed].sort());
    // banner on, noindex stays
    const argonEnv = all().find((x) => x.d.kind === 'Deployment' && x.d.metadata.name === 'nitrite-argon')!.d.spec.template.spec.containers[0].env;
    expect([argonEnv.find((e: any) => e.name === 'ARGON_TEST_SITE')?.value, argonEnv.find((e: any) => e.name === 'ARGON_NOINDEX')?.value]).toEqual(['true', 'true']);
    // images: a release pin (1.2.3 / v1.2.3) or the branch build <sha>-ets (6 to 40 hex characters)
    for (const f of ['argon', 'zinc']) {
      const v = readFileSync(join(root, DEV_DIR, `values/${f}.yaml`), 'utf8');
      for (const m of v.matchAll(/^\s*tag: (\S+)/gm)) expect(m[1]).toMatch(/^(v?\d+\.\d+\.\d+|[0-9a-f]{6,40}-ets)$/);
    }
    // the restart Job no longer waits for a test-user Job
    const rs = all().find((x) => x.d.kind === 'Job' && x.d.metadata.name === 'lithium-restart-consumers')!.d;
    expect(rs.metadata.annotations['argocd.argoproj.io/sync-wave']).toBe('1');
  });
});

describe.if(there)('on / off: dev starts OFF, and off means nothing runs and nothing fails', () => {
  // main's copy and a first branch are OFF; once the branch ets is ON this one does not apply (the next test checks both states)
  test.if(!on)('the files are committed OFF (0 pods, Postgres hibernated, database hooks skipped)', () => {
    expect(on).toBe(false);
  });
  test('the state of the render follows the switch: replicas, hibernation, database Jobs, hooks', () => {
    const find = (k: string, n: string) => all().find((x) => x.d.kind === k && x.d.metadata.name === n)?.d;
    for (const n of ['zinc-api', 'lithium', 'lithium-maincache', 'nitrite-argon']) expect({ n, r: find('Deployment', n).spec.replicas }).toEqual({ n, r: on ? 1 : 0 });
    expect(find('Dragonfly', 'dev-cache').spec.replicas).toBe(on ? 1 : 0);
    expect(find('Cluster', 'dev-maindb').metadata.annotations['cnpg.io/hibernation']).toBe(on ? 'off' : 'on');
    const dbJobs = ['lithium-bootstrap-m2m', 'zinc-migration'].map((n) => all().some((x) => x.d.kind === 'Job' && x.d.metadata.name.startsWith(n)));
    const chartJobs = all().filter((x) => x.d.kind === 'Job' && /^lithium-(setup|migrate)-/.test(x.d.metadata.name));
    expect(dbJobs.every(Boolean)).toBe(on);
    expect(chartJobs.length).toBe(on ? 2 : 0);
    const hooks = ['lithium-connect-grant', 'lithium-logto-apps-seed', 'lithium-provisioner', 'lithium-restart-consumers'].map((n) => find('Job', n).metadata.annotations['argocd.argoproj.io/hook']);
    expect(hooks).toEqual(on ? ['Sync', 'Sync', 'PostSync', 'PostSync'] : ['Skip', 'Skip', 'Skip', 'Skip']);
  });
  test('waking up: the database Jobs keep trying (6 tries, ~10 min) instead of failing at once, and every dev Job has a 15 min deadline: OFF wins', () => {
    const z = Bun.YAML.parse(readFileSync(join(root, DEV_DIR, 'values/zinc.yaml'), 'utf8')) as any;
    const l = Bun.YAML.parse(readFileSync(join(root, DEV_DIR, 'values/lithium.yaml'), 'utf8')) as any;
    expect([z.migration.backoffLimit, l.preSetup.backoffLimit, l.migrations.backoffLimit]).toEqual([6, 6, 6]);
    for (const { app, d } of all()) if (d.kind === 'Job' && /^lithium-(connect|logto|provisioner|test)/.test(d.metadata.name)) expect({ app, n: d.metadata.name, s: d.spec.activeDeadlineSeconds }).toEqual({ app, n: d.metadata.name, s: 900 });
    const argon = Bun.YAML.parse(readFileSync(join(root, DEV_DIR, 'values/argon.yaml'), 'utf8')) as any;
    expect(argon.env.ARGON_NOINDEX).toBe('true');
  });
});

describe.if(there)('the on/off lines (switch/) all say the same', () => {
  const v0 = () => readFileSync(join(root, DEV_DIR, 'switch/values.yaml'), 'utf8');
  const v1 = () => readFileSync(join(root, DEV_DIR, 'switch/hooks/kustomization.yaml'), 'utf8');
  const lines = () => {
    const v = readFileSync(join(root, DEV_DIR, 'switch/values.yaml'), 'utf8');
    const k = readFileSync(join(root, DEV_DIR, 'switch/component/kustomization.yaml'), 'utf8');
    const grab = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]);
    return {
      replicas: [...grab(v, /^\s*\w+: (\d) # switch/gm), ...grab(k, /^\s*value: (\d) # switch/gm)],
      hibernation: grab(k, /cnpg\.io\/hibernation: "(on|off)" \} # switch/gm),
    };
  };
  test('every replica line is the same 0 or 1, and hibernation is the opposite', () => {
    const { replicas, hibernation } = lines();
    expect(replicas.length).toBe(4); // 3 helm keys + Dragonfly
    expect(new Set(replicas).size).toBe(1);
    expect(['0', '1']).toContain(replicas[0]);
    const flags = [...[v0(), v1()].join('\n').matchAll(/ # switch-v on=(\S+) off=(\S+)$/gm)].length;
    expect(flags).toBe(8);
    expect(hibernation).toEqual([replicas[0] === '1' ? 'off' : 'on']);
  });
});

// ETS is for dev and staging, NEVER prod: staging and prod run the same landscape (raichu), where zinc starts with ETS only when
// Ets:AllowServing says so. So none of it may ever reach prod, and staging has exactly the decided values.
// zinc's chart carries the default (Ets: Enabled false) since zinc#165: that line alone is fine in prod.
const envDir = (e: string) => join(process.env.RENDER_DIR ?? '', e);
describe.if(Boolean(process.env.RENDER_DIR) && ['staging', 'prod'].every((e) => existsSync(envDir(e))))('ETS settings in staging and prod', () => {
  const docs = (e: string, app: string) => docsOf(readFileSync(join(envDir(e), app + '.yaml'), 'utf8'));
  test('prod: no ETS setting, switch or buyer in any output', () => {
    let n = 0;
    for (const f of readdirSync(envDir('prod'))) {
      n++;
      const text = readFileSync(join(envDir('prod'), f), 'utf8');
      expect({ f, hit: /ETS_ENABLED|(ATOMI|NITRITE)_Ets__|ets-buyer/i.test(text) }).toEqual({ f, hit: false }); // .NET ignores case
      // the chart may carry the default (everything off), never anything that is on
      for (const d of docsOf(text).filter((x) => x.kind === 'ConfigMap')) for (const [k, v] of Object.entries((d.data ?? {}) as Record<string, string>)) {
        if (!/^settings.*\.yaml$/.test(k)) continue;
        for (const [key, ets] of Object.entries((Bun.YAML.parse(v) ?? {}) as Record<string, unknown>)) if (/^ets$/i.test(key)) expect({ f, on: /:"?true\b/i.test(JSON.stringify(ets)) }).toEqual({ f, on: false });
      }
    }
    expect(n).toBeGreaterThan(4);
  });
  test('staging: the decided limits, source ktmb, no pretend, the ids only from the Secret ets-buyers', () => {
    const cms = docs('staging', 'nitrite-staging-zinc').filter((d) => d.kind === 'ConfigMap').flatMap((d) => Object.values(d.data as Record<string, string>)).map((v) => Bun.YAML.parse(v) as any).filter((s) => s?.Ets);
    expect(cms.length).toBeGreaterThan(0);
    for (const s of cms) expect(s.Ets).toEqual({ Enabled: true, Source: 'ktmb', AllowServing: true, Buying: { Enabled: true, MaxFare: 140, MaxPerDay: 150, MaxTotal: 150 } });
    const env = docs('staging', 'nitrite-staging-argon').find((d) => d.kind === 'Deployment')!.spec.template.spec.containers[0].env;
    expect(env.find((e: any) => e.name === 'ETS_ENABLED')?.value).toBe('true');
    for (const no of ['ARGON_TEST_SITE', 'ARGON_NOINDEX']) expect(env.some((e: any) => e.name === no)).toBe(false);
    const es = readdirSync(envDir('staging')).flatMap((f) => docsOf(readFileSync(join(envDir('staging'), f), 'utf8'))).find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'zinc')!;
    const ids = es.spec.data.filter((e: any) => /Ets__/.test(e.secretKey));
    expect(ids.map((e: any) => [e.secretKey, e.sourceRef?.storeRef?.name, e.remoteRef.key, e.remoteRef.property])).toEqual([
      ['ATOMI_Ets__Buying__UserIds__0', 'local', 'ets-buyers', 'OWNER'],
      ['ATOMI_Ets__Buying__UserIds__1', 'local', 'ets-buyers', 'STAFF_TEST'],
    ]);
  });
});

describe.if(there)('OFF is green and starts nothing', () => {
  test('while off the zinc and argon env Secrets are not rendered (nothing waits for a Secret only the provisioner makes)', () => {
    if (on) return;
    expect(all().filter((x) => x.d.kind === 'ExternalSecret' && ['zinc', 'argon'].includes(x.d.metadata.name))).toEqual([]);
    expect(all().filter((x) => x.d.kind === 'ConfigMap' && /^dev-switch-/.test(x.d.metadata.name)).map((x) => x.d.data.state)).toEqual(['off', 'off', 'off']);
  });
  test('the only thing OFF still creates is the database cluster, hibernated, and the Secrets it needs', () => {
    if (on) return;
    const kinds = all().map((x) => x.d.kind);
    for (const { d } of all()) if (d.kind === 'Job') expect({ n: d.metadata.name, h: d.metadata.annotations['argocd.argoproj.io/hook'] }).toEqual({ n: d.metadata.name, h: 'Skip' });
    expect(kinds.filter((k) => k === 'Cluster')).toEqual(['Cluster']);
    for (const { d } of all()) if (d.kind === 'Deployment') expect(d.spec.replicas).toBe(0);
  });
});

describe.if(there)('dev: orders for real ETS tickets (docs/DEV.md)', () => {
  test('who may order comes from the Secret ets-buyers, and no id is in git', () => {
    const es = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/zinc/externalsecret.yaml'), 'utf8'))[0];
    const tpl = es.spec.target.template.data;
    for (const n of ['0', '1']) expect(tpl['ATOMI_Ets__Buying__UserIds__' + n]).toMatch(/^\{\{ \.\w+ \}\}$/); // a template, never a literal id
    expect(es.spec.data.filter((e: any) => e.remoteRef.key === 'ets-buyers').map((e: any) => e.remoteRef.property).sort()).toEqual(['OWNER', 'STAFF_TEST']);
  });
});

// silicon = dev's own back office (docs/DEV.md): own values, own cookie secret, no customer or money key, reuses staging's sign-in step by reference.
describe.if(there)('dev silicon (the back office)', () => {
  const dep = () => all().find((x) => x.d.kind === 'Deployment' && x.d.metadata.name === 'nitrite-silicon')!.d;
  test('the pod: its own Secret, dev addresses only, no customer / money / ETS key, one replica when ON', () => {
    const c = dep().spec.template.spec.containers[0];
    expect(c.name).toBe('silicon');
    expect(c.envFrom).toEqual([{ secretRef: { name: 'silicon' } }]);
    const env = Object.fromEntries((c.env ?? []).map((e: any) => [e.name, e.value]));
    expect(env.APP_BASE_URL).toBe('https://backoffice.dev.snatcherseal.com');
    expect(env.CUSTOMER_SITE_URL).toBe('https://dev.snatcherseal.com');
    expect(env.LOGTO_ENDPOINT).toBe('https://auth.dev.snatcherseal.com');
    expect(env.LOGTO_API_RESOURCE).toBe('https://api.dev.snatcherseal.com');
    expect(env.ZINC_API_URL).toBe('http://zinc-api.nitrite-dev.svc.cluster.local');
    for (const bad of ['AIRWALLEX_ENV', 'AUTO_ONBOARDING', 'GUARANTEE_FAQ_PREVIEW', 'ETS_ENABLED', 'ARGON_NOINDEX', 'ARGON_TEST_SITE']) expect(Object.keys(env)).not.toContain(bad);
    expect(dep().spec.replicas).toBe(on ? 1 : 0);
    expect(c.image).toMatch(/^ghcr\.io\/atomicloud\/nitrite\.silicon\/nitrite-silicon:([0-9a-f]{6}-ets|v\d+\.\d+\.\d+)$/);
  });
  test('its cookie secret is its own (silicon-generated), never argon\'s PII key', () => {
    const es = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/silicon/externalsecret.yaml'), 'utf8'))[0];
    const cookie = es.spec.data.find((e: any) => e.secretKey === 'cookie').remoteRef;
    expect(cookie).toEqual({ key: 'silicon-generated', property: 'LOGTO_COOKIE_SECRET' });
    const gen = docsOf(readFileSync(join(root, DEV_DIR, 'data/secrets.yaml'), 'utf8')).find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'silicon-generated')!;
    expect(gen.spec.refreshPolicy).toBe('CreatedOnce');
    const argon = docsOf(readFileSync(join(root, DEV_DIR, 'secrets/argon/externalsecret.yaml'), 'utf8'))[0];
    expect(JSON.stringify(es)).not.toContain('PII_REFERENCE_KEY');
    expect(JSON.stringify(argon)).not.toContain('silicon-generated');
  });
  test('the sign-in step reuses staging\'s folder as a base (no copy), runs in dev\'s Logto, ends in 900 s and is skipped while OFF', () => {
    const k = readFileSync(join(root, DEV_DIR, 'lithium/silicon/kustomization.yaml'), 'utf8');
    expect(k).toContain('../../../nitrite-staging/lithium/silicon');
    expect(existsSync(join(root, DEV_DIR, 'lithium/silicon/silicon-app.ts'))).toBe(false); // not a copy
    const job = all().find((x) => x.app === 'nitrite-dev-silicon' && x.d.kind === 'Job')!.d;
    expect(job.metadata.name).toBe('lithium-silicon-app');
    expect(job.metadata.namespace).toBe('nitrite-dev');
    expect(job.spec.activeDeadlineSeconds).toBe(900);
    expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe(on ? 'Sync' : 'Skip');
    const env = Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env.LOGTO_ENDPOINT).toBe('http://lithium.nitrite-dev.svc');
    expect(env.BACKOFFICE_URL).toBe('https://backoffice.dev.snatcherseal.com');
    // staging's own ExternalSecret (SSM) is dropped: nothing of staging is in dev's render
    expect(all().filter((x) => x.app === 'nitrite-dev-silicon' && x.d.kind === 'ExternalSecret' && x.d.spec.secretStoreRef?.name !== 'local')).toEqual([]);
  });
});
