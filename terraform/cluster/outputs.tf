output "cluster_name" {
  value = aws_eks_cluster.this.name
}

output "cluster_endpoint" {
  value = aws_eks_cluster.this.endpoint
}

output "kubernetes_version" {
  value = aws_eks_cluster.this.version
}

output "region" {
  value = var.region
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "private_subnet_ids" {
  value = aws_subnet.private[*].id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "alb_subnet_cidrs" {
  description = "CIDRs of the public subnets, where the internet-facing ALB (and so zinc's direct peer) lives. Must equal Pii:KnownNetworks in gitops/nitrite/values/zinc.yaml (trusted X-Forwarded-For sources)."
  value       = local.public_subnet_cidrs
}

output "nat_public_ip" {
  description = "All cluster egress leaves from this IP (allow-list it at KTMB/Airwallex/SMTP if ever needed)."
  value       = aws_eip.nat.public_ip
}

output "store_bucket" {
  value = local.all_buckets["store"].name
}

output "backup_bucket" {
  value = local.all_buckets["backup"].name
}

output "ssm_prefix" {
  description = "App secrets live under this SSM Parameter Store path."
  value       = local.ssm_prefix
}

output "staging_store_bucket" {
  value = local.all_buckets["staging_store"].name
}

output "staging_backup_bucket" {
  value = local.all_buckets["staging_backup"].name
}

output "ssm_prefix_staging" {
  description = "STAGING app secrets (namespace nitrite-staging, store aws-ssm-staging)."
  value       = local.ssm_prefix_staging
}

output "brand_certificate_arn" {
  description = "Only for the IngressClassParams fallback (RUNBOOK step 8) if certificate discovery does not work. Never commit it (holds the account id)."
  value       = aws_acm_certificate_validation.brand.certificate_arn
}

output "alias_certificate_arn" {
  value = try(aws_acm_certificate.alias[0].arn, "")
}

output "alias_acm_validation_records" {
  description = "Add these CNAMEs by hand in the durian.cloud zone (Cloudflare AND Route 53) to issue the alias certificate."
  value = try([
    for o in aws_acm_certificate.alias[0].domain_validation_options : {
      name  = o.resource_record_name
      type  = o.resource_record_type
      value = o.resource_record_value
    }
  ], [])
}

output "brand_hostnames" {
  value = local.brand_fqdns
}

output "kubeconfig_command" {
  description = "Derived, not a hand step: scripts/kubeconfig runs this (kubeconfig goes to the gitignored .kube/config)."
  value       = "aws eks update-kubeconfig --region ${var.region} --name ${aws_eks_cluster.this.name} --alias ${aws_eks_cluster.this.name}"
}

output "derived_secrets" {
  description = "MACHINE secrets for SOPS secrets/derived.sops.yaml (scripts/secrets/writeback.ts). Shape must match secrets/derived.dec.yaml.example."
  sensitive   = true
  value = {
    for svc in distinct([for d in local.generated_all : d[0]]) : svc => {
      for k, d in local.generated_all : d[1] => local.generated_values[k] if d[0] == svc
    }
  }
}

output "generated_ssh_public_keys" {
  description = "PUBLIC halves of the generated SSH keys (not secret), by key. staging:quote/DEPLOY_KEY: add it as a READ-ONLY deploy key on the private quote service repo. argocd/REPO_KEY: add it as a READ-ONLY deploy key on the infra repo (AtomiCloud/nitrite.infra)."
  value       = { for k, d in data.tls_public_key.generated : k => trimspace(d.public_key_openssh) }
}

output "prod_ktmb_account" {
  description = "Which KTMB login PROD tin uses (no values). Staging always uses ktmb.*."
  value       = local.ktmb_prod_on ? "ktmb_prod (prod's own account)" : "ktmb (the current account: prod is the test bed until launch; staging KTMB modules must stay off)"
}

output "database_backup_resources" {
  description = "Every S3 resource each database role (prod and staging) may reach: a staging role never names production's backup bucket."
  value = {
    for k in ["zinc_maindb", "lithium_maindb", "zinc_maindb_staging", "lithium_maindb_staging"] :
    k => sort(distinct(flatten([for s in local.pod_roles[k].statements : s.resources])))
  }
}
