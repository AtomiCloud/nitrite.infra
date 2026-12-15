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

output "nat_public_ip" {
  description = "All cluster egress leaves from this IP (allow-list it at KTMB/Airwallex/SMTP if ever needed)."
  value       = aws_eip.nat.public_ip
}

output "store_bucket" {
  value = aws_s3_bucket.this["store"].bucket
}

output "backup_bucket" {
  value = aws_s3_bucket.this["backup"].bucket
}

output "ssm_prefix" {
  description = "App secrets live under this SSM Parameter Store path."
  value       = local.ssm_prefix
}

output "acm_certificate_arn" {
  value = try(aws_acm_certificate.public[0].arn, "")
}

output "acm_validation_records" {
  description = "CNAMEs to create at the DNS provider for var.domain."
  value = try([
    for o in aws_acm_certificate.public[0].domain_validation_options : {
      name  = o.resource_record_name
      type  = o.resource_record_type
      value = o.resource_record_value
    }
  ], [])
}

output "kubeconfig_command" {
  value = "scripts/ss aws eks update-kubeconfig --region ${var.region} --name ${aws_eks_cluster.this.name} --alias ${aws_eks_cluster.this.name}"
}

# Values the gitops layer needs; RUNBOOK step 5 pastes them into
# gitops/cluster-values.yaml (gitignored copy) — none of them are secrets.
output "gitops_values" {
  value = {
    clusterName    = aws_eks_cluster.this.name
    region         = var.region
    landscape      = var.landscape
    mark           = var.mark
    platform       = var.platform
    storeBucket    = aws_s3_bucket.this["store"].bucket
    backupBucket   = aws_s3_bucket.this["backup"].bucket
    ssmPrefix      = local.ssm_prefix
    certificateArn = try(aws_acm_certificate.public[0].arn, "")
  }
}
