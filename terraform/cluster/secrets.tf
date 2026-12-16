# USER secrets: SOPS secrets/secrets.sops.yaml -> TF_VAR_<ns>_<key>
# (scripts/secrets/tfenv.ts, run by scripts/tf) -> SSM SecureString
# /<platform>/<landscape>/<service>/<ENV_NAME> -> External Secrets -> pods.
#
# Contract (scripts/secrets/check.ts): every variable "<ns>_<key>" below has a
# key <ns>.<key> in secrets/secrets.dec.yaml.example, and the other way round.
# A null/empty variable = "not set yet": its parameter is not created and the
# ExternalSecret that needs it waits (e.g. the logto.* ones before Logto exists).
#
# Values sit in the terraform state (encrypted, private, versioned S3 bucket),
# like the generated keys in ssm.tf.

# ---------- cloudflare ----------
variable "cloudflare_dns_token" {
  description = "Cloudflare API token (Zone:Read + DNS:Edit, snatcherseal.com only). Terraform provider + external-dns."
  type        = string
  default     = null
  sensitive   = true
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
  # SSM path (under /<platform>/<landscape>/) -> value. Paths match the
  # ExternalSecrets in gitops/nitrite/data/secrets.yaml and
  # gitops/platform/config/external-dns.yaml.
  user_params = {
    "external-dns/CF_API_TOKEN"                 = var.cloudflare_dns_token
    "tin/KTMB_EMAIL"                            = var.ktmb_email
    "tin/KTMB_PASSWORD"                         = var.ktmb_password
    "tin/ATOMI_KTMB__REQUESTSIGNATURE"          = var.ktmb_request_signature
    "tin/ATOMI_BUYER__CONTACTNUMBER"            = var.ktmb_contact_number
    "tin/ATOMI_KTMB__PROXY"                     = var.ktmb_proxy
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

  # Only WHICH paths are set is non-sensitive (it decides for_each keys); the
  # values stay sensitive.
  user_params_set = nonsensitive(toset([for k, v in local.user_params : k if v != null && v != ""]))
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
