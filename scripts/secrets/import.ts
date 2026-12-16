// Import every SnatcherSeal fy secret that the schema knows into
// secrets/secrets.sops.yaml, by NAME. Values flow fy -> env -> seal.ts -> sops
// stdin; they are never printed or put on a command line.
//
//   bun scripts/secrets/import.ts            # all schema keys that exist in fy
//   bun scripts/secrets/import.ts ktmb airwallex # only these namespaces
//
// Missing fy secrets are listed (names only) and skipped.
import { join } from 'node:path';
import { defaultSecretsDir, files, fyName, repoRoot, schemaKeys } from './lib';

const only = process.argv.slice(2);
const keys = schemaKeys(files(defaultSecretsDir).userSchema).filter(
  (k) => only.length === 0 || only.includes(k.split('.')[0]!),
);

const ls = Bun.spawnSync(['fy', 'secret', 'ls', '--json'], { stdout: 'pipe', stderr: 'inherit' });
if (ls.exitCode !== 0) throw new Error('fy secret ls failed');
const have = new Set<string>(
  ((JSON.parse(ls.stdout.toString()) as { secrets?: { name: string }[] }).secrets ?? []).map((s) => s.name),
);

const present = keys.filter((k) => have.has(fyName(k)));
const missing = keys.filter((k) => !have.has(fyName(k)));
if (missing.length) {
  console.error(`not in fy yet (skipped): ${missing.map(fyName).join(', ')}`);
}
if (present.length === 0) {
  console.error('no fy secrets to import');
  process.exit(1);
}

const args = present.flatMap((k) => ['-w', fyName(k)]);
const p = Bun.spawnSync(['fy', 'secret', 'use', ...args, '--', 'bun', join(repoRoot, 'scripts/secrets/seal.ts')], {
  stdio: ['inherit', 'inherit', 'inherit'],
  cwd: repoRoot,
});
process.exit(p.exitCode ?? 1);
