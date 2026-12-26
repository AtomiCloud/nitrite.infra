# Brand DNS on Cloudflare (zone snatcherseal.com, AtomiCloud account).
# Token: SOPS cloudflare.dns_token (Zone:Read + DNS:Edit on this zone only),
# via TF_VAR_cloudflare_dns_token (scripts/tf). Terraform owns only the ACM
# validation records here.

data "cloudflare_zone" "brand" {
  filter = {
    name = var.brand_domain
  }
}

locals {
  cf_zone_id = data.cloudflare_zone.brand.zone_id

  # ACM's validation record NAMES are only known after the certificate exists,
  # so they cannot be for_each keys (the first plan would fail). Key by the
  # CONFIGURED domain names instead and look the record up per domain. Each
  # brand name is a distinct non-wildcard name, so each has its own record.
  brand_dvo              = { for o in aws_acm_certificate.brand.domain_validation_options : o.domain_name => o }
  staging_dvo            = { for o in aws_acm_certificate.staging.domain_validation_options : o.domain_name => o }
  backoffice_staging_dvo = { for o in aws_acm_certificate.backoffice_staging.domain_validation_options : o.domain_name => o }
  backoffice_dvo         = { for o in aws_acm_certificate.backoffice.domain_validation_options : o.domain_name => o }
  grafana_dvo            = { for o in aws_acm_certificate.grafana.domain_validation_options : o.domain_name => o }
}

resource "cloudflare_dns_record" "acm_validation" {
  for_each = toset(local.cert_fqdns)

  zone_id = local.cf_zone_id
  name    = trimsuffix(local.brand_dvo[each.key].resource_record_name, ".")
  type    = local.brand_dvo[each.key].resource_record_type
  content = trimsuffix(local.brand_dvo[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} (terraform, nitrite.infra)"
}

# Staging certificate (D19): its own records, so prod's never change.
resource "cloudflare_dns_record" "acm_validation_staging" {
  for_each = toset(local.staging_fqdns)

  zone_id = local.cf_zone_id
  name    = trimsuffix(local.staging_dvo[each.key].resource_record_name, ".")
  type    = local.staging_dvo[each.key].resource_record_type
  content = trimsuffix(local.staging_dvo[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} staging (terraform, nitrite.infra)"
}

# silicon (backoffice) staging certificate: its own record.
resource "cloudflare_dns_record" "acm_validation_backoffice_staging" {
  for_each = toset([local.backoffice_staging_fqdn])

  zone_id = local.cf_zone_id
  name    = trimsuffix(local.backoffice_staging_dvo[each.key].resource_record_name, ".")
  type    = local.backoffice_staging_dvo[each.key].resource_record_type
  content = trimsuffix(local.backoffice_staging_dvo[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} backoffice staging (terraform, nitrite.infra)"
}

# silicon (backoffice) prod certificate: its own record.
resource "cloudflare_dns_record" "acm_validation_backoffice" {
  for_each = toset([local.backoffice_fqdn])

  zone_id = local.cf_zone_id
  name    = trimsuffix(local.backoffice_dvo[each.key].resource_record_name, ".")
  type    = local.backoffice_dvo[each.key].resource_record_type
  content = trimsuffix(local.backoffice_dvo[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} backoffice (terraform, nitrite.infra)"
}

# Grafana certificate: its own record.
resource "cloudflare_dns_record" "acm_validation_grafana" {
  for_each = toset([local.grafana_fqdn])

  zone_id = local.cf_zone_id
  name    = trimsuffix(local.grafana_dvo[each.key].resource_record_name, ".")
  type    = local.grafana_dvo[each.key].resource_record_type
  content = trimsuffix(local.grafana_dvo[each.key].resource_record_value, ".")
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} grafana (terraform, nitrite.infra)"
}

# Traffic records (snatcherseal.com, www, auth, api -> the shared ALB) are NOT
# here: external-dns in the cluster writes them from the Ingress hosts
# (gitops/platform/config/external-dns.yaml, same token via SSM). So nobody has
# to copy the ALB name into terraform, and a move to DurianCloud is a
# re-point done by the new cluster's own DNS controller.
