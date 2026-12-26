// Round-trip test with a THROWAWAY age key in a temp dir (never the real key,
// never committed). Needs sops + age-keygen on PATH; skipped otherwise.
//
//   bun test scripts/secrets
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, checkSopsFile, hasPemPrivateKey } from './check';
import { decrypt, encrypt, files, fyName, keyOfTfVar, repoRoot } from './lib';
import { renderConfig } from './recipients';
import { seal, sealDec } from './seal';
import { parseArgs, tfEnv } from './tfenv';
import { writeback } from './writeback';

const haveTools = ['sops', 'age-keygen', 'git'].every((t) => Bun.which(t));
const t = haveTools ? test : test.skip;

let root = '';
let dir = '';
const savedKeyFile = process.env.SOPS_AGE_KEY_FILE;

beforeAll(() => {
  if (!haveTools) return;
  root = mkdtempSync(join(tmpdir(), 'nitrite-sops-test-'));
  dir = join(root, 'secrets');
  mkdirSync(dir);
  const keyFile = join(root, 'throwaway-age-key.txt');
  const gen = Bun.spawnSync(['age-keygen', '-o', keyFile], { stderr: 'pipe' });
  const pub = gen.stderr.toString().match(/age1[0-9a-z]+/)![0];
  process.env.SOPS_AGE_KEY_FILE = keyFile;
  for (const n of ['secrets.dec.yaml.example', 'derived.dec.yaml.example']) copyFileSync(join(repoRoot, 'secrets', n), join(dir, n));
  writeFileSync(files(dir).config, renderConfig([pub]));
  writeFileSync(join(root, '.gitignore'), '*.dec.yaml\n*.dec.json\nthrowaway-age-key.txt\n');
  Bun.spawnSync(['git', 'init', '-q', root]);
});

