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

# Traffic records (snatcherseal.com, www, auth, api -> the shared ALB) are NOT
# here: external-dns in the cluster writes them from the Ingress hosts
# (gitops/platform/config/external-dns.yaml, same token via SSM). So nobody has
# to copy the ALB name into terraform, and a move to DurianCloud is a
# re-point done by the new cluster's own DNS controller.
