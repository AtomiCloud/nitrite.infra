// Shared SOPS plumbing for nitrite.infra (mirrors primordial cli/lib/sops.ts).
//
// Two committed, encrypted files (secrets/):
//   secrets.sops.yaml  USER secrets, namespaced <ns>.<key>      (scripts/secrets/import)
//   derived.sops.yaml  MACHINE secrets from terraform outputs   (scripts/secrets/writeback.ts)
// Plaintext only ever lives in memory or in a gitignored *.dec.yaml.
//
// Every function takes the secrets dir so tests can point at a temp dir.
// No function here prints a value.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const repoRoot = resolve(import.meta.dir, '../..');
export const defaultSecretsDir = process.env.NITRITE_SECRETS_DIR ?? join(repoRoot, 'secrets');

export type Tree = Record<string, Record<string, string>>;

export const files = (dir: string = defaultSecretsDir) => ({
  config: join(dir, '.sops.yaml'),
  user: join(dir, 'secrets.sops.yaml'),
  derived: join(dir, 'derived.sops.yaml'),
  userSchema: join(dir, 'secrets.dec.yaml.example'),
  derivedSchema: join(dir, 'derived.dec.yaml.example'),
  agePub: join(dir, 'age.pub'),
});

/** Where sops looks for the age private key (pinned, as in primordial tasks/secrets.tasks.yaml). */
export const ageKeyFile = (): string =>
  process.env.SOPS_AGE_KEY_FILE ?? join(homedir(), '.config', 'sops', 'age', 'keys.txt');

const sopsEnv = () => ({ ...process.env, SOPS_AGE_KEY_FILE: ageKeyFile() });

// Create-time namespaces: <ns>.<key> -> terraform variable <ns>_<key> (TF_VAR_<ns>_<key>).
// (No logto: the Logto app creds are made in-cluster by the lithium-provisioner Job.)
export const TF_NAMESPACES = ['cloudflare', 'ktmb', 'ktmb_prod', 'airwallex', 'google', 'primordial_obs'] as const;
/** The namespace of a terraform variable (longest match: ktmb_prod_email -> ktmb_prod). */
export const tfNamespaceOf = (v: string): string | undefined =>
  [...TF_NAMESPACES].sort((a, b) => b.length - a.length).find((n) => v.startsWith(`${n}_`));
/** Schema key of a terraform variable: ktmb_prod_email -> ktmb_prod.email. */
export const keyOfTfVar = (v: string): string | undefined => {
  const ns = tfNamespaceOf(v);
  return ns ? `${ns}.${v.slice(ns.length + 1)}` : undefined;
};
// User keys that are deliberately NOT terraform variables.
export const NON_TF_KEYS: ReadonlySet<string> = new Set(['aws.access_key_id', 'aws.secret_access_key']);
// aws.* -> standard AWS env, used only when no AWS credentials are already present.
export const AWS_ENV: Record<string, string> = {
  'aws.access_key_id': 'AWS_ACCESS_KEY_ID',
  'aws.secret_access_key': 'AWS_SECRET_ACCESS_KEY',
};

/** fy secret name for a user key: cloudflare.dns_token -> SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN. */
/** AWS_* env from the SOPS aws.* keys: both or nothing (a half pair is useless). */
export function sopsAwsEnv(user: Tree): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, name] of Object.entries(AWS_ENV)) {
    const [ns, key] = k.split('.') as [string, string];
    const v = user[ns]?.[key];
    if (usable(v)) env[name] = v;
  }
  return Object.keys(env).length === Object.keys(AWS_ENV).length ? env : {};
}

// Namespaces whose fy names are NOT SNATCHERSEAL_-prefixed: the owner's fy secret already
// carries the name Primordial's tofu uses (primordial_obs.cf_access_client_id ->
// PRIMORDIAL_OBS_CF_ACCESS_CLIENT_ID).
export const UNPREFIXED_FY_NAMESPACES: ReadonlySet<string> = new Set(['primordial_obs']);
export const fyName = (key: string): string => {
  const name = key.replace('.', '_').toUpperCase();
  return UNPREFIXED_FY_NAMESPACES.has(key.split('.')[0]!) ? name : `SNATCHERSEAL_${name}`;
};
/** terraform variable for a user key: ktmb.email -> ktmb_email. */
export const tfVar = (key: string): string => key.replace('.', '_');

export const usable = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v !== 'REPLACE_ME';

export function readYaml(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  return (Bun.YAML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) ?? {};
}

/** Every <ns>.<key> declared in a schema (.example) file. */
export function schemaKeys(schemaPath: string): string[] {
  return schemaKeysOf(readYaml(schemaPath));
}

/** Same, from an already-parsed schema (e.g. read from the git index or a commit). */
export function schemaKeysOf(doc: Record<string, unknown>): string[] {
  const keys: string[] = [];
  for (const [ns, block] of Object.entries(doc)) {
    if (block && typeof block === 'object') for (const k of Object.keys(block)) keys.push(`${ns}.${k}`);
  }
  return keys;
}

function run(cmd: string[], stdin?: string): string {
  const p = Bun.spawnSync({
    cmd,
    stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    env: sopsEnv(),
  });
  if (p.exitCode !== 0) {
    // sops error messages name files and keys, never values.
    throw new Error(`${cmd[0]} ${cmd.slice(1, 4).join(' ')} failed:\n${p.stderr.toString().trim()}`);
  }
  return p.stdout.toString();
}

/** Decrypt an encrypted file into memory. Missing file -> {}. */
export function decrypt(path: string, dir: string = defaultSecretsDir): Tree {
  if (!existsSync(path)) return {};
  const out = run(['sops', '--config', files(dir).config, 'decrypt', '--output-type', 'json', path]);
  return (JSON.parse(out) as Tree) ?? {};
}

/** Encrypt a tree to `path`. Plaintext goes through stdin only. */
export function encrypt(tree: Tree, path: string, dir: string = defaultSecretsDir): void {
  const out = run(
    [
      'sops',
      '--config',
      files(dir).config,
      'encrypt',
      '--filename-override',
      path,
      '--input-type',
      'json',
      '--output-type',
      'yaml',
    ],
    JSON.stringify(tree),
  );
  writeFileSync(path, out, { mode: 0o644 });
}

export function updateKeys(path: string, dir: string = defaultSecretsDir): void {
  if (!existsSync(path)) return;
  run(['sops', '--config', files(dir).config, 'updatekeys', '--yes', path]);
}

/** Stable deep-equal for two trees (to avoid ciphertext churn on no-op seals). */
export const sameTree = (a: Tree, b: Tree): boolean => JSON.stringify(sortTree(a)) === JSON.stringify(sortTree(b));
function sortTree(t: Tree): Tree {
  const out: Tree = {};
  for (const ns of Object.keys(t).sort()) {
    out[ns] = {};
    for (const k of Object.keys(t[ns] ?? {}).sort()) out[ns]![k] = t[ns]![k]!;
  }
  return out;
}

/** terraform variable names declared in a stack dir. */
export function declaredVars(stackDir: string): Set<string> {
  return declaredVarsIn(readdirSync(stackDir).filter((n) => n.endsWith('.tf')).map((f) => readFileSync(join(stackDir, f), 'utf8')));
}

/** Same, from the texts of the stack's .tf files. */
export function declaredVarsIn(texts: string[]): Set<string> {
  const names = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/variable\s+"([a-z0-9_]+)"/g)) names.add(m[1]!);
  return names;
}
