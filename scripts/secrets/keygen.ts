// Create an age key for nitrite.infra and print ONLY its public recipient.
//
// The private key is APPENDED to ~/.config/sops/age/keys.txt (or
// $SOPS_AGE_KEY_FILE), mode 0600; a key file may hold several keys and sops
// tries each. Existing keys are never touched. The private key is never
// printed. Then: add the printed recipient to secrets/age.pub and run
// `bun scripts/secrets/recipients.ts`. Back the key file up (owner).
import { appendFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { ageKeyFile } from './lib';

const path = ageKeyFile();
mkdirSync(dirname(path), { recursive: true, mode: 0o700 });

const gen = Bun.spawnSync(['age-keygen'], { stdout: 'pipe', stderr: 'pipe' });
if (gen.exitCode !== 0) throw new Error('age-keygen failed (is age installed?)');
const out = gen.stdout.toString();
const pub = out.match(/public key: (age1[0-9a-z]+)/)?.[1];
if (!pub || !out.includes('AGE-SECRET-KEY-')) throw new Error('unexpected age-keygen output');

const header = `# nitrite.infra (SnatcherSeal) sops key, added ${new Date().toISOString()}\n`;
appendFileSync(path, (existsSync(path) ? '\n' : '') + header + out, { mode: 0o600 });
chmodSync(path, 0o600);

console.log(`private key appended to ${path} (0600, not shown)`);
console.log(`public recipient: ${pub}`);
console.log('next: add it to secrets/age.pub, then run: bun scripts/secrets/recipients.ts');
console.log(`IMPORTANT: this age key is the ONLY way into secrets/*.sops.yaml (no KMS, D-SOPS-KMS).`);
console.log(`  Make TWO offline copies of ${path} in two places, then test each:`);
console.log('  scripts/secrets/prove-decrypt <copy>   (RUNBOOK step 3)');
