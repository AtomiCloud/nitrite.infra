// Staging + prod on raichu-emerald (D19): the two environments must stay the
// same stack, in two namespaces, with nothing shared by accident.
//
//   bun test gitops/environments.test.ts                       # static checks
//   bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test gitops/environments.test.ts
//                                                              # + rendered output (CI does both)
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appsOf, argocdSourceOverrides, docsOf, unsupportedSourceFields } from '../scripts/render-envs';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const docs = (rel: string) => docsOf(read(rel));
const find = (rel: string, kind: string, name: string, ns?: string) => {
  const d = docs(rel).find((x) => x.kind === kind && x.metadata?.name === name && (ns === undefined || x.metadata?.namespace === ns));
  if (!d) throw new Error(`${kind}/${name} not in ${rel}`);
  return d;
};

const PROD_NS = 'nitrite';
const STAGING_NS = 'nitrite-staging';
const SVCS = ['zinc', 'tin', 'helium', 'argon'] as const;
// Apps that exist in STAGING only (no prod twin yet). Everything else must mirror prod.
const STAGING_ONLY = ['silicon', 'quote'] as const;
const prod = appsOf('prod');
const stagingAll = appsOf('staging');
const isStagingOnly = (a: any) => (STAGING_ONLY as readonly string[]).includes(a.metadata.name.replace(/^nitrite-(staging-)?/, ''));
const staging = stagingAll.filter((a) => !isStagingOnly(a));
const suffix = (n: string) => n.replace(/^nitrite-(staging-)?/, '');
const wave = (a: any) => Number(a.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);

test('guarantee: FAQ preview and paid sales are on in staging only', () => {
  const prod = Bun.YAML.parse(read('gitops/nitrite/values/argon.yaml')) as any;
  const staging = Bun.YAML.parse(read('gitops/nitrite-staging/values/argon.yaml')) as any;
  expect(prod.env.GUARANTEE_FAQ_PREVIEW).toBe('false');
  expect(staging.env.GUARANTEE_FAQ_PREVIEW).toBe('true');
  const zinc = Bun.YAML.parse(read('gitops/nitrite-staging/values/zinc.yaml')) as any;
  expect(zinc.appSettings.Guarantee.Mode).toBe('PaidPilot'); // owner 2026-12-22: everything on in staging
  expect(zinc.appSettings.Guarantee.MultiTime).toBe('Live');
  // prod sells no guarantee until the owner says so
  const prodZinc = Bun.YAML.parse(read('gitops/nitrite/values/zinc.yaml')) as any;
  expect(prodZinc.appSettings.Guarantee?.Mode ?? 'Off').toBe('Off');
  expect(prodZinc.appSettings.Guarantee?.MultiTime ?? 'Off').toBe('Off');
});

describe('Argo apps: staging mirrors prod', () => {
  test('same apps, same waves, same sync mode (tin manual in both)', () => {
    expect(staging.map((a) => suffix(a.metadata.name))).toEqual(prod.map((a) => suffix(a.metadata.name)));
    for (const p of prod) {
      const s = staging.find((a) => suffix(a.metadata.name) === suffix(p.metadata.name))!;
      expect(s.metadata.name).toBe(`nitrite-staging-${suffix(p.metadata.name)}`);
      expect(wave(s)).toBe(wave(p));
      expect(Boolean(s.spec.syncPolicy?.automated)).toBe(Boolean(p.spec.syncPolicy?.automated));
      expect(s.spec.ignoreDifferences).toEqual(p.spec.ignoreDifferences);
      expect(s.spec.syncPolicy?.retry).toEqual(p.spec.syncPolicy?.retry);
    }
    expect(staging.find((a) => a.metadata.name === 'nitrite-staging-tin')!.spec.syncPolicy?.automated).toBeUndefined();
  });

  test('staging-only apps: exactly the listed ones, auto-synced, none of them in prod', () => {
    expect(stagingAll.filter(isStagingOnly).map((a) => a.metadata.name)).toEqual(STAGING_ONLY.map((s) => `nitrite-staging-${s}`));
    for (const s of STAGING_ONLY) expect(prod.some((a) => a.metadata.name.endsWith(s))).toBe(false);
    for (const a of stagingAll.filter(isStagingOnly)) expect(a.spec.syncPolicy?.automated).toEqual({ prune: true, selfHeal: true });
  });

  test('every app lands in its own namespace and reads its own overlay', () => {
    for (const a of prod) {
      expect(a.spec.destination.namespace).toBe(PROD_NS);
      expect(JSON.stringify(a.spec)).not.toContain('nitrite-staging');
    }
    for (const a of stagingAll) {
      expect(a.spec.destination.namespace).toBe(STAGING_NS);
      for (const s of a.spec.sources ?? [a.spec.source]) {
        if (s.path?.startsWith('gitops/nitrite')) expect(s.path).toStartWith('gitops/nitrite-staging/');
        const vf: string[] = s.helm?.valueFiles ?? [];
        if (vf.length && isStagingOnly(a)) {
          // no prod base: only the staging values of the SAME service
          expect(vf).toEqual([`\$values/gitops/nitrite-staging/values/${suffix(a.metadata.name)}.yaml`]);
        } else if (vf.length) {
          // prod values first, then the staging override for the SAME service
          expect(vf).toHaveLength(2);
          expect(vf[0]).toStartWith('$values/gitops/nitrite/values/');
          expect(vf[1]).toBe(vf[0].replace('/gitops/nitrite/values/', '/gitops/nitrite-staging/values/'));
        }
      }
    }
  });

  test('chart versions match between envs except the per-env pinned ones', () => {
    for (const p of prod) {
      const s = staging.find((a) => suffix(a.metadata.name) === suffix(p.metadata.name))!;
      const charts = (a: any) => (a.spec.sources ?? [a.spec.source]).filter((x: any) => x.chart).map((x: any) => `${x.repoURL}/${x.chart}`);
      expect(charts(s)).toEqual(charts(p));
    }
  });

  test('the parent app syncs AFTER every prod wave, from the staging dir only', () => {
    const parent = find('gitops/clusters/raichu-emerald/nitrite-staging.yaml', 'Application', 'nitrite-staging');
    expect(wave(parent)).toBeGreaterThan(Math.max(...prod.map(wave)));
    expect(parent.spec.source.path).toBe('gitops/clusters/raichu-emerald/staging');
    // root does not recurse, so the staging apps are only reached through the parent
    const root = Bun.YAML.parse(read('gitops/bootstrap/root.yaml')) as any;
    expect(root.spec.source.directory?.recurse ?? false).toBe(false);
  });
});

