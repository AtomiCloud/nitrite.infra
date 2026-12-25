// The monitoring set (gitops/charts/monitoring, app gitops/clusters/raichu-emerald/monitoring.yaml): where it may run,
// what it may read, and that production stays untouched while its switch is off.
//   bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test gitops/monitoring.test.ts
// The Alloy rules themselves (private data, counters) run in a real Alloy: monitoring-alloy.test.ts.
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appsOf, docsOf } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const values = Bun.YAML.parse(read('gitops/charts/monitoring/values.yaml')) as any;
const [app] = appsOf('monitoring');
const file = join(process.env.RENDER_DIR ?? '', 'monitoring/monitoring.yaml');
const on = Boolean(process.env.RENDER_DIR && existsSync(file));
const NS = 'monitoring';
const helm = (...set: string[]) => {
  const p = Bun.spawnSync(['helm', 'template', 'monitoring', join(root, 'gitops/charts/monitoring'), '--namespace', NS, ...set.flatMap((s) => ['--set', s])]);
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return docsOf(p.stdout.toString());
};
const idOf = (d: any) => `${d.kind}/${d.metadata.namespace}/${d.metadata.name}`;
/** what Argo CD applies today */
const today = on ? docsOf(readFileSync(file, 'utf8')) : [];
/** the same with Grafana switched on: everything below looks at the whole set */
const switched = on ? helm('grafana.enabled=true') : [];
const docs = on ? [...today.filter((d) => !switched.some((x) => idOf(x) === idOf(d))), ...switched] : [];
/** the same with Grafana switched off: the way back must stay clean */
const off = on ? [...today.filter((d) => !switched.some((x) => idOf(x) === idOf(d))), ...helm('grafana.enabled=false')] : []; // the first part: the operator's own chart
const nsOf = (d: any) => d.metadata.namespace ?? NS;
const get = (kind: string, name: string, from = docs) => from.find((d) => d.kind === kind && d.metadata.name === name)!;

/** every pod this app starts: { name, spec, annotations } */
const podsOf = (list: any[]) =>
  list.filter((d) => d.kind !== 'Job').flatMap((d) => { // the grant Job of the database reader is a short hook, not one of the pods: monitoring-database.test.ts
    const t = d.kind === 'Grafana' ? d.spec.deployment.spec.template : d.spec?.template;
    return t?.spec?.containers ? [{ name: d.metadata.name, kind: d.kind, spec: t.spec, meta: t.metadata }] : [];
  });

test('production is OFF, and its list of logs is tin and helium only', () => {
  expect(Object.keys(values.collect)).toEqual(['nitrite-staging', 'nitrite']);
  expect(values.collect['nitrite-staging'].enabled).toBe(true);
  expect(values.collect.nitrite.enabled).toBe(false);
  expect(values.collect.nitrite.logs).toEqual(['tin', 'helium']);
});

