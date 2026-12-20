// PII + secrets never leave the cluster (gasper's rule for the staging telemetry collector).
//
// Takes the Alloy config the k8s-monitoring chart ACTUALLY renders for staging (RENDER_DIR, from
// scripts/render-envs.ts), cuts out our two redaction components (the pod-logs `loki.process "pod_logs"`
// and the OTLP `otelcol.processor.transform "default"` -> `otelcol.processor.filter "default"` chain), wires them to local inputs/outputs, runs them in
// the real grafana/alloy image the collector pins, feeds one sample of every kind, and fails if any
// original secret / PII string reaches the output (or a placeholder is missing).
//
//   bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test ./gitops/telemetry-redaction.test.ts
//
// Needs docker; skipped (with a note) when docker or RENDER_DIR is missing. CI has both.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const R = process.env.RENDER_DIR;
const RENDERED = R ? join(R, 'staging', 'nitrite-staging-telemetry.yaml') : '';
const hasDocker = Bun.spawnSync(['docker', 'version', '--format', '{{.Server.Version}}'], { stdout: 'pipe', stderr: 'pipe' }).exitCode === 0;
const run = Boolean(R && existsSync(RENDERED) && hasDocker);
if (!run && process.env.CI) throw new Error('telemetry-redaction: CI must run this test (needs RENDER_DIR + docker)');
if (!run) console.warn('telemetry-redaction: skipped (needs RENDER_DIR with the staging render AND docker)');

/** The whole `<header> { ... }` component starting at `header`, brace-matched outside strings. */
function component(cfg: string, header: string): string {
  const start = cfg.indexOf(header);
  if (start < 0) throw new Error(`rendered config has no ${header}`);
  let depth = 0;
  let inStr: string | null = null;
  for (let i = cfg.indexOf('{', start); i < cfg.length; i++) {
    const c = cfg[i]!;
    if (inStr) {
      if (c === '\\') i++;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === '`') inStr = c;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return cfg.slice(start, i + 1);
  }
  throw new Error(`unbalanced ${header}`);
}

/** Replace the LAST top-level `output { ... }` block of an otelcol component. */
function withOutput(comp: string, output: string): string {
  const at = comp.lastIndexOf('output {');
  const block = component(comp.slice(at), 'output {');
  return comp.slice(0, at) + output + comp.slice(at + block.length);
}

