# One ACM certificate for every public SnatcherSeal hostname, used by the
# shared ALB (Auto Mode load balancer controller). Free, auto-renewing.
# Only created once var.domain is set (OWNER DECISION D5).
#
# Validation is DNS: `terraform output acm_validation_records` lists the CNAMEs
# to add at whoever serves var.domain (Cloudflare / Route 53 / registrar).
# The certificate stays PENDING_VALIDATION until they exist; that does not
# block the rest of the apply.

locals {
  fqdns = var.domain == "" ? [] : [for h in var.public_hostnames : "${h}.${var.domain}"]
}

resource "aws_acm_certificate" "public" {
  count = var.domain == "" ? 0 : 1

  domain_name               = local.fqdns[0]
  subject_alternative_names = slice(local.fqdns, 1, length(local.fqdns))
  validation_method         = "DNS"

  lifecycle {
    create_before_destroy = true
  }
}
