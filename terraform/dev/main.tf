data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

data "cloudflare_zone" "brand" {
  filter = {
    name = var.brand_domain
  }
}

locals {
  account_id   = data.aws_caller_identity.current.account_id
  cluster_name = "${var.landscape}-${var.mark}"
  zone_id      = data.cloudflare_zone.brand.zone_id

  base_tags = {
    "durian.cloud/landscape"  = var.landscape
    "durian.cloud/platform"   = var.platform
    "durian.cloud/mark"       = var.mark
    "durian.cloud/cluster"    = local.cluster_name
    "durian.cloud/managed-by" = "terraform"
    "durian.cloud/stack"      = "dev"
  }

  dev_fqdns   = [for k, h in var.dev_hostnames : "${h}.${var.brand_domain}"]
  dev_primary = "${var.dev_hostnames["site"]}.${var.brand_domain}"
  # silicon (staff site) on dev: ONE name on its own certificate, so the one the load balancer uses for dev is never replaced
  backoffice_fqdn = "${var.backoffice_hostname}.${var.brand_domain}"
  validation_o    = { for o in aws_acm_certificate.dev.domain_validation_options : o.domain_name => o }
}

# ---- the certificate ----------------------------------------------------------------------------------------------
# Its OWN certificate (like staging's in terraform/cluster/acm.tf), so adding or removing dev never replaces the one the
# shared load balancer uses for prod. The ALB finds it by hostname (certificate discovery): no ARN in git. The Ingress
# of dev (gitops/nitrite-dev-ingress) is merged only AFTER this is ISSUED.
resource "aws_acm_certificate" "dev" {
  domain_name               = local.dev_primary
  subject_alternative_names = [for f in local.dev_fqdns : f if f != local.dev_primary]
  validation_method         = "DNS"

  tags = { Name = "${local.cluster_name}-dev" }

  lifecycle {
    create_before_destroy = true
  }
}

# Keyed by the CONFIGURED names (the record names are only known after the certificate exists).
resource "cloudflare_dns_record" "acm_validation" {
  for_each = toset(local.dev_fqdns)

  zone_id = local.zone_id
  name    = trimsuffix(local.validation_o[each.key].resource_record_name, ".")
  type    = local.validation_o[each.key].resource_record_type
  content = trimsuffix(local.validation_o[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} dev (terraform, nitrite.infra)"
}

resource "aws_acm_certificate_validation" "dev" {
  certificate_arn         = aws_acm_certificate.dev.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation : r.name]

  timeouts {
    create = "30m"
  }
}

# ---- silicon (backoffice) on dev: its OWN certificate, like staging's backoffice_staging in terraform/cluster/acm.tf ----
# Its Ingress (on main) is merged only AFTER this is ISSUED.
resource "aws_acm_certificate" "backoffice" {
  domain_name       = local.backoffice_fqdn
  validation_method = "DNS"

  tags = { Name = "${local.cluster_name}-backoffice-dev" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "cloudflare_dns_record" "acm_validation_backoffice" {
  for_each = toset([local.backoffice_fqdn])

  zone_id = local.zone_id
  name    = trimsuffix(one(aws_acm_certificate.backoffice.domain_validation_options).resource_record_name, ".")
  type    = one(aws_acm_certificate.backoffice.domain_validation_options).resource_record_type
  content = trimsuffix(one(aws_acm_certificate.backoffice.domain_validation_options).resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} backoffice dev (terraform, nitrite.infra)"
}

resource "aws_acm_certificate_validation" "backoffice" {
  certificate_arn         = aws_acm_certificate.backoffice.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation_backoffice : r.name]

  timeouts {
    create = "30m"
  }
}

# ---- the key for dev's sign-in codes -------------------------------------------------------------------------------
# Like aws_iam_user.logto_ses in terraform/cluster/ses.tf: ONLY ses:SendEmail, and only with From = the one sender.
# The identity itself stays in terraform/cluster. The key goes into the Secret nitrite-dev/lithium-email by
# `scripts/dev-env mail-secret` (a pipe: never printed, never in git).
resource "aws_iam_user" "logto_ses" {
  name = "${local.cluster_name}-lithium-ses-dev"
  tags = {
    "durian.cloud/service" = "lithium"
    "durian.cloud/module"  = "email"
  }
}

data "aws_iam_policy_document" "logto_ses" {
  statement {
    actions = ["ses:SendEmail"]
    # identity/* (not just the domain): in the sandbox SES also authorises the RECIPIENT identity. The From condition pins the sender.
    resources = ["arn:${data.aws_partition.current.partition}:ses:${var.region}:${local.account_id}:identity/*"]
    condition {
      test     = "StringEquals"
      variable = "ses:FromAddress"
      values   = [var.email_from]
    }
  }
}

resource "aws_iam_user_policy" "logto_ses" {
  name   = "ses-send"
  user   = aws_iam_user.logto_ses.name
  policy = data.aws_iam_policy_document.logto_ses.json
}

resource "aws_iam_access_key" "logto_ses" {
  user = aws_iam_user.logto_ses.name
}