afterAll(() => {
  if (savedKeyFile === undefined) delete process.env.SOPS_AGE_KEY_FILE;
  else process.env.SOPS_AGE_KEY_FILE = savedKeyFile;
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('sops round trip', () => {
  t('seal from env encrypts every value and decrypts back', () => {
    const set = seal(
      {
        SNATCHERSEAL_KTMB_EMAIL: 'robot@example.test',
        SNATCHERSEAL_KTMB_CONTACT_NUMBER: '0000',
        SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN: 'cf-test-token',
        SNATCHERSEAL_NOT_IN_SCHEMA: 'ignored',
        SNATCHERSEAL_AIRWALLEX_DEMO_API_KEY: 'REPLACE_ME', // placeholder: skipped
      },
      dir,
    );
    expect(set.sort()).toEqual(['cloudflare.dns_token', 'ktmb.contact_number', 'ktmb.email']);
    const raw = readFileSync(files(dir).user, 'utf8');
    expect(raw).not.toContain('robot@example.test');
    expect(raw).not.toContain('cf-test-token');
    expect(checkSopsFile(files(dir).user, 'secrets.sops.yaml')).toEqual([]);
    expect(decrypt(files(dir).user, dir)).toEqual({
      ktmb: { email: 'robot@example.test', contact_number: '0000' },
      cloudflare: { dns_token: 'cf-test-token' },
    });
  });

  t('a second seal merges and keeps old keys; a no-op seal does not rewrite', () => {
    seal({ SNATCHERSEAL_AIRWALLEX_DEMO_CLIENT_ID: 'aw-id' }, dir);
    expect(decrypt(files(dir).user, dir).ktmb?.email).toBe('robot@example.test');
    const before = readFileSync(files(dir).user, 'utf8');
    seal({ SNATCHERSEAL_AIRWALLEX_DEMO_CLIENT_ID: 'aw-id' }, dir);
    expect(readFileSync(files(dir).user, 'utf8')).toBe(before);
  });

  t('tfenv flattens to TF_VAR_<ns>_<key> and feeds derived back', () => {
    writeback(
      { zinc: { encryption_secret: 'a'.repeat(32), email_token_key: 'b'.repeat(32), pii_reference_key: 'p'.repeat(64), passport_key_secret: 'j'.repeat(64) }, tin: { encryptor_key: 'c'.repeat(32) }, argon: { logto_cookie_secret: 'd'.repeat(48) }, silicon: { logto_cookie_secret: 'l'.repeat(48) },
        staging_zinc: { encryption_secret: 'e'.repeat(32), email_token_key: 'f'.repeat(32), pii_reference_key: 'q'.repeat(64), passport_key_secret: 'k'.repeat(64) }, staging_tin: { encryptor_key: 'g'.repeat(32) }, staging_argon: { logto_cookie_secret: 'h'.repeat(48) },
        argocd: { repo_key: 'fake-ssh-key-line-1\nline-2\n', repo_key_zinc: 'z\n' },
        staging_silicon: { logto_cookie_secret: 's'.repeat(48) },
        staging_quote: { quote_token: 't'.repeat(48), db_password: 'w'.repeat(40), deploy_key: 'fake-ssh-key-line-1\nline-2\n' } },
      dir,
    );
    expect(checkSopsFile(files(dir).derived, 'derived.sops.yaml')).toEqual([]);
    const env = tfEnv(dir, { AWS_ACCESS_KEY_ID: 'set' });
    expect(env.TF_VAR_ktmb_email).toBe('robot@example.test');
    expect(env.TF_VAR_cloudflare_dns_token).toBe('cf-test-token');
    expect(env.TF_VAR_airwallex_demo_client_id).toBe('aw-id');
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(JSON.parse(env.TF_VAR_derived_secrets!).zinc.encryption_secret).toBe('a'.repeat(32));
    // a multi-line value (the OpenSSH deploy key) survives the SOPS round trip byte for byte
    expect(JSON.parse(env.TF_VAR_derived_secrets!).staging_quote.deploy_key).toBe('fake-ssh-key-line-1\nline-2\n');
  });

  t('writeback refuses an output that does not match the derived schema', () => {
    expect(() => writeback({ zinc: { encryption_secret: 'x' } }, dir)).toThrow(/missing/);
  });

  t('check passes on the sealed temp repo', () => {
    expect(check(root, dir)).toEqual([]);
  });

  t('check fails on a plaintext value', () => {
    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    writeFileSync(p, good.replace(/^(\s+email: ).*$/m, '$1robot@example.test'));
    expect(check(root, dir).some((e) => e.includes('ktmb.email is NOT encrypted'))).toBe(true);
    writeFileSync(p, good);
  });

  t('check fails on a tracked or un-ignored .dec file', () => {
    writeFileSync(join(root, '.gitignore'), 'throwaway-age-key.txt\n');
    writeFileSync(join(dir, 'secrets.dec.yaml'), 'ktmb: {}\n');
    expect(check(root, dir).some((e) => e.includes('secrets.dec.yaml'))).toBe(true);
    writeFileSync(join(root, '.gitignore'), '*.dec.yaml\n*.dec.json\nthrowaway-age-key.txt\n');
    expect(check(root, dir)).toEqual([]);
    Bun.spawnSync(['git', '-C', root, 'add', '-f', 'secrets/secrets.dec.yaml']);
    expect(check(root, dir).some((e) => e.includes('secrets.dec.yaml'))).toBe(true);
    Bun.spawnSync(['git', '-C', root, 'rm', '-q', '--cached', 'secrets/secrets.dec.yaml']);
    rmSync(join(dir, 'secrets.dec.yaml'));
  });

  t('check fails on encrypted_regex and on a committed age private key', () => {
    const cfg = files(dir).config;
    const good = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, `${good}    encrypted_regex: ^(?!sops).*\n`);
    expect(check(root, dir).some((e) => e.includes('encrypted_regex'))).toBe(true);
    writeFileSync(cfg, good);
    // The throwaway key file is gitignored; un-ignore it to prove it is caught.
    writeFileSync(join(root, '.gitignore'), '*.dec.yaml\n*.dec.json\n');
    expect(check(root, dir).some((e) => e.includes('age PRIVATE key'))).toBe(true);
    writeFileSync(join(root, '.gitignore'), '*.dec.yaml\n*.dec.json\nthrowaway-age-key.txt\n');
  });
});

describe('PEM private key detection', () => {
  const H = '-----BEGIN RSA ' + 'PRIVATE KEY-----';
  t('a key is found; only a commented upstream example with an elision is let through', () => {
    expect(hasPemPrivateKey(`${H}\nAAAA\n`)).toBe(true);
    expect(hasPemPrivateKey(`  # ${H}\n  #   MIIEpAIB\n  #   AAAA\n`)).toBe(true); // commented but with a body: found
    expect(hasPemPrivateKey(`  # ${H}\n  #   MIIEpAIB\n  #   ...\n  #   END\n`)).toBe(false); // the upstream example shape
    expect(hasPemPrivateKey(`${H}\n  # ...\n`)).toBe(true); // not commented: found
    expect(hasPemPrivateKey('nothing here')).toBe(false);
  });
});

describe('guard modes', () => {
  t('--staged sees what is staged, not the clean worktree', () => {
    Bun.spawnSync(['git', '-C', root, 'add', '-A']);
    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    writeFileSync(p, good.replace(/^(\s+email: ).*$/m, '$1robot@example.test'));
    Bun.spawnSync(['git', '-C', root, 'add', 'secrets/secrets.sops.yaml']);
    writeFileSync(p, good); // worktree clean again, index still bad
    expect(check(root, dir, { kind: 'worktree' })).toEqual([]);
    expect(check(root, dir, { kind: 'index' }).some((e) => e.includes('ktmb.email is NOT encrypted'))).toBe(true);
    Bun.spawnSync(['git', '-C', root, 'add', 'secrets/secrets.sops.yaml']);
    expect(check(root, dir, { kind: 'index' })).toEqual([]);
  });

  t('--rev checks a commit tree', () => {
    Bun.spawnSync(['git', '-C', root, 'add', '-A']);
    Bun.spawnSync(['git', '-C', root, '-c', 'user.email=t@example.test', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x']);
    expect(check(root, dir, { kind: 'rev', rev: 'HEAD' })).toEqual([]);
  });

  t('plaintext comments, changed sops metadata, plans and state are caught', () => {
    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    writeFileSync(p, `# the password is hunter2\n${good}`);
    expect(check(root, dir).some((e) => e.includes('comment is NOT encrypted'))).toBe(true);
    writeFileSync(p, good.replace('unencrypted_suffix: _unencrypted', 'unencrypted_suffix: ""'));
    expect(check(root, dir).some((e) => e.includes('unencrypted_suffix'))).toBe(true);
    writeFileSync(p, good);
    writeFileSync(join(root, 'out.json'), '{"format_version":"1.2","resource_changes":[]}');
    writeFileSync(join(root, 'old.tfstate.json'), '{"version":4,"terraform_version":"1.15.3","serial":3,"lineage":"x"}');
    const errs = check(root, dir);
    expect(errs.some((e) => e.includes('out.json') && e.includes('plan'))).toBe(true);
    expect(errs.some((e) => e.includes('old.tfstate.json') && e.includes('state'))).toBe(true);
    rmSync(join(root, 'out.json'));
    rmSync(join(root, 'old.tfstate.json'));
    expect(check(root, dir)).toEqual([]);
  });

  t('a failing git listing fails the check instead of passing', () => {
    const notGit = mkdtempSync(join(tmpdir(), 'nitrite-nogit-'));
    expect(check(notGit, join(notGit, 'secrets'))[0]).toContain('cannot list files');
    rmSync(notGit, { recursive: true, force: true });
  });

  t('--preflight requires cloudflare + ktmb', () => {
    const errs = check(root, dir, { kind: 'worktree' }, { preflight: true });
    expect(errs.some((e) => e.includes('ktmb.password'))).toBe(true);
    expect(errs.some((e) => e.includes('cloudflare.dns_token'))).toBe(false);
    seal(
      {
        SNATCHERSEAL_KTMB_PASSWORD: 'p',
        SNATCHERSEAL_KTMB_REQUEST_SIGNATURE: 's',
      },
      dir,
    );
    expect(check(root, dir, { kind: 'worktree' }, { preflight: true })).toEqual([]);
  });

  t('seal --dec merges and never drops keys', () => {
    writeFileSync(join(dir, 'secrets.dec.yaml'), 'airwallex:\n  demo_client_id: demo-id\n');
    sealDec(dir);
    const d = decrypt(files(dir).user, dir);
    expect(d.airwallex?.demo_client_id).toBe('demo-id');
    expect(d.ktmb?.email).toBe('robot@example.test');
    rmSync(join(dir, 'secrets.dec.yaml'));
  });
});

test('the real repo passes the check (worktree and index)', () => {
  expect(check()).toEqual([]);
  expect(check(repoRoot, join(repoRoot, 'secrets'), { kind: 'index' })).toEqual([]);
}, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

describe('review round 2', () => {
  t('inline comments and odd sops metadata values are caught', () => {
    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    writeFileSync(p, good.replace(/^(\s+email: ENC\[[^\]]+\])$/m, '$1 # robot@example.test'));
    expect(check(root, dir).some((e) => e.includes('inline comment'))).toBe(true);
    writeFileSync(p, good.replace(/lastmodified: .*$/m, 'lastmodified: "hunter2"'));
    expect(check(root, dir).some((e) => e.includes('lastmodified'))).toBe(true);
    writeFileSync(p, good.replace(/^(\s+version: ).*$/m, '$1leaked-value'));
    expect(check(root, dir).some((e) => e.includes('sops.version'))).toBe(true);
    writeFileSync(p, good);
    expect(check(root, dir)).toEqual([]);
  });

  t('prove-decrypt passes with the real recipient and fails with another key', () => {
    const script = join(repoRoot, 'scripts/secrets/prove-decrypt');
    const ok = Bun.spawnSync([script, process.env.SOPS_AGE_KEY_FILE!, dir], { stdout: 'pipe', stderr: 'pipe' });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain('ok    secrets.sops.yaml');
    expect(ok.stdout.toString()).toContain('ok    derived.sops.yaml');
    const other = join(root, 'other-key.txt');
    Bun.spawnSync(['age-keygen', '-o', other], { stderr: 'pipe' });
    const bad = Bun.spawnSync([script, other, dir], { stdout: 'pipe', stderr: 'pipe' });
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString() + bad.stderr.toString()).not.toContain('robot@example.test');
    rmSync(other);
  });
});

describe('review round 3', () => {
  t('prove-decrypt FAILS when a file is missing (empty dir, or only one file)', () => {
    const script = join(repoRoot, 'scripts/secrets/prove-decrypt');
    const empty = mkdtempSync(join(root, 'empty-'));
    const none = Bun.spawnSync([script, process.env.SOPS_AGE_KEY_FILE!, empty], { stdout: 'pipe', stderr: 'pipe' });
    expect(none.exitCode).toBe(1);
    expect(none.stderr.toString()).toContain('FAIL  secrets.sops.yaml is missing');
    expect(none.stderr.toString()).toContain('FAIL  derived.sops.yaml is missing');
    const half = mkdtempSync(join(root, 'half-'));
    copyFileSync(join(dir, '.sops.yaml'), join(half, '.sops.yaml'));
    copyFileSync(join(dir, 'secrets.sops.yaml'), join(half, 'secrets.sops.yaml'));
    const one = Bun.spawnSync([script, process.env.SOPS_AGE_KEY_FILE!, half], { stdout: 'pipe', stderr: 'pipe' });
    expect(one.exitCode).toBe(1);
    expect(one.stdout.toString()).toContain('ok    secrets.sops.yaml');
    expect(one.stderr.toString()).toContain('FAIL  derived.sops.yaml is missing');
  });
});

// scripts/refresh-secrets against a fake kubectl (no cluster). State lives in
// files: exists/<svc> = ExternalSecret + Secret present; refresh = the
// refreshTime every ExternalSecret reports; annotated/<svc> = force-synced.
describe('refresh-secrets', () => {
  const START = '2026-12-16T00:00:00Z';
  let fake = '';
  const run = (args: string[], present: string[], refresh: string, flags: string[] = []) => {
    rmSync(join(fake, 'exists'), { recursive: true, force: true });
    rmSync(join(fake, 'annotated'), { recursive: true, force: true });
    mkdirSync(join(fake, 'exists'));
    mkdirSync(join(fake, 'annotated'));
    for (const s of present) writeFileSync(join(fake, 'exists', s), '');
    writeFileSync(join(fake, 'refresh'), refresh);
    rmSync(join(fake, 'forbidden'), { force: true });
    rmSync(join(fake, 'changes'), { force: true });
    rmSync(join(fake, 'reloader'), { force: true });
    for (const f of flags) writeFileSync(join(fake, f), '');
    return Bun.spawnSync([join(repoRoot, 'scripts/refresh-secrets'), ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: {
        ...process.env,
        PATH: `${join(fake, 'bin')}:${process.env.PATH}`,
        FAKE: fake,
        SS_INNER: '1',
        REFRESH_SECRETS_START: START,
        REFRESH_SECRETS_TRIES: '1',
      },
    });
  };

  beforeAll(() => {
    fake = mkdtempSync(join(tmpdir(), 'fake-kubectl-'));
    mkdirSync(join(fake, 'bin'));
    writeFileSync(
      join(fake, 'bin', 'kubectl'),
      `#!/usr/bin/env bash
# fake kubectl: kubectl -n NS <verb> <kind> <name> ...
verb="$3"; kind="$4"; name="$5"; all="$*"
case "$verb" in
  annotate) touch "$FAKE/annotated/$name"; exit 0 ;;
  rollout) exit 0 ;;
esac
case "$kind" in deploy/*)
  # Reloader acted = generation bumped after a force-sync
  if [[ -f "$FAKE/reloader" && -n "$(ls "$FAKE/annotated")" ]]; then echo 2; else echo 1; fi; exit 0 ;;
esac
[[ -f "$FAKE/forbidden" ]] && { echo "Error from server (Forbidden)" >&2; exit 1; }
[[ -f "$FAKE/exists/$name" ]] || { echo "Error from server (NotFound)" >&2; exit 1; }
case "$all" in
  *" -o name"*) echo "$kind/$name" ;;
  *refreshTime*) cat "$FAKE/refresh" ;;
  *Ready*) echo True ;;
  *"{.data}"*) if [[ -f "$FAKE/changes" && -f "$FAKE/annotated/$name" ]]; then echo "new-$name"; else echo "data-$name"; fi ;;
esac
`,
      { mode: 0o755 },
    );
  });
  afterAll(() => rmSync(fake, { recursive: true, force: true }));

  test('first Logto activation: tin not synced yet is SKIPPED, the rest refresh', () => {
    const r = run([], ['zinc', 'argon', 'helium'], '2026-12-16T00:00:05Z');
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain('skip  tin');
    expect(r.stdout.toString()).toContain('ok    externalsecret/zinc (nitrite) Ready');
    expect(r.stdout.toString()).toContain('ok    zinc: Secret unchanged');
    expect(Bun.spawnSync(['ls', join(fake, 'annotated')]).stdout.toString().split('\n').filter(Boolean).sort()).toEqual([
      'argon',
      'helium',
      'zinc',
    ]);
  });

  test('a refreshTime EQUAL to the start is not fresh', () => {
    const r = run(['zinc'], ['zinc'], START);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('FAIL  externalsecret/zinc (nitrite) not Ready with fresh data');
  }, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

  test('an API error for tin is NOT treated as "not synced yet"', () => {
    writeFileSync(join(fake, 'forbidden'), '');
    const r = Bun.spawnSync([join(repoRoot, 'scripts/refresh-secrets'), 'tin'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, PATH: `${join(fake, 'bin')}:${process.env.PATH}`, FAKE: fake, SS_INNER: '1' },
    });
    rmSync(join(fake, 'forbidden'));
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).not.toContain('skip  tin');
    expect(r.stderr.toString()).toContain('FAIL  cannot read externalsecret/tin in nitrite');
  });

  test('external-dns: a changed token waits for the Reloader rollout', () => {
    const ok = run(['external-dns'], ['cloudflare-dns'], '2026-12-16T00:00:05Z', ['changes', 'reloader']);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain('ok    externalsecret/cloudflare-dns (external-dns) Ready');
    expect(ok.stdout.toString()).not.toContain('unchanged');
  });

  test('external-dns: a changed token WITHOUT a Reloader roll fails', () => {
    const r = run(['external-dns'], ['cloudflare-dns'], '2026-12-16T00:00:05Z', ['changes']);
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('Reloader did not roll deploy/external-dns');
  }, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

  test('a missing non-tin service is an error', () => {
    const r = run(['zinc', 'argon'], ['argon'], '2026-12-16T00:00:05Z');
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('FAIL  zinc: ExternalSecret or Secret zinc missing');
  });
});

describe('follow-up (CodeRabbit)', () => {
  t('a comment must be ONE whole SOPS comment ciphertext', () => {
    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    const enc = 'ENC[AES256_GCM,data:QUJD,iv:QUJDREVGR0hJSktMTU5PUA==,tag:QUJDREVGR0hJSktMTU5PUA==,type:comment]';
    writeFileSync(p, `#${enc}\n${good}`);
    expect(check(root, dir).some((e) => e.includes('comment is NOT encrypted'))).toBe(false);
    writeFileSync(p, `#ENC[password=example-secret]\n${good}`);
    expect(check(root, dir).some((e) => e.includes('comment is NOT encrypted'))).toBe(true);
    writeFileSync(p, `#${enc}password=example-secret\n${good}`);
    expect(check(root, dir).some((e) => e.includes('comment is NOT encrypted'))).toBe(true);
    writeFileSync(p, good);
  });

  t('schema <-> terraform drift is read from the SAME source (--staged sees the index)', () => {
    const tf = join(root, 'terraform/cluster');
    mkdirSync(tf, { recursive: true });
    for (const n of ['secrets.tf', 'versions.tf']) copyFileSync(join(repoRoot, 'terraform/cluster', n), join(tf, n));
    Bun.spawnSync(['git', '-C', root, 'add', '-A']);
    expect(check(root, dir, { kind: 'index' })).toEqual([]);
    const schema = join(dir, 'secrets.dec.yaml.example');
    const good = readFileSync(schema, 'utf8');
    writeFileSync(schema, good.replace(/^cloudflare:\n/m, 'cloudflare:\n  extra: ""\n'));
    // unstaged drift: the worktree sees it, the index (next commit) does not
    expect(check(root, dir, { kind: 'worktree' }).some((e) => e.includes('cloudflare.extra'))).toBe(true);
    expect(check(root, dir, { kind: 'index' })).toEqual([]);
    // staged drift: the index sees it even with a clean worktree
    Bun.spawnSync(['git', '-C', root, 'add', 'secrets/secrets.dec.yaml.example']);
    writeFileSync(schema, good);
    expect(check(root, dir, { kind: 'worktree' })).toEqual([]);
    expect(check(root, dir, { kind: 'index' }).some((e) => e.includes('cloudflare.extra'))).toBe(true);
    Bun.spawnSync(['git', '-C', root, 'add', '-A']);
    expect(check(root, dir, { kind: 'index' })).toEqual([]);
  });
});

describe('D-SOPS-KMS: age only', () => {
  t('a KMS recipient in .sops.yaml or in file metadata is rejected', () => {
    const cfg = files(dir).config;
    const goodCfg = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, `${goodCfg}    kms: arn:aws:kms:ap-southeast-1:000000000000:alias/nitrite-raichu-sops\n`);
    expect(check(root, dir).some((e) => e.includes('creation_rules[0] has a KMS recipient'))).toBe(true);
    writeFileSync(cfg, goodCfg);

    const p = join(dir, 'secrets.sops.yaml');
    const good = readFileSync(p, 'utf8');
    writeFileSync(p, good.replace(/^(\s+)lastmodified:/m, '$1kms: [{arn: "arn:aws:kms:ap-southeast-1:000000000000:key/x", enc: QUJD}]\n$1lastmodified:'));
    expect(check(root, dir).some((e) => e.includes('has a KMS recipient. D-SOPS-KMS is AGE ONLY'))).toBe(true);
    writeFileSync(p, good);
    expect(check(root, dir)).toEqual([]);
  });
});

// Bun 1.3 swallows a `--` right after the script path. tfenv must not depend on it.
describe('tfenv argv', () => {
  test('parses with and without the leading --', () => {
    expect(parseArgs(['--', 'terraform', 'plan'])).toEqual({ requireUser: false, cmd: ['terraform', 'plan'] });
    expect(parseArgs(['terraform', 'plan'])).toEqual({ requireUser: false, cmd: ['terraform', 'plan'] });
    expect(parseArgs(['--require-user', '--', 'tf', 'x'])).toEqual({ requireUser: true, cmd: ['tf', 'x'] });
    expect(parseArgs(['--require-user', 'tf', 'x'])).toEqual({ requireUser: true, cmd: ['tf', 'x'] });
    // args AFTER the command are the command's, even a later `--`
    expect(parseArgs(['tf', '--', '-x'])).toEqual({ requireUser: false, cmd: ['tf', '--', '-x'] });
    expect(parseArgs([])).toEqual({ requireUser: false, cmd: [] });
    expect(() => parseArgs(['--bogus', 'tf'])).toThrow('unknown flag --bogus');
  });

  t('the real `bun tfenv.ts -- cmd` form runs the command (MIGRATION doc form)', () => {
    const r = Bun.spawnSync(['bun', join(repoRoot, 'scripts/secrets/tfenv.ts'), '--', 'bash', '-c', 'echo ran:$#', 'x', 'a'], {
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, NITRITE_SECRETS_DIR: dir },
    });
    expect(r.stderr.toString()).not.toContain('usage');
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe('ran:1');
  });
});

