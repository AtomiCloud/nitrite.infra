# App secrets live in SSM Parameter Store (SecureString, AWS-managed aws/ssm
# key, standard tier = free) under /<platform>/<landscape>/<service>/<ENV_NAME>.
# External Secrets Operator copies them into k8s Secrets. This is the same
# shape as DurianCloud's Infisical folders, so moving is a store swap.
#
# Two kinds of secret, BOTH owned by terraform (docs/SECRETS.md has the list):
#   1. USER (secrets.tf): from SOPS secrets/secrets.sops.yaml.
#   2. GENERATED (here): random keys nobody needs to know (encryption keys,
#      cookie secrets). Written back to SOPS secrets/derived.sops.yaml by
#      scripts/secrets/writeback.ts, and read back from it on later runs, so a
#      rebuild or a move reuses the SAME keys (losing the zinc key loses data).

variable "derived_secrets" {
  description = "MACHINE secrets from SOPS secrets/derived.sops.yaml (TF_VAR_derived_secrets, set by scripts/secrets/tfenv.ts). Empty = use the random values. Shape: {zinc = {encryption_secret, email_token_key, pii_reference_key, passport_key_secret}, tin = {encryptor_key}, argon = {logto_cookie_secret}} and the same under staging_zinc / staging_tin / staging_argon, plus staging_quote = {quote_token, db_password, deploy_key} (staging only)."
  type        = map(map(string))
  default     = {}
  sensitive   = true

}

variable "rotate_generated_secrets" {
  description = "ROTATION ONLY (docs/SECRETS.md §3). Generated keys (e.g. \"argon/LOGTO_COOKIE_SECRET\") that get a NEW random value on this run, even though derived.sops.yaml has them. Never the zinc encryption key."
  type        = set(string)
  default     = []
  validation {
    condition     = !contains(var.rotate_generated_secrets, "zinc/ATOMI_Encryption__Secret")
    error_message = "Never rotate zinc/ATOMI_Encryption__Secret: it would make every encrypted zinc row unreadable."
  }
}

variable "allow_new_generated_secrets" {
  description = "FIRST BUILD ONLY. true = generated keys missing from secrets/derived.sops.yaml may be minted fresh. Default false: a run without them FAILS, so a restore can never silently replace the zinc data key. scripts/up sets it only when derived.sops.yaml does not exist and you confirm."
  type        = bool
  default     = false
}

