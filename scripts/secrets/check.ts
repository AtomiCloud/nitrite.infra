// Leak guard + SOPS<->terraform contract lint. Needs NO key and never prints a
// value (only file names and key paths), so it runs in CI and as a pre-commit.
//
//   bun scripts/secrets/check.ts        # exit 1 on any finding
//
// Fails when:
//   1. a decrypted working copy (*.dec.yaml / *.dec.json) is tracked by git
//   2. any *.sops.yaml has a value that is not SOPS ciphertext, or no sops MAC
//   3. secrets/.sops.yaml uses encrypted_regex / unencrypted_* (RE2 has no
//      lookahead: `^(?!sops).*` silently leaves values in plaintext)
//   4. a tracked file holds an age private key or a PEM private key
//   5. the user schema and the terraform/cluster variables drift
//      (<ns>.<key> <-> variable "<ns>_<key>")
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { NON_TF_KEYS, TF_NAMESPACES, declaredVars, files, readYaml, repoRoot, schemaKeys, tfVar } from './lib';

const ENC = /^ENC\[AES256_GCM,data:[A-Za-z0-9+/=]*,iv:[A-Za-z0-9+/=]+,tag:[A-Za-z0-9+/=]+,type:(str|int|float|bool|bytes|comment)\]$/;
// Built from parts so this file does not match itself.
const AGE_PRIV = new RegExp(['AGE', 'SECRET', 'KEY', '1[0-9A-Z]{20,}'].join('-'));
const PEM_PRIV = new RegExp(`-----BEGIN [A-Z ]*${'PRIVATE'} KEY-----`);
// <name>.sops.yaml, but not the .sops.yaml config itself.
const SOPS_FILE = /(^|\/)[^./][^/]*\.sops\.ya?ml$/;
const BANNED_RULE_KEYS = [
  'encrypted_regex',
  'unencrypted_regex',
  'encrypted_suffix',
  'unencrypted_suffix',
  'encrypted_comment_regex',
  'unencrypted_comment_regex',
];

function trackedFiles(root: string): string[] | undefined {
  const p = Bun.spawnSync(['git', '-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (p.exitCode !== 0) return undefined;
  return p.stdout.toString().split('\0').filter(Boolean);
}

function leaves(node: unknown, path: string, out: [string, unknown][]): void {
  if (node && typeof node === 'object' && !Array.isArray(node)) {
    for (const [k, v] of Object.entries(node)) leaves(v, path ? `${path}.${k}` : k, out);
  } else if (Array.isArray(node)) {
    node.forEach((v, i) => leaves(v, `${path}[${i}]`, out));
  } else {
    out.push([path, node]);
  }
}

export function checkSopsFile(path: string, label: string): string[] {
  const errors: string[] = [];
  let doc: Record<string, unknown>;
  try {
    doc = (Bun.YAML.parse(readFileSync(path, 'utf8')) as Record<string, unknown>) ?? {};
  } catch {
    return [`${label}: not valid YAML`];
  }
  const meta = doc.sops as Record<string, unknown> | undefined;
  if (!meta || typeof meta.mac !== 'string' || !ENC.test(meta.mac)) errors.push(`${label}: missing sops metadata / MAC (not a SOPS file?)`);
  const found: [string, unknown][] = [];
  for (const [k, v] of Object.entries(doc)) if (k !== 'sops') leaves(v, k, found);
  for (const [p, v] of found) {
    if (typeof v !== 'string' || !ENC.test(v)) errors.push(`${label}: ${p} is NOT encrypted`);
  }
  return errors;
}

export function check(root: string = repoRoot, secretsDir: string = join(root, 'secrets')): string[] {
  const errors: string[] = [];
  const f = files(secretsDir);
  const tracked = trackedFiles(root);

  // 1. decrypted working copies in git (tracked, or untracked and NOT ignored:
  //    ls-files --exclude-standard already drops the ignored ones)
  for (const t of tracked ?? []) {
    if (/\.dec\.(ya?ml|json)$/.test(t)) errors.push(`${t}: decrypted working copy is tracked or not gitignored`);
  }

  // 2. every *.sops.yaml is fully encrypted
  const sopsFiles = new Set<string>();
  for (const t of tracked ?? []) if (SOPS_FILE.test(t)) sopsFiles.add(join(root, t));
  if (existsSync(secretsDir)) {
    for (const n of readdirSync(secretsDir)) if (SOPS_FILE.test(n)) sopsFiles.add(join(secretsDir, n));
  }
  for (const p of sopsFiles) errors.push(...checkSopsFile(p, relative(root, p)));

  // 3. .sops.yaml rules
  const rules = (readYaml(f.config).creation_rules ?? []) as Record<string, unknown>[];
  if (rules.length === 0) errors.push('secrets/.sops.yaml: no creation_rules');
  for (const [i, r] of rules.entries()) {
    for (const k of BANNED_RULE_KEYS) if (k in r) errors.push(`secrets/.sops.yaml: creation_rules[${i}] sets ${k} (encrypt every value; RE2 has no lookahead)`);
  }

  // 4. private keys in tracked files
  for (const t of tracked ?? []) {
    const p = join(root, t);
    if (!existsSync(p)) continue;
    const buf = readFileSync(p);
    if (buf.length > 2_000_000 || buf.includes(0)) continue;
    const s = buf.toString('utf8');
    if (AGE_PRIV.test(s)) errors.push(`${t}: contains an age PRIVATE key`);
    if (PEM_PRIV.test(s)) errors.push(`${t}: contains a PEM private key`);
  }

  // 5. schema <-> terraform/cluster variables
  const stack = join(root, 'terraform/cluster');
  if (existsSync(stack) && existsSync(f.userSchema)) {
    const keys = schemaKeys(f.userSchema);
    const vars = declaredVars(stack);
    for (const k of keys) {
      const ns = k.split('.')[0]!;
      if ((TF_NAMESPACES as readonly string[]).includes(ns)) {
        if (!vars.has(tfVar(k))) errors.push(`schema key ${k} has no variable "${tfVar(k)}" in terraform/cluster`);
      } else if (!NON_TF_KEYS.has(k)) {
        errors.push(`schema key ${k} is in no terraform namespace and not in NON_TF_KEYS`);
      }
    }
    for (const v of vars) {
      const ns = TF_NAMESPACES.find((n) => v.startsWith(`${n}_`));
      if (ns && !keys.includes(v.replace('_', '.'))) errors.push(`terraform variable "${v}" has no schema key ${v.replace('_', '.')} in secrets.dec.yaml.example`);
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors = check();
  if (errors.length) {
    console.error(`secrets check FAILED (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log('secrets check ok: no plaintext in *.sops.yaml, no tracked *.dec files, no private keys, schema matches terraform');
}
