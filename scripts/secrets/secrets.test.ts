// Round-trip test with a THROWAWAY age key in a temp dir (never the real key,
// never committed). Needs sops + age-keygen on PATH; skipped otherwise.
//
//   bun test scripts/secrets
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, checkSopsFile } from './check';
import { decrypt, files, repoRoot } from './lib';
import { renderConfig } from './recipients';
import { seal } from './seal';
import { tfEnv } from './tfenv';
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
  writeFileSync(files(dir).config, renderConfig([pub], undefined));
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
        SNATCHERSEAL_LOGTO_SITE_APP_ID: 'REPLACE_ME', // placeholder: skipped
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
    seal({ SNATCHERSEAL_LOGTO_TIN_CLIENT_ID: 'tin-id' }, dir);
    expect(decrypt(files(dir).user, dir).ktmb?.email).toBe('robot@example.test');
    const before = readFileSync(files(dir).user, 'utf8');
    seal({ SNATCHERSEAL_LOGTO_TIN_CLIENT_ID: 'tin-id' }, dir);
    expect(readFileSync(files(dir).user, 'utf8')).toBe(before);
  });

  t('tfenv flattens to TF_VAR_<ns>_<key> and feeds derived back', () => {
    writeback(
      { zinc: { encryption_secret: 'a'.repeat(32), email_token_key: 'b'.repeat(32) }, tin: { encryptor_key: 'c'.repeat(32) }, argon: { logto_cookie_secret: 'd'.repeat(48) } },
      dir,
    );
    expect(checkSopsFile(files(dir).derived, 'derived.sops.yaml')).toEqual([]);
    const env = tfEnv(dir, { AWS_ACCESS_KEY_ID: 'set' });
    expect(env.TF_VAR_ktmb_email).toBe('robot@example.test');
    expect(env.TF_VAR_cloudflare_dns_token).toBe('cf-test-token');
    expect(env.TF_VAR_logto_tin_client_id).toBe('tin-id');
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(JSON.parse(env.TF_VAR_derived_secrets!).zinc.encryption_secret).toBe('a'.repeat(32));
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

test('the real repo passes the check', () => {
  expect(check()).toEqual([]);
});
