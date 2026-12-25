// CPU and memory of our pods: the REAL Alloy reads a made-up server (the page is built like the kubelet's
// /metrics/cadvisor, with its https and its token) and writes into a REAL VictoriaMetrics; then the two panels ask it.
// Changed for the test: the server's address, where the numbers go, and 1 second between readings in the place of 15.
//   RENDER_DIR=.render bun test gitops/monitoring-usage.test.ts     (needs docker; skipped without it, but never in CI)
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { files } from '../scripts/monitoring-dashboards';
import { docsOf } from '../scripts/render-envs';

const rendered = join(process.env.RENDER_DIR ?? '', 'monitoring/monitoring.yaml');
const sh = (...cmd: string[]) => Bun.spawnSync(cmd, { stdout: 'pipe', stderr: 'pipe' });
const run = Boolean(process.env.RENDER_DIR && existsSync(rendered)) && sh('docker', 'version').exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-usage: CI must run this test (needs docker)');
const values = Bun.YAML.parse(readFileSync(join(import.meta.dir, 'charts/monitoring/values.yaml'), 'utf8')) as any;
const names = { alloy: `monitoring-usage-alloy-${process.pid}`, store: `monitoring-usage-vm-${process.pid}` };

// ------------------------------------------------------------------ the made-up server
interface Pod { namespace: string; pod: string; container: string; cpus: number; mb: number; since: number }
const pods: Pod[] = [];
const start = (namespace: string, pod: string, container: string, cpus: number, mb: number) => (pods.push({ namespace, pod, container, cpus, mb, since: Date.now() }), pods.at(-1)!);
const page = () => {
  const now = Date.now();
  return `${pods.flatMap((p) => {
    // three rows per pod, as the real page has them: the sum of the pod, its empty frame, the container
    const rows = [
      { container: '', image: '', name: '', id: `/kubepods/${p.pod}`, share: 1.05 },
      { container: '', image: 'localhost/kubernetes/pause:0.1.0', name: 'f00d', id: `/kubepods/${p.pod}/f00d`, share: 0.05 },
      { container: p.container, image: 'example.com/x:1', name: 'cafe', id: `/kubepods/${p.pod}/cafe`, share: 1 },
    ];
    return rows.flatMap((r) => {
      const labels = `id="${r.id}",image="${r.image}",name="${r.name}",namespace="${p.namespace}",pod="${p.pod}"`;
      return [
        `container_cpu_usage_seconds_total{container="${r.container}",cpu="total",${labels}} ${((now - p.since) / 1000) * p.cpus * r.share} ${now}`,
        `container_memory_working_set_bytes{container="${r.container}",${labels}} ${p.mb * 1e6 * r.share} ${now}`,
        `container_memory_usage_bytes{container="${r.container}",${labels}} 1 ${now}`,
        `container_network_receive_bytes_total{container="${r.container}",interface="eth0",${labels}} 1 ${now}`,
      ];
    });
  }).join('\n')}\nmachine_cpu_cores{machine_id="x"} 2\n`;
};
const asked: [path: string, token: string | null][] = [];

let home = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let store = '';
const ask = async (query: string, more: Record<string, string> = {}): Promise<{ metric: Record<string, string>; value: number }[]> => {
  const r: any = await (await fetch(`${store}/api/v1/query`, { method: 'POST', body: new URLSearchParams({ query, ...more }) })).json();
  if (r.status !== 'success') throw new Error(r.error);
  return r.data.result.map((x: any) => ({ metric: x.metric, value: Number(x.value[1]) }));
};
const until = async (ok: () => Promise<boolean>, seconds = 30) => { for (let i = 0; i < seconds * 4; i++) { if (await ok()) return true; await Bun.sleep(250); } return false; };