locals {
  generated = {
    # zinc: AES-256 key for data at rest (required at startup; must be exactly
    # 16, 24 or 32 ASCII chars, zinc EncryptionOption).
    "zinc/ATOMI_Encryption__Secret" = { length = 32, derived = ["zinc", "encryption_secret"] }
    # zinc: HMAC key for "I have updated my card" email links (>= 16 chars).
    "zinc/ATOMI_Payment__Card__EmailTokenKey" = { length = 32, derived = ["zinc", "email_token_key"] }
    # zinc: HMAC key for the one-way subject references in the PII reveal audit
    # (Pii:ReferenceKey, zinc >= PR 36). Same value on every replica and across
    # restarts, or references stop matching; rotating it breaks correlation with
    # older audit rows (no data loss). 64 chars = ~380 random bits.
    "zinc/ATOMI_Pii__ReferenceKey" = { length = 64, derived = ["zinc", "pii_reference_key"] }
    # zinc: multi-slot passport-key HMAC (Booking:PassportKeySecret, zinc PR 51, >= 32 chars). Prod since the
    # owner's prod batch (2026-12-21). Same value on every replica; rotating it needs the zinc runbook
    # (docs/contributor/booking/features/multi-slot-runbook.mdx "Rotating the secret").
    "zinc/ATOMI_Booking__PassportKeySecret" = { length = 64, derived = ["zinc", "passport_key_secret"] }
    # tin: key that encrypts FindStore / ReserveDto payloads in the KV stores.
    "tin/ATOMI_ENCRYPTOR__KEY" = { length = 32, derived = ["tin", "encryptor_key"] }
    # argon: Logto session cookie (>= 32 chars).
    "argon/LOGTO_COOKIE_SECRET" = { length = 48, derived = ["argon", "logto_cookie_secret"] }

    # STAGING (D19): its OWN keys, never prod's. Keys "staging:<svc>/<KEY>" live
    # under /nitrite-staging/raichu; SOPS keeps them as staging_<svc>.<key>.
    "staging:zinc/ATOMI_Encryption__Secret"           = { length = 32, derived = ["staging_zinc", "encryption_secret"] }
    "staging:zinc/ATOMI_Payment__Card__EmailTokenKey" = { length = 32, derived = ["staging_zinc", "email_token_key"] }
    "staging:zinc/ATOMI_Pii__ReferenceKey"            = { length = 64, derived = ["staging_zinc", "pii_reference_key"] }
    # zinc: multi-slot passport-key HMAC (Booking:PassportKeySecret, zinc PR 51). Staging's own key:
    # prod has its own (above). Same value on every replica; rotating it needs the
    # zinc runbook (docs/contributor/booking/features/multi-slot-runbook.mdx "Rotating the secret").
    "staging:zinc/ATOMI_Booking__PassportKeySecret" = { length = 64, derived = ["staging_zinc", "passport_key_secret"] }
    "staging:tin/ATOMI_ENCRYPTOR__KEY"              = { length = 32, derived = ["staging_tin", "encryptor_key"] }
    "staging:argon/LOGTO_COOKIE_SECRET"             = { length = 48, derived = ["staging_argon", "logto_cookie_secret"] }
    # silicon (the staff site): its OWN cookie secret, never argon's (a customer-site cookie must not open the backoffice). Prod's own: below.
    "staging:silicon/LOGTO_COOKIE_SECRET" = { length = 48, derived = ["staging_silicon", "logto_cookie_secret"] }
    "silicon/LOGTO_COOKIE_SECRET"         = { length = 48, derived = ["silicon", "logto_cookie_secret"] }
    # quote: the internal quote service (gitops/charts/quote). STAGING ONLY for now.
    # QUOTE_TOKEN: the shared X-Quote-Token header. The staging zinc ExternalSecret reads the SAME
    # parameter as Guarantee:QuoteToken, so both sides always hold one value (rotate it once, then
    # refresh both Secrets). DB_PASSWORD: its read-only Postgres role quote_ro on staging zinc-maindb.
    "staging:quote/QUOTE_TOKEN" = { length = 48, derived = ["staging_quote", "quote_token"] }
    "staging:quote/DB_PASSWORD" = { length = 40, derived = ["staging_quote", "db_password"] }
  }

  # SSH keys (ed25519, tls_private_key): the OpenSSH private key is the secret value.
  # quote: the read-only GitHub DEPLOY key of the private service repo (its pod clones a pinned
  # commit at start). Register the public half (output generated_ssh_public_keys) on that repo,
  # read-only. STAGING ONLY for now.
  # argocd: the READ-ONLY keys Argo CD reads the repos it reads with (they become private): REPO_KEY = this infra repo,
  # REPO_KEY_ZINC = zinc, whose chart Argo reads by git path (a GitHub deploy key is per repo, so one key each; the charts of tin,
  # helium and the sign-in are copies in this repo, and argon is not read by Argo, so they need no key). The same key is the CI
  # secret that lets the render clone zinc (RUNBOOK "Make the repos private"). PROD tree, for the whole cluster (one Argo CD serves
  # prod and staging). Register each public half (output generated_ssh_public_keys) as a read-only DEPLOY key on ITS repo. terraform/platform puts the private half into the cluster (Argo
  # CD starts before the secrets operator, so this key cannot come through it).
  generated_ssh = {
    "staging:quote/DEPLOY_KEY" = { derived = ["staging_quote", "deploy_key"] }
    "argocd/REPO_KEY"          = { derived = ["argocd", "repo_key"] }
    "argocd/REPO_KEY_ZINC"     = { derived = ["argocd", "repo_key_zinc"] }
  }

  # Every generated key (random + SSH) -> its derived.sops.yaml [namespace, key].
  generated_all = merge(
    { for k, g in local.generated : k => g.derived },
    { for k, g in local.generated_ssh : k => g.derived },
  )

  # SSM name per key ("staging:" -> the staging prefix).
  generated_names = {
    for k, d in local.generated_all : k => startswith(k, "staging:") ? "${local.ssm_prefix_staging}/${trimprefix(k, "staging:")}" : "${local.ssm_prefix}/${k}"
  }

  # A fresh value from state: the SSH private key, else the random password.
  generated_fresh = {
    for k, d in local.generated_all : k => contains(keys(local.generated_ssh), k) ? tls_private_key.generated[k].private_key_openssh : random_password.generated[k].result
  }

  # SOPS (derived) value if present, else the fresh one (first build only:
  # see the precondition on aws_ssm_parameter.generated).
  generated_values = {
    for k, d in local.generated_all : k => contains(var.rotate_generated_secrets, k) ? local.generated_fresh[k] : try(
      var.derived_secrets[d[0]][d[1]],
      local.generated_fresh[k],
    )
  }

  # Generated keys that ALREADY exist in SSM (names only, never values).
  generated_in_ssm = [for k, d in local.generated_all : k if contains(concat(data.aws_ssm_parameters_by_path.existing.names, data.aws_ssm_parameters_by_path.existing_staging.names), local.generated_names[k])]

  # Which generated keys are NOT in derived.sops.yaml (names only).
  derived_missing = [for k, d in local.generated_all : k if !can(var.derived_secrets[d[0]][d[1]])]
  # Missing keys that are NOT being rotated on purpose.
  derived_gaps = [for k in local.derived_missing : k if !contains(var.rotate_generated_secrets, k)]
  # Gaps for keys that are ALREADY live in SSM: their value would come from
  # state, never allowed. (A gap for a key that is NOT live yet is a new key,
  # e.g. staging added to a running prod: allowed with allow_new_generated_secrets.)
  derived_gaps_live = [for k in local.derived_gaps : k if contains(local.generated_in_ssm, k)]
}

