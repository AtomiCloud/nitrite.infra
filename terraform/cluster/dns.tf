# Brand DNS on Cloudflare (zone snatcherseal.com, AtomiCloud account).
# Token: fy secret SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN (Zone:DNS:Edit on this
# zone only), handed to the provider as CLOUDFLARE_API_TOKEN by scripts/aws-env.
# It never appears in git, state or tfvars.

data "cloudflare_zone" "brand" {
  filter = {
    name = var.brand_domain
  }
}

locals {
  cf_zone_id = data.cloudflare_zone.brand.zone_id

  # One validation record per name. (ACM can reuse a record for two names;
  # keying by record name drops the duplicate.)
  acm_validation = {
    for o in aws_acm_certificate.brand.domain_validation_options : o.resource_record_name => {
      type    = o.resource_record_type
      content = trimsuffix(o.resource_record_value, ".")
    }...
  }
}

resource "cloudflare_dns_record" "acm_validation" {
  for_each = local.acm_validation

  zone_id = local.cf_zone_id
  name    = trimsuffix(each.key, ".")
  type    = each.value[0].type
  content = each.value[0].content
  ttl     = 60
  proxied = false
  comment = "ACM validation for ${local.cluster_name} (terraform, nitrite.infra)"
}

# Traffic records: every brand name -> the shared ALB. Created once the ALB
# exists (var.alb_dns_name, RUNBOOK step 10). The apex uses Cloudflare CNAME
# flattening. TTL 60 so a cutover (e.g. to DurianCloud) is quick.
resource "cloudflare_dns_record" "brand" {
  for_each = var.alb_dns_name == "" ? {} : var.brand_hostnames

  zone_id = local.cf_zone_id
  name    = each.value == "" ? var.brand_domain : "${each.value}.${var.brand_domain}"
  type    = "CNAME"
  content = var.alb_dns_name
  ttl     = var.cloudflare_proxied ? 1 : 60 # 1 = automatic (required when proxied)
  proxied = var.cloudflare_proxied
  comment = "SnatcherSeal ${each.key} -> ${local.cluster_name} ALB (terraform, nitrite.infra)"
}
