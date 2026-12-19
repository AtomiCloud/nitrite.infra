# Outbound email: Amazon SES in this region (ap-southeast-1) for the brand
# domain. Sign-up / sign-in codes (Logto) and booking/ticket emails (zinc).
#
#   identity      snatcherseal.com (domain), Easy DKIM 2048-bit: 3 CNAMEs below
#   MAIL FROM     mail.snatcherseal.com (MX -> SES feedback, SPF -> amazonses.com),
#                 so SPF passes AND aligns with the From domain (DMARC, relaxed)
#   DMARC         _dmarc.snatcherseal.com, p=none (monitor only, safe for Lark)
#   sender        noreply@snatcherseal.com (fixed: the Logto Job's EMAIL_FROM and
#                 zinc's FromEmail must say the same; gitops tests check it)
#
# Lark keeps the apex: its MX and its SPF TXT ("v=spf1 +include:spf.onlarksuite.com
# -all") are NOT managed here and do not change. SES mail never uses the apex
# SPF: the envelope sender is @mail.snatcherseal.com, so only that name's SPF is
# checked. Adding amazonses.com to the apex would change nothing for SES and
# would only cost a DNS lookup in Lark's SPF.
#
# Who may send (IAM, both scoped to ses:SendEmail with From = the sender above):
#   zinc      EKS Pod Identity (pod_identity.tf, roles zinc_api[_staging]). No key.
#   Logto     an IAM USER key per env (below). Logto's SES connector only takes
#             a static key (connector-aws-ses builds its client from
#             accessKeyId/accessKeySecret, no default credential chain), so this
#             is the one AWS key inside the cluster. It can do nothing but send
#             as the sender above. Rotation: RUNBOOK "Email (SES)".
#
# SES starts in the SANDBOX: it only delivers to verified addresses (see
# var.ses_sandbox_recipients) and 200 mails/day. Production access is an owner
# step in the AWS console (RUNBOOK "Email (SES)", text in docs/SES-PRODUCTION-ACCESS.md).

variable "email_envs" {
  description = "Envs whose Logto gets an SES send key (email sign-up codes) and whose zinc may send through SES. \"staging\" first; \"prod\" is added by its own reviewed PR (owner decision)."
  type        = set(string)
  default     = ["staging", "prod"] # prod on: owner OK after staging + SES production access
  validation {
    condition     = length(setsubtract(var.email_envs, ["staging", "prod"])) == 0
    error_message = "email_envs may only hold \"staging\" and \"prod\"."
  }
}

variable "ses_dkim_signing_zone" {
  description = "Easy DKIM CNAME target zone. AWS: dkim.amazonses.com for ap-southeast-1 (\"All other regions\" row), but SES says it can differ per identity. After the first apply, check it (RUNBOOK \"Email (SES)\" step 1: DkimAttributes.SigningHostedZone) and set it here if SES says otherwise."
  type        = string
  default     = "dkim.amazonses.com"
  validation {
    # cell-prefixed zones exist too, e.g. a31d.dkim.us-west-2.amazonses.com
    condition     = can(regex("^([a-z0-9-]+\\.)*dkim(\\.[a-z0-9-]+)*\\.amazonses\\.com$", var.ses_dkim_signing_zone))
    error_message = "ses_dkim_signing_zone must be an SES DKIM zone like dkim.amazonses.com or <cell>.dkim.<region>.amazonses.com."
  }
}

variable "ses_sandbox_recipients" {
  description = "SANDBOX ONLY: extra addresses to verify in SES so staging can mail them before production access (each gets a verification mail from AWS). Holds personal emails: set it in the gitignored terraform.tfvars, never in git. Empty once production access is granted."
  type        = set(string)
  default     = []
}

variable "dmarc_rua" {
  description = "Optional mailbox for DMARC aggregate reports (e.g. dmarc@snatcherseal.com on Lark). Empty = no reports requested."
  type        = string
  default     = ""
}

locals {
  email_domain     = var.brand_domain
  mail_from_domain = "mail.${var.brand_domain}"
  email_from       = "noreply@${var.brand_domain}"
  # Every send must say From = the sender. ses:FromAddress is the bare address
  # (the display name is the separate key ses:FromDisplayName), so StringEquals.
  ses_send_statement = {
    actions   = ["ses:SendEmail"]
    resources = ["arn:${local.partition}:ses:${var.region}:${local.account_id}:identity/*"]
    # identity/* (not just the domain): in the sandbox SES also authorises the
    # RECIPIENT identity. The From condition still pins the sender.
    conditions = [{
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [local.email_from]
    }]
  }
}

resource "aws_sesv2_email_identity" "brand" {
  email_identity = local.email_domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }

  tags = {
    "durian.cloud/service" = "infra"
    "durian.cloud/module"  = "email"
  }
}

# Easy DKIM always hands out exactly 3 tokens. count (not for_each): the token
# values are only known after the identity exists (same reason as dns.tf).
resource "cloudflare_dns_record" "ses_dkim" {
  count = 3

  zone_id = local.cf_zone_id
  name    = "${aws_sesv2_email_identity.brand.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.email_domain}"
  type    = "CNAME"
  content = "${aws_sesv2_email_identity.brand.dkim_signing_attributes[0].tokens[count.index]}.${var.ses_dkim_signing_zone}"
  ttl     = 300
  proxied = false
  comment = "SES Easy DKIM ${count.index + 1}/3 (terraform, nitrite.infra)"
}

