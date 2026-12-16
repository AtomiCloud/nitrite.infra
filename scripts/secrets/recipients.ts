// Rewrite secrets/.sops.yaml from the recipient list, then re-key every
// encrypted file to it (sops updatekeys). Needs a key that can decrypt today.
//
//   bun scripts/secrets/recipients.ts        # age keys from secrets/age.pub
//
// AGE ONLY (D-SOPS-KMS, decided by the owner): no KMS recipient, so the AWS
// account id never lands in this public repo. Re-running this also drops any
// KMS recipient a config might still carry. scripts/secrets/check.ts rejects
// one in git. The age key (and its two offline backups) is the only way in.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSecretsDir, files, updateKeys } from './lib';

export function renderConfig(ages: string[]): string {
  const head = readFileSync(join(import.meta.dir, 'sops-header.txt'), 'utf8');
  const lines = [head.trimEnd(), 'creation_rules:', '  - path_regex: (secrets|derived)\\.sops\\.ya?ml$'];
  lines.push(`    age: >-\n      ${ages.join(',\n      ')}`);
  return `${lines.join('\n')}\n`;
}

export function agePubs(dir: string = defaultSecretsDir): string[] {
  return readFileSync(files(dir).agePub, 'utf8')
    .split('\n')
    .map((l) => l.replace(/#.*/, '').trim())
    .filter((l) => l.length > 0);
}

if (import.meta.main) {
  const dir = defaultSecretsDir;
  const argv = process.argv.slice(2);
  if (argv.some((a) => a.startsWith('--kms') || a === '--no-kms')) {
    throw new Error('KMS recipients are off: D-SOPS-KMS decided AGE KEY ONLY (docs/DECISIONS.md). Plain `bun scripts/secrets/recipients.ts` is age-only.');
  }
  const ages = agePubs(dir);
  for (const a of ages) if (!/^age1[0-9a-z]{58}$/.test(a)) throw new Error(`not an age public key in age.pub: ${a.slice(0, 12)}…`);
  if (ages.length === 0) throw new Error('secrets/age.pub has no recipients (run keygen.ts first)');

  writeFileSync(files(dir).config, renderConfig(ages));
  for (const f of [files(dir).user, files(dir).derived]) updateKeys(f, dir);
  console.log(`recipients: ${ages.length} age key(s), no KMS; encrypted files re-keyed`);
}
