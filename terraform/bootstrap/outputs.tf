output "state_bucket" {
  description = "S3 bucket that holds terraform/cluster state."
  value       = aws_s3_bucket.state.bucket
}

output "lock_table" {
  description = "DynamoDB table for terraform state locks."
  value       = aws_dynamodb_table.lock.name
}

output "region" {
  value = var.region
}

# Paste-ready partial backend config for terraform/cluster (RUNBOOK step 3).
output "cluster_backend_hcl" {
  value = <<-EOT
    bucket         = "${aws_s3_bucket.state.bucket}"
    key            = "${var.platform}/${var.landscape}/cluster.tfstate"
    region         = "${var.region}"
    dynamodb_table = "${aws_dynamodb_table.lock.name}"
    use_lockfile   = true
    encrypt        = true
  EOT
}