// scripts/tf (-> scripts/ss -> fy -> aws-env -> tfenv -> scripts/tf -> terraform)
// for all 3 stacks, in a temp COPY of the repo (scripts/tf writes backend files
// into terraform/<stack>), with fake fy / aws / terraform. No cloud, no real key.
describe('stack wrappers and scripts/ss', () => {
  let fake = '';
  let repo = '';
  let minimal = ''; // PATH without fy
  const list = (names: string[]) => JSON.stringify({ secrets: names.map((name) => ({ name })) });
  const PAIR = ['SNATCHERSEAL_AWS_ACCESS_KEY_ID', 'SNATCHERSEAL_AWS_SECRET_ACCESS_KEY'];
  const run = (cmd: string[], o: { fy?: string | null; secretsDir?: string; env?: Record<string, string> } = {}) => {
    rmSync(join(fake, 'fy-list'), { force: true });
    if (o.fy !== undefined && o.fy !== null) writeFileSync(join(fake, 'fy-list'), o.fy);
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: o.fy === null ? `${join(fake, 'nofy')}:${minimal}` : `${join(fake, 'bin')}:${process.env.PATH}`,
      FAKE: fake,
      NITRITE_SECRETS_DIR: o.secretsDir ?? dir,
      ...o.env,
    };
    for (const k of ['SS_INNER', 'TF_INNER', 'SS_AMBIENT', 'SS_EXPECT_ACCOUNT', 'AWS_ACCESS_KEY_ID', 'AWS_PROFILE', 'AWS_SESSION_TOKEN', 'AWS_CONFIG_FILE', 'KUBECONFIG']) if (!(o.env && k in o.env)) delete env[k];
    return Bun.spawnSync(cmd, { cwd: repo, stdout: 'pipe', stderr: 'pipe', env });
  };

  beforeAll(() => {
    if (!haveTools) return;
    fake = mkdtempSync(join(tmpdir(), 'fake-ss-'));
    repo = mkdtempSync(join(tmpdir(), 'fake-repo-'));
    cpSync(join(repoRoot, 'scripts'), join(repo, 'scripts'), { recursive: true });
    for (const s of ['bootstrap', 'cluster', 'platform']) mkdirSync(join(repo, 'terraform', s), { recursive: true });
    for (const d of ['bin', 'nofy', 'min']) mkdirSync(join(fake, d));
    const sh = (p: string, body: string) => writeFileSync(p, `#!/usr/bin/env bash\n${body}`, { mode: 0o755 });
    sh(
      join(fake, 'bin', 'fy'),
      `case "$1 $2" in
  "secret ls") [[ -f "$FAKE/fy-list" ]] || exit 1; cat "$FAKE/fy-list" ;;
  "secret use") shift 2; while [[ "$1" != "--" ]]; do shift; done; shift
    SNATCHERSEAL_AWS_ACCESS_KEY_ID=fake-id SNATCHERSEAL_AWS_SECRET_ACCESS_KEY=fake-secret exec "$@" ;;
  *) exit 64 ;;
esac
`,
    );
    const aws = `case "$1 $2" in
  "sts get-caller-identity") echo 000000000000 ;;
  "s3api head-object"|"s3api head-bucket") echo "An error occurred (404) when calling the operation: Not Found" >&2; exit 254 ;;
  *) exit 64 ;;
esac
`;
    const terraform = `echo "TF stack=$(basename "$PWD") args=$* tfvars=$(env | grep -c '^TF_VAR_') aws=\${AWS_ACCESS_KEY_ID:-none}"\n`;
    for (const d of ['bin', 'nofy']) {
      sh(join(fake, d, 'aws'), aws);
      sh(join(fake, d, 'terraform'), terraform);
    }
    // a PATH with the basics only, so `command -v fy` really fails
    for (const tool of ['bash', 'env', 'jq', 'grep', 'dirname', 'cat', 'bun', 'sops', 'basename', 'rm', 'head', 'tr', 'wc', 'sed']) {
      const p = Bun.which(tool);
      if (p) symlinkSync(p, join(fake, 'min', tool));
    }
    minimal = join(fake, 'min');
  });
  afterAll(() => {
    for (const d of [fake, repo]) if (d) rmSync(d, { recursive: true, force: true });
  });

  for (const stack of ['bootstrap', 'cluster', 'platform']) {
    t(`scripts/tf ${stack} reaches terraform with the fy credentials`, () => {
      const r = run([join(repo, 'scripts/tf'), stack, 'plan', '-input=false'], { fy: list(PAIR) });
      const out = r.stdout.toString();
      expect(r.stderr.toString()).not.toContain('usage');
      expect(r.exitCode).toBe(0);
      expect(out).toContain(`TF stack=${stack} args=plan -input=false`);
      expect(out).toContain('aws=fake-id');
      expect(out).not.toContain('tfvars=0'); // the sealed test secrets arrived as TF_VAR_*
    });
  }

  t('scripts/tf cluster refuses without secrets.sops.yaml; bootstrap/platform do not need it', () => {
    const empty = mkdtempSync(join(root, 'nosecrets-'));
    copyFileSync(files(dir).config, files(empty).config);
    const c = run([join(repo, 'scripts/tf'), 'cluster', 'plan'], { fy: list(PAIR), secretsDir: empty });
    expect(c.exitCode).toBe(1);
    expect(c.stderr.toString()).toContain('secrets.sops.yaml is missing');
    for (const stack of ['bootstrap', 'platform']) {
      const r = run([join(repo, 'scripts/tf'), stack, 'plan'], { fy: list(PAIR), secretsDir: empty });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toContain(`TF stack=${stack} args=plan`);
    }
  });

  const probe = ['bash', '-c', 'echo "aws=${AWS_ACCESS_KEY_ID:-none}"']; // prints which AWS key the command got (fake values only)
  const ss = () => [join(repo, 'scripts/ss'), ...probe];

  t('scripts/ss needs the FULL fy pair', () => {
    const ok = run(ss(), { fy: list(PAIR) });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString().trim()).toBe('aws=fake-id');
    for (const names of [[PAIR[0]!], [PAIR[1]!], [], ['SOMETHING_ELSE']]) {
      const r = run(ss(), { fy: list(names), env: { AWS_ACCESS_KEY_ID: 'ambient-id' } });
      expect(r.exitCode).toBe(1);
      expect(r.stdout.toString()).toBe(''); // the command never ran
      expect(r.stderr.toString()).toContain('Refusing to run with ambient AWS credentials');
    }
    expect(run(ss(), { fy: list([PAIR[0]!]) }).stderr.toString()).toContain('only ONE');
  });

  t('scripts/ss fails closed on a broken fy, and without fy unless opted in', () => {
    const env = { AWS_ACCESS_KEY_ID: 'ambient-id' };
    expect(run(ss(), { env }).exitCode).toBe(1); // `fy secret ls` fails (no fy-list)
    expect(run(ss(), { fy: 'not json', env }).exitCode).toBe(1);
    const nofy = run(ss(), { fy: null, env });
    expect(nofy.exitCode).toBe(1);
    expect(nofy.stderr.toString()).toContain('no fy on this machine');
    expect(nofy.stdout.toString()).toBe('');
  });

  t('ambient credentials only with --ambient or SS_AMBIENT=1', () => {
    const env = { AWS_ACCESS_KEY_ID: 'ambient-id', SS_EXPECT_ACCOUNT: '222222222222' };
    for (const [cmd, o] of [
      [[join(repo, 'scripts/ss'), '--ambient', ...probe], { fy: list([]), env }],
      [[join(repo, 'scripts/ss'), '--ambient', ...probe], { fy: null, env }],
      [ss(), { fy: null, env: { ...env, SS_AMBIENT: '1' } }],
    ] as const) {
      const r = run([...cmd], o as Parameters<typeof run>[1]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString().trim()).toBe('aws=ambient-id');
      expect(r.stderr.toString()).toContain('opted in');
    }
    // and through the stack wrapper
    const tf = run([join(repo, 'scripts/tf'), 'platform', 'plan'], { fy: null, env: { ...env, SS_AMBIENT: '1' } });
    expect(tf.exitCode).toBe(0);
    expect(tf.stdout.toString()).toContain('aws=ambient-id');
  }, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

  // Ambient mode (scripts/secrets/ambient.ts). The fake aws answers sts with a
  // different account per credential: fy key 000.., SOPS key 111.., shell key
  // 222.., NO key = the instance role 333.. (the devbox's OTHER account).
  let awsDir = ''; // secrets dir whose secrets.sops.yaml HAS aws.*
  const amb = (env: Record<string, string>, o: { fy?: string | null; secretsDir?: string; cmd?: string[] } = {}) =>
    run(o.cmd ?? [join(repo, 'scripts/ss'), '--ambient', ...probe2], { fy: o.fy === undefined ? null : o.fy, secretsDir: o.secretsDir ?? awsDir, env });
  const probe2 = ['bash', '-c', 'echo "aws=${AWS_ACCESS_KEY_ID:-none} cfg=${AWS_CONFIG_FILE:-unset} kube=${KUBECONFIG##*/} inner=${SS_INNER:-}"'];
  const clearState = () => {
    for (const s of ['bootstrap', 'cluster', 'platform'])
      for (const f of ['backend.hcl', 'terraform.tfstate', 'backend_override.tf']) rmSync(join(repo, 'terraform', s, f), { force: true });
  };
  const backend = (stack: string, acct: string) =>
    writeFileSync(join(repo, 'terraform', stack, 'backend.hcl'), `bucket = "nitrite-raichu-tfstate-${acct}"\n`);

  beforeAll(() => {
    if (!haveTools) return;
    awsDir = mkdtempSync(join(root, 'aws-secrets-'));
    copyFileSync(files(dir).config, files(awsDir).config);
    encrypt({ aws: { access_key_id: 'sops-key-id', secret_access_key: 'sops-secret' }, cloudflare: { dns_token: 'cf' } }, files(awsDir).user, awsDir);
    const aws = `case "$1 $2" in
  "sts get-caller-identity")
    case "\${AWS_ACCESS_KEY_ID:-}" in
      fake-id) echo 000000000000 ;;
      sops-key-id) echo 111111111111 ;;
      ambient-id) echo 222222222222 ;;
      broken-id) echo "An error occurred (InvalidClientTokenId)" >&2; exit 254 ;;
      "") echo 333333333333 ;;
      *) exit 99 ;;
    esac ;;
  "s3api head-object"|"s3api head-bucket") echo "An error occurred (404) when calling the operation: Not Found" >&2; exit 254 ;;
  *) exit 64 ;;
esac
`;
    for (const d of ['bin', 'nofy']) writeFileSync(join(fake, d, 'aws'), `#!/usr/bin/env bash\n${aws}`, { mode: 0o755 });
  });

  t('ambient with NO AWS env uses the SOPS aws.* key, never the instance role', () => {
    clearState();
    const r = amb({ SS_AMBIENT: '1' }, { cmd: [join(repo, 'scripts/ss'), ...probe2] });
    expect(r.stderr.toString()).toContain('SOPS aws.* deploy key, account …1111');
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toBe('aws=sops-key-id cfg=/dev/null kube=config inner=1');
    expect(r.stderr.toString()).not.toContain('sops-secret');
    // a stale session token / profile from the shell never rides along
    const s = amb({ AWS_SESSION_TOKEN: 'stale' }, { cmd: [join(repo, 'scripts/ss'), '--ambient', 'bash', '-c', 'echo "tok=${AWS_SESSION_TOKEN:-none}"'] });
    expect(s.stdout.toString().trim()).toBe('tok=none');
  });

  t('ambient refuses when neither the shell nor SOPS has a key (instance role = other account)', () => {
    clearState();
    const r = amb({}, { secretsDir: dir }); // dir: sealed secrets WITHOUT aws.*
    expect(r.exitCode).toBe(1);
    expect(r.stdout.toString()).toBe('');
    expect(r.stderr.toString()).toContain('instance role is never used blindly');
  });

  t('ambient guard: the account must equal the state bucket account', () => {
    clearState();
    backend('bootstrap', '111111111111');
    expect(amb({}).exitCode).toBe(0); // SOPS key, account 111 = bootstrap bucket
    const wrong = amb({ AWS_ACCESS_KEY_ID: 'ambient-id' }); // shell key, account 222
    expect(wrong.exitCode).toBe(1);
    expect(wrong.stdout.toString()).toBe('');
    expect(wrong.stderr.toString()).toContain('account …2222, but the bootstrap state bucket says …1111');
    expect(wrong.stderr.toString()).not.toContain('111111111111'); // only the last 4 digits
    // bootstrap state (before `migrate`) is a source too
    clearState();
    writeFileSync(join(repo, 'terraform/bootstrap/terraform.tfstate'), '{"resources":[{"instances":[{"attributes":{"bucket":"nitrite-raichu-tfstate-222222222222"}}]}]}');
    expect(amb({}).stderr.toString()).toContain('account …1111, but the bootstrap state bucket says …2222');
    expect(amb({ AWS_ACCESS_KEY_ID: 'ambient-id' }).exitCode).toBe(0);
    // cluster/platform backend.hcl when bootstrap has nothing local
    clearState();
    backend('cluster', '222222222222');
    expect(amb({}).exitCode).toBe(1);
    expect(amb({ AWS_ACCESS_KEY_ID: 'ambient-id' }).stdout.toString()).toContain('aws=ambient-id');
  }, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

  t('ambient guard without local state: the SOPS key account, or SS_EXPECT_ACCOUNT', () => {
    clearState();
    // shell key for another account than the SOPS key: refused
    const r = amb({ AWS_ACCESS_KEY_ID: 'ambient-id' });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('but the SOPS aws.* key says …1111');
    // no SOPS key and no state: needs SS_EXPECT_ACCOUNT
    expect(amb({ AWS_ACCESS_KEY_ID: 'ambient-id' }, { secretsDir: dir }).stderr.toString()).toContain('Set SS_EXPECT_ACCOUNT');
    const ok = amb({ AWS_ACCESS_KEY_ID: 'ambient-id', SS_EXPECT_ACCOUNT: '222222222222' }, { secretsDir: dir });
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain('aws=ambient-id cfg=unset'); // shell creds are left as they are
    expect(amb({ AWS_ACCESS_KEY_ID: 'ambient-id', SS_EXPECT_ACCOUNT: 'nope' }, { secretsDir: dir }).stderr.toString()).toContain('not a 12-digit');
    // SS_EXPECT_ACCOUNT beats the state files
    backend('bootstrap', '111111111111');
    expect(amb({ SS_EXPECT_ACCOUNT: '222222222222' }).exitCode).toBe(1);
    // a key that does not work is refused, not retried with something else
    clearState();
    const broken = amb({ AWS_ACCESS_KEY_ID: 'broken-id', SS_EXPECT_ACCOUNT: '222222222222' });
    expect(broken.exitCode).toBe(1);
    expect(broken.stderr.toString()).toContain('InvalidClientTokenId');
  }, 60_000); // starts git, sops or copies the repo: 2 to 11 s on a busy computer

  t('ambient through the wrappers: scripts/tf and scripts/kubeconfig-style nesting', () => {
    clearState();
    const tf = run([join(repo, 'scripts/tf'), 'platform', 'plan'], { fy: null, secretsDir: awsDir, env: { SS_AMBIENT: '1' } });
    expect(tf.stderr.toString()).toContain('account …1111');
    expect(tf.exitCode).toBe(0);
    expect(tf.stdout.toString()).toContain('TF stack=platform args=plan');
    expect(tf.stdout.toString()).toContain('aws=sops-key-id');
    // the wrong account never reaches terraform
    clearState();
    backend('bootstrap', '222222222222');
    const bad = run([join(repo, 'scripts/tf'), 'platform', 'plan'], { fy: null, secretsDir: awsDir, env: { SS_AMBIENT: '1' } });
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString()).not.toContain('TF stack');
    clearState();
  });
});

