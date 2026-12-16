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
  description = "MACHINE secrets from SOPS secrets/derived.sops.yaml (TF_VAR_derived_secrets, set by scripts/secrets/tfenv.ts). Empty = use the random values. Shape: {zinc = {encryption_secret, email_token_key}, tin = {encryptor_key}, argon = {logto_cookie_secret}}."
  type        = map(map(string))
  default     = {}
  sensitive   = true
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
    # tin: key that encrypts FindStore / ReserveDto payloads in the KV stores.
    "tin/ATOMI_ENCRYPTOR__KEY" = { length = 32, derived = ["tin", "encryptor_key"] }
    # argon: Logto session cookie (>= 32 chars).
    "argon/LOGTO_COOKIE_SECRET" = { length = 48, derived = ["argon", "logto_cookie_secret"] }
  }

  # SOPS (derived) value if present, else the random one (first build only:
  # see the precondition on aws_ssm_parameter.generated).
  generated_values = {
    for k, g in local.generated : k => try(
      var.derived_secrets[g.derived[0]][g.derived[1]],
      random_password.generated[k].result,
    )
  }

  # Which generated keys are NOT in derived.sops.yaml (names only).
  derived_missing = [for k, g in local.generated : k if !can(var.derived_secrets[g.derived[0]][g.derived[1]])]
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

resource "aws_ssm_parameter" "generated" {
  for_each = local.generated

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = local.generated_values[each.key]
  tags = {
    "durian.cloud/service" = split("/", each.key)[0]
    "durian.cloud/secret"  = "generated"
  }

  lifecycle {
    prevent_destroy = true

    # A restore without secrets/derived.sops.yaml must FAIL, not mint new keys:
    # a new zinc encryption key makes every encrypted row unreadable.
    precondition {
      condition     = var.allow_new_generated_secrets || length(local.derived_missing) == 0
      error_message = "Generated keys missing from secrets/derived.sops.yaml: ${join(", ", local.derived_missing)}. Restoring? Get the original derived.sops.yaml (git history) and a key that decrypts it. Very first build? Run scripts/up, which asks before setting allow_new_generated_secrets=true."
    }
  }
}

# zinc ticket PDFs need no key: zinc uses the default AWS credential chain
# (EKS Pod Identity, pod_identity.tf role "zinc_api").