resource "aws_sesv2_email_identity_mail_from_attributes" "brand" {
  email_identity         = aws_sesv2_email_identity.brand.email_identity
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE" # never block a send on a DNS hiccup
}

resource "cloudflare_dns_record" "ses_mail_from_mx" {
  zone_id  = local.cf_zone_id
  name     = local.mail_from_domain
  type     = "MX"
  content  = "feedback-smtp.${var.region}.amazonses.com"
  priority = 10
  ttl      = 300
  comment  = "SES custom MAIL FROM: bounces (terraform, nitrite.infra)"
}

resource "cloudflare_dns_record" "ses_mail_from_spf" {
  zone_id = local.cf_zone_id
  name    = local.mail_from_domain
  type    = "TXT"
  content = "\"v=spf1 include:amazonses.com ~all\""
  ttl     = 300
  comment = "SES custom MAIL FROM: SPF (terraform, nitrite.infra)"
}

# There was no DMARC record (checked 2026-12-18). p=none only asks receivers to
# report: it never blocks mail, so Lark's own sending is safe. Tighten to
# quarantine once reports show SES and Lark both pass (RUNBOOK "Email (SES)").
resource "cloudflare_dns_record" "dmarc" {
  zone_id = local.cf_zone_id
  name    = "_dmarc.${local.email_domain}"
  type    = "TXT"
  content = "\"v=DMARC1; p=none; adkim=r; aspf=r${var.dmarc_rua == "" ? "" : "; rua=mailto:${var.dmarc_rua}"}\""
  ttl     = 300
  comment = "DMARC (terraform, nitrite.infra)"
}

resource "aws_sesv2_email_identity" "sandbox_recipient" {
  for_each       = var.ses_sandbox_recipients
  email_identity = each.value
  tags = {
    "durian.cloud/service" = "infra"
    "durian.cloud/module"  = "email"
  }
}

# ---------------------------------------------------------------- Logto key
# One IAM user + key per env in var.email_envs. The key goes to SSM (below),
# then ExternalSecret lithium-email (gitops/nitrite/lithium, staging overlay: own store) -> the
# lithium-provisioner Job, which writes it into Logto's SES connector.
# Not in SOPS / derived.sops.yaml on purpose: it is not data. A rebuild makes a
# new key and the provisioner hands it to Logto.
locals {
  email_env_prefix = { prod = local.ssm_prefix, staging = local.ssm_prefix_staging }
}

resource "aws_iam_user" "logto_ses" {
  for_each = var.email_envs
  name     = "${local.cluster_name}-lithium-ses${each.key == "prod" ? "" : "-${each.key}"}"
  tags = {
    "durian.cloud/service" = "lithium"
    "durian.cloud/module"  = "email"
  }
}

data "aws_iam_policy_document" "logto_ses" {
  statement {
    actions   = local.ses_send_statement.actions
    resources = local.ses_send_statement.resources
    dynamic "condition" {
      for_each = local.ses_send_statement.conditions
      content {
        test     = condition.value.test
        variable = condition.value.variable
        values   = condition.value.values
      }
    }
  }
}

resource "aws_iam_user_policy" "logto_ses" {
  for_each = var.email_envs
  name     = "ses-send"
  user     = aws_iam_user.logto_ses[each.key].name
  policy   = data.aws_iam_policy_document.logto_ses.json
}

resource "aws_iam_access_key" "logto_ses" {
  for_each = var.email_envs
  user     = aws_iam_user.logto_ses[each.key].name
}

# Both envs ALWAYS have the two parameters (an env not in email_envs holds
# "__UNSET__"), so a lithium-email ExternalSecret is healthy wherever it is
# rendered (staging now, prod with prod email). connector/ses FAIL without a key.
resource "aws_ssm_parameter" "logto_ses" {
  for_each = {
    for p in setproduct(["prod", "staging"], ["SES_ACCESS_KEY_ID", "SES_SECRET_ACCESS_KEY"]) : "${p[0]}:${p[1]}" => { env = p[0], key = p[1] }
  }

  name = "${local.email_env_prefix[each.value.env]}/lithium/${each.value.key}"
  type = "SecureString"
  value = (contains(var.email_envs, each.value.env)
    ? (each.value.key == "SES_ACCESS_KEY_ID" ? aws_iam_access_key.logto_ses[each.value.env].id : aws_iam_access_key.logto_ses[each.value.env].secret)
  : local.unset)
  tags = {
    "durian.cloud/service" = "lithium"
    "durian.cloud/secret"  = "terraform"
  }
}

# Bounces and complaints: SES stops mailing an address that bounced hard or
# complained (account-level suppression list, this account is SnatcherSeal's
# alone). Part of what AWS checks for production access.
resource "aws_sesv2_account_suppression_attributes" "this" {
  suppressed_reasons = ["BOUNCE", "COMPLAINT"]
}
