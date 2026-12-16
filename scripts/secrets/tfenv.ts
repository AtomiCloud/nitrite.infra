// Run a command with the SOPS secrets as terraform variables (the primordial
// `sopsEnv` generator). Values go into the child's environment only.
//
//   bun scripts/secrets/tfenv.ts [--require-user] [--] terraform -chdir=terraform/cluster plan
//   --require-user: refuse to run when secrets.sops.yaml is missing (cluster stack).
//   (scripts/tf wraps this.)
//
//   secrets.sops.yaml  <ns>.<key>  -> TF_VAR_<ns>_<key>   for ns in TF_NAMESPACES
//                      aws.*       -> AWS_*  only if no AWS credentials are set already
//   derived.sops.yaml  whole tree  -> TF_VAR_derived_secrets (JSON)
//
// Terraform ignores TF_VAR_s a stack does not declare, so every stack can use it.
import { existsSync } from 'node:fs';
import { AWS_ENV, TF_NAMESPACES, decrypt, defaultSecretsDir, files, usable } from './lib';

export function tfEnv(dir: string = defaultSecretsDir, base: Record<string, string | undefined> = process.env): Record<string, string> {
  const f = files(dir);
  const user = decrypt(f.user, dir);
  const env: Record<string, string> = {};
  for (const ns of TF_NAMESPACES) {
    for (const [k, v] of Object.entries(user[ns] ?? {})) if (usable(v)) env[`TF_VAR_${ns}_${k}`] = v;
  }
  if (!base.AWS_ACCESS_KEY_ID && !base.AWS_PROFILE) {
    for (const [k, name] of Object.entries(AWS_ENV)) {
      const [ns, key] = k.split('.') as [string, string];
      const v = user[ns]?.[key];
      if (usable(v)) env[name] = v;
    }
  }
  const derived = decrypt(f.derived, dir);
  if (Object.keys(derived).length > 0) env.TF_VAR_derived_secrets = JSON.stringify(derived);
  return env;
}

/**
 * Split our argv into flags and the command. Never relies on `--`: Bun 1.3
 * swallows a `--` that comes right after the script path
 * (`bun tfenv.ts -- terraform plan` gives argv `terraform plan`), but keeps it
 * after a flag. So: leading known flags, then an optional `--`, then the command.
 */
export function parseArgs(argv: string[]): { requireUser: boolean; cmd: string[] } {
  let i = 0;
  let requireUser = false;
  for (; i < argv.length; i++) {
    if (argv[i] === '--require-user') requireUser = true;
    else break;
  }
  if (argv[i] === '--') i++;
  const cmd = argv.slice(i);
  if (cmd[0]?.startsWith('--')) throw new Error(`unknown flag ${cmd[0]}`);
  return { requireUser, cmd };
}

if (import.meta.main) {
  let args: { requireUser: boolean; cmd: string[] };
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`tfenv: ${(e as Error).message}`);
    args = { requireUser: false, cmd: [] };
  }
  const { requireUser, cmd } = args;
  if (cmd.length === 0) {
    console.error('usage: bun scripts/secrets/tfenv.ts [--require-user] [--] <command...>');
    process.exit(2);
  }
  if (requireUser && !existsSync(files().user)) {
    // Without it every user SSM parameter would be planned as absent / placeholder.
    console.error('tfenv: secrets/secrets.sops.yaml is missing; refusing (RUNBOOK step 1)');
    process.exit(1);
  }
  const env = tfEnv();
  console.error(`tfenv: ${Object.keys(env).filter((k) => k.startsWith('TF_VAR_')).length} TF_VAR(s) from sops`);
  const p = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdio: ['inherit', 'inherit', 'inherit'] });
  process.exit(p.exitCode ?? 1);
}
