# USER secrets: SOPS secrets/secrets.sops.yaml -> TF_VAR_<ns>_<key>
# (scripts/secrets/tfenv.ts, run by scripts/tf) -> SSM SecureString
# /<platform>/<landscape>/<service>/<ENV_NAME> -> External Secrets -> pods.
#
# Contract (scripts/secrets/check.ts): every variable "<ns>_<key>" below has a
# key <ns>.<key> in secrets/secrets.dec.yaml.example, and the other way round.
#
# What the FIRST apply + boot needs (docs/SECRETS.md §1):
#   REQUIRED  cloudflare.dns_token: terraform fails at once without it.
#   STRICT    ktmb.*: no value = no parameter, so only the tin Secret waits
#             (tin is manual-sync anyway). Never faked: a fake login would
#             still be sent to KTMB.
#   OPTIONAL  airwallex.*: always created; unset = the placeholder "__UNSET__".
#             The zinc ExternalSecret template never passes it on: zinc turns
#             Airwallex OFF.
#   (Logto app creds are NOT here: the in-cluster lithium-provisioner Job
#    creates the apps and writes Secret nitrite-logto-apps; RUNBOOK 6.)
#   OPTIONAL  ktmb.proxy: not wired into any ExternalSecret yet (D9).
#
# KTMB accounts per environment (owner, 2026-12-16, !A98):
#   staging  ktmb.*       the CURRENT robot account
#   prod     ktmb_prod.*  a NEW, different account. Until BOTH are sealed, prod
#            has NO KTMB login: SSM holds "__UNSET__", the tin ExternalSecret
#            turns that into an empty pool + empty enricher login, and prod's
#            KTMB-login modules are off (gitops/nitrite/values/tin.yaml
#            ktmbLoginReplicas: 0). Never a fallback to ktmb.*: KTMB allows ONE
#            session per account, so prod on staging's account locks staging out.
#            THE SWITCH (RUNBOOK "Environments"): seal both, apply, then set
#            ktmbLoginReplicas: 1 and sync nitrite-tin. Output prod_ktmb_account.
#   request_signature, contact_number and proxy are shared by both.
#
# Values sit in the terraform state (encrypted, private, versioned S3 bucket),
# like the generated keys in ssm.tf.

# ---------- cloudflare ----------
variable "cloudflare_dns_token" {
  description = "REQUIRED. Cloudflare API token (Zone:Read + DNS:Edit, snatcherseal.com only). Terraform provider + external-dns."
  type        = string
  nullable    = false
  sensitive   = true

  validation {
    condition     = length(var.cloudflare_dns_token) >= 20
    error_message = "cloudflare.dns_token is missing or too short in secrets/secrets.sops.yaml (bun scripts/secrets/import.ts cloudflare)."
  }
}

# ---------- ktmb (SnatcherSeal robot account) ----------
variable "ktmb_email" {
  description = "KTMB robot account email (tin enricher + reserver pool)."
  type        = string
  default     = null
  sensitive   = true
}

variable "ktmb_password" {
  description = "KTMB robot account password."
  type        = string
  default     = null
  sensitive   = true
}

# PROD's own KTMB login (see the header). Absent / "__UNSET__" = not yet.
variable "ktmb_prod_email" {
  description = "PROD KTMB robot account email. Unset = prod uses ktmb_email (the staging account) until the owner seals it."
  type        = string
  default     = null
  sensitive   = true
}

variable "ktmb_prod_password" {
  description = "PROD KTMB robot account password (set together with ktmb_prod_email)."
  type        = string
  default     = null
  sensitive   = true
}

variable "ktmb_request_signature" {
  description = "KTMB web-app request signature constant."
  type        = string
  default     = null
  sensitive   = true
}

variable "ktmb_contact_number" {
  description = "tin buyer contact number (the buyer is OFF; tin still needs the key)."
  type        = string
  default     = null
  sensitive   = true
}

variable "ktmb_proxy" {
  description = "Optional KTMB proxy (D9), ';'-separated. Null = none. Wire it into the tin/helium ExternalSecrets when used (RUNBOOK step 9, KTMB proxy)."
  type        = string
  default     = null
  sensitive   = true
}

# ---------- airwallex (DEMO only) ----------
variable "airwallex_demo_client_id" {
  description = "Airwallex demo client id."
  type        = string
  default     = null
  sensitive   = true
}

variable "airwallex_demo_api_key" {
  description = "Airwallex demo API key."
  type        = string
  default     = null
  sensitive   = true
}

variable "airwallex_demo_webhook_key" {
  description = "Airwallex demo webhook signing key (>= 16 chars)."
  type        = string
  default     = null
  sensitive   = true
}

