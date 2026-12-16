// Write the sensitive terraform output `derived_secrets` of terraform/cluster
// into secrets/derived.sops.yaml (the primordial writeback). Run after every
// cluster apply; commit the result. Values stay in memory, then sops stdin.
//
//   bun scripts/secrets/writeback.ts
// It reads the output through scripts/tf, so it gets the same AWS creds
// (fy, ambient, or SOPS aws.*) and backend as the apply did.
//   (scripts/up runs it for you.)
import { join } from 'node:path';
import { decrypt, defaultSecretsDir, encrypt, files, repoRoot, sameTree, schemaKeys, type Tree } from './lib';

export function writeback(output: Tree, dir: string = defaultSecretsDir): boolean {
  const f = files(dir);
  const want = new Set(schemaKeys(f.derivedSchema));
  const got = new Set(Object.entries(output).flatMap(([ns, b]) => Object.keys(b ?? {}).map((k) => `${ns}.${k}`)));
  const missing = [...want].filter((k) => !got.has(k));
  const extra = [...got].filter((k) => !want.has(k));
  if (missing.length || extra.length) {
    throw new Error(`derived_secrets does not match derived.dec.yaml.example (missing: ${missing.join(', ') || '-'}; extra: ${extra.join(', ') || '-'})`);
  }
  if (sameTree(decrypt(f.derived, dir), output)) return false;
  encrypt(output, f.derived, dir);
  return true;
}

if (import.meta.main) {
  const p = Bun.spawnSync([join(repoRoot, 'scripts/tf'), 'cluster', 'output', '-json', 'derived_secrets'], {
    stdout: 'pipe',
    stderr: 'inherit',
  });
  if (p.exitCode !== 0) throw new Error('terraform output derived_secrets failed (has terraform/cluster been applied?)');
  const changed = writeback(JSON.parse(p.stdout.toString()) as Tree);
  console.log(changed ? 'secrets/derived.sops.yaml updated: commit it' : 'secrets/derived.sops.yaml already up to date');
}