# Names of the parameters already in SSM (no values: with_decryption = false).
data "aws_ssm_parameters_by_path" "existing" {
  path            = local.ssm_prefix
  recursive       = true
  with_decryption = false
}

data "aws_ssm_parameters_by_path" "existing_staging" {
  path            = local.ssm_prefix_staging
  recursive       = true
  with_decryption = false
}

resource "random_password" "generated" {
  for_each = local.generated

  length  = each.value.length
  special = false # safe in env vars, URLs and YAML without quoting

  # A new random value would replace the zinc encryption key: never.
  # (Rotating one key on purpose: docs/SECRETS.md "Rotate a generated key".)
  lifecycle {
    prevent_destroy = true
  }
}

# SSH key pairs (local.generated_ssh). Same rules as random_password.generated:
# derived.sops.yaml wins once it holds the key; rotating needs the §3 procedure.
resource "tls_private_key" "generated" {
  for_each = local.generated_ssh

  algorithm = "ED25519"

  lifecycle {
    prevent_destroy = true
  }
}

# The PUBLIC half of each SSH key that is really in SSM (derived value or fresh),
# so it always matches what the pod uses. Not secret: register it as a deploy key.
data "tls_public_key" "generated" {
  for_each = local.generated_ssh

  private_key_openssh = local.generated_values[each.key]
}

resource "aws_ssm_parameter" "generated" {
  for_each = local.generated_all

  name  = local.generated_names[each.key]
  type  = "SecureString"
  value = local.generated_values[each.key]
  tags = {
    "durian.cloud/service" = split("/", trimprefix(each.key, "staging:"))[0]
    "durian.cloud/secret"  = "generated"
  }

  lifecycle {
    prevent_destroy = true

    # A restore without secrets/derived.sops.yaml must FAIL, not mint new keys:
    # a new zinc encryption key makes every encrypted row unreadable.
    precondition {
      condition     = var.allow_new_generated_secrets || length(local.derived_gaps) == 0
      error_message = "Generated keys missing from secrets/derived.sops.yaml: ${join(", ", local.derived_gaps)}. Restoring? Get the original derived.sops.yaml (git history) and a key that decrypts it. Very first build? Run scripts/up, which asks before setting allow_new_generated_secrets=true."
    }

    # derived.sops.yaml is empty (first build) or has EVERY key that is live in
    # SSM. A gap for a live key would silently be filled with the value in
    # state. (New keys not live yet, e.g. staging added later, go through
    # allow_new_generated_secrets above.) Rotation names its keys.
    precondition {
      condition     = length(var.derived_secrets) == 0 || length(local.derived_gaps_live) == 0
      error_message = "secrets/derived.sops.yaml is incomplete, missing keys that are live in SSM: ${join(", ", local.derived_gaps_live)}. Fix the file (git history); terraform never fills a gap with a new value. Rotating on purpose? Use rotate_generated_secrets (docs/SECRETS.md §3)."
    }

    # SSM already holds a generated key but derived.sops.yaml gave nothing: the
    # apply would overwrite the live key with a value from state. Hard stop,
    # whatever allow_new_generated_secrets says.
    precondition {
      condition     = length(var.derived_secrets) > 0 || !contains(local.generated_in_ssm, each.key)
      error_message = "SSM already holds ${local.generated_names[each.key]} but secrets/derived.sops.yaml is missing or empty. Terraform will not replace a live generated key. Same first build, interrupted? Run `bun scripts/secrets/writeback.ts` (it reads the keys terraform already made), commit derived.sops.yaml, then apply again. Restore? Get the original derived.sops.yaml from git history."
    }
  }
}

# zinc ticket PDFs need no key: zinc uses the default AWS credential chain
# (EKS Pod Identity, pod_identity.tf role "zinc_api").
