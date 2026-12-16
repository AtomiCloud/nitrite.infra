output "state_bucket" {
  description = "S3 bucket that holds the state of every stack (bootstrap, cluster, platform)."
  value       = aws_s3_bucket.state.bucket
}

output "lock_table" {
  description = "DynamoDB table for terraform state locks."
  value       = aws_dynamodb_table.lock.name
}

output "region" {
  value = var.region
}

output "state_keys" {
  description = "State object key per stack. scripts/tf writes the matching gitignored backend.hcl."
  value       = { for s in ["bootstrap", "cluster", "platform"] : s => "${var.platform}/${var.landscape}/${s}.tfstate" }
}

output "sops_kms_key_arn" {
  description = "Optional SOPS KMS key (null unless sops_kms_key = true). Unused: SOPS is age only (D-SOPS-KMS). Holds the account id."
  value       = try(aws_kms_key.sops[0].arn, null)
}
