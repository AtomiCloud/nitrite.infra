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
/** the same with Grafana and the tunnel switched on: everything below looks at the whole set */
const docs = on ? [...today, ...helm('tunnel.enabled=true').filter((d) => !today.some((x) => idOf(x) === idOf(d)))] : [];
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

test('the app: last wave of root and no later wave inside, so a part that waits (Cloudflare\'s values) holds up nothing', () => {
  const others = ['dev.yaml', 'dev-ingress.yaml', 'nitrite-staging.yaml'].flatMap((f) => docsOf(read(`gitops/clusters/raichu-emerald/${f}`)));
  const wave = (d: any) => Number(d.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
  expect(wave(app)).toBe(Math.max(...others.filter((d) => d.kind === 'Application').map(wave)));
  expect(app.spec.destination.namespace).toBe(NS);
  for (const d of docs) expect(wave(d)).toBeLessThanOrEqual(0);
});

describe.skipIf(!on)('rendered', () => {
  const pods = podsOf(docs);

  test('Grafana and the tunnel are switched off until Cloudflare\'s values exist: nothing waits, nothing turns root red', () => {
    expect(values.tunnel.enabled).toBe(false);
    expect(podsOf(today).map((p) => p.name).sort()).toEqual(['alloy', 'grafana-operator', 'kube-state-metrics', 'victoria-logs', 'victoria-metrics']);
    expect(today.filter((d) => String(d.apiVersion).startsWith('grafana.integreatly.org'))).toEqual([]);
    expect(JSON.stringify(today)).not.toMatch(/CLOUDFLARED_TOKEN|CF_ACCESS|aws-ssm/);
    expect(today.filter((d) => d.kind === 'PersistentVolumeClaim').map((d) => d.metadata.name)).not.toContain('grafana'); // it would wait for its pod
  });

  test('seven pods, one of each', () => {
    expect(pods.map((p) => p.name).sort()).toEqual(['alloy', 'cloudflared', 'grafana', 'grafana-operator', 'kube-state-metrics', 'victoria-logs', 'victoria-metrics']);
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
        expect([what, /^[a-z][\w./-]*:v?\d+\.\d+\.\d+(@sha256:[0-9a-f]{64})?$/.test(c.image)]).toEqual([what, true]);
        if (p.name !== 'grafana-operator') expect(c.image).toContain('@sha256:');
        expect([what, c.securityContext.readOnlyRootFilesystem, c.securityContext.allowPrivilegeEscalation]).toEqual([what, true, false]);
      }
    }
    expect(get('Grafana', 'grafana').spec.version).toMatch(/^\d+\.\d+\.\d+$/);
    const mem = pods.reduce((s, p) => s + p.spec.containers.reduce((x: number, c: any) => x + parseInt(c.resources.requests.memory), 0), 0);
    expect(mem).toBeLessThanOrEqual(912); // the plan's 880 Mi + the tunnel's 32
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
    for (const p of pods) for (const c of p.spec.containers) for (const e of c.env ?? []) if (/PASSWORD|TOKEN|SECRET|ADMIN|^CACHE_|^CF_/.test(e.name)) expect([p.name, e.name, e.value, Boolean(e.valueFrom?.secretKeyRef)]).toEqual([p.name, e.name, undefined, true]);
    const env = Object.fromEntries(get('Grafana', 'grafana').spec.deployment.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.valueFrom?.secretKeyRef?.key]));
    expect([env.GF_SECURITY_ADMIN_USER, env.GF_SECURITY_ADMIN_PASSWORD]).toEqual(['GRAFANA_ADMIN_USER', 'GRAFANA_ADMIN_PASSWORD']);
    const cfg = get('ConfigMap', 'alloy').data['collect.tpl.alloy'];
    expect(cfg).toMatch(/auth \{\s+basic \{\s+username = "monitoring"\s+password = sys\.env\("ALLOY_PASSWORD"\)/);
    expect(docs.filter((d) => d.kind === 'Secret')).toEqual([]);
    expect(get('ExternalSecret', 'monitoring-logins').spec.refreshPolicy).toBe('CreatedOnce');
    expect(get('ExternalSecret', 'cloudflared').spec.data).toEqual([{ secretKey: 'TUNNEL_TOKEN', remoteRef: { key: 'CLOUDFLARED_TOKEN' } }]);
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

  test('rights in staging: Alloy reads pods and their logs, kube-state-metrics lists objects, external-secrets two named Secrets', () => {
    expect(rules(docs, 'nitrite-staging')).toEqual([
      { role: 'monitoring-alloy', apiGroups: [''], resources: ['pods'], verbs: ['get', 'list', 'watch'] },
      { role: 'monitoring-alloy', apiGroups: [''], resources: ['pods/log'], verbs: ['get'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: [''], resources: ['pods', 'persistentvolumeclaims'], verbs: ['list', 'watch'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: ['batch'], resources: ['jobs', 'cronjobs'], verbs: ['list', 'watch'] },
      { role: 'monitoring-kube-state-metrics', apiGroups: ['apps'], resources: ['deployments', 'statefulsets'], verbs: ['list', 'watch'] },
      { role: 'monitoring-eso-reader', apiGroups: [''], resources: ['secrets'], resourceNames: ['nitrite-cache-passwords', 'nitrite-statecache-password', 'monitoring-maindb-role'], verbs: ['get'] },
      { role: 'monitoring-eso-reader', apiGroups: ['authorization.k8s.io'], resources: ['selfsubjectrulesreviews'], verbs: ['create'] },
    ]);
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
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-alloy', 'alloy'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-eso-reader', 'eso-reader'],
      ['RoleBinding', 'nitrite-staging', 'Role', 'monitoring-kube-state-metrics', 'kube-state-metrics'],
    ]);
    const env = get('Deployment', 'grafana-operator').spec.template.spec.containers[0].env;
    expect(env.find((e: any) => e.name === 'WATCH_NAMESPACE').value).toBe(NS);
  });

  // ---- the way in
  test('no Ingress and no open Service: Grafana is reached through the tunnel only', () => {
    expect(docs.filter((d) => d.kind === 'Ingress')).toEqual([]);
    for (const s of docs.filter((d) => d.kind === 'Service')) expect([s.metadata.name, s.spec.type ?? 'ClusterIP']).toEqual([s.metadata.name, 'ClusterIP']);
    expect(docs.filter((d) => d.kind === 'Service').map((d) => d.metadata.name)).not.toContain('cloudflared');
    expect(get('Deployment', 'cloudflared').spec.template.spec.containers[0].args).toContain('--no-autoupdate');
  });

  test('Grafana checks the token of Cloudflare itself: key, issuer, audience; role Editor; no other way in for people', () => {
    const g = get('Grafana', 'grafana').spec;
    const jwt = g.config['auth.jwt'];
    expect(jwt.enabled).toBe('true');
    expect(jwt.header_name).toBe('Cf-Access-Jwt-Assertion');
    expect(jwt.jwk_set_url).toBe('$__env{CF_ACCESS_TEAM_URL}/cdn-cgi/access/certs');
    expect(JSON.parse(jwt.expect_claims)).toEqual({ iss: '$__env{CF_ACCESS_TEAM_URL}', aud: ['$__env{CF_ACCESS_AUD}'] });
    expect([jwt.role_attribute_path, jwt.role_attribute_strict, jwt.allow_assign_grafana_admin, jwt.url_login]).toEqual(["email && 'Editor'", 'true', 'false', 'false']);
    // both values from the Secret and NOT optional: without them the pod does not start
    const env = Object.fromEntries(g.deployment.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.valueFrom?.secretKeyRef]));
    for (const key of ['CF_ACCESS_TEAM_URL', 'CF_ACCESS_AUD']) expect(env[key]).toEqual({ name: 'grafana-login', key });
    expect(Object.keys(g.config).filter((s) => s.startsWith('auth.')).sort()).toEqual(['auth.anonymous', 'auth.basic', 'auth.jwt']);
    expect(g.config['auth.anonymous'].enabled).toBe('false');
    expect(g.config.users.allow_sign_up).toBe('false');
    expect(g.config.auth.disable_login_form).toBe('true');
    expect(g.config.security.disable_brute_force_login_protection).toBe('false');
    expect(g.config.unified_alerting.enabled).toBe('true');
    expect(g.config.metrics.enabled).toBe('false');
    expect(g.config.public_dashboards.enabled).toBe('false');
  });

  test('Grafana loads no plugin without a fixed version and starts only our two data sources', () => {
    const g = get('Grafana', 'grafana').spec;
    expect(g.config.plugins.preinstall_auto_update).toBe('false');
    const off = g.config.plugins.disable_plugins.split(',');
    for (const p of ['grafana-lokiexplore-app', 'grafana-metricsdrilldown-app', 'grafana-postgresql-datasource', 'elasticsearch', 'stackdriver']) expect(off).toContain(p);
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
