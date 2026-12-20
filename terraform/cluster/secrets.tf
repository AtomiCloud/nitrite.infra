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
#   OPTIONAL  google.*: always created (both envs); unset = "__UNSET__". Only the
#             lithium-provisioner reads it (GOOGLE=on fails closed on the placeholder).
#   OPTIONAL  primordial_obs.*: STAGING tree only (no prod parameter); unset = "__UNSET__".
#             The Cloudflare Access service token of the staging telemetry collector.
#   OPTIONAL  ktmb.proxy: not wired into any ExternalSecret yet (D9).
#
# KTMB accounts (owner, 2026-12-16): UNTIL LAUNCH prod is the test bed and uses
# ktmb.* (the CURRENT robot account); staging's KTMB modules are OFF
# (gitops/nitrite-staging/values/tin.yaml ktmbLoginReplicas: 0), because KTMB
# allows ONE session per account. AT LAUNCH (RUNBOOK "Launch swap"): seal BOTH
# ktmb_prod.email + ktmb_prod.password (a NEW account) and apply: prod moves to
# it; only then does staging take ktmb.*. Output prod_ktmb_account says which.
#   staging's SSM login is always ktmb.* (unused while its modules are off).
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

# ---------- google (Logto "Sign in with Google") ----------
variable "google_client_id" {
  description = "Google OAuth client id (Logto social connector; ends .apps.googleusercontent.com). Redirect URIs: https://auth[.staging].snatcherseal.com/callback/google."
  type        = string
  default     = null
  sensitive   = true
}

variable "google_client_secret" {
  description = "Google OAuth client secret."
  type        = string
  default     = null
  sensitive   = true
}

# ---------- primordial_obs (staging telemetry -> Primordial, behind Cloudflare Access) ----------
variable "primordial_obs_cf_access_client_id" {
  description = "Cloudflare Access service token client id (CF-Access-Client-Id) the staging telemetry collector sends to Primordial. From Primordial's tofu: the snatcherseal-staging service token. STAGING only."
  type        = string
  default     = null
  sensitive   = true
}

variable "primordial_obs_cf_access_client_secret" {
  description = "Cloudflare Access service token client secret (CF-Access-Client-Secret). Same token. STAGING only."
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
    "tin/KTMB_EMAIL"                   = local.ktmb_prod_on ? var.ktmb_prod_email : var.ktmb_email
    "tin/KTMB_PASSWORD"                = local.ktmb_prod_on ? var.ktmb_prod_password : var.ktmb_password
    "tin/ATOMI_KTMB__REQUESTSIGNATURE" = var.ktmb_request_signature
    "tin/ATOMI_BUYER__CONTACTNUMBER"   = var.ktmb_contact_number
    "tin/ATOMI_KTMB__PROXY"            = var.ktmb_proxy
  }
  optional_params = {
    "zinc/ATOMI_Payment__Airwallex__ClientId"   = var.airwallex_demo_client_id
    "zinc/ATOMI_Payment__Airwallex__ApiKey"     = var.airwallex_demo_api_key
    "zinc/ATOMI_Payment__Airwallex__WebhookKey" = var.airwallex_demo_webhook_key
    # Logto Google connector: read ONLY by the lithium-provisioner Job through the
    # ExternalSecret lithium-google (staging now; prod by its own PR). One OAuth
    # client serves both envs, so both trees hold the same value.
    "lithium/GOOGLE_CLIENT_ID"     = var.google_client_id
    "lithium/GOOGLE_CLIENT_SECRET" = var.google_client_secret
  }

  # STAGING (D19) gets the same user values under its own prefix, EXCEPT the
  # KTMB login: staging always uses ktmb.* (the current account). Airwallex:
  # DEMO keys for both; prod keeps them until launch (live keys: a launch PR).
  strict_params_all = merge(local.strict_params, { for k, v in local.strict_params : "staging:${k}" => v }, {
    "staging:tin/KTMB_EMAIL"    = var.ktmb_email
    "staging:tin/KTMB_PASSWORD" = var.ktmb_password
  })
  # STAGING-ONLY optional params: exist in the staging tree only, never in prod.
  # Read by the staging telemetry collector (its ExternalSecret ships with the collector's own PR).
  staging_only_optional_params = {
    "staging:telemetry/CF_ACCESS_CLIENT_ID"     = var.primordial_obs_cf_access_client_id
    "staging:telemetry/CF_ACCESS_CLIENT_SECRET" = var.primordial_obs_cf_access_client_secret
  }
  optional_params_all = merge(local.optional_params, { for k, v in local.optional_params : "staging:${k}" => v }, local.staging_only_optional_params)

  user_params = merge(
    local.strict_params_all,
    { for k, v in local.optional_params_all : k => (v == null || v == "" ? local.unset : v) },
  )

  # Only WHICH strict paths are set is non-sensitive (it decides for_each
  # keys); the values stay sensitive. Optional paths always exist.
  user_params_set = setunion(
    nonsensitive(toset([for k, v in local.strict_params_all : k if v != null && v != ""])),
    toset(keys(local.optional_params_all)),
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
