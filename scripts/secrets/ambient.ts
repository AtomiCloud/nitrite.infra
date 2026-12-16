// scripts/ss ambient mode (--ambient / SS_AMBIENT=1): run a command with AWS
// credentials that are PROVEN to be for the nitrite account.
//
//   bun scripts/secrets/ambient.ts [--] <command...>     (scripts/ss calls this)
//
// 1. Credentials. The shell's own AWS_ACCESS_KEY_ID / AWS_PROFILE win. Without
//    them, the SOPS aws.* deploy key is exported (as tfenv does for terraform).
//    Never silently the machine's instance role: on the devbox that role is a
//    DIFFERENT AWS account (kubeconfig hit AccessDenied there).
// 2. Guard. `aws sts get-caller-identity` must return the EXPECTED account,
//    taken from (first hit wins):
//      SS_EXPECT_ACCOUNT                      explicit, never committed
//      terraform/bootstrap/backend.hcl        gitignored, bucket nitrite-raichu-tfstate-<acct>
//      terraform/bootstrap/terraform.tfstate  gitignored, the state bucket before `migrate`
//      terraform/{cluster,platform}/backend.hcl
//      the SOPS aws.* key's own account       (an sts call with that key)
//    No source, or a mismatch: refuse. The account id is never written to git
//    (public repo) and only its last 4 digits are printed.
// Values go into the child's environment only; nothing secret is printed.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decrypt, defaultSecretsDir, files, repoRoot, sopsAwsEnv } from './lib';
import { parseArgs } from './tfenv';

type Env = Record<string, string | undefined>;
const ACCOUNT = /^\d{12}$/;
const BUCKET = /nitrite-raichu-tfstate-(\d{12})\b/;
export const mask = (acct: string): string => `…${acct.slice(-4)}`;

/** Account from a gitignored backend.hcl or local bootstrap state, if present. */
export function localStateAccount(root: string, stacks: string[]): string | undefined {
  for (const s of stacks) {
    for (const f of ['backend.hcl', ...(s === 'bootstrap' ? ['terraform.tfstate'] : [])]) {
      const p = join(root, 'terraform', s, f);
      if (!existsSync(p)) continue;
      const m = readFileSync(p, 'utf8').match(BUCKET);
      if (m) return m[1];
    }
  }
  return undefined;
}

/** `aws sts get-caller-identity` account for this env, or an error message. */
export function callerAccount(env: Env): { account?: string; error?: string } {
  const p = Bun.spawnSync(['aws', 'sts', 'get-caller-identity', '--query', 'Account', '--output', 'text'], {
    env: env as Record<string, string>,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = p.stdout.toString().trim();
  if (p.exitCode === 0 && ACCOUNT.test(out)) return { account: out };
  return { error: (p.stderr.toString().trim() || out || `exit ${p.exitCode}`).slice(0, 300) };
}

const awsKeyEnv = (base: Env, keys: Record<string, string>): Env => {
  const env: Env = { ...base, ...keys };
  // only this key: no session token from elsewhere, no profile/config files
  for (const k of ['AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE']) delete env[k];
  env.AWS_CONFIG_FILE = '/dev/null';
  env.AWS_SHARED_CREDENTIALS_FILE = '/dev/null';
  return env;
};

export type Plan = { env: Env; source: string } | { refuse: string };

/** Pick the credentials and check the account. Pure apart from the sts calls. */
export function plan(base: Env, root: string = repoRoot, secretsDir: string = defaultSecretsDir): Plan {
  const region = base.AWS_REGION || 'ap-southeast-1';
  base = { ...base, AWS_REGION: region, AWS_DEFAULT_REGION: region };
  const shell = Boolean(base.AWS_ACCESS_KEY_ID || base.AWS_PROFILE);
  const sops = sopsAwsEnv(decrypt(files(secretsDir).user, secretsDir));
  const haveSops = Object.keys(sops).length > 0;
  if (!shell && !haveSops) {
    return { refuse: 'no AWS_ACCESS_KEY_ID / AWS_PROFILE in the shell and no aws.* in secrets.sops.yaml (the instance role is never used blindly)' };
  }
  const env = shell ? base : awsKeyEnv(base, sops);
  const source = shell ? 'the shell AWS credentials' : 'the SOPS aws.* deploy key';

  let expected: string | undefined;
  let from = '';
  if (base.SS_EXPECT_ACCOUNT) {
    if (!ACCOUNT.test(base.SS_EXPECT_ACCOUNT)) return { refuse: 'SS_EXPECT_ACCOUNT is not a 12-digit account id' };
    [expected, from] = [base.SS_EXPECT_ACCOUNT, 'SS_EXPECT_ACCOUNT'];
  }
  if (!expected) {
    expected = localStateAccount(root, ['bootstrap']);
    from = 'the bootstrap state bucket';
  }
  if (!expected) {
    expected = localStateAccount(root, ['cluster', 'platform']);
    from = 'the state bucket in terraform/*/backend.hcl';
  }
  if (!expected && haveSops) {
    const r = callerAccount(awsKeyEnv(base, sops));
    if (!r.account) return { refuse: `cannot identify the SOPS aws.* key: ${r.error}` };
    [expected, from] = [r.account, 'the SOPS aws.* key'];
  }
  if (!expected) {
    return { refuse: 'no expected account: no state bucket here yet and no aws.* in SOPS. Set SS_EXPECT_ACCOUNT=<12 digits> (never commit it)' };
  }

  const actual = callerAccount(env);
  if (!actual.account) return { refuse: `${source} do not work: ${actual.error}` };
  if (actual.account !== expected) {
    return { refuse: `${source} are for AWS account ${mask(actual.account)}, but ${from} says ${mask(expected)}. Wrong account` };
  }
  return { env, source: `${source}, account ${mask(actual.account)} (= ${from})` };
}

if (import.meta.main) {
  let cmd: string[] = [];
  try {
    cmd = parseArgs(process.argv.slice(2)).cmd;
  } catch (e) {
    console.error(`scripts/ss: ${(e as Error).message}`);
  }
  if (cmd.length === 0) {
    console.error('usage: bun scripts/secrets/ambient.ts [--] <command...>');
    process.exit(2);
  }
  const p = plan(process.env);
  if ('refuse' in p) {
    console.error(`scripts/ss (ambient): ${p.refuse}. Refusing to run.`);
    process.exit(1);
  }
  console.error(`scripts/ss: ambient mode (opted in), ${p.source}`);
  const env = { ...p.env, KUBECONFIG: process.env.KUBECONFIG_OVERRIDE || join(repoRoot, '.kube/config'), SS_INNER: '1' };
  const r = Bun.spawnSync(cmd, { env: env as Record<string, string>, stdio: ['inherit', 'inherit', 'inherit'] });
  process.exit(r.exitCode ?? 1);
}
