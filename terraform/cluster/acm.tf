# TLS for the shared ALB: ACM certificates (free, auto-renewing).
#
#   brand  snatcherseal.com, www., auth., api.  -> validated automatically
#          through Cloudflare (dns.tf), apply waits until ISSUED.
#   staging  staging., auth.staging., api.staging. (D19) -> its OWN certificate,
#          validated the same way. Kept apart so adding/removing staging never
#          replaces the prod certificate the ALB is using.
#   alias  <module>.<service>.nitrite.raichu.cluster.durian.cloud (optional,
#          var.alias_domain) -> validation CNAMEs added BY HAND in the
#          durian.cloud zone (output alias_acm_validation_records).
#
# The ALB finds the right certificate by hostname (certificate discovery), so
# no certificate ARN (which contains the account id) is written to git.

locals {
  brand_fqdns = [for k, h in var.brand_hostnames : h == "" ? var.brand_domain : "${h}.${var.brand_domain}"]
  # Every name on the brand certificate. The apex is ALWAYS its primary domain,
  # even if no brand_hostnames entry is "" (e.g. site = "app"), so it always
  # needs its own validation record (dns.tf).
  cert_fqdns  = distinct(concat([var.brand_domain], local.brand_fqdns))
  alias_fqdns = var.alias_domain == "" ? [] : [for h in var.alias_hostnames : "${h}.${var.alias_domain}"]
  # Staging names; the site name is the certificate's primary domain.
  staging_fqdns   = [for k, h in var.staging_hostnames : "${h}.${var.brand_domain}"]
  staging_primary = "${var.staging_hostnames["site"]}.${var.brand_domain}"
  # silicon (staff site), staging: ONE name on its own certificate
  backoffice_staging_fqdn = "${var.backoffice_staging_hostname}.${var.brand_domain}"
  # silicon (staff site), prod: ONE name on its own certificate
  backoffice_fqdn = "${var.backoffice_hostname}.${var.brand_domain}"
  # Grafana (monitoring of both environments): ONE name on its own certificate
  grafana_fqdn = "${var.grafana_hostname}.${var.brand_domain}"
}

resource "aws_acm_certificate" "brand" {
  domain_name               = var.brand_domain
  subject_alternative_names = [for f in local.cert_fqdns : f if f != var.brand_domain]
  validation_method         = "DNS"

  tags = { Name = "${local.cluster_name}-brand" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "brand" {
  certificate_arn         = aws_acm_certificate.brand.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation : r.name]

  timeouts {
    create = "30m"
  }
}

resource "aws_acm_certificate" "staging" {
  domain_name               = local.staging_primary
  subject_alternative_names = [for f in local.staging_fqdns : f if f != local.staging_primary]
  validation_method         = "DNS"

  tags = { Name = "${local.cluster_name}-staging" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "staging" {
  certificate_arn         = aws_acm_certificate.staging.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation_staging : r.name]

  timeouts {
    create = "30m"
  }
}

# silicon (backoffice), staging: its OWN certificate, so no existing one changes (the ALB finds it by hostname).
resource "aws_acm_certificate" "backoffice_staging" {
  domain_name       = local.backoffice_staging_fqdn
  validation_method = "DNS"

  tags = { Name = "${local.cluster_name}-backoffice-staging" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "backoffice_staging" {
  certificate_arn         = aws_acm_certificate.backoffice_staging.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation_backoffice_staging : r.name]

  timeouts {
    create = "30m"
  }
}

# silicon (backoffice), prod: its OWN certificate, so the brand certificate does not change (the ALB finds it by hostname).
resource "aws_acm_certificate" "backoffice" {
  domain_name       = local.backoffice_fqdn
  validation_method = "DNS"

  tags = { Name = "${local.cluster_name}-backoffice" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "backoffice" {
  certificate_arn         = aws_acm_certificate.backoffice.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation_backoffice : r.name]

  timeouts {
    create = "30m"
  }
}

# Grafana: its OWN certificate, so no existing one changes (the ALB finds it by hostname).
resource "aws_acm_certificate" "grafana" {
  domain_name       = local.grafana_fqdn
  validation_method = "DNS"

  tags = { Name = "${local.cluster_name}-grafana" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_acm_certificate_validation" "grafana" {
  certificate_arn         = aws_acm_certificate.grafana.arn
  validation_record_fqdns = [for r in cloudflare_dns_record.acm_validation_grafana : r.name]

  timeouts {
    create = "30m"
  }
}

resource "aws_acm_certificate" "alias" {
  count = var.alias_domain == "" ? 0 : 1

  domain_name               = local.alias_fqdns[0]
  subject_alternative_names = slice(local.alias_fqdns, 1, length(local.alias_fqdns))
  validation_method         = "DNS"

  tags = { Name = "${local.cluster_name}-alias" }

  lifecycle {
    create_before_destroy = true
  }
}