test('the app is the last wave of root; inside, what collects comes first and Grafana last: a broken sign-in holds up nothing', () => {
  const others = ['dev.yaml', 'dev-ingress.yaml', 'nitrite-staging.yaml'].flatMap((f) => docsOf(read(`gitops/clusters/raichu-emerald/${f}`)));
  const wave = (d: any) => Number(d.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
  expect(wave(app)).toBe(Math.max(...others.filter((d) => d.kind === 'Application').map(wave)));
  expect(app.spec.destination.namespace).toBe(NS);
  for (const d of off) expect([idOf(d), wave(d) <= 0]).toEqual([idOf(d), true]);
  for (const d of docs.filter((x) => !off.some((y) => idOf(y) === idOf(x)) && !['Service', 'ConfigMap'].includes(x.kind))) expect([idOf(d), wave(d) >= 4]).toEqual([idOf(d), true]);
  // a disk waits for its pod: in an earlier wave it would wait for ever
  for (const d of docs.filter((x) => (x.kind === 'PersistentVolumeClaim' && x.metadata.name === 'grafana') || /^grafana\.integreatly/.test(x.apiVersion) || idOf(x) === 'ExternalSecret/monitoring/grafana-login')) expect([idOf(d), wave(d)]).toEqual([idOf(d), 6]);
});

describe.skipIf(!on)('rendered', () => {
  const pods = podsOf(docs);

  test('Grafana is switched ON in git; switched off again: no Grafana, nothing public, nothing that waits', () => {
    expect(values.grafana.enabled).toBe(true);
    expect(podsOf(off).map((p) => p.name).sort()).toEqual(['alloy', 'grafana-operator', 'kube-state-metrics', 'victoria-logs', 'victoria-metrics']);
    expect(off.filter((d) => String(d.apiVersion).startsWith('grafana.integreatly.org') || d.kind === 'Ingress')).toEqual([]);
    expect(JSON.stringify(off)).not.toMatch(/grafana-logto-app|aws-ssm/);
    expect(off.filter((d) => d.kind === 'PersistentVolumeClaim').map((d) => d.metadata.name)).not.toContain('grafana'); // it would wait for its pod
  });

  test('a change of the front door or of the sign-in never restarts Alloy: its fingerprint is made of its own files', () => {
    expect(read('gitops/charts/monitoring/templates/alloy.yaml')).toContain('.Files.Glob "files/{alloy,queries,database}/**"');
    const sum = (list: any[]) => get('StatefulSet', 'alloy', list).spec.template.metadata.annotations['checksum/config'];
    expect(sum(helm('grafana.enabled=true', 'grafana.host=other.example.com'))).toBe(sum(today));
  });

  test('seven pods, one of each', () => {
    expect(pods.map((p) => p.name).sort()).toEqual(['alloy', 'grafana', 'grafana-front', 'grafana-operator', 'kube-state-metrics', 'victoria-logs', 'victoria-metrics']);
    for (const d of docs.filter((x) => ['Deployment', 'StatefulSet'].includes(x.kind))) expect([d.metadata.name, d.spec.replicas]).toEqual([d.metadata.name, 1]);
    expect(get('Grafana', 'grafana').spec.deployment.spec.replicas).toBe(1);
  });

  test("only on staging's spot servers: never production's, never the pinned ones", () => {
    const pools = ['nodepool', 'spot', 'pinned', 'own-address', 'dev']
      .map((f) => `gitops/platform/nodes/${f}.yaml`)
      .filter((f) => existsSync(join(root, f)))
      .flatMap((f) => docsOf(read(f)))
      .filter((d) => d.kind === 'NodePool');
    const allowed = (spec: any) =>
      pools
        .filter((p) => {
          const labels = { ...p.spec.template.metadata?.labels, 'karpenter.sh/nodepool': p.metadata.name };
          const chosen = Object.entries(spec.nodeSelector ?? {}).every(([k, v]) => labels[k] === v);
          const taints = p.spec.template.spec.taints ?? [];
          return chosen && taints.every((t: any) => (spec.tolerations ?? []).some((o: any) => o.key === t.key && o.value === t.value && o.effect === t.effect));
        })
        .map((p) => p.metadata.name);
    expect(pools.length).toBeGreaterThanOrEqual(3);
    for (const p of pods) expect({ pod: p.name, pools: allowed(p.spec) }).toEqual({ pod: p.name, pools: ['nitrite-spot'] });
  });

  test('small, locked down, versions pinned', () => {
    for (const p of pods) {
      for (const c of p.spec.containers) {
        const what = `${p.name}/${c.name}`;
        expect([what, Boolean(c.resources.requests.cpu && c.resources.requests.memory && c.resources.limits.memory)]).toEqual([what, true]);
        if (p.kind === 'Grafana') continue; // image and security context: the operator's
        // by digest too: Alloy holds the caches' passwords and sees every log line (the operator's image: its chart)
        expect([what, /^[a-z][\w./-]*:v?\d+\.\d+\.\d+(-[a-z-]+)?(@sha256:[0-9a-f]{64})?$/.test(c.image)]).toEqual([what, true]);
        if (p.name !== 'grafana-operator') expect(c.image).toContain('@sha256:');
        expect([what, c.securityContext.readOnlyRootFilesystem, c.securityContext.allowPrivilegeEscalation]).toEqual([what, true, false]);
      }
    }
    expect(get('Grafana', 'grafana').spec.version).toMatch(/^\d+\.\d+\.\d+$/);
    const mem = pods.reduce((s, p) => s + p.spec.containers.reduce((x: number, c: any) => x + parseInt(c.resources.requests.memory), 0), 0);
    expect(mem).toBeLessThanOrEqual(896); // the plan's 880 Mi + the front door's 16
  });

  test('the stores and Grafana are not moved to save money; nothing with a disk ever runs twice', () => {
    for (const name of ['victoria-metrics', 'victoria-logs', 'grafana']) expect(pods.find((p) => p.name === name)!.meta.annotations['karpenter.sh/do-not-disrupt']).toBe('true');
    for (const name of ['victoria-metrics', 'victoria-logs', 'alloy']) expect(get('StatefulSet', name)).toBeTruthy();
    expect(get('Grafana', 'grafana').spec.deployment.spec.strategy.type).toBe('Recreate');
  });

  test('disks: 32 GB together, and Argo CD never deletes one', () => {
    const pvcs = docs.filter((d) => d.kind === 'PersistentVolumeClaim');
    expect(Object.fromEntries(pvcs.map((d) => [d.metadata.name, d.spec.resources.requests.storage]))).toEqual({ alloy: '1Gi', grafana: '1Gi', 'victoria-logs': '20Gi', 'victoria-metrics': '10Gi' });
    for (const d of pvcs) expect(d.metadata.annotations['argocd.argoproj.io/sync-options']).toBe('Prune=false,Delete=false');
    const args = (n: string) => get('StatefulSet', n).spec.template.spec.containers[0].args;
    expect(args('victoria-metrics')).toContain('-retentionPeriod=30d');
    expect(args('victoria-logs')).toEqual(expect.arrayContaining(['-retentionPeriod=14d', '-retention.maxDiskSpaceUsageBytes=18GB']));
  });

  test('both stores and Alloy ask for a login; no secret value is in git', () => {
    for (const n of ['victoria-metrics', 'victoria-logs']) {
      const c = get('StatefulSet', n).spec.template.spec.containers[0];
      // without the NAME the store asks for no login at all
      expect(c.args).toEqual(expect.arrayContaining(['-httpAuth.username=monitoring', '-httpAuth.password=%{PASSWORD}']));
      expect(c.env.map((e: any) => [e.name, e.value, e.valueFrom.secretKeyRef.name])).toEqual([['PASSWORD', undefined, 'monitoring-logins']]);
    }
    // a password never stands in a pod in plain text
    for (const p of pods) for (const c of p.spec.containers) for (const e of c.env ?? []) if (/PASSWORD|TOKEN|SECRET|ADMIN|^CACHE_|CLIENT_ID/.test(e.name)) expect([p.name, e.name, e.value, Boolean(e.valueFrom?.secretKeyRef)]).toEqual([p.name, e.name, undefined, true]);
    const env = Object.fromEntries(get('Grafana', 'grafana').spec.deployment.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.valueFrom?.secretKeyRef?.key]));
    expect([env.GF_SECURITY_ADMIN_USER, env.GF_SECURITY_ADMIN_PASSWORD]).toEqual(['GRAFANA_ADMIN_USER', 'GRAFANA_ADMIN_PASSWORD']);
    const cfg = get('ConfigMap', 'alloy').data['collect.tpl.alloy'];
    expect(cfg).toMatch(/auth \{\s+basic \{\s+username = "monitoring"\s+password = sys\.env\("ALLOY_PASSWORD"\)/);
    // the one Secret in the chart is empty: the sign-in Job fills it (monitoring-front.test.ts)
    expect(docs.filter((d) => d.kind === 'Secret').map((d) => [d.metadata.name, d.data, d.stringData])).toEqual([['grafana-logto-app', undefined, undefined]]);
    expect(get('ExternalSecret', 'monitoring-logins').spec.refreshPolicy).toBe('CreatedOnce');
    expect([get('ExternalSecret', 'grafana-login').spec.secretStoreRef.name, get('ExternalSecret', 'grafana-login').spec.data]).toEqual(['nitrite-staging', [
      { secretKey: 'GRAFANA_APP_ID', remoteRef: { key: 'grafana-logto-app', property: 'GRAFANA_APP_ID' } },
      { secretKey: 'GRAFANA_APP_SECRET', remoteRef: { key: 'grafana-logto-app', property: 'GRAFANA_APP_SECRET' } },
    ]]);
    // SSM is asked for ONE value while the alarms are off: the KTMB wallet limit (alarm 5b shows in Grafana). The three addresses of the
    // alarms are asked only with alarms.send (monitoring-alarms.test.ts). The store sits in wave 5 (>= 4 like the rest of Grafana's
    // side): a SSM that does not answer holds up no store and no collector, only its own ExternalSecret in the last wave
    const stores = docs.filter((d) => d.metadata.name === 'aws-ssm');
    expect(stores.map((d) => d.kind)).toEqual(['SecretStore']);
    const asked = docs.filter((d) => d.kind === 'ExternalSecret' && d.spec.secretStoreRef?.name === 'aws-ssm');
    expect(asked.flatMap((d) => d.spec.data.map((x: any) => x.remoteRef.key))).toEqual(['KTMB_WALLET_LIMIT']);
    for (const k of ['ALARM_WEBHOOK_URL', 'ALARM_MESSAGE_URL', 'ALARM_SIGN_OF_LIFE_URL']) expect(JSON.stringify(docs)).not.toContain(k);
    const waveOf = (d: any) => Number(d.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
    for (const e of asked) expect([e.metadata.name, waveOf(stores[0]) < waveOf(e)]).toEqual([e.metadata.name, true]);
  });

  // ---- the way of a line and of a number
  const alloy = () => Object.values(get('ConfigMap', 'alloy').data).join('\n') as string;
  /** one component of Alloy, by its first line */
  const part = (head: string) => {
    const text = alloy();
    const from = text.indexOf(`${head} {`);
    expect([head, from >= 0]).toEqual([head, true]);
    return text.slice(from, text.indexOf('\n}', from) + 2);
  };
  const usedIn = (receiver: string) => [...alloy().matchAll(/^([a-z.]+ "\w+") \{$([\s\S]*?)^\}$/gm)].filter((m) => m[2]!.includes(receiver)).map((m) => m[1]);

  test('every log line goes through the privacy rules: one source, one way, one door to the store', () => {
    expect(alloy().match(/^loki\.source\.\S+ "\w+"/gm)).toEqual(['loki.source.kubernetes "pods"']);
    expect(part('loki.source.kubernetes "pods"')).toMatch(/forward_to = \[loki\.process\.redact\.receiver\]/);
    expect(usedIn('loki.process.redact.receiver')).toEqual(['loki.source.kubernetes "pods"']);
    expect(usedIn('loki.process.store.receiver')).toEqual(['loki.process "redact"']);
    expect(usedIn('loki.write.store.receiver')).toEqual(['loki.process "store"']);
  });

  test('never the log of a database', () => {
    expect(part('discovery.relabel "logs"')).toMatch(/rule \{[^}]*\s+action\s+= "drop"\s+source_labels = \["__meta_kubernetes_pod_labelpresent_cnpg_io_cluster"\]\s+regex\s+= "true"\s+\}/);
    expect(part('loki.source.kubernetes "pods"')).toMatch(/targets\s+= discovery\.relabel\.logs\.output/);
  });

  test('the last door: only numbers of a namespace that is switched on; nothing goes around it', () => {
    expect(part('prometheus.relabel "store"')).toMatch(/action\s+= "keep"\s+source_labels = \["namespace"\]\s+regex\s+= "nitrite-staging\|monitoring"/);
    expect(usedIn('prometheus.remote_write.store.receiver')).toEqual(['prometheus.relabel "store"']);
    expect(alloy().match(/^prometheus\.remote_write "\w+"/gm)).toEqual(['prometheus.remote_write "store"']);
  });

  test('Redis: lengths only, never a value; each queue is asked where it lives', () => {
    const readers = [...alloy().matchAll(/^prometheus\.exporter\.redis "(\w+)" \{$([\s\S]*?)^\}$/gm)];
    expect(readers.map((m) => [m[1], m[2]!.match(/check_single_keys\s+= (.*)/)![1]])).toEqual([
      ['nitrite_staging_state', '["recover","recover-feature","buyer-pending-release"]'],
      ['nitrite_staging_stream', '["terminator","reserver","ktmb-check"]'],
    ]);
    for (const m of readers) expect(m[2]).toMatch(/export_key_values\s+= false/);
  });

  test('Alloy: its counters are read every 5 seconds (what is not read yet is lost when it stops), one CPU at most', () => {
    expect(part('prometheus.scrape "alloy"')).toMatch(/scrape_interval\s+= "5s"/);
    expect(pods.find((p) => p.name === 'alloy')!.spec.containers[0].resources.limits.cpu).toBe('1');
  });

  test('CPU and memory of the pods: every 15 seconds (a pollee lives 125), from the same servers as the disks', () => {
    const usage = part('prometheus.scrape "usage"');
    expect(usage).toMatch(/metrics_path\s+= "\/metrics\/cadvisor"/);
    expect(usage).toMatch(/scrape_interval\s+= "15s"/);
    expect(['usage', 'servers'].map((s) => part(`prometheus.scrape "${s}"`).match(/targets\s+= (.*)/)![1])).toEqual(['discovery.relabel.servers.output', 'discovery.relabel.servers.output']);
  });

  test('Alloy keeps its place in the logs on its disk, and is not moved to save money', () => {
    const a = pods.find((p) => p.name === 'alloy')!;
    expect(a.spec.containers[0].args).toContain('--storage.path=/data');
    expect(a.spec.containers[0].volumeMounts).toContainEqual({ name: 'data', mountPath: '/data' });
    expect(a.spec.volumes).toContainEqual({ name: 'data', persistentVolumeClaim: { claimName: 'alloy' } });
    expect(a.meta.annotations['karpenter.sh/do-not-disrupt']).toBe('true');
  });

  // ---- rights
  const rules = (list: any[], ns: string) =>
    list.filter((d) => d.kind === 'Role' && nsOf(d) === ns).flatMap((d) => d.rules.map((r: any) => ({ role: d.metadata.name, ...r })));

  test('nothing at all in production\'s namespace, nothing in dev\'s, and nothing names them for collection', () => {
    expect([...new Set(docs.filter((d) => d.metadata).map(nsOf))].sort()).toEqual(['monitoring', 'nitrite-staging']);
    const cfg = Object.values(get('ConfigMap', 'alloy').data).join('\n');
    expect(cfg).toContain('names = ["nitrite-staging"]');
    expect(cfg).not.toMatch(/"nitrite"|\.nitrite\.svc|https:\/\/(api\.|auth\.)?snatcherseal\.com|nitrite-dev/);
    expect(cfg).toMatch(/karpenter_sh_capacity_type"\]\s+regex\s+= "spot"/); // the disks of production's servers are not asked for either
    expect(get('Deployment', 'kube-state-metrics').spec.template.spec.containers[0].args).toContain('--namespaces=nitrite-staging,monitoring');
  });

  test('rights in staging: Alloy reads pods and their logs, kube-state-metrics lists objects, external-secrets four named Secrets, the sign-in Job one', () => {
    expect(rules(docs, 'nitrite-staging')).toEqual([
      { role: 'monitoring-alloy', apiGroups: [''], resources: ['pods'], verbs: ['get', 'list', 'watch'] },
      { role: 'monitoring-alloy', apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: [''], resources: ['pods', 'persistentvolumeclaims'], verbs: ['list', 'watch'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: ['list', 'watch'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: ['apps'], resources: ['deployments', 'statefulsets'], verbs: ['list', 'watch'] },
      { role: 'monitoring-eso-reader', apiGroups: [''], resources: ['secrets'], resourceNames: ['nitrite-cache-passwords', 'nitrite-statecache-password', 'monitoring-maindb-role', 'grafana-logto-app'], verbs: ['get'] },
      { role: 'monitoring-eso-reader', apiGroups: ['authorization.k8s.io'], resources: ['selfsubjectrulesreviews'], verbs: ['create'] },
      { role: 'grafana-sign-in-app', apiGroups: [''], resources: ['secrets'], resourceNames: ['grafana-logto-app'], verbs: ['get', 'patch'] },
    ]);
    // switched off, nobody reads the sign-in's Secret
    expect(JSON.stringify(rules(off, 'nitrite-staging'))).not.toContain('grafana-logto-app');
    // no pod runs with the account that may read those Secrets
    expect(pods.map((p) => p.spec.serviceAccountName)).not.toContain('eso-reader');
  });

  test('cluster-wide: only the servers\' list and their numbers (never nodes/proxy); the Grafana operator stays in its namespace', () => {
    const wide = docs.filter((d) => d.kind === 'ClusterRole');
    expect(wide.map((d) => [d.metadata.name, d.rules])).toEqual([
      ['monitoring-alloy-disks', [{ apiGroups: [''], resources: ['nodes'], verbs: ['get', 'list', 'watch'] }, { apiGroups: [''], resources: ['nodes/metrics'], verbs: ['get'] }]],
    ]);
    // who gets which rights: this list and no other
    expect(docs.filter((d) => ['ClusterRoleBinding', 'RoleBinding'].includes(d.kind)).map((d) => [d.kind, nsOf(d), d.roleRef.kind, d.roleRef.name, d.subjects.map((x: any) => x.name).join()]).sort()).toEqual([
      ['ClusterRoleBinding', 'monitoring', 'ClusterRole', 'monitoring-alloy-disks', 'alloy'],
      ['RoleBinding', 'monitoring', 'Role', 'grafana-operator', 'grafana-operator'],
      ['RoleBinding', 'monitoring', 'Role', 'monitoring-kube-state-metrics', 'kube-state-metrics'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'grafana-sign-in-app', 'grafana-sign-in-app'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-alloy', 'alloy'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-eso-reader', 'eso-reader'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-kube-state-metrics', 'kube-state-metrics'],
    ]);
    const env = get('Deployment', 'grafana-operator').spec.template.spec.containers[0].env;
    expect(env.find((e: any) => e.name === 'WATCH_NAMESPACE').value).toBe(NS);
  });

  // ---- the way in
  test('one public address, and it leads to the front door only (monitoring-front.test.ts)', () => {
    expect(docs.filter((d) => d.kind === 'Ingress').map((d) => d.spec.rules.map((r: any) => [r.host, r.http.paths.map((p: any) => p.backend.service.name)]))).toEqual([[['grafana.snatcherseal.com', ['grafana-front']]]]);
    for (const s of docs.filter((d) => d.kind === 'Service')) expect([s.metadata.name, s.spec.type ?? 'ClusterIP']).toEqual([s.metadata.name, 'ClusterIP']);
    // the front door finds Grafana by these labels
    expect(get('Grafana', 'grafana').spec.deployment.spec.template.metadata.labels).toMatchObject(get('Service', 'grafana-behind-front').spec.selector);
    expect(JSON.stringify(docs)).not.toMatch(/cloudflared/i);
  });

  test('people: our own sign-in and nothing else (who gets in is tried in the real Grafana: monitoring-login.test.ts)', () => {
    const g = get('Grafana', 'grafana').spec;
    expect(Object.keys(g.config).filter((s) => s.startsWith('auth.')).sort()).toEqual(['auth.anonymous', 'auth.basic', 'auth.generic_oauth']);
    const o = g.config['auth.generic_oauth'];
    expect([o.auth_url, o.token_url, o.api_url].map((u: string) => u.replace(`https://${values.grafana.signIn.host}`, ''))).toEqual(['/oidc/auth', '/oidc/token', '/oidc/me']);
    expect(o.tls_skip_verify_insecure).toBeUndefined();
    // both values from the Secret and NOT optional: without them the pod does not start
    const env = Object.fromEntries(g.deployment.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.valueFrom?.secretKeyRef]));
    expect([env.GF_AUTH_GENERIC_OAUTH_CLIENT_ID, env.GF_AUTH_GENERIC_OAUTH_CLIENT_SECRET]).toEqual([{ name: 'grafana-login', key: 'GRAFANA_APP_ID' }, { name: 'grafana-login', key: 'GRAFANA_APP_SECRET' }]);
    expect(g.config.security.disable_brute_force_login_protection).toBe('false');
    expect(g.config.unified_alerting.enabled).toBe('true');
  });

  test('Grafana loads no plugin without a fixed version and starts only our two data sources', () => {
    const g = get('Grafana', 'grafana').spec;
    expect(g.config.plugins.preinstall_auto_update).toBe('false');
    const off = g.config.plugins.disable_plugins.split(',');
    for (const p of ['grafana-assistantonboarding-app', 'grafana-lokiexplore-app', 'grafana-metricsdrilldown-app', 'grafana-postgresql-datasource', 'elasticsearch', 'stackdriver']) expect(off).toContain(p);
    for (const p of ['prometheus', 'victoriametrics-logs-datasource']) expect(off).not.toContain(p);
    const env = g.deployment.spec.template.spec.containers[0].env.find((e: any) => e.name === 'GF_PLUGINS_PREINSTALL_SYNC');
    expect(env.value).toMatch(/^victoriametrics-logs-datasource@\d+\.\d+\.\d+$/);
  });

  test('no address of a person in the chart', () => {
    expect(docs.map((d) => JSON.stringify(d)).join('\n').match(/[\w.+-]+@[\w-]+\.[a-z]{2,}/gi) ?? []).toEqual([]);
  });

  test("production's switch, turned on for a look: its rights and collection appear, zinc's logs do not", () => {
    const both = helm('collect.nitrite.enabled=true');
    expect(rules(both, 'nitrite').map((r) => [r.role, r.resources, r.resourceNames])).toEqual([
      ['monitoring-alloy', ['pods'], undefined],
      ['monitoring-alloy', ['pods/log'], undefined],
      ['monitoring-kube-state-metrics', ['pods', 'persistentvolumeclaims'], undefined],
      ['monitoring-kube-state-metrics', ['jobs', 'cronjobs'], undefined],
      ['monitoring-kube-state-metrics', ['deployments', 'statefulsets'], undefined],
      ['monitoring-eso-reader', ['secrets'], ['nitrite-cache-passwords', 'nitrite-statecache-password', 'monitoring-maindb-role']],
      ['monitoring-eso-reader', ['selfsubjectrulesreviews'], undefined],
    ]);
    const cfg = get('ConfigMap', 'alloy', both).data['collect.tpl.alloy'];
    expect(cfg).toContain('regex         = "nitrite;(tin|helium)|nitrite-staging;(tin|helium|zinc|argon|lithium|quote)"');
    expect(cfg).toContain('names = ["nitrite","nitrite-staging"]');
  });
});