// One sample of every kind. `secret` must vanish; `marker` must appear (proves the line got through).
const LOG_CASES = [
  { kind: 'authorization header', line: 'GET /api/v1/bookings Authorization: Bearer abcSECRETtoken12345', secret: 'abcSECRETtoken12345', marker: 'GET /api/v1/bookings' },
  { kind: 'email (JSON)', line: '{"level":"info","email":"jane.doe@example.com","msg":"user signed in"}', secret: 'jane.doe@example.com', marker: 'user signed in' },
  { kind: 'phone (MY, spaced)', line: 'profile phone +60 12-345 6789 updated', secret: '345 6789', marker: 'profile phone' },
  { kind: 'phone (MY, plain mobile)', line: 'sms to 0123456789 queued', secret: '0123456789', marker: 'queued' },
  { kind: 'card number', line: 'charge card 4111 1111 1111 1111 approved', secret: '4111 1111 1111', marker: 'approved' },
  { kind: 'password', line: 'login attempt password=Hunter2pass! failed', secret: 'Hunter2pass', marker: 'login attempt' },
  { kind: 'cookie (whole header)', line: 'req 42 Cookie: session=s3ssi0nCOOKIEvalue; csrf=SECONDcookieVAL', secret: 'SECONDcookieVAL', marker: 'req 42' },
  { kind: 'set-cookie', line: 'resp 43 Set-Cookie: session=s3ssi0nCOOKIEvalue; Path=/', secret: 's3ssi0nCOOKIEvalue', marker: 'resp 43' },
  { kind: 'quoted password with spaces (JSON)', line: '{"user":"quotedcase1","password":"correct horse battery"}', secret: 'correct horse', marker: 'quotedcase1' },
  { kind: 'Logto verification code', line: 'sent verification code 482913 to user', secret: '482913', marker: 'to user' },
  { kind: 'JWT', line: 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U seen', secret: 'eyJhbGciOiJIUzI1NiJ9', marker: 'seen' },
  { kind: 'passenger name (JSON)', line: '{"passenger_name":"Ali bin Abu","seat":"A1"}', secret: 'Ali bin Abu', marker: 'seat' },
  { kind: 'bare name field (JSON)', line: '{"name":"Siti Nurhaliza","plan":"barecase2"}', secret: 'Siti Nurhaliza', marker: 'barecase2' },
  { kind: 'password in JSON-in-JSON (escaped quotes)', line: '{"msg":"body={\"password\":\"p@ss \\\"w0rd\"}","tag":"escapedcase3"}', secret: 'p@ss', marker: 'escapedcase' },
  { kind: 'passport number', line: 'passport A12345678 checked at counter', secret: 'A12345678', marker: 'checked at counter' },
  { kind: 'client secret', line: 'config client_secret: skLIVEabcdef123456 loaded', secret: 'skLIVEabcdef123456', marker: 'loaded' },
  { kind: 'airwallex api key', line: 'airwallex api_key=awxKEY987654321 ok', secret: 'awxKEY987654321', marker: 'ok' },
] as const;
// Ordinary lines must survive (no over-redaction of ids, durations, timestamps).
const KEEP = 'booking 550e8400-e29b-41d4-a716-446655440000 confirmed in 120ms at 1797739031';

const OTLP_SECRETS = ['RAWSQLVALUE', 'QUERYSECRET', 'STATUSMAIL@example.com', 'resmail@example.com', 'dpmail@example.com', 'RESTOKEN123', 'SPANCODE999', 'COOKIESPAN', 'dbuser@example.com', 'evt@example.com'];

let out = '';
let dir = '';
const name = `telemetry-redact-test-${process.pid}`;

beforeAll(async () => {
  if (!run) return;
  const cm = docsOf(readFileSync(RENDERED, 'utf8')).find((d: any) => d?.kind === 'ConfigMap' && d.data?.['config.alloy']?.includes('loki.process "pod_logs"'));
  const cfg: string = cm.data['config.alloy'];
  const pods = component(cfg, 'loki.process "pod_logs"').replace(/forward_to\s*=\s*(?:argument\.[a-z_]+\.value|\[[^\]]*\])/, 'forward_to = [loki.echo.out.receiver]');
  // NO OTLP logs path may exist (apps log to stdout, redacted above).
  expect(component(cfg, 'otelcol.receiver.otlp "receiver"')).not.toMatch(/logs\s*=/);
  // transform (redaction, fail-closed) -> filter (keep-list, namespace) as rendered; filter output -> debug
  const otlp =
    component(cfg, 'otelcol.processor.transform "default"') +
    '\n' +
    withOutput(component(cfg, 'otelcol.processor.filter "default"'), 'output {\n  metrics = [otelcol.exporter.debug.out.input]\n  traces = [otelcol.exporter.debug.out.input]\n}');
  // The alloy image (pinned in values/telemetry.yaml).
  const tag = /image:\s*\n\s*tag:\s*(v[\d.]+)/.exec(readFileSync(join(import.meta.dir, 'nitrite-staging/values/telemetry.yaml'), 'utf8'))![1];
  dir = mkdtempSync(join(tmpdir(), 'tel-redact-'));
  writeFileSync(join(dir, 'in.log'), [...LOG_CASES.map((c) => c.line), KEEP].join('\n') + '\n');
  writeFileSync(
    join(dir, 'config.alloy'),
    `local.file_match "in" {
  path_targets = [{"__path__" = "/work/in.log", "job" = "redact-test", "tmp_container_runtime" = "none"}]
}
loki.source.file "in" {
  targets       = local.file_match.in.targets
  forward_to    = [loki.process.pod_logs.receiver]
  tail_from_end = false
}
${pods}
loki.echo "out" {}
otelcol.receiver.otlp "in" {
  http {
    endpoint = "0.0.0.0:4318"
  }
  output {
    metrics = [otelcol.processor.transform.default.input]
    traces  = [otelcol.processor.transform.default.input]
  }
}
${otlp}
otelcol.exporter.debug "out" {
  verbosity = "detailed"
}
`,
  );
  const started = Bun.spawnSync(
    ['docker', 'run', '-d', ...(process.env.TEL_KEEP ? [] : ['--rm']), '--name', name, '-v', `${dir}:/work:ro`, '-p', '127.0.0.1::4318', `grafana/alloy:${tag}`, 'run', '/work/config.alloy', '--storage.path=/tmp/alloy', '--stability.level=experimental' /* test harness only: otelcol.exporter.debug is experimental */],
    { stdout: 'pipe', stderr: 'pipe' },
  );
  if (started.exitCode !== 0) throw new Error(`docker run failed: ${started.stderr}`);
  const port = Bun.spawnSync(['docker', 'port', name, '4318/tcp'], { stdout: 'pipe' }).stdout.toString().trim().split(':').pop();
  const otlpUrl = `http://127.0.0.1:${port}`;
  const now = `${Date.now()}000000`;
  const attr = (key: string, value: string) => ({ key, value: { stringValue: value } });
  // wait for the receiver
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(`${otlpUrl}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"resourceSpans":[]}' }).then((r) => r.ok, () => false);
    if (ok) break;
    await Bun.sleep(500);
  }
  const gauge = (name: string, ns: string, marker: string, dp: { key: string; value: { stringValue: string } }[]) => ({
    resource: { attributes: [attr('service.name', 'zinc'), attr('k8s.namespace.name', ns), attr('durian_cloud_service', 'zinc'), attr('user.email', 'resmail@example.com')] },
    scopeMetrics: [{ metrics: [{ name, gauge: { dataPoints: [{ timeUnixNano: now, asDouble: 1, attributes: [...dp, attr('marker', marker)] }] } }] }],
  });
  await fetch(`${otlpUrl}/v1/metrics`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceMetrics: [
        // kept: raw dotted ASP.NET name from nitrite-staging; PII in datapoint attributes scrubbed
        gauge('http.server.request.duration', 'nitrite-staging', 'otlp-metric-kept', [attr('http.route', '/api/v1/bookings'), attr('note', 'owner dpmail@example.com')]),
        // dropped: not on the keep-list
        gauge('some.random.metric', 'nitrite-staging', 'otlp-metric-offlist', []),
        // dropped: another namespace
        gauge('http.server.request.duration', 'nitrite', 'otlp-metric-othernamespace', []),
        // dropped: sender not verified as a nitrite-staging pod (no namespace)
        { ...gauge('http.server.request.duration', '', 'otlp-metric-unverified', []), resource: { attributes: [attr('service.name', 'stranger')] } },
      ],
    }),
  });
  await fetch(`${otlpUrl}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      resourceSpans: [{ resource: { attributes: [attr('service.name', 'zinc'), attr('k8s.namespace.name', 'nitrite-staging'), attr('api.token', 'RESTOKEN123'), attr('custom.resource.note', 'anything')] }, scopeSpans: [{ spans: [{
        traceId: '5b8efff798038103d269b633813fc60c', spanId: 'eee19b7ec3c1b174', name: 'GET /callback', kind: 2,
        status: { code: 2, message: 'lookup failed for STATUSMAIL@example.com' },
        startTimeUnixNano: now, endTimeUnixNano: now,
        attributes: [attr('url.full', 'https://auth.staging.snatcherseal.com/callback?code=SPANCODE999&q=QUERYSECRET'), attr('db.statement', "select * from t where v='RAWSQLVALUE'"), attr('enduser.email', 'x@example.com'), attr('http.request.header.cookie', 'c=COOKIESPAN'), attr('db.query.text', "select * from users where email='dbuser@example.com'"), attr('marker', 'otlp-span-through')],
        events: [{ timeUnixNano: now, name: 'audit', attributes: [attr('detail', 'mail evt@example.com')] }],
      }, {
        // a span WITHOUT url.full / db fields must pass the fail-closed transform untouched
        traceId: '5b8efff798038103d269b633813fc60c', spanId: 'fff19b7ec3c1b175', name: 'internal work', kind: 1,
        startTimeUnixNano: now, endTimeUnixNano: now, attributes: [attr('marker', 'otlp-plain-span-through')],
      }] }] }],
    }),
  });
  // collect output until every log marker and both OTLP markers are in (max 30 s)
  const want = [...LOG_CASES.map((c) => c.marker), 'confirmed in 120ms', 'otlp-metric-kept', 'otlp-span-through', 'otlp-plain-span-through'];
  for (let i = 0; i < 60; i++) {
    const logs = Bun.spawnSync(['docker', 'logs', name], { stdout: 'pipe', stderr: 'pipe' });
    // ONLY the data Alloy emitted (echo + debug exporter), not its own startup log (which quotes the config)
    out = (logs.stdout.toString() + logs.stderr.toString()).split('\n').filter((l) => /component_id=(loki\.echo\.out|otelcol\.exporter\.debug\.out)/.test(l)).join('\n');
    if (want.every((m) => out.includes(m))) break;
    await Bun.sleep(500);
  }
}, 120_000);