locals {
  unset = "__UNSET__"

  # THE prod KTMB switch: both ktmb_prod.* real -> prod uses them. Only the
  # yes/no is non-sensitive (never the values).
  ktmb_prod_given = [for v in [var.ktmb_prod_email, var.ktmb_prod_password] : nonsensitive(v != null && v != "" && v != "__UNSET__")]
  ktmb_prod_on    = alltrue(local.ktmb_prod_given)
  ktmb_prod_half  = anytrue(local.ktmb_prod_given) && !local.ktmb_prod_on
  ktmb_prod_same  = local.ktmb_prod_on && nonsensitive(var.ktmb_prod_email == var.ktmb_email)

  # SSM path (under /<platform>/<landscape>/) -> value.
  # Keys match gitops/nitrite/secrets/<service>/ (store "aws-ssm", prefix
  # /nitrite/raichu/).
  strict_params = {
    "tin/ATOMI_KTMB__REQUESTSIGNATURE" = var.ktmb_request_signature
    "tin/ATOMI_BUYER__CONTACTNUMBER"   = var.ktmb_contact_number
    "tin/ATOMI_KTMB__PROXY"            = var.ktmb_proxy
  }
  optional_params = {
    "zinc/ATOMI_Payment__Airwallex__ClientId"   = var.airwallex_demo_client_id
    "zinc/ATOMI_Payment__Airwallex__ApiKey"     = var.airwallex_demo_api_key
    "zinc/ATOMI_Payment__Airwallex__WebhookKey" = var.airwallex_demo_webhook_key
  }

  # KTMB LOGIN per env (see the header). Staging: ktmb.* (strict: no value =
  # no parameter). Prod: ktmb_prod.* when both are sealed, else "__UNSET__"
  # (always present, so the prod tin Secret still builds: no login, no lock).
  prod_login_params = {
    "tin/KTMB_EMAIL"    = local.ktmb_prod_on ? var.ktmb_prod_email : local.unset
    "tin/KTMB_PASSWORD" = local.ktmb_prod_on ? var.ktmb_prod_password : local.unset
  }

  # STAGING (D19) gets the same user values under its own prefix, plus its own
  # KTMB login. Airwallex: DEMO keys for both; prod keeps them until launch
  # (live keys: a launch PR).
  strict_params_all = merge(local.strict_params, { for k, v in local.strict_params : "staging:${k}" => v }, {
    "staging:tin/KTMB_EMAIL"    = var.ktmb_email
    "staging:tin/KTMB_PASSWORD" = var.ktmb_password
  })
  optional_params_all = merge(local.optional_params, { for k, v in local.optional_params : "staging:${k}" => v })

  user_params = merge(
    local.strict_params_all,
    local.prod_login_params,
    { for k, v in local.optional_params_all : k => (v == null || v == "" ? local.unset : v) },
  )

  # Only WHICH strict paths are set is non-sensitive (it decides for_each
  # keys); the values stay sensitive. Optional paths always exist.
  user_params_set = setunion(
    nonsensitive(toset([for k, v in local.strict_params_all : k if v != null && v != ""])),
    toset(keys(local.optional_params_all)),
    toset(keys(local.prod_login_params)),
  )
}

resource "aws_ssm_parameter" "user" {
  for_each = local.user_params_set

  name  = startswith(each.key, "staging:") ? "${local.ssm_prefix_staging}/${trimprefix(each.key, "staging:")}" : "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = local.user_params[each.key]
  tags = {
    "durian.cloud/service" = split("/", trimprefix(each.key, "staging:"))[0]
    "durian.cloud/secret"  = "sops"
  }

  lifecycle {
    precondition {
      condition     = !local.ktmb_prod_half
      error_message = "Only one of ktmb_prod.email / ktmb_prod.password is sealed. Seal BOTH (fy SNATCHERSEAL_KTMB_PROD_EMAIL + _PASSWORD), or neither: prod would log in with a mixed pair."
    }
    precondition {
      condition     = !local.ktmb_prod_same
      error_message = "ktmb_prod.email is the same account as ktmb.email (staging's). Prod must get a DIFFERENT KTMB account (owner, !A98); leave ktmb_prod.* unset to keep sharing."
    }
  }
}

# Cluster-level platform secret, OUTSIDE the app tree: only the external-dns
# namespace's store (prefix below) can read it (gitops/platform/config/secrets.yaml).
resource "aws_ssm_parameter" "external_dns_token" {
  name  = "${local.platform_ssm_prefix}/external-dns/CF_API_TOKEN"
  type  = "SecureString"
  value = var.cloudflare_dns_token
  tags = {
    "durian.cloud/service" = "external-dns"
    "durian.cloud/secret"  = "sops"
  }
}
