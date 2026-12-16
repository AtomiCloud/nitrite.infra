// Rewrite secrets/.sops.yaml from the recipient list, then re-key every
// encrypted file to it (sops updatekeys). Needs a key that can decrypt today.
//
//   bun scripts/secrets/recipients.ts                 # age keys from secrets/age.pub, keep current KMS key
//   bun scripts/secrets/recipients.ts --kms <arn>     # also encrypt to this KMS key
//   bun scripts/secrets/recipients.ts --kms-from-bootstrap
//                                                     # KMS key = terraform/bootstrap output sops_kms_key_arn
//   bun scripts/secrets/recipients.ts --no-kms        # drop the KMS recipient
//
// NOTE: a KMS ARN holds the AWS account id, and SOPS also records it in each
// encrypted file's metadata. See docs/SECRETS.md "KMS recipient".
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSecretsDir, files, readYaml, repoRoot, updateKeys } from './lib';

export function renderConfig(ages: string[], kms: string | undefined): string {
  const head = readFileSync(join(import.meta.dir, 'sops-header.txt'), 'utf8');
  const lines = [head.trimEnd(), 'creation_rules:', '  - path_regex: (secrets|derived)\\.sops\\.ya?ml$'];
  lines.push(`    age: >-\n      ${ages.join(',\n      ')}`);
  if (kms) lines.push(`    kms: ${kms}`);
  return `${lines.join('\n')}\n`;
}

export function agePubs(dir: string = defaultSecretsDir): string[] {
  return readFileSync(files(dir).agePub, 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter((l) => l.length > 0);
}

function currentKms(dir: string): string | undefined {
  const rules = (readYaml(files(dir).config).creation_rules ?? []) as { kms?: string }[];
  return rules[0]?.kms;
}

if (import.meta.main) {
  const dir = defaultSecretsDir;
  const argv = process.argv.slice(2);
  const ages = agePubs(dir);
  for (const a of ages) if (!/^age1[0-9a-z]{58}$/.test(a)) throw new Error(`not an age public key in age.pub: ${a.slice(0, 12)}…`);
  if (ages.length === 0) throw new Error('secrets/age.pub has no recipients (run keygen.ts first)');

  let kms = currentKms(dir);
  if (argv.includes('--no-kms')) kms = undefined;
  const i = argv.indexOf('--kms');
  if (i >= 0) {
    const arn = argv[i + 1];
    if (!arn || arn.startsWith('--')) throw new Error('--kms needs an ARN (use --no-kms to remove the KMS recipient)');
    kms = arn;
  }
  if (argv.includes('--kms-from-bootstrap')) {
    const p = Bun.spawnSync([join(repoRoot, 'scripts/tf'), 'bootstrap', 'output', '-raw', 'sops_kms_key_arn'], {
      stdout: 'pipe',
      stderr: 'inherit',
    });
    if (p.exitCode !== 0) throw new Error('could not read sops_kms_key_arn from terraform/bootstrap');
    kms = p.stdout.toString().trim();
  }
  if (kms && !/^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:(key|alias)\/.+$/.test(kms)) throw new Error('--kms is not a KMS key/alias ARN');

  writeFileSync(files(dir).config, renderConfig(ages, kms));
  for (const f of [files(dir).user, files(dir).derived]) updateKeys(f, dir);
  console.log(`recipients: ${ages.length} age key(s)${kms ? ' + 1 KMS key' : ''}; encrypted files re-keyed`);
}
