// Leak guard + SOPS<->terraform contract lint. Needs NO key and never prints a
// value (only file names and key paths), so it runs in CI and in git hooks.
//
//   bun scripts/secrets/check.ts               # working tree (tracked + untracked, not ignored)
//   bun scripts/secrets/check.ts --staged      # exactly what the next commit holds (pre-commit)
//   bun scripts/secrets/check.ts --rev <sha>   # one commit's tree (pre-push, CI)
//   bun scripts/secrets/check.ts --preflight   # + the keys the first apply/boot needs (scripts/up)
//
// Fails when:
//   1. a decrypted working copy (*.dec.yaml/.yml/.json) is in the set
//   2. a *.sops.yaml has a value or comment that is not SOPS ciphertext, no MAC,
//      a KMS recipient (D-SOPS-KMS: age only),
//      or sops metadata outside the known shape (e.g. a changed unencrypted_suffix)
//   3. secrets/.sops.yaml uses encrypted_regex / unencrypted_* (RE2 has no
//      lookahead: `^(?!sops).*` silently leaves values in plaintext)
//   4. a file holds an age/PEM private key, a terraform state, or a saved plan
//   5. the user schema and the terraform/cluster variables drift
//   6. (--preflight) secrets.sops.yaml is missing, the age recipient is still the
//      placeholder, or a REQUIRED key (cloudflare.dns_token, ktmb.*) is absent
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NON_TF_KEYS, TF_NAMESPACES, declaredVarsIn, files, keyOfTfVar, repoRoot, schemaKeysOf, tfVar } from './lib';

export type Source = { kind: 'worktree' } | { kind: 'index' } | { kind: 'rev'; rev: string };

const ENC = /^ENC\[AES256_GCM,data:[A-Za-z0-9+/=]*,iv:[A-Za-z0-9+/=]+,tag:[A-Za-z0-9+/=]+,type:(str|int|float|bool|bytes|comment)\]$/;
const ENC_COMMENT = /^ENC\[AES256_GCM,data:[A-Za-z0-9+\/=]*,iv:[A-Za-z0-9+\/=]+,tag:[A-Za-z0-9+\/=]+,type:comment\]$/;
// Built from parts so this file does not match itself.
const AGE_PRIV = new RegExp(['AGE', 'SECRET', 'KEY', '1[0-9A-Z]{20,}'].join('-'));
const PEM_PRIV = new RegExp(`-----BEGIN [A-Z ]*${'PRIVATE'} KEY-----`);
/**
 * A PEM private key in a file. ONE exception: the documentation example of an upstream chart (the vendored sign-in chart's
 * dragonfly values), recognised by its shape: a COMMENTED header and, within the next 3 lines, a COMMENTED elision line "# ...".
 * A key with a body (or a header that is not commented) is always found.
 */