beforeAll(async () => {
  if (!run) return;
  home = mkdtempSync(join(tmpdir(), 'usage-'));
  for (const sub of ['config', 'account']) mkdirSync(join(home, sub));
  const key = sh('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=made-up-server', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(home, 'key.pem'), '-out', join(home, 'account/ca.crt'));
  if (key.exitCode !== 0) throw new Error(key.stderr.toString());
  writeFileSync(join(home, 'account/token'), 'made-up-token');
  server = Bun.serve({
    port: 0, hostname: '127.0.0.1', tls: { key: readFileSync(join(home, 'key.pem')), cert: readFileSync(join(home, 'account/ca.crt')) },
    fetch(req) {
      asked.push([new URL(req.url).pathname, req.headers.get('authorization')]);
      return req.headers.get('authorization') === 'Bearer made-up-token' ? new Response(page(), { headers: { 'content-type': 'text/plain; version=0.0.4' } }) : new Response('', { status: 401 });
    },
  });
  const vm = sh('docker', 'run', '-d', '--name', names.store, '-p', '127.0.0.1::8428', values.victoriaMetrics.image, '-search.latencyOffset=0s');
  if (vm.exitCode !== 0) throw new Error(vm.stderr.toString());
  store = `http://127.0.0.1:${sh('docker', 'port', names.store, '8428/tcp').stdout.toString().trim().split('\n')[0]!.split(':').pop()}`;
  await until(() => fetch(`${store}/health`).then((r) => r.ok, () => false));

  const docs = docsOf(readFileSync(rendered, 'utf8'));
  const cfg = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy')!.data['collect.tpl.alloy'] as string;
  const part = (head: string) => cfg.match(new RegExp(`^${head.replaceAll('.', '\\.')} \\{$[\\s\\S]*?^\\}$`, 'm'))![0];
  const change = (text: string, from: string | RegExp, to: string) => { expect(text).toMatch(from); return text.replace(from, () => to); };
  let usage = change(part('prometheus.scrape "usage"'), 'discovery.relabel.servers.output', `[{"__address__" = "127.0.0.1:${server.port}"}]`);
  usage = change(usage, /scrape_interval\s+= "15s".*/, 'scrape_interval = "1s"\n\tscrape_timeout = "1s"');
  writeFileSync(join(home, 'config/usage.alloy'), [
    usage, part('prometheus.relabel "usage"'), part('prometheus.relabel "store"'),
    `prometheus.remote_write "store" {\n\tendpoint {\n\t\turl = "${store}/api/v1/write"\n\t}\n}`,
  ].join('\n\n'));
  for (const sub of ['.', 'config', 'account']) chmodSync(join(home, sub), 0o755);

  // names as Kubernetes makes them
  start('nitrite-staging', 'helium-pollee-dcmuh5h0e4ps73ehau2g-zgtpb', 'helium-pollee', 0.25, 40);
  start('nitrite-staging', 'helium-pollee-full-my2fzp83-10-265mj', 'helium-pollee', 0.5, 60);
  start('nitrite-staging', 'zinc-api-66c8947fbb-7h5t5', 'zinc', 0.1, 300);
  start('nitrite-staging', 'zinc-api-66c8947fbb-zzx64', 'zinc', 0.1, 300);
  for (const pod of ['nitrite-argon-58cdcc85b-8gfs8', 'lithium-66fcdf798f-fs8ns', 'lithium-maindb-1', 'lithium-migrate-8a734da6e440-xg4x6', 'helium-scheduler-29969490-hqdpn', 'tin-cdc-7cb84cb57c-f6cdc', 'tin-livecache-0', 'quote-86df66989f-zjg5g', 'quote-store-1', 'zinc-migration-68n4h', 'alone']) start('nitrite-staging', pod, 'x', 0, 1);
  start('monitoring', 'alloy-0', 'alloy', 0.1, 200);
  start('kube-system', 'coredns-5b9cd66678-rb2sx', 'coredns', 0.1, 50);
  start('nitrite', 'zinc-api-548fdfd78f-x89gc', 'zinc', 0.1, 300); // production is switched off

  const free = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
  const port = free.port;
  await free.stop(true);
  const { image } = docs.find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy')!.spec.template.spec.containers[0];
  const up = sh('docker', 'run', '-d', '--name', names.alloy, '--network', 'host', '-v', `${home}/config:/etc/alloy:ro`, '-v', `${home}/account:/var/run/secrets/kubernetes.io/serviceaccount:ro`, image, 'run', '/etc/alloy', '--storage.path=/tmp/data', `--server.http.listen-addr=127.0.0.1:${port}`, '--disable-reporting');
  if (up.exitCode !== 0) throw new Error(up.stderr.toString());
  if (!(await until(async () => (await ask('container_memory_working_set_bytes')).length > 10))) throw new Error(`no numbers: ${sh('docker', 'logs', '--tail', '10', names.alloy).stderr}`);
}, 90_000);
afterAll(() => {
  if (!run) return;
  sh('docker', 'rm', '-f', '-v', ...Object.values(names));
  server?.stop(true);
  if (home) rmSync(home, { recursive: true, force: true });
});

