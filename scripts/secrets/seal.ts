// Seal user secrets into secrets/secrets.sops.yaml. Values never touch argv,
// stdout or disk in plaintext.
//
//   env mode (default): every schema key <ns>.<key> whose fy name
//   SNATCHERSEAL_<NS>_<KEY> (primordial_obs: PRIMORDIAL_OBS_<KEY>) is set in the environment is merged in:
//     fy secret use -w SNATCHERSEAL_KTMB_EMAIL ... -- bun scripts/secrets/seal.ts
//   (scripts/secrets/import does this for every fy secret that exists.)
//
//   --dec: merge the gitignored working copy secrets/secrets.dec.yaml in
//   (the primordial `pls secrets:encrypt` flow, for hand edits). It only ADDS or
//   CHANGES keys; a key missing from the working copy is kept. Remove a key on
//   purpose with: sops --config secrets/.sops.yaml unset secrets/secrets.sops.yaml '["ns"]["key"]'
//
// Keys already in the file and not in the input are kept. No-op seals do not
// rewrite the file (no ciphertext churn).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, defaultSecretsDir, encrypt, files, fyName, readYaml, sameTree, schemaKeys, usable, type Tree } from './lib';

export function seal(env: Record<string, string | undefined>, dir: string = defaultSecretsDir): string[] {
  const f = files(dir);
  const current = decrypt(f.user, dir);
  const next: Tree = JSON.parse(JSON.stringify(current));
  const set: string[] = [];
  for (const key of schemaKeys(f.userSchema)) {
    const value = env[fyName(key)];
    if (!usable(value)) continue;
    const [ns, k] = key.split('.') as [string, string];
    next[ns] ??= {};
    next[ns]![k] = value;
    set.push(key);
  }
  if (!sameTree(current, next)) encrypt(next, f.user, dir);
  return set;
}

export function sealDec(dir: string = defaultSecretsDir): string[] {
  const f = files(dir);
  const decPath = join(dir, 'secrets.dec.yaml');
  if (!existsSync(decPath)) throw new Error(`${decPath} not found`);
  const doc = readYaml(decPath) as Tree;
  const current = decrypt(f.user, dir);
  const next: Tree = JSON.parse(JSON.stringify(current));
  const set: string[] = [];
  for (const [ns, block] of Object.entries(doc)) {
    for (const [k, v] of Object.entries(block ?? {})) {
      if (!usable(v)) continue;
      next[ns] ??= {};
      next[ns]![k] = String(v);
      set.push(`${ns}.${k}`);
    }
  }
  if (!sameTree(current, next)) encrypt(next, f.user, dir);
  return set;
}

if (import.meta.main) {
  const set = process.argv.includes('--dec') ? sealDec() : seal(process.env);
  if (set.length === 0) {
    console.error('nothing to seal: no SNATCHERSEAL_* / PRIMORDIAL_OBS_* secret from the schema is in the environment');
    process.exit(1);
  }
  // Key NAMES only.
  console.log(`sealed into secrets/secrets.sops.yaml: ${set.join(', ')}`);
}