describe('image pins are per env', () => {
  const tagIn = (rel: string, svc: string) =>
    [...read(rel).matchAll(new RegExp(`^\\s*(?:tag|version): (\\S+) # image-tag:${svc}\\b`, 'gm'))].map((m) => m[1]);
  for (const [env, dir, apps] of [
    ['prod', 'gitops/nitrite/values', 'gitops/clusters/raichu-emerald/nitrite.yaml'],
    ['staging', 'gitops/nitrite-staging/values', 'gitops/clusters/raichu-emerald/staging/apps.yaml'],
  ] as const) {
    test(`${env}: each service has its own marker(s), one tag per service, charts follow tags`, () => {
      for (const svc of SVCS) {
        const tags = readdirSync(join(root, dir)).flatMap((f) => tagIn(`${dir}/${f}`, svc));
        expect(tags.length).toBeGreaterThan(0);
        expect(new Set(tags).size).toBe(1); // e.g. helium image == tin's pollee version
        const chart = read(apps).match(new RegExp(`targetRevision: (\\S+) # chart-version:${svc}\\b`))?.[1];
        if (chart) expect(chart).toBe(tags[0]!.replace(/^v/, ''));
      }
    });
  }

  // A chart from another repo's branch would bring every merge there into prod by itself (zinc did, until Dec 2026:
  // settings of an unreleased main went live with the old image, and each such merge restarted zinc-api).
  test('prod and platform take nothing from a branch of another repo', () => {
    for (const f of ['nitrite.yaml', 'platform.yaml']) {
      const apps = (Bun.YAML.parse(read(`gitops/clusters/raichu-emerald/${f}`)) as any[]).filter((d) => d?.kind === 'Application');
      expect(apps.length).toBeGreaterThan(0);
      for (const a of apps)
        for (const s of a.spec.sources ?? [a.spec.source])
          if (s.repoURL !== 'https://github.com/AtomiCloud/nitrite.infra.git') expect(`${a.metadata.name} ${s.targetRevision}`).toMatch(/ v?\d+\.\d+\.\d+$/);
    }
  });

  test('prod: zinc\'s chart is a release tag, never older than its image', () => {
    const ref = read('gitops/clusters/raichu-emerald/nitrite.yaml').match(/targetRevision: v(\S+) # chart-ref:zinc\b/)?.[1];
    const image = tagIn('gitops/nitrite/values/zinc.yaml', 'zinc')[0]!.replace(/^v/, '');
    expect(ref).toBeDefined();
    expect(Bun.semver.order(ref!, image)).toBeGreaterThanOrEqual(0);
  });
});

describe('secret plumbing: one tree per env', () => {
  const S = 'gitops/platform/config/secrets.yaml';
  const T = 'gitops/platform/config/staging.yaml';
  test('stores: prefix + namespace per env', () => {
    const p = find(S, 'ClusterSecretStore', 'aws-ssm');
    const s = find(T, 'ClusterSecretStore', 'aws-ssm-staging');
    expect(p.spec.conditions).toEqual([{ namespaces: [PROD_NS] }]);
    expect(s.spec.conditions).toEqual([{ namespaces: [STAGING_NS] }]);
    expect(p.spec.provider.aws.prefix).toBe('/nitrite/raichu/');
    expect(s.spec.provider.aws.prefix).toBe('/nitrite-staging/raichu/');
  });

  test('the staging local store is a copy of prod\'s, in its own namespace', () => {
    for (const kind of ['ServiceAccount', 'Role', 'RoleBinding', 'SecretStore']) {
      const name = kind === 'SecretStore' ? 'local' : 'eso-local-reader';
      const p = find(S, kind, name, PROD_NS);
      const s = find(T, kind, name, STAGING_NS);
      if (kind === 'Role') {
        // the ONE thing staging may read and prod may not: the Secret with the two people who may order real ETS tickets
        const names = s.rules.find((r: any) => r.resources.includes('secrets')).resourceNames;
        expect(names.filter((n: string) => n === 'ets-buyers')).toHaveLength(1);
        expect(JSON.stringify(p.rules)).not.toContain('ets-buyers');
        names.splice(names.indexOf('ets-buyers'), 1);
      }
      expect(JSON.stringify(s.rules ?? s.spec ?? s.subjects ?? {}).replaceAll(STAGING_NS, PROD_NS)).toBe(
        JSON.stringify(p.rules ?? p.spec ?? p.subjects ?? {}),
      );
    }
  });

  test('every staging service secret reads the staging store', () => {
    for (const svc of SVCS) {
      const k = Bun.YAML.parse(read(`gitops/nitrite-staging/secrets/${svc}/kustomization.yaml`)) as any;
      expect(k.namespace).toBe(STAGING_NS);
      expect(JSON.stringify(k.patches)).toContain('aws-ssm-staging');
    }
  });

  test('Reloader watches both namespaces', () => {
    const r = find('gitops/clusters/raichu-emerald/platform.yaml', 'Application', 'reloader');
    expect(r.spec.source.helm.valuesObject.reloader.namespaces).toEqual(expect.arrayContaining([PROD_NS, STAGING_NS]));
  });

  test('terraform: staging SSM prefix + names match the gitops side', () => {
    const tf = read('terraform/cluster/pod_identity.tf');
    expect(tf).toContain('ssm_prefix_staging = "/${local.staging_namespace}/${var.landscape}"');
    expect(read('terraform/cluster/locals.tf')).toContain('staging_namespace = "${var.platform}-staging"');
    const vars = read('terraform/cluster/variables.tf');
    for (const h of ['"staging"', '"auth.staging"', '"api.staging"']) expect(vars).toContain(h);
    expect(read('gitops/nitrite-staging/values/zinc.yaml')).toContain('snatcherseal-nitrite-raichu-staging-store');
  });
});

// zinc PR 36 (PII reveal audit): Pii:ReferenceKey + Pii:KnownNetworks, both envs.
// zinc parses KnownNetworks as IPAddress.Parse(addr) + int.Parse(prefix): a value
// without "/nn" or with a bad address fails API startup.
const ipv4 = (s: string) => {
  const p = s.split('.');
  if (p.length !== 4 || !p.every((o) => /^(0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255)) return undefined;
  return p.reduce((a, o) => a * 256 + Number(o), 0);
};
const fmtIp = (n: number) => [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
const validCidr = (c: unknown) => {
  if (typeof c !== 'string') return false;
  const m = c.match(/^([0-9.]+)\/(\d{1,2})$/);
  if (!m) return false;
  const ip = ipv4(m[1]!);
  const bits = Number(m[2]);
  return ip !== undefined && bits <= 32 && ip % 2 ** (32 - bits) === 0; // network address, no host bits
};
// terraform cidrsubnet(prefix, newbits, netnum) for IPv4
const cidrsubnet = (prefix: string, newbits: number, netnum: number) => {
  const [a, b] = prefix.split('/');
  const bits = Number(b) + newbits;
  return `${fmtIp(ipv4(a!)! + netnum * 2 ** (32 - bits))}/${bits}`;
};
const tfDefault = (name: string) => {
  const m = read('terraform/cluster/variables.tf').match(new RegExp(`variable "${name}" \\{[\\s\\S]*?default\\s*=\\s*("?)([^"\\n]+)\\1\\n`));
  if (!m) throw new Error(`no default for var.${name}`);
  return m[2]!.trim();
};
// The ALB (zinc's direct peer, target-type ip) lives in the public subnets:
// terraform locals.tf public_subnet_cidrs = cidrsubnet(var.vpc_cidr, 8, i).
const ALB_CIDRS = Array.from({ length: Number(tfDefault('az_count')) }, (_, i) => cidrsubnet(tfDefault('vpc_cidr'), 8, i));

const GUARD_RENDERED =
  '{{ if and (trim .zincLogtoClientId) (trim .zincLogtoClientSecret) (ne .zincLogtoClientId "__UNSET__") (ne .zincLogtoClientSecret "__UNSET__") }}true{{ else }}false{{ end }}';
const LOGTO_DELETION_KEYS = [
  'ATOMI_LogtoUserDeletion__Enabled',
  'ATOMI_LogtoUserDeletion__Endpoint',
  'ATOMI_LogtoUserDeletion__ClientId',
  'ATOMI_LogtoUserDeletion__ClientSecret',
];

// zinc LogtoUserDeletion: erasing an account also deletes its Logto user (M2M app
// nitrite-zinc from the lithium provisioner, ZINC_APP=on). Staging first (2026-12-18); both envs since the
// owner prod batch (2026-12-21): the creds-guarded wiring is in the base, staging only swaps the Endpoint.
describe('zinc Logto user deletion (both envs: flag + nitrite-zinc creds)', () => {
  // Evaluates the guard the way ESO's Go template does, for exactly this shape:
  // {{ if and ARG... }}true{{ else }}false{{ end }}, ARG = (trim .k) | (ne .k "lit").
  // `and` = every arg truthy (Go: a non-empty string). Any other shape fails the test.
  const evalGuard = (tpl: string, vals: Record<string, string>) => {
    const m = tpl.match(/^\{\{ if and (.+) \}\}true\{\{ else \}\}false\{\{ end \}\}$/);
    if (!m) throw new Error(`unexpected guard shape: ${tpl}`);
    const args = m[1].match(/\((?:trim \.\w+|ne \.\w+ "[^"]*")\)/g) ?? [];
    if (args.join(' ') !== m[1]) throw new Error(`unexpected guard args: ${m[1]}`);
    const truthy = args.map((a) => {
      const t = a.match(/^\(trim \.(\w+)\)$/);
      if (t) return vals[t[1]].trim() !== '';
      const n = a.match(/^\(ne \.(\w+) "([^"]*)"\)$/)!;
      return vals[n[1]] !== n[2];
    });
    return truthy.every(Boolean) ? 'true' : 'false';
  };
  const es = () => find('gitops/nitrite/secrets/zinc/externalsecret.yaml', 'ExternalSecret', 'zinc');
  const stagingOps = () => {
    const k = Bun.YAML.parse(read('gitops/nitrite-staging/secrets/zinc/kustomization.yaml')) as any;
    const ops = k.patches.find((p: any) => p.target.name === 'zinc' && p.target.kind === 'ExternalSecret').patch;
    return Bun.YAML.parse(ops) as { op: string; path: string; value: any }[];
  };

  test('base: ON only once both creds are real, against the prod Logto; creds from nitrite-logto-apps (local store)', () => {
    const d = es().spec.target.template.data;
    expect(d.ATOMI_LogtoUserDeletion__Enabled).toBe(GUARD_RENDERED);
    expect(d.ATOMI_LogtoUserDeletion__Endpoint).toBe('http://lithium.nitrite.svc');
    expect(d.ATOMI_LogtoUserDeletion__ClientId).toBe('{{ if ne .zincLogtoClientId "__UNSET__" }}{{ .zincLogtoClientId }}{{ end }}');
    expect(d.ATOMI_LogtoUserDeletion__ClientSecret).toBe('{{ if ne .zincLogtoClientSecret "__UNSET__" }}{{ .zincLogtoClientSecret }}{{ end }}');
    const local = es().spec.data.filter((x: any) => x.sourceRef && x.remoteRef.property?.startsWith('ZINC_CLIENT_'));
    expect(local.map((x: any) => [x.secretKey, x.remoteRef.key, x.remoteRef.property, x.sourceRef.storeRef.name])).toEqual([
      ['zincLogtoClientId', 'nitrite-logto-apps', 'ZINC_CLIENT_ID', 'local'],
      ['zincLogtoClientSecret', 'nitrite-logto-apps', 'ZINC_CLIENT_SECRET', 'local'],
    ]);
  });

  test('staging: only swaps the Endpoint to its own Logto (no duplicate data entries)', () => {
    const ops = stagingOps();
    const logto = ops.filter((o) => o.path.includes('LogtoUserDeletion') || JSON.stringify(o.value ?? '').includes('ZINC_CLIENT_'));
    expect(logto).toEqual([{ op: 'replace', path: '/spec/target/template/data/ATOMI_LogtoUserDeletion__Endpoint', value: 'http://lithium.nitrite-staging.svc' }]);
  });

  test('guard: ON only when both creds are non-blank and not "__UNSET__"', () => {
    const v = es().spec.target.template.data.ATOMI_LogtoUserDeletion__Enabled;
    const cases: [string, string, string][] = [
      ['__UNSET__', '__UNSET__', 'false'],
      ['real-id', '__UNSET__', 'false'],
      ['__UNSET__', 'real-secret', 'false'],
      ['', 'real-secret', 'false'],
      ['real-id', '', 'false'],
      ['  ', 'real-secret', 'false'],
      ['real-id', '\t\n', 'false'],
      ['', '', 'false'],
      ['real-id', 'real-secret', 'true'],
    ];
    for (const [id, secret, want] of cases) {
      expect({ id, secret, on: evalGuard(v, { zincLogtoClientId: id, zincLogtoClientSecret: secret }) }).toEqual({ id, secret, on: want });
    }
  });
});

describe('zinc PII config (PR 36): reference key + trusted proxies', () => {
  test('helpers: cidrsubnet matches terraform, bad CIDRs are refused', () => {
    expect(cidrsubnet('10.80.0.0/16', 8, 1)).toBe('10.80.1.0/24');
    expect(cidrsubnet('10.80.0.0/16', 4, 2)).toBe('10.80.32.0/20');
    expect(read('terraform/cluster/locals.tf')).toContain('public_subnet_cidrs  = [for i in range(var.az_count) : cidrsubnet(var.vpc_cidr, 8, i)]');
    for (const bad of ['10.80.0.0', '10.80.0.0/33', '10.80.0.1/24', '10.80.0/24', '10.80.0.256/24', ' 10.80.0.0/24', 'vpc'])
      expect({ bad, ok: validCidr(bad) }).toEqual({ bad, ok: false });
    expect(validCidr('10.80.0.0/16')).toBe(true);
  });

  test('Pii:KnownNetworks = the ALB subnets from terraform, valid CIDRs, set once in the base', () => {
    const base = Bun.YAML.parse(read('gitops/nitrite/values/zinc.yaml')) as any;
    const nets = base.appSettings?.Pii?.KnownNetworks;
    expect(nets).toEqual(ALB_CIDRS);
    expect(nets.every(validCidr)).toBe(true);
    expect(base.api.appSettings.Pii).toEqual(base.appSettings.Pii);
    // staging shares the VPC: it must not carry its own list
    expect((Bun.YAML.parse(read('gitops/nitrite-staging/values/zinc.yaml')) as any).appSettings?.Pii).toBeUndefined();
  });

  test('Pii:ReferenceKey: a generated per-env secret (>= 32 bytes) wired SSM -> ExternalSecret -> env', () => {
    const ssm = read('terraform/cluster/ssm.tf');
    for (const k of ['"zinc/ATOMI_Pii__ReferenceKey"', '"staging:zinc/ATOMI_Pii__ReferenceKey"']) {
      const m = ssm.match(new RegExp(`${k}\\s*=\\s*\\{ length = (\\d+), derived = \\["(\\w+)", "(\\w+)"\\] \\}`));
      expect({ k, found: !!m }).toEqual({ k, found: true });
      expect(Number(m![1])).toBeGreaterThanOrEqual(64); // alphanumerics: ~5.95 bits each
      expect(m![3]).toBe('pii_reference_key');
    }
    const derived = Bun.YAML.parse(read('secrets/derived.dec.yaml.example')) as any;
    expect(Object.keys(derived.zinc)).toContain('pii_reference_key');
    expect(Object.keys(derived.staging_zinc)).toContain('pii_reference_key');
    const es = find('gitops/nitrite/secrets/zinc/externalsecret.yaml', 'ExternalSecret', 'zinc');
    expect(es.spec.data).toContainEqual({ secretKey: 'ATOMI_Pii__ReferenceKey', remoteRef: { key: 'zinc/ATOMI_Pii__ReferenceKey' } });
  });

  test('Booking:PassportKeySecret (multi-slot): each env has its OWN generated secret (>= 32 bytes) in SSM + SOPS; staging ExternalSecret reads it', () => {
    const ssm = read('terraform/cluster/ssm.tf');
    const m = ssm.match(/"staging:zinc\/ATOMI_Booking__PassportKeySecret"\s*=\s*\{ length = (\d+), derived = \["staging_zinc", "passport_key_secret"\] \}/);
    expect(!!m).toBe(true);
    expect(Number(m![1])).toBeGreaterThanOrEqual(64);
    // prod key (owner prod batch 2026-12-21)
    const p = ssm.match(/"zinc\/ATOMI_Booking__PassportKeySecret"\s*=\s*\{ length = (\d+), derived = \["zinc", "passport_key_secret"\] \}/);
    expect(!!p).toBe(true);
    expect(Number(p![1])).toBeGreaterThanOrEqual(64);
    const derived = Bun.YAML.parse(read('secrets/derived.dec.yaml.example')) as any;
    expect(Object.keys(derived.staging_zinc)).toContain('passport_key_secret');
    expect(Object.keys(derived.zinc)).toContain('passport_key_secret');
    // the base ExternalSecret reads it (staging: same key name, its own store = its own tree); never added twice
    const prodEs = find('gitops/nitrite/secrets/zinc/externalsecret.yaml', 'ExternalSecret', 'zinc');
    expect(prodEs.spec.data).toContainEqual({ secretKey: 'ATOMI_Booking__PassportKeySecret', remoteRef: { key: 'zinc/ATOMI_Booking__PassportKeySecret' } });
    expect(read('gitops/nitrite-staging/secrets/zinc/kustomization.yaml')).not.toContain('secretKey: ATOMI_Booking__PassportKeySecret');
  });

  test('nothing overrides them: no NITRITE_Pii__* env, no ASPNETCORE_FORWARDEDHEADERS_ENABLED', () => {
    const files = new Bun.Glob('gitops/**/*.{yaml,yml}').scanSync({ cwd: root });
    for (const f of files) {
      const t = read(f).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'); // comments may name them
      expect({ f, hit: t.match(/NITRITE_Pii__|ASPNETCORE_FORWARDEDHEADERS_ENABLED/i)?.[0] }).toEqual({ f, hit: undefined });
    }
  });
});
// THE ONE EXCEPTION to "the buyer stays off on staging": the days of the real-ticket test (a few small tickets, bought and
// cancelled through a guard that stands in front of KTMB). Dates in Pacific time, 'YYYY-MM-DD'. Empty = never allowed.
// Outside these days this check goes red by itself, and it stays red until the test's settings are reverted.
// What stops money is the guard + the GO file; may-pay is set by hand on the pod. So "payEnabled false" below is NOT what
// keeps money safe. This check only makes sure that nothing can go to KTMB except through the guard, and only on those days.
const REAL_TICKET_TEST_DAYS: readonly string[] = ['2026-12-25', '2026-12-26', '2026-12-27'];
const GUARD = { apiUrl: 'http://e2e-ktmb-guard:8081', appUrl: 'http://e2e-ktmb-guard:8082' };
const BUN_POLLER = 'ghcr.io/atomicloud/nitrite.helium/nitrite-helium'; // on the test days: one Job of the Rust poller makes more than a thousand calls a second, the guard is made for this one
const isMap = (x: any) => x !== null && typeof x === 'object' && !Array.isArray(x);
const layered = (a: any, b: any): any =>
  b === undefined ? a : isMap(a) && isMap(b) ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, layered(a[k], b[k])])) : b; // like helm: base, then staging
/** tin's parts in these settings: whatever has a command or settings of its own. The check and its tests take them from here. */
const tinParts = (all: any) => Object.keys(all).filter((k) => k !== 'common' && isMap(all[k]) && (all[k].command || all[k].appSettings)); // common = a YAML anchor, no part
/** Why staging's buyer may not be enabled now. Empty = it may. */
function buyerOnStaging(x: { base: any; stg: any; heliumBase: any; helium: any; days: readonly string[]; now: number }): string[] {
  const no: string[] = [];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(x.now);
  if (!x.days.includes(today)) no.push(`${today} is not a named test day`);
  if (JSON.stringify(x.stg).includes('payEnabled')) no.push('the staging file names payEnabled');
  const all = layered(x.base, x.stg);
  const parts = tinParts(all);
  for (const need of ['cdc', 'enricher', 'loginer', 'poller', 'reserver', 'buyer', 'terminator', 'recoverer']) if (!parts.includes(need)) no.push(`${need} is not in the files`);
  for (const p of parts) {
    const s = all[p].appSettings;
    for (const k of ['apiUrl', 'appUrl'] as const) if (s?.ktmb?.[k] !== GUARD[k]) no.push(`${p}: ktmb.${k} is not the guard`);
    // the poller's Jobs have their address in that copy, not in this file. Only the name can be checked here
    if (s?.poller?.pollee?.configRef !== 'e2e-helium-config') no.push(`${p}: poller.pollee.configRef is not e2e-helium-config`);
    if ((s?.poller?.engine ?? 'jobs') !== 'jobs' || s?.poller?.pollee?.image !== BUN_POLLER) no.push(`${p}: not the Bun poller`);
    // the pace of the test days, for the limit we share with BunnyBooker: a Job makes at most 10 looks a second, never more than two Jobs at once, and the trains of one
    // list are asked one after the other. Measured in a rehearsal with a pretend KTMB: 50 / 55 / 1 made up to 55 calls in one second, 40 is the limit
    if (!(s?.poller?.fullDelay >= 100)) no.push(`${p}: poller.fullDelay is below 100 ms`);
    if (!(s?.poller?.minGenerationSeconds >= 65)) no.push(`${p}: poller.minGenerationSeconds is below 65`);
    if (!(s?.enricher?.delay >= 100)) no.push(`${p}: enricher.delay is below 100 ms`);
    if (s?.buyer?.payEnabled !== false) no.push(`${p}: payEnabled is not false`);
    if (JSON.stringify(all[p].command) !== JSON.stringify(x.base[p]?.command) || all[p].args) no.push(`${p}: another command than in the base file`);
    if (p !== 'cdc' && all[p].enabled !== false && all[p].replicaCount !== 0) no.push(`${p}: replicaCount is not 0`);
  }
  const h = layered(x.heliumBase, x.helium);
  if (h.scheduler?.enabled !== false) no.push('the helium scheduler is on');
  if (h.refunder?.enabled !== false) no.push('the helium refunder is on'); // never asks KTMB, but the one who watches the test stops it at every pod of helium that is not the test's own
  if ((h.poller?.enabled ?? false) !== false) no.push('the Rust poller is on'); // not there = off, the chart's own default; the rendered check below would see it
  return no;
}
/** What the RENDERED staging tin would really do. tin reads its settings without regard to capitals, and its environment (Secret `tin`, which has a check of its own below)
 *  beats every settings file, so the files alone do not say it. guarded = the days of the real-ticket test. Empty = fine. */
const TIN_POD_ENV = [
  'ATOMI_RESERVER__GROUP', 'BASE_CONFIG', 'LANDSCAPE', 'NITRITE_READY_FILE', 'OTEL_RESOURCE_ATTRIBUTES', 'POD_NAME', 'POD_NAMESPACE', 'POD_UID',
  'NITRITE_AUTH__CLIENT_ID', 'NITRITE_AUTH__CLIENT_SECRET', 'NITRITE_AUTH__RESOURCE', 'NITRITE_AUTH__SCOPES', 'NITRITE_AUTH__TIMEOUT_SECONDS', 'NITRITE_AUTH__TOKEN_ENDPOINT',
];
function renderedTinFaults(all: any[], guarded: boolean): string[] {
  const no: string[] = [];
  /** All keys in small letters; the same key twice is a fault, because nobody can say which one tin takes. */
  const small = (x: any, at: string): any => {
    if (Array.isArray(x)) return x.map((v, i) => small(v, `${at}[${i}]`));
    if (!isMap(x)) return x;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(x)) {
      const l = k.toLowerCase();
      if (l in out) no.push(`${at}: "${l}" is there twice, in other capitals`);
      if (l.includes('.')) no.push(`${at}: "${l}" has a dot: tin reads it as a path, and it beats the same setting written as a block`);
      out[l] = small(v, `${at}.${l}`);
    }
    return out;
  };
  for (const cm of all.filter((d) => d.kind === 'ConfigMap')) {
    const name = cm.metadata.name;
    let s: any = {};
    for (const f of ['settings.yaml', 'settings.raichu.yaml']) s = layered(s, small(Bun.YAML.parse(cm.data[f] ?? '{}'), `${name}/${f}`));
    if (Object.keys(cm.data).sort().join() !== 'settings.raichu.yaml,settings.yaml') no.push(`${name}: other settings files`);
    if (s.buyer?.payenabled !== false) no.push(`${name}: payEnabled is not false`);
    if (!guarded) continue;
    if (/ktmb\.com\.my/i.test(JSON.stringify(cm))) no.push(`${name}: KTMB's own name is in it`);
    if (s.ktmb?.apiurl !== GUARD.apiUrl || s.ktmb?.appurl !== GUARD.appUrl) no.push(`${name}: its KTMB address is not the guard`);
    if (s.ktmb?.spoofip === false) no.push(`${name}: it would show our own address`);
    if (s.poller?.pollee?.configref !== 'e2e-helium-config') no.push(`${name}: the poller's Jobs do not use e2e-helium-config`);
    if (s.poller?.engine !== 'jobs' || s.poller?.pollee?.image !== BUN_POLLER) no.push(`${name}: not the Bun poller`);
  }
  const work = all.filter((d) => d.spec?.template?.spec || d.spec?.jobTemplate);
  for (const w of work) {
    const name = w.metadata.name;
    if (!['Deployment', 'StatefulSet'].includes(w.kind)) { no.push(`${w.kind} ${name} is new`); continue; }
    const p = w.spec.template.spec;
    if (p.containers.length !== 1 || p.initContainers) no.push(`${name}: more than its one container`);
    for (const c of p.containers) {
      if (c.args || JSON.stringify(c.command) !== JSON.stringify(['/app/nitrite-tin', name.replace(/^tin-/, '')])) no.push(`${name}: another command`);
      if (JSON.stringify(c.envFrom) !== '[{"secretRef":{"name":"tin"}}]') no.push(`${name}: its environment is not just the Secret tin`);
      for (const e of c.env ?? []) if (!TIN_POD_ENV.includes(e.name)) no.push(`${name}: ${e.name} is new in its environment`);
    }
  }
  return no;
}
/** The files as they are, today. The rendered checks below use the same answer: one exception, one place. */
const realTicketDay = () => {
  const y = (rel: string) => Bun.YAML.parse(read(rel)) as any;
  const stg = y('gitops/nitrite-staging/values/tin.yaml');
  if (stg.buyer.enabled !== true) return false;
  return buyerOnStaging({ base: y('gitops/nitrite/values/tin.yaml'), stg, heliumBase: y('gitops/nitrite/values/helium.yaml'), helium: y('gitops/nitrite-staging/values/helium.yaml'), days: REAL_TICKET_TEST_DAYS, now: Date.now() }).length === 0;
};
describe('staging tin', () => {
  const v = Bun.YAML.parse(read('gitops/nitrite-staging/values/tin.yaml')) as any;
  const base = Bun.YAML.parse(read('gitops/nitrite/values/tin.yaml')) as any;
  test('money fences come from the base and are not overridden', () => {
    expect(base.buyer.enabled).toBe(false);
    expect(base.appSettings.buyer.payEnabled).toBe(false);
    if (v.buyer.enabled !== undefined) expect(buyerOnStaging({ base, stg: v, heliumBase, helium, days: REAL_TICKET_TEST_DAYS, now: Date.now() })).toEqual([]);
    expect(JSON.stringify(v)).not.toContain('payEnabled');
  });

  // The exception itself, on settings made here, so these tests stay true after the revert and need no real day.
  const heliumBase = Bun.YAML.parse(read('gitops/nitrite/values/helium.yaml')) as any;
  const helium = Bun.YAML.parse(read('gitops/nitrite-staging/values/helium.yaml')) as any;
  const PARTS = tinParts(layered(base, v));
  const forTheTest = () => {
    const x = { base: structuredClone(base), stg: structuredClone(v), heliumBase: structuredClone(heliumBase), helium: structuredClone(helium), days: ['2030-03-10'], now: Date.parse('2030-03-10T12:00:00-07:00') };
    const set = { ktmb: { ...GUARD }, enricher: { delay: 100 }, poller: { engine: 'jobs', fullDelay: 100, minGenerationSeconds: 65, pollee: { configRef: 'e2e-helium-config', image: BUN_POLLER } } };
    for (const p of PARTS) x.stg[p] = layered(x.stg[p] ?? {}, { appSettings: set, ...(p === 'cdc' ? {} : { replicaCount: 0 }) });
    for (const p of ['buyer', 'terminator', 'recoverer']) x.stg[p].enabled = true;
    x.helium.scheduler = { ...x.helium.scheduler, enabled: false };
    x.helium.refunder = { ...x.helium.refunder, enabled: false };
    x.helium.poller = { ...x.helium.poller, enabled: false };
    return x;
  };
  type Case = ReturnType<typeof forTheTest>;
  test('real-ticket test: with every condition met the buyer may be enabled on the named day', () => {
    expect(buyerOnStaging(forTheTest())).toEqual([]);
  });
  test('real-ticket test: only on the named day in Pacific time, and never while no day is named', () => {
    const at = (iso: string, days?: string[]) => buyerOnStaging({ ...forTheTest(), now: Date.parse(iso), ...(days ? { days } : {}) });
    expect(at('2030-03-09T23:59:59-08:00')).toEqual(['2030-03-09 is not a named test day']); // the day before
    expect(at('2030-03-10T00:00:00-08:00')).toEqual([]);
    expect(at('2030-03-10T23:59:59-07:00')).toEqual([]); // the clocks change on this day
    expect(at('2030-03-11T00:00:00-07:00')).toEqual(['2030-03-11 is not a named test day']); // the day after
    expect(at('2030-03-10T12:00:00-07:00', [])).toEqual(['2030-03-10 is not a named test day']);
  });
  for (const p of PARTS) {
    const broken: [string, (x: Case) => void, string][] = [
      ['apiUrl is KTMB', (x) => (x.stg[p].appSettings.ktmb.apiUrl = 'https://online-api.ktmb.com.my'), 'ktmb.apiUrl is not the guard'],
      ['appUrl is not said', (x) => delete x.stg[p].appSettings.ktmb.appUrl, 'ktmb.appUrl is not the guard'],
      ['configRef is staging\'s own', (x) => (x.stg[p].appSettings.poller.pollee.configRef = 'helium-pollee-config'), 'poller.pollee.configRef is not e2e-helium-config'],
      ['the Rust engine', (x) => (x.stg[p].appSettings.poller.engine = 'pollee'), 'not the Bun poller'],
      ['the short pause of the Rust poller', (x) => (x.stg[p].appSettings.poller.fullDelay = 10), 'poller.fullDelay is below 100 ms'],
      ['tin\'s own time between two Jobs', (x) => (x.stg[p].appSettings.poller.minGenerationSeconds = 55), 'poller.minGenerationSeconds is below 65'],
      ['no pause between the trains', (x) => delete x.stg[p].appSettings.enricher.delay, 'enricher.delay is below 100 ms'],
      ['the Rust image', (x) => (x.stg[p].appSettings.poller.pollee.image = 'ghcr.io/atomicloud/nitrite.helium/helium-poller'), 'not the Bun poller'],
      ['payEnabled is true in the base', (x) => (x.base[p].appSettings = layered(x.base[p].appSettings, { buyer: { payEnabled: true } })), 'payEnabled is not false'],
    ];
    broken.push(['the buyer\'s command', (x) => (x.stg[p].command = ['/app/nitrite-tin', 'nobody']), 'another command than in the base file']);
    if (p !== 'cdc') broken.push(['one pod', (x) => Object.assign(x.stg[p], { enabled: true, replicaCount: 1 }), 'replicaCount is not 0']);
    if (p !== 'cdc') broken.push(['pods not said', (x) => (Object.assign(x.stg[p], { enabled: true }), delete x.stg[p].replicaCount, delete x.base[p].replicaCount), 'replicaCount is not 0']);
    for (const [what, breakIt, why] of broken)
      test(`real-ticket test: ${p}: ${what} = refused`, () => {
        const x = forTheTest();
        breakIt(x);
        expect(buyerOnStaging(x)).toEqual([`${p}: ${why}`]);
      });
  }
  test('real-ticket test: payEnabled in the staging file, the scheduler, the refunder or the Rust poller on = refused', () => {
    const one = (f: (x: Case) => void) => (((x) => (f(x), buyerOnStaging(x)))(forTheTest()));
    expect(one((x) => (x.stg.note = { payEnabled: false }))).toEqual(['the staging file names payEnabled']);
    expect(one((x) => (x.helium.scheduler.enabled = true))).toEqual(['the helium scheduler is on']);
    expect(one((x) => delete x.helium.scheduler.enabled)).toEqual(['the helium scheduler is on']); // the base has it on
    expect(one((x) => (x.helium.refunder.enabled = true))).toEqual(['the helium refunder is on']);
    expect(one((x) => (x.helium.poller.enabled = true))).toEqual(['the Rust poller is on']);
    expect(one((x) => delete x.helium.poller)).toEqual([]); // the chart has it off
    expect(one((x) => (x.helium.poller.enabled = 'yes'))).toEqual(['the Rust poller is on']); // helm takes it for on
  });
});

describe.skipIf(!process.env.RENDER_DIR)('refund job: on in staging, off in prod', () => {
  const cronJobs = (env: 'prod' | 'staging') =>
    rendered(env).flatMap(({ text }) => docsOf(text).filter((d) => d.kind === 'CronJob' && /^helium-/.test(d.metadata?.name)));

  test('staging: right after every departure, never two at once, with a time limit (off on a named day of the real-ticket test)', () => {
    if (realTicketDay()) return expect(cronJobs('staging')).toEqual([]);
    const job = cronJobs('staging').find((d) => d.metadata.name === 'helium-refunder');
    expect(job.spec).toMatchObject({ schedule: '*/5 * * * *', concurrencyPolicy: 'Forbid' });
    expect(job.spec.suspend ?? false).toBe(false);
    expect(job.spec.jobTemplate.spec.activeDeadlineSeconds).toBeLessThan(300);
  });

  test('prod has no refund job, and nobody has the reverter (it could sell a paid seat twice)', () => {
    expect(cronJobs('prod').map((d) => d.metadata.name)).toEqual(['helium-scheduler']);
    expect(cronJobs('staging').map((d) => d.metadata.name).sort()).toEqual(realTicketDay() ? [] : ['helium-refunder', 'helium-scheduler']);
  });
});

describe('Rust pollee: only on staging, with a fuse', () => {
  const values = (env: string, svc: string) => Bun.YAML.parse(read(`gitops/${env}/values/${svc}.yaml`)) as any;
  const prod = values('nitrite', 'tin').appSettings.poller;
  const staging = values('nitrite-staging', 'tin').appSettings.poller;

  test('prod keeps the Jobs of the Bun poller', () => {
    expect(prod.engine ?? 'jobs').toBe('jobs');
    expect(prod.pollee.image).toBe('ghcr.io/atomicloud/nitrite.helium/nitrite-helium');
  });

  test('staging: the engine, its image and the fuse go together (on a named day of the real-ticket test: the Bun poller)', () => {
    if (realTicketDay()) return expect([staging.engine, staging.pollee.image]).toEqual(['jobs', BUN_POLLER]);
    expect(staging.engine).toBe('pollee');
    expect(staging.pollee.image).toBe('ghcr.io/atomicloud/nitrite.helium/helium-poller');
    expect(staging.pollee.callsPerSecond).toBeGreaterThan(0);
    expect(staging.pollee.callsPerSecond).toBeLessThanOrEqual(1300);
    expect(staging.pollee.callsPerDate).toBeLessThanOrEqual(26);
  });

  test('no long-running Rust poller next to it', () => {
    for (const env of ['nitrite', 'nitrite-staging']) expect(values(env, 'helium').poller?.enabled ?? false).toBe(false);
  });
});

describe('KTMB: one session per account (owner 2026-12-16: prod is the test bed until launch)', () => {
  const base = Bun.YAML.parse(read('gitops/nitrite/values/tin.yaml')) as any;
  const stg = Bun.YAML.parse(read('gitops/nitrite-staging/values/tin.yaml')) as any;
  const LOGIN_MODULES = ['enricher', 'loginer', 'poller', 'reserver'];
  // key NAMES are plaintext in a sops file; no key needed
  const sops = Bun.YAML.parse(read('secrets/secrets.sops.yaml')) as any;
  const prodSealed = sops.ktmb_prod?.email !== undefined && sops.ktmb_prod?.password !== undefined;

  test('each env has ONE switch that drives every login module', () => {
    for (const [name, vals] of [['prod', base], ['staging', stg]] as const) {
      expect([0, 1]).toContain(vals.ktmbLoginReplicas);
      for (const m of LOGIN_MODULES) {
        if (name === 'staging' && m === 'poller') continue; // the next test
        expect({ name, m, r: vals[m].replicaCount }).toEqual({ name, m, r: vals.ktmbLoginReplicas });
      }
    }
    expect(read('gitops/nitrite/values/tin.yaml')).toMatch(/^ktmbLoginReplicas: &ktmbLogin [01]$/m);
    expect(read('gitops/nitrite-staging/values/tin.yaml')).toMatch(/^ktmbLoginReplicas: &ktmbLogin [01]$/m);
  });

  test("staging's tin-poller may run alone: it never logs in, and only with the test tools' own keys", () => {
    if (stg.poller.replicaCount === stg.ktmbLoginReplicas) return;
    expect(stg.poller.replicaCount).toBe(1);
    expect(stg.poller.appSettings.poller.engine).toBe('pollee');
    expect(stg.poller.appSettings.pool.key).toMatch(/^race:/);
    expect(stg.poller.appSettings.ktmb.loginKey).toMatch(/^race:/);
    expect(stg.reserver.appSettings.pool?.key ?? 'default').toBe('default');
  });

  test('never both envs on the current account: staging stays OFF until ktmb_prod.* is sealed', () => {
    if (!prodSealed) expect(stg.ktmbLoginReplicas).toBe(0);
  });

  test('the tin Secret turns "__UNSET__" into NO login (exactly [] and an empty enricher)', () => {
    const es = docs('gitops/nitrite/secrets/tin/externalsecret.yaml').find((d) => d.kind === 'ExternalSecret');
    const d = es.spec.target.template.data;
    expect(d.ATOMI_POOL__LOGINS).toContain('{{ else }}[]{{ end }}');
    expect(d.ATOMI_POOL__LOGINS).toContain('(ne .ktmbEmail "__UNSET__")');
    expect(d.ATOMI_ENRICHER__EMAIL).toBe('{{ if ne .ktmbEmail "__UNSET__" }}{{ .ktmbEmail }}{{ end }}');
    expect(d.ATOMI_ENRICHER__PASSWORD).toBe('{{ if ne .ktmbPassword "__UNSET__" }}{{ .ktmbPassword }}{{ end }}');
  });

  // GATE: from this tin release on, the loginer's reconcile LOGS OUT accounts it
  // drops (launch swap: prod moves off the current account) and drains an empty
  // pool; older tin never logs out. Set it when tagged (tin PR 29); from then on
  // CI refuses a prod or staging tin pin below it.
  const TIN_DRAIN_RELEASE: string | undefined = '1.63.2'; // tin PR 29
  const older = (a: string, b: string) => {
    const n = (v: string) => v.replace(/^v/, '').split('.').map(Number);
    const [x, y] = [n(a), n(b)];
    for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
    return false;
  };
  test.skipIf(TIN_DRAIN_RELEASE === undefined)('tin is pinned at or above the drain release in both envs', () => {
    for (const rel of ['gitops/nitrite/values/tin.yaml', 'gitops/nitrite-staging/values/tin.yaml']) {
      const tag = read(rel).match(/^\s*tag: (\S+) # image-tag:tin\b/m)![1]!;
      expect({ rel, tag, older: older(tag, TIN_DRAIN_RELEASE!) }).toEqual({ rel, tag, older: false });
    }
  });

  test('the tin Secret turns "__UNSET__" into NO login (empty pool, empty enricher)', () => {
    const es = docs('gitops/nitrite/secrets/tin/externalsecret.yaml').find((d) => d.kind === 'ExternalSecret');
    const d = es.spec.target.template.data;
    expect(d.ATOMI_POOL__LOGINS).toContain('{{ else }}[]{{ end }}');
    expect(d.ATOMI_POOL__LOGINS).toContain('(ne .ktmbEmail "__UNSET__")');
    expect(d.ATOMI_ENRICHER__EMAIL).toBe('{{ if ne .ktmbEmail "__UNSET__" }}{{ .ktmbEmail }}{{ end }}');
    expect(d.ATOMI_ENRICHER__PASSWORD).toBe('{{ if ne .ktmbPassword "__UNSET__" }}{{ .ktmbPassword }}{{ end }}');
  });
});

// zinc mounts its settings ConfigMap via subPath, so a config-only change is never seen
// by a running pod and Reloader ignores ConfigMaps: the chart's checksum/config pod
// annotation (api.configChecksum.enabled) is what rolls it. Both envs opt in (prod since the owner prod batch,
// 2026-12-21).
describe('zinc config checksum (both envs)', () => {
  const zincValues = (rel: string) => Bun.YAML.parse(read(rel)) as any;
  test('the api opts in (base and staging); the migration Job has no such value', () => {
    expect(zincValues('gitops/nitrite/values/zinc.yaml').api.configChecksum).toEqual({ enabled: true });
    expect(zincValues('gitops/nitrite-staging/values/zinc.yaml').api.configChecksum).toEqual({ enabled: true });
    expect(zincValues('gitops/nitrite/values/zinc.yaml').migration.configChecksum).toBeUndefined();
    expect(zincValues('gitops/nitrite-staging/values/zinc.yaml').migration.configChecksum).toBeUndefined();
  });
});

// Rollout safety (2026-12-21: a zinc rollout left zero ready endpoints, argon showed "fetch failed"). A rollout
// must keep the old pod until the new one has been stable, in BOTH envs.
describe('rollout safety (both envs)', () => {
  const zincApi = (rel: string) => (Bun.YAML.parse(read(rel)) as any).api;
  test('zinc api: surge-not-shrink, 30 s of consecutive readiness passes, tolerant timeouts', () => {
    const api = zincApi('gitops/nitrite/values/zinc.yaml');
    expect(api.rollingUpdate).toEqual({ maxSurge: 1, maxUnavailable: 0 });
    const r = api.readinessProbe;
    expect(r.periodSeconds * r.successThreshold).toBeGreaterThanOrEqual(30); // = minReadySeconds 30
    expect(r.timeoutSeconds).toBeGreaterThanOrEqual(10);
    expect(r.periodSeconds * r.failureThreshold).toBeGreaterThanOrEqual(30);
    expect(api.livenessProbe.timeoutSeconds).toBeGreaterThanOrEqual(10);
    expect(api.livenessProbe.initialDelaySeconds).toBeGreaterThanOrEqual(90); // no startupProbe in the zinc chart
    expect(api.replicaCount).toBe(1);
  });
  test('staging (first): chart minReadySeconds 60 + startupProbe replace the readiness/liveness workarounds', () => {
    const api = zincApi('gitops/nitrite-staging/values/zinc.yaml');
    expect(api.minReadySeconds).toBe(60);
    expect(api.readinessProbe).toEqual({ successThreshold: 1 }); // everything else inherited from the base
    expect(api.livenessProbe).toEqual({ initialDelaySeconds: 5 }); // chart default; the startupProbe covers the boot
    expect(api.startupProbe).toBeUndefined(); // chart default (/health/live, 5 s x 36, 10 s timeout)
    expect(api.rollingUpdate).toEqual({ maxSurge: 2, maxUnavailable: 0 }); // two pods: two new ones at once
  });
  test('argon chart: minReadySeconds, maxUnavailable 0, startupProbe, 5 s probe timeouts', () => {
    const v = Bun.YAML.parse(read('gitops/charts/argon/values.yaml')) as any;
    expect(v.minReadySeconds).toBeGreaterThanOrEqual(30);
    expect(v.rollingUpdate.maxUnavailable).toBe(0);
    expect(v.rollingUpdate.maxSurge).toBeGreaterThanOrEqual(1);
    expect(v.startupProbe.periodSeconds * v.startupProbe.failureThreshold).toBeGreaterThanOrEqual(120);
    expect(v.readinessProbe.timeoutSeconds).toBeGreaterThanOrEqual(5);
    expect(v.livenessProbe.timeoutSeconds).toBeGreaterThanOrEqual(5);
    const tpl = read('gitops/charts/argon/templates/deployment.yaml');
    for (const k of ['minReadySeconds:', 'startupProbe:', 'maxUnavailable:', 'timeoutSeconds:']) expect(tpl).toContain(k);
    for (const env of ['gitops/nitrite', 'gitops/nitrite-staging']) {
      const o = Bun.YAML.parse(read(env + '/values/argon.yaml')) as any;
      expect(o.minReadySeconds).toBeUndefined(); // both envs take the chart default
      if (env === 'gitops/nitrite') expect(o.rollingUpdate).toBeUndefined();
    }
  });
});

describe('two pods or more (staging first, owner 2026-12-24)', () => {
  const sv = (svc: string) => Bun.YAML.parse(read(`gitops/nitrite-staging/values/${svc}.yaml`)) as any;
  const parts = { argon: sv('argon'), zinc: sv('zinc').api };
  test('prod values do not change: one pod, no autoscaling, no spread (prod follows by its own PR)', () => {
    for (const f of ['argon', 'zinc', 'lithium']) {
      const t = read(`gitops/nitrite/values/${f}.yaml`);
      expect(t).not.toMatch(/topologySpreadConstraints|podDisruptionBudget|enabled: true, minReplicas/);
    }
  });
  test.each(['argon', 'zinc'] as const)('%s: HPA on CPU only, 2 to 4, hard spread by server, two new pods at once', (n) => {
    const p = parts[n];
    expect(p.autoscaling.enabled).toBe(true);
    expect(p.autoscaling.minReplicas).toBeGreaterThanOrEqual(2);
    // of what a pod ASKS for (0.1 and 0.2 CPU), far below its limit (1 and 2 CPU)
    expect(p.autoscaling.targetCPUUtilizationPercentage).toBe({ argon: 250, zinc: 300 }[n]);
    expect(p.autoscaling.targetMemoryUtilizationPercentage).toBeUndefined(); // memory is always ~80-110% used
    const c = p.topologySpreadConstraints[0];
    expect([c.maxSkew, c.topologyKey, c.whenUnsatisfiable, c.matchLabelKeys]).toEqual([1, 'kubernetes.io/hostname', 'DoNotSchedule', ['pod-template-hash']]);
    // tainted servers our pods may not use count as empty ones: minDomains 2 + nodeTaintsPolicy Honor, else both pods could share one server
    expect([c.minDomains, c.nodeTaintsPolicy]).toEqual([2, 'Honor']);
    expect(p.rollingUpdate).toEqual({ maxSurge: 2, maxUnavailable: 0 });
  });
  test('argon: PDB, drain (grace > pre-stop sleep + 15 s), 65 s keep-alive, sticky ALB, fast health check', () => {
    const a = parts.argon;
    expect(a.podDisruptionBudget).toEqual({ enabled: true, maxUnavailable: 1 });
    expect(a.terminationGracePeriodSeconds).toBeGreaterThanOrEqual(a.preStopSleepSeconds + 15);
    expect(a.env.KEEP_ALIVE_TIMEOUT).toBe('65000');
    const an = a.ingress.annotations;
    expect(an['alb.ingress.kubernetes.io/target-group-attributes']).toContain('stickiness.enabled=true');
    expect(an['alb.ingress.kubernetes.io/healthcheck-interval-seconds']).toBe('10');
  });
  test('zinc: PDB manifest in the staging data app, base drain stays (grace > pre-stop + 15 s)', () => {
    const pdb = docs('gitops/nitrite-staging/data/zinc-api-pdb.yaml')[0];
    expect([pdb.kind, pdb.spec.maxUnavailable, pdb.spec.selector.matchLabels['app.kubernetes.io/name']]).toEqual(['PodDisruptionBudget', 1, 'zinc-api']);
    expect(read('gitops/nitrite-staging/data/kustomization.yaml')).toContain('zinc-api-pdb.yaml');
    const base = Bun.YAML.parse(read('gitops/nitrite/values/zinc.yaml')).api;
    expect(base.terminationGracePeriodSeconds).toBeGreaterThanOrEqual(base.preStopSleepSeconds + 15);
  });
  test('the three staging Ingress drop a dead server after ~20 s', () => {
    for (const v of [parts.argon.ingress.annotations, parts.zinc.ingress.annotations, sv('lithium').ingress.annotations]) {
      expect(v['alb.ingress.kubernetes.io/healthcheck-interval-seconds']).toBe('10');
      expect(v['alb.ingress.kubernetes.io/healthcheck-timeout-seconds']).toBe('5');
      expect(v['alb.ingress.kubernetes.io/unhealthy-threshold-count']).toBe('2');
    }
  });
  test('tin and helium stay at one pod', () => {
    for (const f of ['tin', 'helium']) expect(read(`gitops/nitrite-staging/values/${f}.yaml`)).not.toMatch(/topologySpreadConstraints|minReplicas|autoscaling:\s*\{?\s*enabled: true/);
  });
  test('lithium (needs chart v1.9.0): HPA 2-3 on CPU only, hard spread, PDB, drain, pool 10', () => {
    const l = sv('lithium');
    expect(l.autoscaling).toEqual({ enabled: true, minReplicas: 2, maxReplicas: 3, targetCPUUtilizationPercentage: 200 });
    expect(l.topologySpreadConstraints[0]).toEqual({ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'DoNotSchedule', minDomains: 2, nodeTaintsPolicy: 'Honor', matchLabelKeys: ['pod-template-hash'] });
    expect(l.podDisruptionBudget).toEqual({ enabled: true, maxUnavailable: 1 });
    expect(l.terminationGracePeriodSeconds).toBeGreaterThanOrEqual(l.preStopSleepSeconds + 15);
    expect(l.rollingUpdate).toEqual({ maxSurge: 2, maxUnavailable: 0 });
    expect(l.app.databasePoolSize).toBe(10);
    const rev = (env: string, f: string) => read(f).match(/chart: aldehyde-lithium\n\s+targetRevision: (v[\d.]+)/)?.[1];
    expect(rev('staging', 'gitops/clusters/raichu-emerald/staging/apps.yaml')).toBe('v1.9.0');
    expect(rev('prod', 'gitops/clusters/raichu-emerald/nitrite.yaml')).toBe('v1.6.0'); // prod follows by its own PR
  });
  test('zinc (needs a zinc with MaxPoolSize): pool 30 per pod; zinc and Logto each stay under their OWN 200 connections', () => {
    const pool = sv('zinc').appSettings.Database.MAIN.MaxPoolSize;
    expect(pool).toBe(30);
    const maxZinc = sv('zinc').api.autoscaling.maxReplicas + sv('zinc').api.rollingUpdate.maxSurge; // 4 + a rollout of 2
    expect(maxZinc * pool + 10 /* quote service */).toBeLessThanOrEqual(200);
    // Logto: up to 3 pools x pool size per pod, up to 5 pods (3 + a rollout of 2); a SEPARATE database, not added to zinc's
    expect(3 * sv('lithium').app.databasePoolSize * (sv('lithium').autoscaling.maxReplicas + sv('lithium').rollingUpdate.maxSurge)).toBeLessThanOrEqual(200);
  });
  test('both databases of both environments: max_connections 200, set once in the shared file', () => {
    const dbs = docs('gitops/nitrite/data/postgres.yaml').filter((d) => d.kind === 'Cluster');
    expect(dbs.map((d) => [d.metadata.name, d.spec.postgresql.parameters.max_connections])).toEqual([['zinc-maindb', '200'], ['lithium-maindb', '200']]);
    expect(read('gitops/nitrite-staging/data/kustomization.yaml')).not.toContain('max_connections:');
  });
});

// ---------------- rendered output (RENDER_DIR) ----------------
const R = process.env.RENDER_DIR;
const rendered = (env: 'prod' | 'staging') =>
  readdirSync(join(R!, env)).map((f) => ({ app: f, text: readFileSync(join(R!, env, f), 'utf8') }));
// a prod host: snatcherseal.com, www./api./auth.snatcherseal.com (not *.staging.snatcherseal.com)
// An email ADDRESS @snatcherseal.com is not a prod host: both envs send as
// noreply@snatcherseal.com (one SES domain identity, terraform ses.tf).
const PROD_HOST = /(?<![\w.@-])(?:(?:www|api|auth)\.)?snatcherseal\.com/;
const PROD_REFS = [/\bnitrite\.svc\b/, /\/nitrite\/raichu\//, /snatcherseal-nitrite-raichu-(store|backup)\b/, /name: aws-ssm$/m, /namespace: nitrite$/m];

describe.skipIf(!R || !existsSync(join(R ?? '', 'staging')))('rendered envs', () => {
  test('staging never points at prod (hosts, namespace, store, bucket, in-cluster URLs)', () => {
    for (const { app, text } of rendered('staging')) {
      // the test account's DOMAIN (TEST_ACCOUNT_DOMAIN: the address must be on a domain we control) is not a host
      const hosts = text.replace(/name: TEST_ACCOUNT_DOMAIN\n\s+value: "?snatcherseal\.com"?\n/g, '');
      expect({ app, hit: hosts.match(PROD_HOST)?.[0] }).toEqual({ app, hit: undefined });
      for (const re of PROD_REFS) expect({ app, hit: text.match(re)?.[0] }).toEqual({ app, hit: undefined });
    }
  });

  test('rollout safety renders in both envs: zinc-api + argon never drop below the ready pod', () => {
    for (const env of ['prod', 'staging'] as const) {
      const deps = rendered(env)
        .flatMap((r) => docsOf(r.text))
        .filter((d: any) => d?.kind === 'Deployment' && ['zinc-api', 'nitrite-argon'].includes(d.metadata.name));
      expect(deps.map((d: any) => d.metadata.name).sort()).toEqual(['nitrite-argon', 'zinc-api']);
      for (const d of deps as any[]) {
        expect({ env, n: d.metadata.name, s: d.spec.strategy.rollingUpdate }).toEqual({ env, n: d.metadata.name, s: { maxSurge: env === 'staging' ? 2 : 1, maxUnavailable: 0 } }); // staging runs 2+ pods: two new at once
        const c = d.spec.template.spec.containers[0];
        expect(c.readinessProbe.timeoutSeconds).toBeGreaterThanOrEqual(5);
        if (d.metadata.name === 'zinc-api') {
          // the new pod must stay Ready for 30+ s before the old one goes: consecutive passes (prod) or minReadySeconds (staging)
          expect(Math.max(c.readinessProbe.successThreshold * c.readinessProbe.periodSeconds, d.spec.minReadySeconds ?? 0)).toBeGreaterThanOrEqual(30);
          expect(c.livenessProbe.timeoutSeconds).toBeGreaterThanOrEqual(10);
          if (env === 'staging') {
            expect(d.spec.minReadySeconds).toBe(60);
            expect(c.readinessProbe.successThreshold).toBe(1);
            expect(c.livenessProbe.initialDelaySeconds).toBeLessThan(90);
            expect(c.startupProbe.httpGet.path).toBe('/health/live');
            expect(c.startupProbe.periodSeconds * c.startupProbe.failureThreshold).toBeGreaterThanOrEqual(120);
            expect(c.startupProbe.timeoutSeconds).toBeGreaterThanOrEqual(10);
          }
        } else {
          expect(d.spec.minReadySeconds).toBeGreaterThanOrEqual(30);
          expect(c.startupProbe).toBeDefined();
        }
      }
    }
  });

  test('prod never points at staging', () => {
    for (const { app, text } of rendered('prod')) expect({ app, staging: /staging/i.test(text) }).toEqual({ app, staging: false });
  });

  // zinc Payment:Card:Require3ds (TEMPORARILY false on prod, the sandbox test bed).
  // Every place an env sets it: the api/migration settings ConfigMaps and the
  // ExternalSecret env (which wins at runtime).
  const zincFlags = (env: 'prod' | 'staging') => {
    const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const out = { require3ds: [] as unknown[], allowLive: [] as unknown[] };
    for (const d of all) {
      if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
        for (const v of Object.values(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          if (s?.Payment?.Card && 'Require3ds' in s.Payment.Card) out.require3ds.push(s.Payment.Card.Require3ds);
          if (s?.Payment?.Airwallex && 'AllowLive' in s.Payment.Airwallex) out.allowLive.push(s.Payment.Airwallex.AllowLive);
        }
      }
      if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
        const data = d.spec.target.template.data;
        if ('ATOMI_Payment__Card__Require3ds' in data) out.require3ds.push(data.ATOMI_Payment__Card__Require3ds);
        if ('ATOMI_Payment__Airwallex__AllowLive' in data) out.allowLive.push(data.ATOMI_Payment__Airwallex__AllowLive);
      }
    }
    return out;
  };
  const truthy = (v: unknown) => v === true || v === 'true';
  // key NAMES are plaintext in a sops file; no key needed
  const awLiveSealed = Object.keys((Bun.YAML.parse(read('secrets/secrets.sops.yaml')) as any).airwallex ?? {}).some((k) => k.startsWith('live_'));

  test('zinc Logto user deletion: both envs render the creds-guarded ON, each against its own Logto', () => {
    const esOf = (env: 'prod' | 'staging') =>
      rendered(env)
        .filter((r) => r.app.endsWith('-zinc.yaml'))
        .flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
    const p = esOf('prod');
    expect(p.spec.target.template.data.ATOMI_LogtoUserDeletion__Enabled).toBe(GUARD_RENDERED);
    expect(p.spec.target.template.data.ATOMI_LogtoUserDeletion__Endpoint).toBe('http://lithium.nitrite.svc');
    for (const k of LOGTO_DELETION_KEYS) expect({ k, set: p.spec.target.template.data[k] !== undefined }).toEqual({ k, set: true });
    expect(p.spec.data.filter((x: any) => x.remoteRef.key === 'nitrite-logto-apps').map((x: any) => x.remoteRef.property).sort()).toEqual([
      'SITE_APP_ID',
      'ZINC_CLIENT_ID',
      'ZINC_CLIENT_SECRET',
    ]);
    const st = esOf('staging');
    expect(st.spec.target.template.data.ATOMI_LogtoUserDeletion__Enabled).toBe(GUARD_RENDERED);
    expect(st.spec.target.template.data.ATOMI_LogtoUserDeletion__Endpoint).toBe('http://lithium.nitrite-staging.svc');
    expect(st.spec.data.filter((x: any) => x.remoteRef.key === 'nitrite-logto-apps').map((x: any) => x.remoteRef.property).sort()).toEqual([
      'SITE_APP_ID',
      'ZINC_CLIENT_ID',
      'ZINC_CLIENT_SECRET',
    ]);
  });

  test('zinc Require3ds: never false once Airwallex can go live (live keys sealed or AllowLive)', () => {
    for (const env of ['prod', 'staging'] as const) {
      const f = zincFlags(env);
      expect({ env, found: f.require3ds.length > 0 && f.allowLive.length > 0 }).toEqual({ env, found: true });
      const live = awLiveSealed || f.allowLive.some(truthy);
      if (live) expect({ env, live, require3ds: f.require3ds.map(truthy) }).toEqual({ env, live, require3ds: f.require3ds.map(() => true) });
    }
  });

  test('zinc Require3ds: settings and the ES env agree in each env; staging keeps the default (true)', () => {
    for (const env of ['prod', 'staging'] as const) {
      const vals = new Set(zincFlags(env).require3ds.map(truthy));
      expect({ env, values: [...vals] }).toEqual({ env, values: [...vals].slice(0, 1) });
    }
    expect(zincFlags('staging').require3ds.every(truthy)).toBe(true);
  });

  // zinc Payment:Card:BookingsEnabled (card checkout). ON in both envs since the owner prod batch (2026-12-21),
  // Airwallex DEMO sandbox only (never with Airwallex live).
  // The ES env wins at runtime, so it must agree with the settings ConfigMaps.
  const cardBookings = (env: 'prod' | 'staging') => {
    const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const out: unknown[] = [];
    for (const d of all) {
      if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
        for (const v of Object.values(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          if (s?.Payment?.Card && 'BookingsEnabled' in s.Payment.Card) out.push(s.Payment.Card.BookingsEnabled);
        }
      }
      if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
        const data = d.spec.target.template.data;
        if ('ATOMI_Payment__Card__BookingsEnabled' in data) out.push(data.ATOMI_Payment__Card__BookingsEnabled);
      }
    }
    return out;
  };

  // Selling is ON, or stopped on purpose (RUNBOOK "Emergency: stop selling"). The ExternalSecret decides (env beats the
  // settings file), so it must say exactly "true" or "false"; "true" needs every other source to agree, and a "false"
  // that is only in the settings file would stop nothing.
  const sales = (env: 'prod' | 'staging', method: 'Card' | 'PayNow') => {
    const es = rendered(env)
      .filter((r) => r.app.endsWith('-zinc.yaml'))
      .flatMap((r) => docsOf(r.text))
      .find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
    const v = es.spec.target.template.data[`ATOMI_Payment__${method}__BookingsEnabled`];
    expect(['true', 'false']).toContain(v);
    return v === 'true';
  };
  const expectCardSales = (env: 'prod' | 'staging') => {
    expect(cardBookings(env).length).toBeGreaterThan(0);
    if (sales(env, 'Card')) expect({ env, card: cardBookings(env).map(truthy) }).toEqual({ env, card: cardBookings(env).map(() => true) });
  };

  test('zinc card bookings: ON everywhere (or stopped in the ExternalSecret), and never on with Airwallex live', () => {
    for (const env of ['prod', 'staging'] as const) expectCardSales(env);
    for (const env of ['prod', 'staging'] as const) expect({ env, live: zincFlags(env).allowLive.some(truthy) }).toEqual({ env, live: false });
  });

  // zinc Booking:MultiTripSubmitEnabled (the cart: several trips, ONE checkout). Staging ON; prod is not touched
  // at all (no Booking settings rendered, so zinc's own default false applies). It only works with card bookings,
  // so it may never be on where those are off.
  const multiTrip = (env: 'prod' | 'staging') => {
    const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const out: unknown[] = [];
    for (const d of all) {
      if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
        for (const v of Object.values(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          if (s?.Booking && 'MultiTripSubmitEnabled' in s.Booking) out.push(s.Booking.MultiTripSubmitEnabled);
        }
      }
      if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
        const data = d.spec.target.template.data;
        if ('ATOMI_Booking__MultiTripSubmitEnabled' in data) out.push(data.ATOMI_Booking__MultiTripSubmitEnabled);
      }
    }
    return out;
  };

  test('zinc multi-trip cart: ON everywhere in both envs (with card bookings on)', () => {
    const st = multiTrip('staging');
    const pr = multiTrip('prod');
    expect(st.length).toBeGreaterThan(0);
    expect(st.map(truthy)).toEqual(st.map(() => true));
    expect(pr.length).toBeGreaterThan(0);
    expect(pr.map(truthy)).toEqual(pr.map(() => true));
    // the cart needs card bookings: on everywhere the cart is
    for (const env of ['prod', 'staging'] as const) expectCardSales(env);
    expect(zincFlags('staging').allowLive.some(truthy)).toBe(false);
  });

  test('rendered: each env\'s zinc ExternalSecret reads Booking:PassportKeySecret once, from its own store', () => {
    const es = (env: 'prod' | 'staging') =>
      rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text)).find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
    const st = es('staging');
    expect(st.spec.secretStoreRef.name).toBe('aws-ssm-staging');
    expect(st.spec.data).toContainEqual({ secretKey: 'ATOMI_Booking__PassportKeySecret', remoteRef: { key: 'zinc/ATOMI_Booking__PassportKeySecret' } });
    const pr = es('prod');
    expect(pr.spec.secretStoreRef.name).toBe('aws-ssm');
    for (const env of ['prod', 'staging'] as const)
      expect({ env, n: es(env).spec.data.filter((x: any) => x.secretKey === 'ATOMI_Booking__PassportKeySecret').length }).toEqual({ env, n: 1 });
  });

  // zinc multi-slot booking (several acceptable times on one trip). ON in both envs. zinc refuses to start with the flags
  // on unless SlotAwareBuyerConfirmed, so they must travel together;
  // it also needs the cart gate (multi-trip submit + card bookings).
  const multiSlot = (env: 'prod' | 'staging') => {
    const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const out: Record<string, unknown[]> = {
      MultiSlotEnabled: [],
      PartyTogetherEnabled: [],
      SlotAwareBuyerConfirmed: [],
      MultiSlotPriorityEnabled: [],
      MultiSlotPayNowEnabled: [],
    };
    for (const d of all) {
      if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
        for (const v of Object.values(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          for (const k of Object.keys(out)) if (s?.Booking && k in s.Booking) out[k].push(s.Booking[k]);
        }
      }
      if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
        const data = d.spec.target.template.data;
        for (const k of Object.keys(out)) if (`ATOMI_Booking__${k}` in data) out[k].push(data[`ATOMI_Booking__${k}`]);
      }
    }
    return out;
  };

  // The env's OWN values file decides: MultiSlotEnabled true = on; false = the emergency switch-off (RUNBOOK "Emergency:
  // switch several-times booking off"), which must then hold for all four switches: zinc refuses to start with the
  // priority or PayNow switch on alone, and the old pod would keep the feature running.
  const slotValues = (env: 'prod' | 'staging') =>
    (Bun.YAML.parse(read(`gitops/${env === 'prod' ? 'nitrite' : 'nitrite-staging'}/values/zinc.yaml`)) as any).api.appSettings.Booking;

  test('zinc multi-slot: ON, or all four switches OFF together; the slot-aware buyer stays confirmed; the cart gate is on', () => {
    for (const env of ['prod', 'staging'] as const) {
      const on = slotValues(env).MultiSlotEnabled;
      expect(typeof on).toBe('boolean'); // never just missing
      const live = multiSlot(env);
      const switches = ['MultiSlotEnabled', 'PartyTogetherEnabled', 'MultiSlotPriorityEnabled', ...(on ? [] : ['MultiSlotPayNowEnabled'])];
      for (const k of [...switches, 'SlotAwareBuyerConfirmed']) {
        const want = k === 'SlotAwareBuyerConfirmed' ? true : on;
        expect({ env, k, found: live[k].length > 0 }).toEqual({ env, k, found: true });
        expect({ env, k, v: live[k].map(truthy) }).toEqual({ env, k, v: live[k].map(() => want) });
      }
      expect(multiTrip(env).map(truthy)).toEqual(multiTrip(env).map(() => true));
      expectCardSales(env);
    }
  });

  test('tin buyer.slotAware: true in both envs; the buyer itself stays OFF and payEnabled stays false', () => {
    const stg = Bun.YAML.parse(read('gitops/nitrite-staging/values/tin.yaml')) as any;
    const base = Bun.YAML.parse(read('gitops/nitrite/values/tin.yaml')) as any;
    expect(stg.appSettings.buyer.slotAware).toBe(true);
    expect(base.appSettings.buyer.slotAware).toBe(true);
    expect(base.buyer.enabled).toBe(false);
    expect(base.appSettings.buyer.payEnabled).toBe(false);
    expect(JSON.stringify(stg)).not.toContain('payEnabled');
  });

  // Unclear KTMB payment check: tin recoverer.walletCheckEnable + zinc Booking:KtmbNotPaidEnabled travel together,
  // OFF in staging since 2026-12-24 (KTMB's wallet number can stay the same after a purchase, so "not paid" proves nothing);
  // still on in prod, where the recoverer itself stays OFF (inert until launch).
  test('unclear-payment check: OFF in staging, on in prod (tin + zinc together); the recoverer and repair stay off', () => {
    const stg = Bun.YAML.parse(read('gitops/nitrite-staging/values/tin.yaml')) as any;
    const base = Bun.YAML.parse(read('gitops/nitrite/values/tin.yaml')) as any;
    expect(stg.appSettings.recoverer.walletCheckEnable).toBe(false);
    expect(base.appSettings.recoverer.walletCheckEnable).toBe(true);
    expect(base.recoverer.enabled).toBe(false);
    expect(base.appSettings.recoverer.repairEnable).toBe(false);
    const zincFlag = (env: 'prod' | 'staging') => {
      const found: unknown[] = [];
      for (const d of rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text))) {
        if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
          for (const v of Object.values(d.data ?? {})) {
            const s = Bun.YAML.parse(String(v)) as any;
            if (s?.Booking && 'KtmbNotPaidEnabled' in s.Booking) found.push(s.Booking.KtmbNotPaidEnabled);
          }
        }
        if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
          const data = d.spec.target.template.data;
          if ('ATOMI_Booking__KtmbNotPaidEnabled' in data) found.push(data.ATOMI_Booking__KtmbNotPaidEnabled);
        }
      }
      return found;
    };
    expect(zincFlag('staging').length).toBeGreaterThan(0);
    expect(zincFlag('staging').map(truthy)).toEqual(zincFlag('staging').map(() => false));
    expect(zincFlag('prod').length).toBeGreaterThan(0);
    expect(zincFlag('prod').map(truthy)).toEqual(zincFlag('prod').map(() => true));
  });

  // zinc Payment:PayNow:{Enabled,BookingsEnabled,AutoRefundEnabled}. ON in both envs (DEMO sandbox) since the
  // owner prod batch (2026-12-21). The ES env wins, so both sources must agree.
  const payNowFlags = (env: 'prod' | 'staging') => {
    const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const keys = ['Enabled', 'BookingsEnabled', 'AutoRefundEnabled'] as const;
    const out: Record<(typeof keys)[number], unknown[]> = { Enabled: [], BookingsEnabled: [], AutoRefundEnabled: [] };
    for (const d of all) {
      if (d?.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name)) {
        for (const v of Object.values(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          for (const k of keys) if (s?.Payment?.PayNow && k in s.Payment.PayNow) out[k].push(s.Payment.PayNow[k]);
        }
      }
      if (d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc') {
        const data = d.spec.target.template.data;
        for (const k of keys) if (`ATOMI_Payment__PayNow__${k}` in data) out[k].push(data[`ATOMI_Payment__PayNow__${k}`]);
      }
    }
    return out;
  };

  test('zinc PayNow: ON everywhere in both envs (new orders may be stopped in the ExternalSecret), and never on with Airwallex live', () => {
    // exact values only: .NET reads "True" / "TRUE" as true too, so anything but an explicit false is not "off"
    const isOn = (v: unknown) => v === true || v === 'true';
    const esOf = (env: 'prod' | 'staging') =>
      rendered(env)
        .filter((r) => r.app.endsWith('-zinc.yaml'))
        .flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc').spec.target.template.data;
    const st = payNowFlags('staging');
    const pr = payNowFlags('prod');
    for (const k of ['Enabled', 'BookingsEnabled', 'AutoRefundEnabled'] as const) {
      for (const [env, flags] of [['prod', pr], ['staging', st]] as const) {
        expect(flags[k].length).toBeGreaterThan(0);
        if (k === 'BookingsEnabled' && !sales(env, 'PayNow')) continue;
        // the ES env wins at runtime: it must pin every flag in both envs
        expect({ env, k, on: isOn(esOf(env)[`ATOMI_Payment__PayNow__${k}`]) }).toEqual({ env, k, on: true });
        expect({ env, k, on: flags[k].every(isOn) }).toEqual({ env, k, on: true });
      }
    }
    for (const env of ['prod', 'staging'] as const) expect({ env, live: zincFlags(env).allowLive.some(truthy) }).toEqual({ env, live: false });
  });

  test('zinc email over SES from noreply@snatcherseal.com: ON in staging, OFF in prod for the production day (the ES env wins)', () => {
    const docs = (env: 'prod' | 'staging') => rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
    const es = (env: 'prod' | 'staging') => docs(env).find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
    const api = (env: 'prod' | 'staging') =>
      docs(env)
        .filter((d: any) => d?.kind === 'ConfigMap' && d.metadata.name === 'zinc-api-config')
        .flatMap((d: any) => Object.values(d.data ?? {}).map((v) => Bun.YAML.parse(String(v)) as any))
        .filter((s: any) => s?.Notification);
    for (const env of ['prod', 'staging'] as const) {
      expect({ env, on: es(env).spec.target.template.data.ATOMI_Notification__Enabled }).toEqual({ env, on: env === 'prod' ? 'false' : 'true' });
      // zinc rejects every recipient when AllowAnyRecipient is false (empty allowlists)
      expect({ env, any: es(env).spec.target.template.data.ATOMI_Notification__AllowAnyRecipient }).toEqual({ env, any: 'true' });
    }
    const st = [...api('staging'), ...api('prod')];
    expect(api('staging').length).toBeGreaterThan(0);
    expect(api('prod').length).toBeGreaterThan(0);
    for (const s of st) {
      expect(s.Notification.Enabled).toBe(true);
      expect(s.Notification.AllowAnyRecipient).toBe(true);
      expect(s.Smtp.TRANSACTIONAL.Transport).toBe('Ses');
      // zinc refuses to start SES without a Region; IAM pins the sender address
      expect(s.Smtp.TRANSACTIONAL.Region).toBe('ap-southeast-1');
      expect(s.Smtp.TRANSACTIONAL.FromEmail).toBe('noreply@snatcherseal.com');
      expect(s.Brand.SenderEmail).toBe('noreply@snatcherseal.com');
    }
  });

  test('zinc PII config lands in both envs: KnownNetworks in the api settings, ReferenceKey from the env\'s own SSM tree', () => {
    for (const env of ['prod', 'staging'] as const) {
      const all = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).flatMap((r) => docsOf(r.text));
      const nets: Record<string, unknown> = {};
      for (const d of all) {
        if (d?.kind !== 'ConfigMap' || !/^zinc-.*-config$/.test(d.metadata.name)) continue;
        for (const [k, v] of Object.entries(d.data ?? {})) {
          const s = Bun.YAML.parse(String(v)) as any;
          if (s?.Pii) nets[`${d.metadata.name}/${k}`] = s.Pii.KnownNetworks;
        }
      }
      const api = Object.entries(nets).filter(([k]) => k.startsWith('zinc-api-config/'));
      expect({ env, api: api.length > 0 }).toEqual({ env, api: true });
      for (const [where, v] of Object.entries(nets)) {
        expect({ env, where, v }).toEqual({ env, where, v: ALB_CIDRS });
        expect((v as unknown[]).every(validCidr)).toBe(true);
      }
      const es = all.find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
      expect(es.spec.secretStoreRef.name).toBe(env === 'prod' ? 'aws-ssm' : 'aws-ssm-staging');
      expect(es.spec.data).toContainEqual({ secretKey: 'ATOMI_Pii__ReferenceKey', remoteRef: { key: 'zinc/ATOMI_Pii__ReferenceKey' } });
    }
  });

  // Owner decisions: sign-up OPEN on prod (2026-12-17) and on staging (2026-12-19); argon
  // auto-onboarding on in prod (Terms are Logto's ManualRegistrationOnly checkbox); OFF in staging since 2026-12-24: the owner
  // asked that new customers see and tick the Terms and Privacy boxes at the first sign-in (argon's /register page), staging first.
  test('sign-up: open in prod and staging; argon AUTO_ONBOARDING on in prod, off in staging (the boxes)', () => {
    const jobEnv = (env: 'prod' | 'staging', name: string) => {
      const job = rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Job' && d.metadata.name === 'lithium-provisioner');
      return job.spec.template.spec.containers[0].env.find((e: any) => e.name === name)?.value;
    };
    expect({ prod: jobEnv('prod', 'SIGN_IN_MODE'), staging: jobEnv('staging', 'SIGN_IN_MODE') }).toEqual({ prod: 'SignInAndRegister', staging: 'SignInAndRegister' });
    for (const env of ['prod', 'staging'] as const) {
      const dep = rendered(env).filter((r) => r.app.endsWith('-argon.yaml')).flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Deployment');
      const v = dep.spec.template.spec.containers[0].env?.find((e: any) => e.name === 'AUTO_ONBOARDING')?.value;
      expect({ env, AUTO_ONBOARDING: v }).toEqual({ env, AUTO_ONBOARDING: env === 'prod' ? 'true' : 'false' });
    }
  });

  // Email sign-up (RUNBOOK "Email (SES)"): both envs since the owner prod batch (2026-12-21), each from its own SSM tree.
  test('email sign-up: EMAIL=ses in both envs, each env reads its own SSM tree', () => {
    const docs = (env: 'prod' | 'staging') => rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text));
    const env_ = (env: 'prod' | 'staging') => {
      const job = docs(env).find((d: any) => d?.kind === 'Job' && d.metadata.name === 'lithium-provisioner');
      return Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value ?? e.valueFrom]));
    };
    const p = env_('prod');
    const s = env_('staging');
    expect({ prod: p.EMAIL, staging: s.EMAIL }).toEqual({ prod: 'ses', staging: 'ses' });
    expect({ prod: p.EMAIL_FROM_NAME, staging: s.EMAIL_FROM_NAME }).toEqual({ prod: 'SnatcherSeal', staging: 'SnatcherSeal Staging' });
    for (const e of [p, s]) {
      expect(e.EMAIL_FROM).toBe('noreply@snatcherseal.com'); // the only From IAM allows (terraform ses.tf)
      expect(e.SES_ACCESS_KEY_ID.secretKeyRef).toEqual({ name: 'lithium-email', key: 'SES_ACCESS_KEY_ID', optional: true });
      expect(e.SES_SECRET_ACCESS_KEY.secretKeyRef).toEqual({ name: 'lithium-email', key: 'SES_SECRET_ACCESS_KEY', optional: true });
    }
    // zinc's per-message sender = the same IAM-pinned address
    for (const env of ['prod', 'staging'] as const) {
      const z = rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')).map((r) => r.text).join('\n');
      expect({ env, sender: z.includes('SenderEmail: noreply@snatcherseal.com') }).toEqual({ env, sender: true });
    }
    const es = (env: 'prod' | 'staging') => docs(env).find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'lithium-email');
    expect({ prod: es('prod').spec.secretStoreRef.name, staging: es('staging').spec.secretStoreRef.name }).toEqual({ prod: 'aws-ssm', staging: 'aws-ssm-staging' });
  });

  // Logto fork image (RUNBOOK "Logto fork image"): both envs run the same commit build (owner prod batch 2026-12-21).
  test('lithium image: one pinned sha-<commit> per env, with 1.46.0 migrations; staging has the standard loader first', () => {
    const images = (env: 'prod' | 'staging') => [...new Set(rendered(env).filter((r) => r.app.endsWith('-lithium.yaml'))
      .flatMap((r) => r.text.match(/ghcr\.io\/atomicloud\/aldehyde\.logto:[^\s"']+/g) ?? []))];
    // prod follows on production day: then both lists are equal again
    expect(images('staging')).toEqual(['ghcr.io/atomicloud/aldehyde.logto:sha-c20b0043ae280662ff953872c206d732b7c6a558']);
    expect(images('prod')).toEqual(['ghcr.io/atomicloud/aldehyde.logto:sha-bd9b30560a07688e655648ae7040abf8bfae535d']);
    for (const env of ['prod', 'staging'] as const) {
      const text = rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).map((r) => r.text).join('\n');
      expect({ env, alt: /db alt deploy 1\.46\.0"/.test(text) }).toEqual({ env, alt: true }); // migrations target upstream 1.46.0
    }
  });

  // Logto's /api/status answers 204: the ALB must accept it, or every target is unhealthy and rollouts hang.
  test('lithium ALB health check accepts 204 in both envs', () => {
    for (const env of ['prod', 'staging'] as const) {
      const ing = rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Ingress' && d.metadata.name === 'lithium');
      expect(ing.metadata.annotations['alb.ingress.kubernetes.io/healthcheck-path']).toBe('/api/status');
      expect({ env, codes: ing.metadata.annotations['alb.ingress.kubernetes.io/success-codes'].split(',') }).toEqual({ env, codes: ['200', '204'] });
    }
  });

  // Fixed-code test account (RUNBOOK "Test account"): the Logto pod gets it in staging only.
  test('test account: staging Logto pod has TEST_ACCOUNT_EMAIL/DOMAIN; prod has none', () => {
    const podEnv = (env: 'prod' | 'staging') => {
      const dep = rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Deployment' && d.metadata.name === 'lithium');
      return Object.fromEntries((dep.spec.template.spec.containers[0].env ?? []).map((e: any) => [e.name, e.value]));
    };
    const p = podEnv('prod');
    const s = podEnv('staging');
    expect([p.TEST_ACCOUNT_EMAIL, p.TEST_ACCOUNT_DOMAIN]).toEqual([undefined, undefined]);
    expect([s.TEST_ACCOUNT_EMAIL, s.TEST_ACCOUNT_DOMAIN]).toEqual(['audit@snatcherseal.com', 'snatcherseal.com']);
  });

  // Sign in with Google (RUNBOOK "Google sign-in"): both envs since the owner prod batch (2026-12-21).
  test('GOOGLE: on in both envs, each reading the client from its own SSM tree', () => {
    const docs = (env: 'prod' | 'staging') => rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text));
    const env_ = (env: 'prod' | 'staging') => {
      const job = docs(env).find((d: any) => d?.kind === 'Job' && d.metadata.name === 'lithium-provisioner');
      return Object.fromEntries(job.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value ?? e.valueFrom]));
    };
    const p = env_('prod');
    const s = env_('staging');
    expect({ prod: p.GOOGLE, staging: s.GOOGLE }).toEqual({ prod: 'on', staging: 'on' });
    for (const [env, e] of [['prod', p], ['staging', s]] as const) {
      // optional: a missing Secret is an empty value, which the provisioner refuses (fail closed), not a stuck pod
      expect(e.GOOGLE_CLIENT_ID.secretKeyRef).toEqual({ name: 'lithium-google', key: 'GOOGLE_CLIENT_ID', optional: true });
      expect(e.GOOGLE_CLIENT_SECRET.secretKeyRef).toEqual({ name: 'lithium-google', key: 'GOOGLE_CLIENT_SECRET', optional: true });
      const es = docs(env).find((d: any) => d?.kind === 'ExternalSecret' && d.metadata.name === 'lithium-google');
      expect({ env, store: es.spec.secretStoreRef.name }).toEqual({ env, store: env === 'prod' ? 'aws-ssm' : 'aws-ssm-staging' });
      expect(es.spec.data.map((d: any) => d.remoteRef.key).sort()).toEqual(['lithium/GOOGLE_CLIENT_ID', 'lithium/GOOGLE_CLIENT_SECRET']);
      // the client is read by the provisioner Job only
      const all = rendered(env).flatMap((r) => docsOf(r.text));
      const readers = all.filter((d: any) => JSON.stringify(d).includes('lithium-google') && !['ExternalSecret', 'ConfigMap'].includes(d.kind)).map((d: any) => `${d.kind}/${d.metadata.name}`);
      expect({ env, readers }).toEqual({ env, readers: ['Job/lithium-provisioner'] });
    }
  });

  // zinc's Logto user deletion (nitrite-zinc app): both envs since the owner prod batch (2026-12-21).
  test('ZINC_APP: on in both envs (seed + provisioner)', () => {
    const docs = (env: 'prod' | 'staging') => rendered(env).filter((r) => r.app.endsWith('-lithium.yaml')).flatMap((r) => docsOf(r.text));
    const jobEnv = (env: 'prod' | 'staging', job: string) => {
      const j = docs(env).find((d: any) => d?.kind === 'Job' && d.metadata.name === job);
      return Object.fromEntries(j.spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    };
    for (const job of ['lithium-provisioner', 'lithium-logto-apps-seed']) {
      expect({ job, prod: jobEnv('prod', job).ZINC_APP, staging: jobEnv('staging', job).ZINC_APP }).toEqual({ job, prod: 'on', staging: 'on' });
    }
    // the only consumer of the new keys is zinc's ExternalSecret, in both envs
    for (const env of ['prod', 'staging'] as const) {
      const all = rendered(env).flatMap((r) => docsOf(r.text)).filter((d: any) => d?.kind === 'ExternalSecret');
      expect({ env, readers: all.filter((d: any) => JSON.stringify(d).includes('ZINC_CLIENT_')).map((d: any) => d.metadata.name) }).toEqual({ env, readers: ['zinc'] });
    }
  });

  // lighter hosted sign-in page (slow networks): both envs since the owner prod batch (2026-12-21).
  test('SIGN_IN_ASSETS: light in both envs', () => {
    const job = (env: 'prod' | 'staging') =>
      rendered(env)
        .filter((r) => r.app.endsWith('-lithium.yaml'))
        .flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Job' && d.metadata.name === 'lithium-provisioner');
    const value = (env: 'prod' | 'staging') =>
      job(env).spec.template.spec.containers[0].env.find((e: any) => e.name === 'SIGN_IN_ASSETS')?.value;
    expect({ prod: value('prod'), staging: value('staging') }).toEqual({ prod: 'light', staging: 'light' });
  });

  // the audit test user: staging only. Code-only sign-in (since the admin email step, !A295) and LOGTO_I18N
  // (owner prod batch 2026-12-21): both envs.
  test('TEST_ACCOUNT_*: staging only; SIGN_IN_POLICY=code + LOGTO_I18N: both envs', () => {
    const env = (e: 'prod' | 'staging') => {
      const job = rendered(e)
        .filter((r) => r.app.endsWith('-lithium.yaml'))
        .flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Job' && d.metadata.name === 'lithium-provisioner');
      const list: any[] = job.spec.template.spec.containers[0].env;
      return Object.fromEntries(['SIGN_IN_POLICY', 'TEST_ACCOUNT_EMAIL', 'TEST_ACCOUNT_DOMAIN', 'LOGTO_I18N'].map((k) => [k, list.find((x) => x.name === k)?.value]));
    };
    expect(env('prod')).toEqual({ SIGN_IN_POLICY: 'code', TEST_ACCOUNT_EMAIL: undefined, TEST_ACCOUNT_DOMAIN: undefined, LOGTO_I18N: 'on' });
    expect(env('staging')).toEqual({ SIGN_IN_POLICY: 'code', TEST_ACCOUNT_EMAIL: 'audit@snatcherseal.com', TEST_ACCOUNT_DOMAIN: 'snatcherseal.com', LOGTO_I18N: 'on' });
  });

  test('every namespaced object sits in its env namespace', () => {
    for (const [env, ns] of [['prod', PROD_NS], ['staging', STAGING_NS]] as const) {
      for (const { app, text } of rendered(env)) {
        for (const d of docsOf(text)) {
          if (d.metadata?.namespace) expect({ app, obj: `${d.kind}/${d.metadata.name}`, ns: d.metadata.namespace }).toEqual({ app, obj: `${d.kind}/${d.metadata.name}`, ns });
        }
      }
    }
  });

  test('Ingress hosts: staging only *.staging names, prod none of them', () => {
    const hosts = (env: 'prod' | 'staging') =>
      rendered(env).flatMap(({ text }) => docsOf(text).filter((d) => d.kind === 'Ingress').flatMap((d) => d.spec.rules.map((r: any) => r.host)));
    expect(hosts('staging').sort()).toEqual(['api.staging.snatcherseal.com', 'auth.staging.snatcherseal.com', 'backoffice.staging.snatcherseal.com', 'staging.snatcherseal.com']);
    expect(hosts('prod').some((h) => h.includes('staging'))).toBe(false);
  });

  test('same objects in both envs, except: no www redirect in staging; the quote service and silicon (backoffice) staging-only', () => {
    const ids = (env: 'prod' | 'staging') =>
      new Set(
        rendered(env).flatMap(({ text }) =>
          // generated ConfigMaps carry a content hash suffix; lithium chart >= v1.5.0 names its
          // migrate/setup Jobs with a 12-hex release hash when image.tag is a commit build
          docsOf(text).map((d) => `${d.kind}/${String(d.metadata?.name).replace(/-[a-z0-9]{10}$/, '').replace(/^(lithium-(?:migrate|setup))-[0-9a-f]{12}$/, '$1')}`),
        ),
      );
    const p = ids('prod');
    const s = ids('staging');
    // helium-refunder: pays back bookings without a ticket; production waits for the owner's yes
    // quote: the internal quote service (its app, its read-only DB role password, its private model store and the
    // retrain CronJobs), staging only
    // silicon: the backoffice (staff site) and its sign-in app Job + ConfigMap, staging only
    expect([...s].filter((x) => !p.has(x)).sort()).toEqual([
      'Cluster/quote-store',
      'ConfigMap/lithium-silicon-app',
      ...(realTicketDay() ? [] : ['ConfigMap/helium-refunder-config', 'CronJob/helium-refunder']),
      'ConfigMap/quote-known-hosts',
      'CronJob/quote-retrain-nightly',
      'CronJob/quote-retrain-requests',
      'Deployment/nitrite-silicon',
      'Deployment/quote',
      'ExternalSecret/quote',
      'ExternalSecret/quote-deploy-key',
      'ExternalSecret/quote-maindb-role',
      'ExternalSecret/silicon',
      'HorizontalPodAutoscaler/lithium', // two pods or more: staging first
      'HorizontalPodAutoscaler/nitrite-argon',
      'HorizontalPodAutoscaler/zinc-api',
      'Ingress/nitrite-silicon',
      'Job/lithium-silicon-app',
      'Job/quote-db-grant',
      'PodDisruptionBudget/lithium',
      'PodDisruptionBudget/nitrite-argon',
      'PodDisruptionBudget/zinc-api',
      'Service/nitrite-silicon',
      'Service/quote',
      // 'Deployment/tin' is tin-terminator: the rule above takes its 10 letters for a hash
      ...(realTicketDay() ? ['buyer', 'recoverer', 'terminator'].map((m) => `ConfigMap/tin-${m}-config`).concat('Deployment/tin', 'Deployment/tin-buyer', 'Deployment/tin-recoverer') : []),
    ].sort());
    expect([...p].filter((x) => !s.has(x)).sort()).toEqual([
      ...(realTicketDay() ? ['ConfigMap/helium-scheduler-config', 'CronJob/helium-scheduler'] : []),
      'Ingress/nitrite-argon-redirect',
    ]);
  });

  test('tin replicas follow each env\'s switch; cdc always runs', () => {
    const reps = (env: 'prod' | 'staging') =>
      Object.fromEntries(
        rendered(env)
          .filter(({ app }) => app.endsWith('tin.yaml'))
          .flatMap(({ text }) => docsOf(text).filter((d) => ['Deployment', 'StatefulSet'].includes(d.kind)).map((d) => [d.metadata.name, d.spec.replicas])),
      );
    for (const [env, rel] of [['prod', 'gitops/nitrite/values/tin.yaml'], ['staging', 'gitops/nitrite-staging/values/tin.yaml']] as const) {
      const { ktmbLoginReplicas: sw, poller } = Bun.YAML.parse(read(rel)) as any;
      const extra = env === 'staging' && realTicketDay() ? { 'tin-buyer': 0, 'tin-recoverer': 0, 'tin-terminator': 0 } : {};
      expect({ env, reps: reps(env) }).toEqual({ env, reps: { 'tin-cdc': 1, 'tin-enricher': sw, 'tin-loginer': sw, 'tin-poller': poller.replicaCount, 'tin-reserver': sw, ...extra } });
    }
  });

  test('staging tin: no buyer, the same worker modules as prod (but on a named day of the real-ticket test)', () => {
    const names = (env: 'prod' | 'staging') =>
      rendered(env)
        .filter(({ app }) => app.endsWith('tin.yaml'))
        .flatMap(({ text }) => docsOf(text).filter((d) => ['Deployment', 'StatefulSet'].includes(d.kind)).map((d) => d.metadata.name))
        .sort();
    const extra = realTicketDay() ? ['tin-buyer', 'tin-recoverer', 'tin-terminator'] : [];
    expect(names('staging')).toEqual([...names('prod'), ...extra].sort());
    expect(names('staging').some((n) => n.includes('buyer'))).toBe(realTicketDay());
    expect(names('prod').some((n) => n.includes('buyer'))).toBe(false);
  });

  // tin reads Secret 'tin' as its environment, and that beats every settings file: "payEnabled: false" in the values is worth
  // nothing without this. A new key here is a new setting that no other check sees: add its name to the list on purpose.
  test("staging can't pay by its Secret: Pay is off in Secret 'tin' too, only the known keys, no KTMB address", () => {
    const KNOWN = [
      'ATOMI_BUYER__CONTACTNUMBER', 'ATOMI_BUYER__PAYENABLED', 'ATOMI_CACHE__LIVE__PASSWORD', 'ATOMI_CACHE__MAIN__PASSWORD', 'ATOMI_CACHE__STATE__PASSWORD',
      'ATOMI_CACHE__STREAM__PASSWORD', 'ATOMI_ENCRYPTOR__KEY', 'ATOMI_ENRICHER__EMAIL', 'ATOMI_ENRICHER__PASSWORD', 'ATOMI_KTMB__REQUESTSIGNATURE', 'ATOMI_POOL__LOGINS',
      'NITRITE_AUTH__CLIENT_ID', 'NITRITE_AUTH__CLIENT_SECRET', 'NITRITE_AUTH__RESOURCE', 'NITRITE_AUTH__SCOPES', 'NITRITE_AUTH__TIMEOUT_SECONDS', 'NITRITE_AUTH__TOKEN_ENDPOINT',
      'ktmbEmail', 'ktmbPassword', 'm2mId', 'm2mSecret',
    ];
    const secrets = docsOf(rendered('staging').find(({ app }) => app.endsWith('tin.yaml'))!.text).filter((d) => /Secret$/.test(d.kind));
    expect(secrets.map((d) => `${d.kind}/${d.metadata.name} -> ${d.spec?.target?.name}`)).toEqual(['ExternalSecret/tin -> tin']);
    const { data = [], dataFrom, target } = secrets[0].spec;
    // boolean only, so a failing check never prints what is in there
    expect({ payIsOff: target.template.data.ATOMI_BUYER__PAYENABLED === 'false' }).toEqual({ payIsOff: true });
    // each key from one place, so nobody has to know which one wins
    expect([...Object.keys(target.template.data), ...data.map((d: any) => d.secretKey)].sort()).toEqual([...KNOWN].sort());
    expect({ dataFrom: !!dataFrom, templateFrom: !!target.template.templateFrom }).toEqual({ dataFrom: false, templateFrom: false });
    expect({ namesKtmb: /ktmb\.com/i.test(JSON.stringify(secrets)) }).toEqual({ namesKtmb: false });
  });

  const tinDocs = () => docsOf(rendered('staging').find(({ app }) => app.endsWith('tin.yaml'))!.text);
  test('staging tin as it really runs: no setting twice in other capitals, Pay off in the files, no other command or environment', () => {
    expect(renderedTinFaults(tinDocs(), (Bun.YAML.parse(read('gitops/nitrite-staging/values/tin.yaml')) as any).buyer.enabled === true)).toEqual([]);
  });
  test('...and that check goes red for each way round it', () => {
    const guard = { ktmb: { ...GUARD, spoofIp: true }, poller: { engine: 'jobs', pollee: { configRef: 'e2e-helium-config', image: BUN_POLLER } }, buyer: { payEnabled: false } };
    const good = () => {
      const d = structuredClone(tinDocs());
      for (const c of d.filter((x) => x.kind === 'ConfigMap')) c.data = { 'settings.yaml': JSON.stringify(guard), 'settings.raichu.yaml': '{}' };
      return d;
    };
    expect(renderedTinFaults(good(), true)).toEqual([]);
    const real = 'https://online-api.ktmb.com.my';
    const set = (d: any[], more: any, file = 'settings.raichu.yaml') => (d.find((x) => x.metadata.name === 'tin-cdc-config').data[file] = JSON.stringify(file === 'settings.yaml' ? { ...guard, ...more } : more));
    const cdc = (d: any[]) => d.find((x) => x.metadata.name === 'tin-cdc' && x.kind === 'Deployment').spec.template.spec.containers[0];
    const ways: [string, (d: any[]) => void][] = [
      ['"ktmb" is there twice', (d) => set(d, { KTMB: { apiUrl: real } }, 'settings.yaml')],
      ['"ktmb.apiurl" has a dot', (d) => set(d, { 'ktmb.apiUrl': 'http://x' })],
      ['"poller.pollee.configref" has a dot', (d) => set(d, { 'poller.pollee.configRef': 'helium-pollee-config' })],
      ['"apiurl" is there twice', (d) => set(d, { ktmb: { apiUrl: GUARD.apiUrl, APIURL: 'http://x' } })],
      ["KTMB's own name is in it", (d) => set(d, { note: 'https://ONLINE-API.KTMB.COM.MY' })],
      ['its KTMB address is not the guard', (d) => set(d, { KTMB: { APPURL: 'http://x' } })], // alone in its file, so not twice there, and it wins
      ['it would show our own address', (d) => set(d, { ktmb: { SpoofIP: false } })],
      ["the poller's Jobs do not use", (d) => set(d, { poller: { pollee: { configref: 'helium-pollee-config' } } })],
      ['not the Bun poller', (d) => set(d, { Poller: { Engine: 'pollee' } })],
      ['not the Bun poller', (d) => set(d, { poller: { pollee: { image: 'ghcr.io/atomicloud/nitrite.helium/helium-poller' } } })],
      ['payEnabled is not false', (d) => set(d, { Buyer: { PayEnabled: true } })],
      ['other settings files', (d) => (d.find((x) => x.metadata.name === 'tin-cdc-config').data['settings.x.yaml'] = '{}')],
      ['another command', (d) => (cdc(d).command = ['/app/nitrite-tin', 'buyer'])],
      ['ATOMI_KTMB__APIURL is new in its environment', (d) => cdc(d).env.push({ name: 'ATOMI_KTMB__APIURL', value: real })],
      ['not just the Secret tin', (d) => cdc(d).envFrom.push({ configMapRef: { name: 'x' } })],
      ['more than its one container', (d) => (d.find((x) => x.metadata.name === 'tin-cdc' && x.kind === 'Deployment').spec.template.spec.initContainers = [{}])],
      ['CronJob x is new', (d) => d.push({ kind: 'CronJob', metadata: { name: 'x' }, spec: { jobTemplate: {} } })],
    ];
    for (const [why, breakIt] of ways) {
      const d = good();
      breakIt(d);
      const f = renderedTinFaults(d, true);
      expect({ why, found: f.some((x) => x.includes(why)), f }).toEqual({ why, found: true, f });
    }
  });

  // Needs nitrite.zinc main to carry api.configChecksum (zinc chart PR merged first).
  test('zinc api: the pod template carries checksum/config (sha256) in both envs', () => {
    const apiDeploy = (env: 'prod' | 'staging') =>
      rendered(env)
        .filter((r) => r.app.endsWith('-zinc.yaml'))
        .flatMap((r) => docsOf(r.text))
        .find((d: any) => d?.kind === 'Deployment' && d.metadata.name === 'zinc-api');
    expect(apiDeploy('staging').spec.template.metadata.annotations['checksum/config']).toMatch(/^[0-9a-f]{64}$/);
    expect(apiDeploy('prod').spec.template.metadata.annotations['checksum/config']).toMatch(/^[0-9a-f]{64}$/);
    // the migration is a Job: no checksum annotation anywhere in zinc besides the api pod template
    for (const env of ['prod', 'staging'] as const)
      for (const r of rendered(env).filter((r) => r.app.endsWith('-zinc.yaml')))
        for (const d of docsOf(r.text).filter((d: any) => d?.kind === 'Job'))
          expect({ env, job: d.metadata.name, ann: d.spec.template.metadata.annotations?.['checksum/config'] }).toEqual({ env, job: d.metadata.name, ann: undefined });
  });
});

// The internal quote service (zinc Guarantee:*), STAGING ONLY. Its code is in a PRIVATE repo:
// the pod clones ONE pinned commit with a read-only deploy key. Secrets are terraform
// generated keys in the STAGING SSM tree; zinc and the service share ONE token parameter.
describe('quote service (staging only)', () => {
  test('terraform: 3 generated STAGING-only keys (token, DB password, ed25519 deploy key); prod has none', () => {
    const ssm = read('terraform/cluster/ssm.tf');
    expect(ssm).toMatch(/"staging:quote\/QUOTE_TOKEN"\s*=\s*\{ length = 48, derived = \["staging_quote", "quote_token"\] \}/);
    expect(ssm).toMatch(/"staging:quote\/DB_PASSWORD"\s*=\s*\{ length = 40, derived = \["staging_quote", "db_password"\] \}/);
    expect(ssm).toMatch(/"staging:quote\/DEPLOY_KEY"\s*=\s*\{ derived = \["staging_quote", "deploy_key"\] \}/);
    expect(ssm).toMatch(/resource "tls_private_key" "generated"[\s\S]*?algorithm = "ED25519"/);
    expect(ssm).not.toMatch(/"quote\//); // no prod key
    const derived = Bun.YAML.parse(read('secrets/derived.dec.yaml.example')) as any;
    expect(Object.keys(derived.staging_quote).sort()).toEqual(['db_password', 'deploy_key', 'quote_token']);
    expect(derived.quote).toBeUndefined();
    expect(read('terraform/cluster/outputs.tf')).toContain('output "generated_ssh_public_keys"');
  });

  test('zinc and the service read the SAME token parameter; prod zinc reads none', () => {
    expect(read('gitops/nitrite-staging/secrets/zinc/kustomization.yaml')).toContain(
      '{ secretKey: ATOMI_Guarantee__QuoteToken, remoteRef: { key: quote/QUOTE_TOKEN } }',
    );
    const q = find('gitops/nitrite-staging/secrets/quote/externalsecret.yaml', 'ExternalSecret', 'quote');
    expect(q.spec.secretStoreRef).toEqual({ kind: 'ClusterSecretStore', name: 'aws-ssm-staging' });
    expect(q.spec.data).toContainEqual({ secretKey: 'quoteToken', remoteRef: { key: 'quote/QUOTE_TOKEN' } });
    expect(JSON.stringify(find('gitops/nitrite/secrets/zinc/externalsecret.yaml', 'ExternalSecret', 'zinc'))).not.toContain('Guarantee');
    expect(read('gitops/nitrite/values/zinc.yaml')).not.toContain('Guarantee');
  });

  test('pinned: the source is a full commit SHA of the private repo; images by digest', () => {
    const v = Bun.YAML.parse(read('gitops/nitrite-staging/values/quote.yaml')) as any;
    expect(v.source.repo).toBe('git@github.com:AtomiCloud/snatcherseal.oracle.git');
    expect(v.source.commit).toMatch(/^[0-9a-f]{40}$/);
    const d = Bun.YAML.parse(read('gitops/charts/quote/values.yaml')) as any;
    expect(d.image).toMatch(/^oven\/bun:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(d.git.image).toMatch(/^alpine\/git:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(d.dbGrant.image).toMatch(/^ghcr\.io\/cloudnative-pg\/postgresql:[\w.-]+@sha256:[0-9a-f]{64}$/);
    expect(d.githubHostKeys.length).toBeGreaterThanOrEqual(1);
  });

  test('the chart refuses a branch, tag or short SHA as the commit', () => {
    const helm = (commit: string) =>
      Bun.spawnSync(['helm', 'template', 'quote', join(root, 'gitops/charts/quote'), '--set', 'source.repo=git@github.com:x/y.git', '--set', `source.commit=${commit}`], { stdout: 'pipe', stderr: 'pipe' });
    for (const bad of ['main', 'v1.0.0', 'f8e0ff5', 'F8E0FF5B16B6101E5905F72FBF6753414F50C21F']) expect({ bad, code: helm(bad).exitCode }).not.toEqual({ bad, code: 0 });
    expect(helm('0123456789abcdef0123456789abcdef01234567').exitCode).toBe(0);
  });

  test('the retrain CronJobs refuse to render without the model store; both are off by default', () => {
    const helm = (...set: string[]) =>
      Bun.spawnSync(['helm', 'template', 'quote', join(root, 'gitops/charts/quote'), '--set', 'source.repo=git@github.com:x/y.git', '--set', 'source.commit=0123456789abcdef0123456789abcdef01234567', ...set.flatMap((s) => ['--set', s])], { stdout: 'pipe', stderr: 'pipe' });
    const bad = helm('retrain.enabled=true');
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toContain('retrain.enabled needs store.enabled');
    // any environment that enables the loop without saying otherwise is log-only
    const on = helm('store.enabled=true', 'retrain.enabled=true').stdout.toString();
    expect(on).toContain('name: RETRAIN_AUTO_PROMOTE, value: "false"');
    const off = helm().stdout.toString();
    expect(off).not.toContain('kind: CronJob');
    expect(off).not.toContain('kind: Cluster');
    expect(off).not.toContain('STORE_DB_URL');
  });
});

// zinc's chart ships a DEFAULT Guarantee section (Mode Off, no URL, no token). Prod may carry that default and
// nothing else: never another Mode, never a QuoteUrl or QuoteToken value, and nowhere but zinc's settings files.
// .NET configuration keys are case-insensitive, so every check is too, and every check reads PARSED YAML (a quoted
// key can spell the word with escapes). Helm renders an unquoted `Off` as the YAML 1.1 boolean false, which zinc's
// option validation rejects at start. That is tolerated ONLY while BOTH zinc workloads (found by kind/name/container)
// run a recognised zinc release below 1.91.0 (the first with the setting, where it does not exist); a missing
// workload or any other image reference means prod must render the string "Off".
const GUARANTEE_FIRST_ZINC = [1, 91, 0];
const ZINC_SETTINGS: Record<string, string[]> = {
  'zinc-api-config': ['settings.yaml', 'settings.raichu.yaml'],
  'zinc-migration-config': ['settings.yaml', 'settings.raichu.yaml'],
};
const ZINC_CONTAINERS = [
  { kind: 'Deployment', name: 'zinc-api', container: 'api', repo: 'api' },
  { kind: 'Job', name: 'zinc-migration', container: 'migration', repo: 'migrate' },
];
const GUARANTEE = /guarantee/i;
// the keys of zinc's default section (lowercase); anything else in prod is not the default
const GUARANTEE_KEYS = ['mode', 'quoteurl', 'quotetoken', 'batchsize', 'lookbackhours', 'sweepseconds', 'timeoutseconds'];
const semverLess = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const parseYamlText = (raw: unknown): unknown => {
  try {
    return Bun.YAML.parse(String(raw));
  } catch {
    return String(raw);
  }
};
// the text of a document with every data payload decoded (Secret data and binaryData are base64) and parsed as
// YAML, so escapes and encodings are seen. In memory only: never printed.
// decode like a .NET text reader: a byte-order mark picks the encoding, else strict UTF-8; null = undecodable
const b64 = (v: unknown): string | null => {
  const b = Buffer.from(String(v), 'base64');
  const has = (...m: number[]) => m.every((x, i) => b[i] === x);
  try {
    if (has(0xff, 0xfe, 0, 0) || has(0, 0, 0xfe, 0xff)) return null; // UTF-32: refuse rather than guess
    if (has(0xff, 0xfe)) return new TextDecoder('utf-16le', { fatal: true }).decode(b.subarray(2));
    if (has(0xfe, 0xff)) return new TextDecoder('utf-16be', { fatal: true }).decode(b.subarray(2));
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(b);
  } catch {
    return null;
  }
};
const encodedPayloads = (d: any): (string | null)[] =>
  [...(d?.kind === 'Secret' ? Object.values(d?.data ?? {}) : []), ...Object.values(d?.binaryData ?? {})].map(b64);
const parsedText = (d: any) => {
  const plain = d?.kind === 'Secret' ? [] : Object.values(d?.data ?? {});
  const encoded = encodedPayloads(d).filter((v): v is string => v !== null);
  return [JSON.stringify(d), ...[...plain, ...Object.values(d?.stringData ?? {}), ...encoded].flatMap((v) => [String(v), JSON.stringify(parseYamlText(v))])].join('\n');
};
const zincPreGuarantee = (docs: any[]) =>
  ZINC_CONTAINERS.every(({ kind, name, container, repo }) => {
    const ws = docs.filter((d: any) => d?.kind === kind && d?.metadata?.name === name);
    if (ws.length !== 1) return false;
    const spec = ws[0].spec?.template?.spec;
    const cs = (spec?.containers ?? []).filter((c: any) => c?.name === container);
    if (cs.length !== 1) return false;
    const m = new RegExp(`^ghcr\\.io/atomicloud/nitrite\\.zinc/${repo}:(\\d+)\\.(\\d+)\\.(\\d+)$`).exec(String(cs[0].image ?? ''));
    return !!m && semverLess([Number(m[1]), Number(m[2]), Number(m[3])], GUARANTEE_FIRST_ZINC) < 0;
  });

// [] when the rendered prod app is fine, else what is wrong
// Bun.YAML.parse keeps the LAST of repeated keys silently, so repeats are found on the text: every mapping key
// (block style, as Helm renders settings), compared case-insensitively within its mapping. Strict on purpose.
const repeatedKeys = (text: string): string[] => {
  const found: string[] = [];
  const stack: { col: number; keys: Set<string> }[] = [];
  let block = -1; // inside a block scalar started at this indent
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (block >= 0) {
      if (indent > block) continue;
      block = -1;
    }
    const m = /^(\s*)(-\s+)?("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"-][^:#]*?|-[^\s:#][^:#]*?)\s*:(\s|$)/.exec(line);
    if (!m) continue;
    const col = m[1].length + (m[2]?.length ?? 0);
    if (m[2]) while (stack.length && stack[stack.length - 1].col >= col) stack.pop();
    else while (stack.length && stack[stack.length - 1].col > col) stack.pop();
    if (!stack.length || stack[stack.length - 1].col < col) stack.push({ col, keys: new Set() });
    let key = m[3];
    try {
      key = Object.keys(Bun.YAML.parse(`${m[3]}: 0`) as object)[0] ?? key;
    } catch {}
    const k = key.toLowerCase();
    if (stack[stack.length - 1].keys.has(k)) found.push(key);
    stack[stack.length - 1].keys.add(k);
    if (/:\s*[|>][-+0-9]*\s*(#.*)?$/.test(line)) block = indent;
  }
  return found;
};

const prodGuaranteeProblems = (app: string, docs: any[]): string[] => {
  // The landing FAQ preview is explicitly disabled in prod. Only this exact inert entry is allowed;
  // true, valueFrom, another workload/container or any other guarantee setting still fails the guard.
  if (app === 'nitrite-argon.yaml') docs = docs.map((d) => {
    if (d?.kind !== 'Deployment' || d?.metadata?.name !== 'nitrite-argon') return d;
    const copy = structuredClone(d);
    for (const c of copy.spec?.template?.spec?.containers ?? []) {
      if (c.name !== 'argon' || !Array.isArray(c.env)) continue;
      c.env = c.env.filter((e: any) => !(e.name === 'GUARANTEE_FAQ_PREVIEW' && e.value === 'false' && Object.keys(e).sort().join() === 'name,value'));
    }
    return copy;
  });
  // fail closed on what cannot be read: zinc mounts no binary config at all, and nothing anywhere may be undecodable
  const unreadable = docs.flatMap((d) => [
    ...(app === 'nitrite-zinc.yaml' && d?.binaryData && Object.keys(d.binaryData).length ? [`${app} ${d.kind}/${d.metadata?.name}: zinc must not carry binaryData`] : []),
    ...(encodedPayloads(d).some((v) => v === null) ? [`${app} ${d?.kind}/${d?.metadata?.name}: an encoded payload cannot be decoded`] : []),
  ]);
  if (!docs.some((d) => GUARANTEE.test(parsedText(d)))) return unreadable;
  if (app !== 'nitrite-zinc.yaml') return [...unreadable, `${app}: mentions Guarantee outside prod zinc`];
  const problems: string[] = [...unreadable];
  const offModes: unknown[] = zincPreGuarantee(docs) ? ['Off', false] : ['Off'];
  let sections = 0;
  for (const d of docs) {
    const keys = d?.kind === 'ConfigMap' ? ZINC_SETTINGS[d.metadata?.name] : undefined;
    const where = `${app} ${d?.kind}/${d?.metadata?.name}`;
    const rest = keys ? { ...d, data: Object.fromEntries(Object.entries(d.data ?? {}).filter(([k]) => !keys.includes(k))) } : d;
    if (GUARANTEE.test(parsedText(rest))) problems.push(`${where}: mentions Guarantee outside zinc's settings files`);
    if (!keys) continue;
    for (const k of keys) {
      if (d.data?.[k] === undefined) continue;
      const settings = parseYamlText(d.data[k]) as any;
      const repeats = GUARANTEE.test(JSON.stringify(settings)) ? repeatedKeys(String(d.data[k])) : [];
      if (repeats.length) problems.push(`${where} ${k}: repeated keys (ignoring case) ${JSON.stringify(repeats)}`);
      if (!GUARANTEE.test(JSON.stringify(settings))) continue;
      const file = `${where} ${k}`;
      const top = settings && typeof settings === 'object' ? Object.keys(settings).filter((n) => GUARANTEE.test(n)) : [];
      if (top.length !== 1 || top[0].toLowerCase() !== 'guarantee') {
        problems.push(`${file}: Guarantee must be ONE top-level section, found ${JSON.stringify(top)}`);
        continue;
      }
      const others = { ...settings };
      delete others[top[0]];
      if (GUARANTEE.test(JSON.stringify(others))) problems.push(`${file}: mentions Guarantee outside its section`);
      const g = settings[top[0]];
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        problems.push(`${file}: Guarantee is not a section`);
        continue;
      }
      sections++;
      const names = Object.keys(g).map((n) => n.toLowerCase());
      const unknown = names.filter((n) => !GUARANTEE_KEYS.includes(n));
      if (unknown.length) problems.push(`${file}: unknown Guarantee keys ${JSON.stringify(unknown)}`);
      if (new Set(names).size !== names.length) problems.push(`${file}: duplicate keys (ignoring case) in Guarantee`);
      const val = (key: string) => Object.entries(g).find(([n]) => n.toLowerCase() === key.toLowerCase())?.[1];
      if (!offModes.includes(val('Mode'))) problems.push(`${file}: Mode ${JSON.stringify(val('Mode'))} is not Off`);
      if ((val('QuoteUrl') ?? '') !== '') problems.push(`${file}: QuoteUrl is set`);
      if ((val('QuoteToken') ?? '') !== '') problems.push(`${file}: QuoteToken is set`);
    }
  }
  if (sections === 0) problems.push(`${app}: mentions Guarantee but has no zinc settings section to check`);
  return problems;
};

// the render the guards read must be what Argo CD applies: no source field the renderer does not reproduce
test('every rendered Application source uses only fields render-envs reproduces (no inline helm overrides)', () => {
  for (const env of ['prod', 'staging'] as const)
    for (const a of appsOf(env))
      for (const s of a.spec.sources ?? [a.spec.source])
        expect({ env, app: a.metadata.name, unsupported: unsupportedSourceFields(s) }).toEqual({ env, app: a.metadata.name, unsupported: [] });
  expect(unsupportedSourceFields({ repoURL: 'x', helm: { valueFiles: [], valuesObject: { Guarantee: { Mode: 'Shadow' } } } })).toEqual(['helm.valuesObject']);
  expect(unsupportedSourceFields({ repoURL: 'x', helm: { parameters: [], values: '' }, kustomize: {} })).toEqual(['kustomize', 'helm.parameters', 'helm.values']);
  expect(unsupportedSourceFields({ repoURL: 'https://github.com/AtomiCloud/nitrite.infra.git', targetRevision: 'v1.2.3', ref: 'values' })).toEqual(['targetRevision v1.2.3 (this repo must be main)']);
  expect(unsupportedSourceFields({ repoURL: 'https://github.com/AtomiCloud/other.git', targetRevision: 'main', ref: 'values' })).toEqual(['ref values from another repo']);
  expect(unsupportedSourceFields({ repoURL: 'https://github.com/AtomiCloud/nitrite.infra.git', targetRevision: 'main', ref: 'values' })).toEqual([]);
  // Argo CD's per-app override files in this repo's source directories (the renderer refuses them in fetched charts too)
  for (const env of ['prod', 'staging'] as const)
    for (const a of appsOf(env))
      for (const s of (a.spec.sources ?? [a.spec.source]).filter((s: any) => s.repoURL === 'https://github.com/AtomiCloud/nitrite.infra.git' && s.path))
        expect({ app: a.metadata.name, overrides: argocdSourceOverrides(join(root, s.path)) }).toEqual({ app: a.metadata.name, overrides: [] });
  const tmp = mkdtempSync(join(tmpdir(), 'argocd-src-'));
  writeFileSync(join(tmp, '.argocd-source-nitrite-zinc.yaml'), 'helm: {}\n');
  writeFileSync(join(tmp, '.argocd-source.yml'), 'helm: {}\n');
  writeFileSync(join(tmp, 'values.yaml'), 'a: 1\n');
  expect(argocdSourceOverrides(tmp).sort()).toEqual(['.argocd-source-nitrite-zinc.yaml', '.argocd-source.yml']);
  rmSync(tmp, { recursive: true, force: true });
});

// the same guard on rendered-style fixtures: it must catch every way around it found in review
describe('prod Guarantee guard (fixtures)', () => {
  test('argon may explicitly disable the FAQ preview; enabling or sourcing it is refused', () => {
    const fixture = (entry: object, container = 'argon', name = 'nitrite-argon') => [{ kind: 'Deployment', metadata: { name }, spec: { template: { spec: { containers: [{ name: container, env: [entry] }] } } } }];
    const off = { name: 'GUARANTEE_FAQ_PREVIEW', value: 'false' };
    expect(prodGuaranteeProblems('nitrite-argon.yaml', fixture(off))).toEqual([]);
    for (const value of ['true', true, false, '0']) expect(prodGuaranteeProblems('nitrite-argon.yaml', fixture({ ...off, value })).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-argon.yaml', fixture({ name: off.name, valueFrom: { secretKeyRef: { name: 'x', key: 'x' } } })).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-argon.yaml', fixture(off, 'other')).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-argon.yaml', fixture(off, 'argon', 'other')).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-tin.yaml', fixture(off))).not.toEqual([]);
  });
  const settings = (g: string) => `Logs:\n  Level: Info\n${g}`;
  const OFF = `Guarantee:\n  BatchSize: 50\n  LookbackHours: 48\n  Mode: 'Off'\n  QuoteToken: ""\n  QuoteUrl: ""\n  SweepSeconds: 30\n  TimeoutSeconds: 5\n`;
  const BOOL = `Guarantee:\n  Mode: false\n  QuoteUrl: ""\n  QuoteToken: ""\n`;
  const yaml = (s: string) => s.split('\n').map((l) => `    ${l}`).join('\n');
  const fixture = (o: { g?: string; api?: string; mig?: string | null; apiEnv?: string; extra?: string; initOld?: boolean } = {}) => {
    const g = o.g ?? OFF;
    const parts = [
      `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: zinc-api-config\ndata:\n  settings.yaml: |\n${yaml(settings(g))}`,
      `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: zinc-migration-config\ndata:\n  settings.yaml: |\n${yaml(settings(g))}`,
      `apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: zinc-api\nspec:\n  template:\n    spec:\n${o.initOld ? `      initContainers:\n        - name: api\n          image: "ghcr.io/atomicloud/nitrite.zinc/api:1.83.0"\n` : ''}      containers:\n        - name: ${o.initOld ? 'server' : 'api'}\n          image: "${o.api ?? 'ghcr.io/atomicloud/nitrite.zinc/api:1.83.0'}"\n${o.apiEnv ? `          env:\n            - name: ${o.apiEnv}\n              value: Shadow\n` : ''}`,
    ];
    if (o.mig !== null)
      parts.push(`apiVersion: batch/v1\nkind: Job\nmetadata:\n  name: zinc-migration\nspec:\n  template:\n    spec:\n      containers:\n        - name: migration\n          image: "${o.mig ?? 'ghcr.io/atomicloud/nitrite.zinc/migrate:1.83.0'}"\n`);
    if (o.extra) parts.push(o.extra);
    return prodGuaranteeProblems('nitrite-zinc.yaml', docsOf(parts.join('\n---\n')));
  };
  const NEW = 'ghcr.io/atomicloud/nitrite.zinc/api:1.92.0';

  test('accepts the default: the string Off always, the boolean false only on two old zinc images', () => {
    expect(fixture()).toEqual([]);
    expect(fixture({ api: NEW, mig: 'ghcr.io/atomicloud/nitrite.zinc/migrate:1.92.0' })).toEqual([]);
    expect(fixture({ g: BOOL })).toEqual([]);
  });
  test('false is refused once either workload is new, moved, unpinned or missing', () => {
    for (const o of [
      { api: NEW },
      { mig: 'ghcr.io/atomicloud/nitrite.zinc/migrate:1.91.0' },
      { api: 'ghcr.io/elsewhere/zinc-api:9.0.0' },
      { api: 'ghcr.io/atomicloud/nitrite.zinc/api:latest' },
      { mig: 'ghcr.io/atomicloud/nitrite.zinc/migrate@sha256:' + '0'.repeat(64) },
      { mig: null },
      { initOld: true, api: NEW },
    ])
      expect({ o, bad: fixture({ g: BOOL, ...o }).length > 0 }).toEqual({ o, bad: true });
  });
  test('refuses a selling mode, a URL, a token, duplicates, other casing, escapes and other places', () => {
    for (const g of [
      `Guarantee:\n  Mode: Shadow\n`,
      `Guarantee:\n  Mode: 'Off'\n  QuoteUrl: http://x\n`,
      `Guarantee:\n  Mode: 'Off'\n  QuoteToken: t\n`,
      `Guarantee:\n  Mode: 'Off'\n  mode: PaidPilot\n`,
      `Guarantee:\n  Mode: Shadow\n  Mode: 'Off'\n`,
      `Guarantee:\n  Mode: 'Off'\n  QuoteToken: t\n  QuoteToken: ""\n`,
      `Guarantee:\n  Mode: Shadow\nGuarantee:\n  Mode: 'Off'\n`,
      `Guarantee:\n  Mode: Shadow\n"Guarantee":\n  Mode: 'Off'\n`,
      `Guarantee:\n  Mode: 'Off'\n  QUOTEURL: http://x\n`,
      `guarantee:\n  mode: Shadow\n`,
      `Guarantee:\n  Mode: 'Off'\nGUARANTEE:\n  Mode: Shadow\n`,
      `"Guar\\x61ntee":\n  Mode: Shadow\n`,
      `Guarantee:Mode: Shadow\n`,
      `Guarantee: Shadow\n`,
      `${OFF}Other:\n  Guarantee: x\n`,
      `Guarantee:\n  Mode: 'Off'\n  Pilot: { Mode: PaidPilot }\n`,
    ])
      expect({ g, bad: fixture({ g }).length > 0 }).toEqual({ g, bad: true });
    expect(fixture({ apiEnv: 'ATOMI_Guarantee__Mode' }).length).toBeGreaterThan(0);
    expect(fixture({ apiEnv: '"ATOMI_Guar\\x61ntee__Mode"' }).length).toBeGreaterThan(0);
    expect(fixture({ extra: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: zinc-other\ndata:\n  a.yaml: |\n    Guarantee:\n      Mode: 'Off'\n` }).length).toBeGreaterThan(0);
    expect(fixture({ extra: `apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\nstringData:\n  x: ATOMI_GUARANTEE__MODE\n` }).length).toBeGreaterThan(0);
    const enc = (t: string) => Buffer.from(t).toString('base64');
    expect(fixture({ extra: `apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\ndata:\n  settings.yaml: ${enc('Guarantee:\n  Mode: Shadow\n')}\n` }).length).toBeGreaterThan(0);
    expect(fixture({ extra: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: zinc-api-config\nbinaryData:\n  settings.yaml: ${enc('Guarantee:\n  Mode: Shadow\n')}\n` }).length).toBeGreaterThan(0);
    const u16 = (t: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, 'utf16le')]).toString('base64');
    expect(fixture({ extra: `apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\ndata:\n  settings.yaml: ${u16('Guarantee:\n  Mode: Shadow\n')}\n` }).length).toBeGreaterThan(0);
    expect(fixture({ extra: `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: plain\nbinaryData:\n  a.bin: ${enc('hello')}\n` }).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-tin.yaml', docsOf(`kind: ConfigMap\nmetadata:\n  name: t\nbinaryData:\n  a: ${u16('Guarantee: x')}\n`)).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-tin.yaml', docsOf(`kind: ConfigMap\nmetadata:\n  name: t\nbinaryData:\n  a: ${Buffer.from([0xc3, 0x28]).toString('base64')}\n`)).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-tin.yaml', docsOf(`kind: ConfigMap\nmetadata:\n  name: t\nbinaryData:\n  a: ${enc('fine')}\n`))).toEqual([]);
    expect(prodGuaranteeProblems('nitrite-staging-zinc.yaml', docsOf(`kind: ConfigMap\nmetadata:\n  name: zinc-api-config\ndata:\n  settings.yaml: |\n    Guarantee:\n      Mode: 'Off'\n`)).length).toBeGreaterThan(0);
    expect(prodGuaranteeProblems('nitrite-tin.yaml', docsOf(`kind: ConfigMap\nmetadata:\n  name: t\ndata:\n  a: "Guar\\x61ntee"\n`)).length).toBeGreaterThan(0);
  });
});

describe.skipIf(!R || !existsSync(join(R ?? '', 'staging')))('rendered: quote service (staging only)', () => {
  const docsIn = (env: 'prod' | 'staging', app: string) =>
    rendered(env).filter((r) => r.app === `${app}.yaml`).flatMap((r) => docsOf(r.text));
  const quote = () => docsIn('staging', 'nitrite-staging-quote');
  const deploy = () => quote().find((d) => d.kind === 'Deployment' && d.metadata.name === 'quote');

  test('prod renders no quote service; any Guarantee settings are the zinc default, switched Off', () => {
    for (const { app, text } of rendered('prod')) {
      expect({ app, quoteApp: app.includes('quote') }).toEqual({ app, quoteApp: false });
      expect({ app, role: text.includes('quote_ro') || text.includes('snatcherseal.oracle') }).toEqual({ app, role: false });
      expect({ app, problems: prodGuaranteeProblems(app, docsOf(text)) }).toEqual({ app, problems: [] });
    }
  });

  test('in-cluster only: a ClusterIP Service on 8080, no Ingress', () => {
    const svc = quote().find((d) => d.kind === 'Service');
    expect(svc.spec.type).toBe('ClusterIP');
    expect(svc.spec.ports).toEqual([{ name: 'http', port: 8080, targetPort: 'http' }]);
    expect(quote().some((d) => d.kind === 'Ingress')).toBe(false);
  });

  test('pod: non-root, read-only root fs, no SA token; the deploy key reaches ONLY the init container', () => {
    const spec = deploy().spec.template.spec;
    expect(spec.securityContext.runAsNonRoot).toBe(true);
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(deploy().spec.replicas).toBe(1);
    for (const c of [...spec.initContainers, ...spec.containers]) {
      expect({ c: c.name, ro: c.securityContext.readOnlyRootFilesystem, esc: c.securityContext.allowPrivilegeEscalation, drop: c.securityContext.capabilities.drop }).toEqual({ c: c.name, ro: true, esc: false, drop: ['ALL'] });
      expect(c.securityContext.runAsUser ?? spec.securityContext.runAsUser).not.toBe(0);
    }
    const [init] = spec.initContainers;
    const [main] = spec.containers;
    expect(init.volumeMounts.map((m: any) => m.name)).toContain('deploy-key');
    expect(main.volumeMounts.map((m: any) => m.name)).not.toContain('deploy-key');
    expect(main.volumeMounts.find((m: any) => m.name === 'app').readOnly).toBe(true);
    expect(JSON.stringify(main.env ?? [])).not.toContain('DEPLOY_KEY');
    expect(spec.volumes.find((v: any) => v.name === 'deploy-key').secret).toEqual({ secretName: 'quote-deploy-key', defaultMode: 0o440, items: [{ key: 'DEPLOY_KEY', path: 'DEPLOY_KEY' }] });
    // strict host keys against GitHub's published ones only
    const ssh = init.env.find((e: any) => e.name === 'GIT_SSH_COMMAND').value;
    expect(ssh).toContain('StrictHostKeyChecking=yes');
    expect(ssh).toContain('UserKnownHostsFile=/known-hosts/known_hosts');
    expect(ssh).toContain('GlobalKnownHostsFile=/dev/null');
    // /app is a root-owned emptyDir: git needs safe.directory for it (else "dubious ownership")
    const env = Object.fromEntries(init.env.map((e: any) => [e.name, e.value]));
    expect([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0]).toEqual(['1', 'safe.directory', '/app']);
    // a retry (same pod, emptyDirs kept) starts clean, and the key copy never outlives the script
    expect(init.args[0]).toContain("trap 'rm -f /tmp/deploy_key' EXIT");
    expect(init.args[0].indexOf('find /app -mindepth 1 -delete')).toBeLessThan(init.args[0].indexOf('git init'));
    expect(init.args[0].indexOf('find /app -mindepth 1 -delete')).toBeGreaterThan(-1);
    const kh = quote().find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'quote-known-hosts').data.known_hosts;
    expect(kh.trim().split('\n').every((l: string) => l.startsWith('github.com '))).toBe(true);
    expect(main.readinessProbe.httpGet.path).toBe('/readyz');
    expect(main.livenessProbe.httpGet.path).toBe('/healthz');
  });

  test('DB: a strictly read-only role on staging zinc-maindb; the URL uses that role on the -rw Service (one instance)', () => {
    const cluster = docsIn('staging', 'nitrite-staging-data').find((d) => d.kind === 'Cluster' && d.metadata.name === 'zinc-maindb');
    const roles = cluster.spec.managed.roles;
    expect(roles.map((x: any) => x.name)).toEqual(['quote_ro', 'monitoring_ro']); // the second one: the monitoring reader, single columns only (monitoring-database.test.ts)
    const r = roles.find((x: any) => x.name === 'quote_ro');
    expect({ name: r.name, login: r.login, inRoles: r.inRoles, su: r.superuser, db: r.createdb, cr: r.createrole, rep: r.replication, rls: r.bypassrls, pw: r.passwordSecret })
      .toEqual({ name: 'quote_ro', login: true, inRoles: ['pg_read_all_data'], su: false, db: false, cr: false, rep: false, rls: false, pw: { name: 'quote-maindb-role' } });
    expect(r.connectionLimit).toBe(10); // service pool 4 x 2 (rolling update) + 2 retrain ticks
    expect(cluster.spec.instances).toBe(2); // two copies like prod; the URL stays on the -rw Service (the role is read-only anyway)
    const pdb = docsIn('prod', 'nitrite-data').find((d) => d.kind === 'Cluster' && d.metadata.name === 'zinc-maindb');
    expect(pdb.spec.managed).toBeUndefined();
    const roleEs = docsIn('staging', 'nitrite-staging-data').find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'quote-maindb-role');
    expect(roleEs.spec.target.template.type).toBe('kubernetes.io/basic-auth');
    expect(roleEs.spec.target.template.data.username).toBe('quote_ro');
    expect(roleEs.spec.data).toEqual([{ secretKey: 'password', remoteRef: { key: 'quote/DB_PASSWORD' } }]);
    const es = quote().find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'quote');
    expect(es.spec.target.template.data.ZINC_DB_URL).toBe(
      'postgres://quote_ro:{{ .dbPassword }}@zinc-maindb-rw.nitrite-staging.svc.cluster.local:5432/nitrite-zinc',
    );
    expect(es.spec.data).toContainEqual({ secretKey: 'dbPassword', remoteRef: { key: 'quote/DB_PASSWORD' } });
    // PUBLIC has no CONNECT on nitrite-zinc: a Sync hook grants CONNECT (only) to that role, as the DB owner, before the pod rolls
    const job = quote().find((d) => d.kind === 'Job' && d.metadata.name === 'quote-db-grant');
    expect(job.metadata.annotations['argocd.argoproj.io/hook']).toBe('Sync');
    expect(Number(job.metadata.annotations['argocd.argoproj.io/sync-wave'])).toBeLessThan(0);
    const c = job.spec.template.spec.containers[0];
    expect(c.env.find((e: any) => e.name === 'ROLE').value).toBe(r.name);
    expect(c.env.find((e: any) => e.name === 'PGUSER').valueFrom.secretKeyRef.name).toBe('zinc-maindb-app');
    expect([...c.args[0].matchAll(/GRANT (\w+)/g)].map((m) => m[1])).toEqual(['CONNECT']);
  });

  test('only the Deployment pods match the quote Service selector (never the store, the retrain or the grant Jobs)', () => {
    const svc = quote().find((d) => d.kind === 'Service' && d.metadata.name === 'quote');
    const sel = Object.entries(svc.spec.selector as Record<string, string>);
    const matches = (labels: Record<string, string> | undefined) => sel.every(([k, v]) => labels?.[k] === v);
    const podLabels = quote().flatMap((d) => {
      if (d.kind === 'Deployment' || d.kind === 'Job') return [{ who: `${d.kind}/${d.metadata.name}`, labels: d.spec.template.metadata.labels }];
      if (d.kind === 'CronJob') return [{ who: `CronJob/${d.metadata.name}`, labels: d.spec.jobTemplate.spec.template.metadata.labels }];
      if (d.kind === 'Cluster') return [{ who: `Cluster/${d.metadata.name}`, labels: d.spec.inheritedMetadata?.labels }];
      return [];
    });
    expect(podLabels.filter((p) => matches(p.labels)).map((p) => p.who)).toEqual(['Deployment/quote']);
  });

  test('retrain loop: a tiny private store, a 03:00 SGT nightly CronJob and a 10-minute requests poller, no API token', () => {
    const store = quote().find((d) => d.kind === 'Cluster' && d.metadata.name === 'quote-store');
    expect(store.spec.instances).toBe(1);
    expect(store.spec.storage).toEqual({ size: '1Gi', storageClass: 'gp3' });
    expect(store.spec.bootstrap.initdb).toEqual({ database: 'oracle', owner: 'oracle' });
    expect(store.spec.managed).toBeUndefined(); // no extra roles: only the CNPG owner of its own database
    expect(store.metadata.annotations['argocd.argoproj.io/sync-options']).toBe('Prune=false,Delete=false');
    // the service follows the store's live pointer
    const env = deploy().spec.template.spec.containers[0].env;
    expect(env.find((e: any) => e.name === 'STORE_DB_URL').valueFrom).toEqual({ secretKeyRef: { name: 'quote-store-app', key: 'uri' } });
    const jobs = Object.fromEntries(quote().filter((d) => d.kind === 'CronJob').map((d) => [d.metadata.name, d]));
    expect(Object.keys(jobs).sort()).toEqual(['quote-retrain-nightly', 'quote-retrain-requests']);
    expect([jobs['quote-retrain-nightly'].spec.schedule, jobs['quote-retrain-requests'].spec.schedule]).toEqual(['0 3 * * *', '*/10 * * * *']);
    const commit = (Bun.YAML.parse(read('gitops/nitrite-staging/values/quote.yaml')) as any).source.commit;
    for (const [name, cj] of Object.entries(jobs) as [string, any][]) {
      expect({ name, tz: cj.spec.timeZone, cp: cj.spec.concurrencyPolicy, backoff: cj.spec.jobTemplate.spec.backoffLimit })
        .toEqual({ name, tz: 'Asia/Singapore', cp: 'Forbid', backoff: 0 });
      expect(cj.spec.jobTemplate.spec.activeDeadlineSeconds).toBeLessThanOrEqual(3600);
      const spec = cj.spec.jobTemplate.spec.template.spec;
      expect({ name, token: spec.automountServiceAccountToken, sa: spec.serviceAccountName, nonRoot: spec.securityContext.runAsNonRoot }).toEqual({ name, token: false, sa: undefined, nonRoot: true });
      const [init] = spec.initContainers;
      const [main] = spec.containers;
      expect(init.env.find((e: any) => e.name === 'COMMIT').value).toBe(commit); // same pinned commit as the service
      expect(init.volumeMounts.map((m: any) => m.name)).toContain('deploy-key');
      expect(main.volumeMounts.map((m: any) => m.name)).not.toContain('deploy-key');
      expect(main.command).toEqual(['bun', 'run', '/app/src/ops/cli.ts', 'tick', name.endsWith('nightly') ? 'nightly' : 'requests']);
      expect(main.envFrom).toBeUndefined(); // never the service's whole Secret (its API token)
      expect(main.env.find((e: any) => e.name === 'ZINC_DB_URL').valueFrom).toEqual({ secretKeyRef: { name: 'quote', key: 'ZINC_DB_URL' } });
      expect(JSON.stringify(main.env)).not.toContain('QUOTE_TOKEN');
      expect(main.env.find((e: any) => e.name === 'STORE_DB_URL').valueFrom).toEqual({ secretKeyRef: { name: 'quote-store-app', key: 'uri' } });
      for (const c of [init, main]) expect({ name, c: c.name, ro: c.securityContext.readOnlyRootFilesystem, esc: c.securityContext.allowPrivilegeEscalation }).toEqual({ name, c: c.name, ro: true, esc: false });
      // cost: every pod has a memory ceiling; the poller reserves almost nothing while idle
      expect(main.resources.limits.memory).toBe('3Gi');
      expect(main.env.find((e: any) => e.name === 'RETRAIN_AUTO_PROMOTE').value).toBe('true');
    }
    expect(jobs['quote-retrain-requests'].spec.jobTemplate.spec.template.spec.containers[0].resources.requests).toEqual({ cpu: '20m', memory: '128Mi' });
  });

  test('zinc (staging): Guarantee Mode PaidPilot, QuoteUrl = the quote Service; token from the shared parameter', () => {
    const z = docsIn('staging', 'nitrite-staging-zinc');
    const settings = z
      .filter((d) => d.kind === 'ConfigMap' && /^zinc-.*-config$/.test(d.metadata.name))
      .flatMap((d) => Object.values(d.data ?? {}).map((v) => Bun.YAML.parse(String(v)) as any))
      .filter((s) => s?.Guarantee);
    expect(settings.length).toBeGreaterThan(0);
    const svc = quote().find((d) => d.kind === 'Service');
    for (const s of settings) {
      expect(s.Guarantee.Mode).toBe('PaidPilot');
      expect(s.Guarantee.QuoteUrl).toBe(`http://${svc.metadata.name}.${STAGING_NS}.svc.cluster.local:${svc.spec.ports[0].port}`);
      expect(s.Guarantee.QuoteToken ?? '').toBe(''); // the token is a secret: env only (the chart default is empty)
    }
    const es = z.find((d) => d.kind === 'ExternalSecret' && d.metadata.name === 'zinc');
    expect(es.spec.data).toContainEqual({ secretKey: 'ATOMI_Guarantee__QuoteToken', remoteRef: { key: 'quote/QUOTE_TOKEN' } });
  });

  // Cold start (2026-12-21): staging first, prod unchanged until the owner's prod batch.
  test('zinc-api cold start: CPU limit 2 + no OTel console exporter in both envs', () => {
    const api = (env: 'prod' | 'staging') =>
      docsIn(env, env === 'prod' ? 'nitrite-zinc' : 'nitrite-staging-zinc').find((d) => d.kind === 'Deployment' && d.metadata.name === 'zinc-api');
    const consoleExporter = (env: 'prod' | 'staging') =>
      docsIn(env, env === 'prod' ? 'nitrite-zinc' : 'nitrite-staging-zinc')
        .filter((d) => d.kind === 'ConfigMap' && d.metadata.name === 'zinc-api-config')
        .flatMap((d) => Object.values(d.data ?? {}).map((v) => (Bun.YAML.parse(String(v)) as any)?.Logs?.Exporter?.Console?.Enabled))
        .filter((v) => v !== undefined);
    const res = (env: 'prod' | 'staging') => api(env).spec.template.spec.containers[0].resources;
    expect(res('staging')).toEqual({ limits: { cpu: '2', memory: '1Gi' }, requests: { cpu: '200m', memory: '512Mi' } });
    expect(res('prod')).toEqual({ limits: { cpu: '2', memory: '1Gi' }, requests: { cpu: '200m', memory: '384Mi' } });
    expect(consoleExporter('staging').length).toBeGreaterThan(0);
    expect(new Set(consoleExporter('staging'))).toEqual(new Set([false]));
    expect(consoleExporter('prod').length).toBeGreaterThan(0);
    expect(new Set(consoleExporter('prod'))).toEqual(new Set([false]));
  });
});

