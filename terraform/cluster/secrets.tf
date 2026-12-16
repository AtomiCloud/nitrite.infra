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
#   OPTIONAL  airwallex.*, logto.*: always created; unset = the placeholder
#             "__UNSET__". The ExternalSecret templates (gitops/nitrite/secrets/)
#             never pass it on: zinc turns Airwallex OFF and empties the user
#             audience; argon/tin/helium get EMPTY Logto creds and fail closed.
#   OPTIONAL  ktmb.proxy: not wired into any ExternalSecret yet (D9).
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

# ---------- logto (created in the Logto console, RUNBOOK step 6) ----------
variable "logto_site_app_id" {
  description = "Logto app nitrite-site id (argon LOGTO_APP_ID + zinc user audience)."
  type        = string
  default     = null
  sensitive   = true
}

variable "logto_site_app_secret" {
  description = "Logto app nitrite-site secret."
  type        = string
  default     = null
  sensitive   = true
}

variable "logto_tin_client_id" {
  description = "Logto M2M app nitrite-tin id."
  type        = string
  default     = null
  sensitive   = true
}

variable "logto_tin_client_secret" {
  description = "Logto M2M app nitrite-tin secret."
  type        = string
  default     = null
  sensitive   = true
}

variable "logto_helium_client_id" {
  description = "Logto M2M app nitrite-helium id."
  type        = string
  default     = null
  sensitive   = true
}

variable "logto_helium_client_secret" {
  description = "Logto M2M app nitrite-helium secret."
  type        = string
  default     = null
  sensitive   = true
}

locals {
  unset = "__UNSET__"

  # SSM path (under /<platform>/<landscape>/) -> value.
  # Keys match gitops/nitrite/secrets/<service>/ (store "aws-ssm", prefix
  # /nitrite/raichu/).
  strict_params = {
    "tin/KTMB_EMAIL"                   = var.ktmb_email
    "tin/KTMB_PASSWORD"                = var.ktmb_password
    "tin/ATOMI_KTMB__REQUESTSIGNATURE" = var.ktmb_request_signature
    "tin/ATOMI_BUYER__CONTACTNUMBER"   = var.ktmb_contact_number
    "tin/ATOMI_KTMB__PROXY"            = var.ktmb_proxy
  }
  optional_params = {
    "zinc/ATOMI_Payment__Airwallex__ClientId"   = var.airwallex_demo_client_id
    "zinc/ATOMI_Payment__Airwallex__ApiKey"     = var.airwallex_demo_api_key
    "zinc/ATOMI_Payment__Airwallex__WebhookKey" = var.airwallex_demo_webhook_key
    "argon/LOGTO_APP_ID"                        = var.logto_site_app_id
    "zinc/ATOMI_Auth__Settings__UserAudience"   = var.logto_site_app_id
    "argon/LOGTO_APP_SECRET"                    = var.logto_site_app_secret
    "tin/NITRITE_AUTH__CLIENT_ID"               = var.logto_tin_client_id
    "tin/NITRITE_AUTH__CLIENT_SECRET"           = var.logto_tin_client_secret
    "helium/NITRITE_AUTH__CLIENT_ID"            = var.logto_helium_client_id
    "helium/NITRITE_AUTH__CLIENT_SECRET"        = var.logto_helium_client_secret
  }

  user_params = merge(
    local.strict_params,
    { for k, v in local.optional_params : k => (v == null || v == "" ? local.unset : v) },
  )

  # Only WHICH strict paths are set is non-sensitive (it decides for_each
  # keys); the values stay sensitive. Optional paths always exist.
  user_params_set = setunion(
    nonsensitive(toset([for k, v in local.strict_params : k if v != null && v != ""])),
    toset(keys(local.optional_params)),
  )
}

resource "aws_ssm_parameter" "user" {
  for_each = local.user_params_set

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = local.user_params[each.key]
  tags = {
    "durian.cloud/service" = split("/", each.key)[0]
    "durian.cloud/secret"  = "sops"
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