describe.skipIf(!run)('the real Alloy and the real store', () => {
  test('it reads the kubelet\'s page of containers, with its own token', () => {
    expect([...new Set(asked.map(([path]) => path))]).toEqual(['/metrics/cadvisor']);
    expect(asked.every(([, token]) => token === 'Bearer made-up-token')).toBe(true);
  });

  test('only two numbers, only our namespaces, one row per container, and the service from the name of the pod', async () => {
    const rows = await ask('{__name__=~".+"}');
    expect([...new Set(rows.map((r) => r.metric.__name__))].sort()).toEqual(['container_cpu_usage_seconds_total', 'container_memory_working_set_bytes']);
    expect([...new Set(rows.flatMap((r) => Object.keys(r.metric)))].sort()).toEqual(['__name__', 'container', 'namespace', 'pod', 'service']);
    const memory = rows.filter((r) => r.metric.__name__ === 'container_memory_working_set_bytes').map((r) => `${r.metric.namespace} ${r.metric.pod} = ${r.metric.service}`).sort();
    expect(memory).toEqual([
      'monitoring alloy-0 = alloy',
      'nitrite-staging alone = alone',
      'nitrite-staging helium-pollee-dcmuh5h0e4ps73ehau2g-zgtpb = helium-pollee',
      'nitrite-staging helium-pollee-full-my2fzp83-10-265mj = helium-pollee',
      'nitrite-staging helium-scheduler-29969490-hqdpn = helium-scheduler',
      'nitrite-staging lithium-66fcdf798f-fs8ns = lithium',
      'nitrite-staging lithium-maindb-1 = lithium-maindb',
      'nitrite-staging lithium-migrate-8a734da6e440-xg4x6 = lithium-migrate',
      'nitrite-staging nitrite-argon-58cdcc85b-8gfs8 = nitrite-argon',
      'nitrite-staging quote-86df66989f-zjg5g = quote',
      'nitrite-staging quote-store-1 = quote-store',
      'nitrite-staging tin-cdc-7cb84cb57c-f6cdc = tin-cdc',
      'nitrite-staging tin-livecache-0 = tin-livecache',
      'nitrite-staging zinc-api-66c8947fbb-7h5t5 = zinc-api',
      'nitrite-staging zinc-api-66c8947fbb-zzx64 = zinc-api',
      'nitrite-staging zinc-migration-68n4h = zinc-migration',
    ]);
  });

  const panel = (title: string) => JSON.parse(files()['website-and-pods.json']!).panels.find((p: any) => p.title === title).targets.map((t: any) => t.expr.replaceAll('$namespace', 'nitrite-staging')) as [string, string];
  const byService = async (query: string, more = {}) => Object.fromEntries((await ask(query, more)).map((r) => [r.metric.service, r.value]));

  test('the panels say what the pods really used', async () => {
    // the pods count from 0, so the last total of each one is what it used; the same moment for both questions
    const total = async (service: string, more = {}) => (await ask(`sum(container_cpu_usage_seconds_total{service="${service}"})`, more))[0]!.value;
    expect(await until(async () => (await total('helium-pollee')) > 10, 40)).toBe(true); // Alloy sends in batches, some seconds late
    const [cpu, cpuOne] = panel('CPU, by service');
    const time = { time: String(Date.now() / 1000) };
    const used = await byService(cpu!, time);
    for (const service of ['helium-pollee', 'zinc-api']) expect(used[service]! * 300).toBeCloseTo(await total(service, time), 1);
    expect((await ask(cpuOne!))[0]!.value).toBeCloseTo(0.5, 1);
    const [memory, memoryOne] = panel('Memory, by service');
    const held = await byService(memory!);
    expect([held['helium-pollee'], held['zinc-api'], (await ask(memoryOne!))[0]!.value]).toEqual([100e6, 600e6, 60e6]);
    expect(Object.keys(held).length).toBe(9); // the 8 biggest and all others
    expect(held['all others']).toBeGreaterThan(0);
  }, 60_000);

  test('a pod that ended is out of the sum at once, also when somebody looks at a whole week', async () => {
    const [memory] = panel('Memory, by service');
    const week = { step: '864s' }; // 7 days on 700 points
    const ended = pods.splice(pods.findIndex((p) => p.pod.startsWith('helium-pollee-full')), 1)[0]!;
    start('nitrite-staging', 'helium-pollee-dcmui3h0e4ps73ehau3g-tfr46', 'helium-pollee', 0.25, 40);
    expect(await until(async () => (await byService(memory!))['helium-pollee'] === 80e6, 25)).toBe(true);
    expect((await byService(memory!, week))['helium-pollee']).toBe(80e6);
    expect((await ask(`container_memory_working_set_bytes{pod="${ended.pod}"}`, week)).length).toBe(0);
    // what it was is not lost
    expect((await ask(panel('Memory, by service')[1]!))[0]!.value).toBe(60e6);
  }, 60_000);
});