// Cold start (2026-12-22): thread-pool starvation at start-up, not a network fault. Base (prod) + inherited by staging.
describe('zinc thread-pool floor (both envs)', () => {
  const ops = () => {
    const k = Bun.YAML.parse(read('gitops/nitrite-staging/secrets/zinc/kustomization.yaml')) as any;
    const p = k.patches.find((x: any) => x.target.name === 'zinc' && x.target.kind === 'ExternalSecret').patch;
    return Bun.YAML.parse(p) as { op: string; path: string; value: any }[];
  };
  test('base pins DOTNET_ThreadPool_ForceMinWorkerThreads to hex 0x20 (32); staging inherits it unchanged', () => {
    const base = find('gitops/nitrite/secrets/zinc/externalsecret.yaml', 'ExternalSecret', 'zinc');
    const v = base.spec.target.template.data.DOTNET_ThreadPool_ForceMinWorkerThreads;
    expect(v).toBe('0x20');
    // CLRConfig parses this DWORD as hex; a bare "32" would mean 50. Keep the 0x prefix explicit.
    expect(Number.parseInt(v, 16)).toBe(32);
    expect(ops().some((o) => o.path.endsWith('ForceMinWorkerThreads'))).toBe(false);
  });
});

// Staging's databases are set up like prod's: two copies, WAL archive + daily backup, each env in its OWN bucket.
describe.skipIf(!R || !existsSync(join(R ?? '', 'staging')))('staging databases = prod setup, own backup bucket', () => {
  const PROD_BUCKET = 'snatcherseal-nitrite-raichu-backup';
  const STAGING_BUCKET = 'snatcherseal-nitrite-raichu-staging-backup';
  const all = (env: 'prod' | 'staging') => rendered(env).flatMap(({ text }) => docsOf(text));
  const bucketsNamed = (env: 'prod' | 'staging', needle: string) =>
    all(env).filter((d) => JSON.stringify(d).includes(needle)).map((d) => `${d.kind}/${d.metadata.name}`).sort();

  test('both envs: two copies, WAL archiver plugin, a daily backup, a PDB left on; only the numbers differ', () => {
    for (const env of ['prod', 'staging'] as const) {
      for (const name of ['zinc-maindb', 'lithium-maindb']) {
        const c = all(env).find((d) => d.kind === 'Cluster' && d.metadata.name === name);
        expect([env, name, c.spec.instances, c.spec.primaryUpdateMethod, c.spec.enablePDB, c.spec.plugins?.[0]?.isWALArchiver]).toEqual([env, name, 2, 'switchover', undefined, true]);
        expect(c.spec.inheritedMetadata.annotations?.['karpenter.sh/do-not-disrupt']).toBeUndefined();
        expect(c.spec.plugins[0].parameters.barmanObjectName).toBe(name);
        expect(all(env).some((d) => d.kind === 'ScheduledBackup' && d.spec.cluster.name === name)).toBe(true);
        const os = all(env).find((d) => d.kind === 'ObjectStore' && d.metadata.name === name);
        expect(os.spec.retentionPolicy).toBe(env === 'prod' ? '30d' : '3d');
      }
    }
  });

  test('the backup bucket of each env is its own: staging never names prod\'s bucket, prod never names staging\'s', () => {
    const stores = (env: 'prod' | 'staging') => all(env).filter((d) => d.kind === 'ObjectStore').map((d) => d.spec.configuration.destinationPath);
    expect(stores('prod')).toEqual([`s3://${PROD_BUCKET}/cnpg`, `s3://${PROD_BUCKET}/cnpg`]);
    expect(stores('staging')).toEqual([`s3://${STAGING_BUCKET}/cnpg`, `s3://${STAGING_BUCKET}/cnpg`]);
    // the whole staging render may not carry prod's bucket name as a bucket (the staging name only CONTAINS "-raichu-" + "staging-backup")
    expect(bucketsNamed('staging', `${PROD_BUCKET}/`)).toEqual([]);
    expect(bucketsNamed('staging', `s3://${PROD_BUCKET}`)).toEqual([]);
    expect(bucketsNamed('prod', 'staging-backup')).toEqual([]);
    // nothing sets a serverName that would point a cluster at another folder
    for (const env of ['prod', 'staging'] as const) for (const d of all(env).filter((x) => x.kind === 'ObjectStore')) expect(d.spec.configuration.serverName).toBeUndefined();
  });

  test('quote-store stays one copy without backups', () => {
    const s = all('staging').find((d) => d.kind === 'Cluster' && d.metadata.name === 'quote-store');
    expect(s.spec.instances).toBe(1);
    expect(s.spec.plugins).toBeUndefined();
  });
});