// .githooks/pre-push must judge "already on the destination" by what the
// destination REALLY has (ls-remote), not by a stale remote-tracking ref.
describe('pre-push hook', () => {
  t('a stale origin/* ref does not hide an unpublished leaking commit', () => {
    const base = mkdtempSync(join(tmpdir(), 'nitrite-prepush-'));
    try {
      const work = join(base, 'work');
      const dest = join(base, 'dest.git');
      mkdirSync(work);
      const sh = (cmd: string, cwd = work) => Bun.spawnSync(['bash', '-c', cmd], { cwd, stdout: 'pipe', stderr: 'pipe' });
      expect(sh(`git -C "${repoRoot}" archive HEAD | tar -x -C "${work}"`).exitCode).toBe(0);
      copyFileSync(join(repoRoot, '.githooks/pre-push'), join(work, '.githooks/pre-push')); // the hook under test
      const git = 'git -c user.email=t@example.test -c user.name=t -c commit.gpgsign=false';
      expect(sh(`git init -q -b main && ${git} add -A && ${git} commit -qm A && git init -q --bare "${dest}" && git remote add origin "${dest}" && git -c core.hooksPath=/dev/null push -q origin main`).exitCode).toBe(0);
      // the leak: a terraform state (fake), committed, then a STALE origin/main pointing at it
      writeFileSync(join(work, 'terraform.tfstate'), '{"version":4,"terraform_version":"1.9.0","serial":1,"lineage":"x"}\n');
      expect(sh(`${git} add -f terraform.tfstate && ${git} commit -qm leak && git update-ref refs/remotes/origin/main HEAD`).exitCode).toBe(0);
      for (const target of ['main', 'refs/heads/new-branch']) {
        const r = sh(`git -c core.hooksPath=.githooks push --dry-run origin HEAD:${target}`);
        expect(r.exitCode).not.toBe(0);
        expect(r.stderr.toString()).toContain('looks like a terraform state');
      }
      // without the leak the same push passes
      expect(sh('git reset -q --hard HEAD~1 && git -c core.hooksPath=.githooks push --dry-run origin HEAD:refs/heads/clean').exitCode).toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60_000); // copies the whole repo: 2 to 6 s on a GitHub machine since the charts are in git
});

describe('namespaces with an underscore (ktmb_prod, owner !A98)', () => {
  test('a terraform variable maps back to its schema key by the LONGEST namespace', () => {
    expect(keyOfTfVar('ktmb_prod_email')).toBe('ktmb_prod.email');
    expect(keyOfTfVar('ktmb_email')).toBe('ktmb.email');
    expect(keyOfTfVar('airwallex_demo_api_key')).toBe('airwallex.demo_api_key');
    expect(keyOfTfVar('region')).toBeUndefined();
  });
  test('fy names follow the convention', () => {
    expect(fyName('ktmb_prod.email')).toBe('SNATCHERSEAL_KTMB_PROD_EMAIL');
    expect(fyName('ktmb_prod.password')).toBe('SNATCHERSEAL_KTMB_PROD_PASSWORD');
  });
});