afterAll(() => {
  if (!run) return;
  if (!process.env.TEL_KEEP) Bun.spawnSync(['docker', 'rm', '-f', name], { stdout: 'pipe', stderr: 'pipe' });
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!run)('telemetry collector redaction (real Alloy, rendered config)', () => {
  for (const c of LOG_CASES) {
    test(`pod logs: ${c.kind} is redacted and the line still arrives`, () => {
      expect(out).toContain(c.marker);
      expect(out).not.toContain(c.secret);
    });
  }
  test('pod logs: an ordinary line (uuid, duration, unix time) is kept as is', () => {
    expect(out).toContain(KEEP);
  });
  test('OTLP metrics: raw dotted app names kept (with service label), off-list and other-namespace data dropped', () => {
    expect(out).toContain('otlp-metric-kept');
    expect(out).toContain('http.server.request.duration');
    expect(out).toMatch(/durian_cloud_service: Str\(zinc\)/);
    expect(out).not.toContain('otlp-metric-offlist');
    expect(out).not.toContain('otlp-metric-othernamespace');
    expect(out).not.toContain('otlp-metric-unverified');
  });
  test('OTLP: environment + cluster set on every resource (OTel and Primordial names); plain spans pass; resource allow-list', () => {
    expect(out).not.toContain('custom.resource.note');
    expect(out).toMatch(/deployment\.environment\.name: Str\(staging\)/);
    expect(out).toMatch(/deployment_environment_name: Str\(staging\)/);
    expect(out).toMatch(/k8s_cluster_name: Str\(raichu-emerald\)/);
    expect(out).toContain('otlp-plain-span-through');
    expect(out).toContain('url.full: Str(https://auth.staging.snatcherseal.com/callback)');
  });
  test('OTLP metrics + spans (attributes, resource, status, events): no secret or PII value reaches the exporter', () => {
    expect(out).toContain('otlp-span-through');
    for (const s of OTLP_SECRETS) expect({ s, leaked: out.includes(s) }).toEqual({ s, leaked: false });
  });
  test('placeholders are written (redaction, not silent loss)', () => {
    for (const p of ['<redacted>', '<email>', '<card>', '<phone>', '<code>', '<jwt>', '<passport>', '<name>']) expect({ p, seen: out.includes(p) }).toEqual({ p, seen: true });
    expect(out).not.toMatch(/\$\{?\d/); // no literal capture-group leftovers
  });
});