export function hasPemPrivateKey(text: string): boolean {
  const lines = text.split('\n');
  return lines.some((l, i) => PEM_PRIV.test(l) && !(/^\s*#/.test(l) && lines.slice(i + 1, i + 4).some((n) => /^\s*#\s*\.\.\.\s*$/.test(n))));
}
const AGE_BLOCK = /^-----BEGIN AGE ENCRYPTED FILE-----\n[A-Za-z0-9+/=\n]+-----END AGE ENCRYPTED FILE-----\n?$/;
// <name>.sops.yaml, but not the .sops.yaml config itself.
const SOPS_FILE = /(^|\/)[^./][^/]*\.sops\.ya?ml$/;
const DEC_FILE = /\.dec\.(ya?ml|json)$/;
const BANNED_RULE_KEYS = [
  'encrypted_regex',
  'unencrypted_regex',
  'encrypted_suffix',
  'unencrypted_suffix',
  'encrypted_comment_regex',
  'unencrypted_comment_regex',
  'mac_only_encrypted',
];
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SOPS_META_KEYS = new Set(['age', 'kms', 'lastmodified', 'mac', 'version', 'unencrypted_suffix']);
// First apply + boot needs these (terraform/cluster/secrets.tf header).
export const REQUIRED_KEYS = ['cloudflare.dns_token', 'ktmb.email', 'ktmb.password', 'ktmb.request_signature', 'ktmb.contact_number'];

function git(root: string, args: string[]): string | undefined {
  const p = Bun.spawnSync(['git', '-C', root, ...args], { stdout: 'pipe', stderr: 'pipe' });
  return p.exitCode === 0 ? p.stdout.toString() : undefined;
}

function listFiles(root: string, src: Source): string[] | undefined {
  const out =
    src.kind === 'worktree'
      ? git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      : src.kind === 'index'
        ? git(root, ['ls-files', '-z', '--cached'])
        : git(root, ['ls-tree', '-r', '-z', '--name-only', src.rev]);
  return out?.split('\0').filter(Boolean);
}

function readContent(root: string, src: Source, path: string): Buffer | undefined {
  if (src.kind === 'worktree') {
    const p = join(root, path);
    return existsSync(p) ? readFileSync(p) : undefined;
  }
  const spec = src.kind === 'index' ? `:${path}` : `${src.rev}:${path}`;
  const p = Bun.spawnSync(['git', '-C', root, 'show', spec], { stdout: 'pipe', stderr: 'pipe' });
  return p.exitCode === 0 ? Buffer.from(p.stdout) : undefined;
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

/** Every value + comment is ciphertext, and the sops metadata has only the known shape. */
export function checkSopsText(text: string, label: string): string[] {
  const errors: string[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    const c = line.match(/^\s*#(.*)$/);
    if (c) {
      // The WHOLE comment must be one SOPS comment ciphertext: a prefix check
      // would pass `# ENC[password=...]` or ciphertext with plaintext after it.
      if (!ENC_COMMENT.test(c[1]!.trim())) errors.push(`${label}:${i + 1}: comment is NOT encrypted`);
      continue;
    }
    // Inline comment (`key: value # note`). SOPS never writes one: ciphertext,
    // base64 age blocks, ARNs and timestamps contain no whitespace-then-#.
    if (/\s#/.test(line)) errors.push(`${label}:${i + 1}: inline comment (plaintext) is not allowed`);
  }
  let doc: Record<string, unknown>;
  try {
    doc = (Bun.YAML.parse(text) as Record<string, unknown>) ?? {};
  } catch {
    return [...errors, `${label}: not valid YAML`];
  }
  const meta = doc.sops as Record<string, unknown> | undefined;
  if (!meta || typeof meta !== 'object') return [...errors, `${label}: no sops metadata (not a SOPS file?)`];
  if (typeof meta.mac !== 'string' || !ENC.test(meta.mac)) errors.push(`${label}: missing or malformed sops MAC`);
  for (const k of Object.keys(meta)) if (!SOPS_META_KEYS.has(k)) errors.push(`${label}: unexpected sops metadata "${k}"`);
  // sops writes the default `unencrypted_suffix: _unencrypted`; any other value or
  // rule is rejected (and a key that used the suffix would fail the leaf check).
  if ('unencrypted_suffix' in meta && meta.unencrypted_suffix !== '_unencrypted') errors.push(`${label}: sops.unencrypted_suffix changed from the default`);
  // Every remaining metadata value has a fixed shape, so nothing else can hide there.
  if (!ISO_TIME.test(String(meta.lastmodified))) errors.push(`${label}: sops.lastmodified is not a timestamp`);
  if (!/^\d+\.\d+\.\d+$/.test(String(meta.version))) errors.push(`${label}: sops.version is not a version`);
  // AGE ONLY (D-SOPS-KMS): a KMS recipient would put the account id in git.
  const ageList = meta.age ?? [];
  if (!Array.isArray(ageList)) errors.push(`${label}: sops.age must be a list`);
  else if (ageList.length === 0) errors.push(`${label}: no age recipient in sops metadata`);
  if (meta.kms !== undefined && !(Array.isArray(meta.kms) && meta.kms.length === 0)) {
    errors.push(`${label}: has a KMS recipient. D-SOPS-KMS is AGE ONLY (the ARN holds the account id); re-run bun scripts/secrets/recipients.ts`);
  }
  for (const [i, a] of ((meta.age ?? []) as Record<string, unknown>[]).entries()) {
    const keys = Object.keys(a ?? {}).sort().join(',');
    if (keys !== 'enc,recipient' || !/^age1[0-9a-z]{58}$/.test(String(a.recipient)) || !AGE_BLOCK.test(String(a.enc))) {
      errors.push(`${label}: sops.age[${i}] is not a plain age recipient entry`);
    }
  }
  const found: [string, unknown][] = [];
  for (const [k, v] of Object.entries(doc)) if (k !== 'sops') leaves(v, k, found);
  for (const [p, v] of found) {
    if (typeof v !== 'string' || !ENC.test(v)) errors.push(`${label}: ${p} is NOT encrypted`);
  }
  return errors;
}

export const checkSopsFile = (path: string, label: string): string[] => checkSopsText(readFileSync(path, 'utf8'), label);

function looksLikeTfArtifact(buf: Buffer): string | undefined {
  if (buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) && buf.includes('tfplan')) return 'a saved terraform plan';
  const head = buf.subarray(0, 4096).toString('utf8');
  if (/"resource_changes"\s*:/.test(head) || (/"format_version"/.test(head) && /"planned_values"/.test(buf.toString('utf8')))) return 'a terraform plan JSON';
  if (/"lineage"\s*:/.test(head) && /"terraform_version"\s*:/.test(head) && /"serial"\s*:/.test(head)) return 'a terraform state';
  return undefined;
}

export function check(
  root: string = repoRoot,
  secretsDir: string = join(root, 'secrets'),
  src: Source = { kind: 'worktree' },
  opts: { preflight?: boolean } = {},
): string[] {
  const errors: string[] = [];
  const list = listFiles(root, src);
  if (!list) return [`cannot list files with git in ${root} (${src.kind}); refusing to pass`];
  const secretsRel = secretsDir.startsWith(`${root}/`) ? secretsDir.slice(root.length + 1) : 'secrets';

  for (const t of list) {
    // 1. decrypted working copies
    if (DEC_FILE.test(t)) errors.push(`${t}: decrypted working copy is tracked/staged or not gitignored`);
    const buf = readContent(root, src, t);
    if (!buf) continue;
    // 2. SOPS files
    if (SOPS_FILE.test(t)) errors.push(...checkSopsText(buf.toString('utf8'), t));
    // 4. keys, state, plans
    const art = looksLikeTfArtifact(buf);
    if (art) errors.push(`${t}: looks like ${art} (holds secrets in plaintext)`);
    if (buf.length > 2_000_000 || buf.includes(0)) continue;
    const s = buf.toString('utf8');
    if (AGE_PRIV.test(s)) errors.push(`${t}: contains an age PRIVATE key`);
    if (hasPemPrivateKey(s)) errors.push(`${t}: contains a PEM private key`);
  }

  // 3. .sops.yaml rules
  const cfgBuf = readContent(root, src, `${secretsRel}/.sops.yaml`);
  const cfg = cfgBuf ? ((Bun.YAML.parse(cfgBuf.toString('utf8')) as Record<string, unknown>) ?? {}) : {};
  const rules = (cfg.creation_rules ?? []) as Record<string, unknown>[];
  if (rules.length === 0) errors.push(`${secretsRel}/.sops.yaml: no creation_rules`);
  for (const [i, r] of rules.entries()) {
    for (const k of BANNED_RULE_KEYS) if (k in r) errors.push(`${secretsRel}/.sops.yaml: creation_rules[${i}] sets ${k} (encrypt every value; RE2 has no lookahead)`);
    if ('kms' in r) errors.push(`${secretsRel}/.sops.yaml: creation_rules[${i}] has a KMS recipient (D-SOPS-KMS: age only; the ARN holds the account id)`);
  }

  // 5. schema <-> terraform/cluster variables, read from the SAME source as
  // everything else (index for --staged, the commit for --rev), so unstaged
  // edits can neither break nor hide a staged drift.
  const f = files(secretsDir);
  const schemaBuf = readContent(root, src, `${secretsRel}/secrets.dec.yaml.example`);
  const tfTexts = list
    .filter((t) => /^terraform\/cluster\/[^/]+\.tf$/.test(t))
    .map((t) => readContent(root, src, t)?.toString('utf8') ?? '');
  if (tfTexts.length > 0 && schemaBuf) {
    const keys = schemaKeysOf((Bun.YAML.parse(schemaBuf.toString('utf8')) as Record<string, unknown>) ?? {});
    const vars = declaredVarsIn(tfTexts);
    for (const k of keys) {
      const ns = k.split('.')[0]!;
      if ((TF_NAMESPACES as readonly string[]).includes(ns)) {
        if (!vars.has(tfVar(k))) errors.push(`schema key ${k} has no variable "${tfVar(k)}" in terraform/cluster`);
      } else if (!NON_TF_KEYS.has(k)) {
        errors.push(`schema key ${k} is in no terraform namespace and not in NON_TF_KEYS`);
      }
    }
    for (const v of vars) {
      const k = keyOfTfVar(v);
      if (k && !keys.includes(k)) errors.push(`terraform variable "${v}" has no schema key ${k} in secrets.dec.yaml.example`);
    }
  }

  // 6. first apply/boot preconditions. Key NAMES are readable without a key.
  if (opts.preflight) {
    if (!existsSync(f.user)) {
      errors.push('secrets/secrets.sops.yaml is missing (RUNBOOK step 1)');
    } else {
      const doc = (Bun.YAML.parse(readFileSync(f.user, 'utf8')) as Record<string, Record<string, unknown>>) ?? {};
      for (const k of REQUIRED_KEYS) {
        const [ns, key] = k.split('.') as [string, string];
        if (doc[ns]?.[key] === undefined) errors.push(`required secret ${k} is not sealed yet (fy ${'SNATCHERSEAL_'}${tfVar(k).toUpperCase()})`);
      }
    }
    const cfgText = existsSync(f.config) ? readFileSync(f.config, 'utf8') : '';
    if (/REPLACE_WITH_AGE_PUBLIC_KEY/.test(cfgText)) errors.push('secrets/.sops.yaml still has the placeholder age recipient (RUNBOOK step 1)');
  }
  return errors;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const r = argv.indexOf('--rev');
  const src: Source = argv.includes('--staged')
    ? { kind: 'index' }
    : r >= 0
      ? { kind: 'rev', rev: argv[r + 1] ?? 'HEAD' }
      : { kind: 'worktree' };
  const errors = check(repoRoot, join(repoRoot, 'secrets'), src, { preflight: argv.includes('--preflight') });
  if (errors.length) {
    console.error(`secrets check FAILED (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`secrets check ok (${src.kind}${src.kind === 'rev' ? ` ${src.rev}` : ''}): no plaintext, no .dec files, no keys/state/plans, schema matches terraform`);
}
