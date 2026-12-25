# Four buckets, all private, all reached from inside the VPC via the free S3
# gateway endpoint:
#   store          = zinc ticket PDFs (LPSM: nitrite/zinc/ticketstore)
#   backup         = CNPG base backups + WAL (barman-cloud plugin) and ad-hoc pg_dump files
#   staging_store  = STAGING ticket PDFs
#   staging_backup = STAGING CNPG backups + WAL (same setup as prod, short retention; its own bucket so a staging
#                    role can never reach production's backups)

variable "handed_over_buckets" {
  description = "Buckets another stack now owns (DurianCloud imported them; docs/MIGRATION-TO-DURIANCLOUD.md). They leave THIS configuration, so a plan never tries to re-create one after `state rm`. Set it in the SAME reviewed commit as the state rm. Names stay the same, so IAM grants and outputs keep working."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for b in var.handed_over_buckets : contains(["store", "backup", "staging_store", "staging_backup"], b)])
    error_message = "handed_over_buckets may only contain \"store\", \"backup\", \"staging_store\" and \"staging_backup\"."
  }
}

locals {
  all_buckets = {
    store  = { name = "${var.bucket_prefix}-store", tags = local.svc_tags.ticketstore, retention = var.ticket_retention_days, noncurrent_days = 30 }
    backup = { name = "${var.bucket_prefix}-backup", tags = local.svc_tags.backup, retention = var.backup_retention_days, noncurrent_days = 30 }
    # STAGING ticket PDFs (D19), zinc in namespace nitrite-staging only.
    staging_store = { name = "${var.bucket_prefix}-staging-store", tags = merge(local.svc_tags.ticketstore, { "durian.cloud/environment" = "staging" }), retention = var.ticket_retention_days, noncurrent_days = 30 }
    # STAGING Postgres backups: the same setup as production, kept short (3 days of history, owner-approved).
    # Current objects expire after 14 days (if the daily backup fails for a week, the last good one must still be there), old versions after 3.
    staging_backup = { name = "${var.bucket_prefix}-staging-backup", tags = merge(local.svc_tags.backup, { "durian.cloud/environment" = "staging" }), retention = var.staging_backup_retention_days, noncurrent_days = var.staging_backup_noncurrent_days }
  }
  # The buckets THIS stack manages.
  buckets = { for k, b in local.all_buckets : k => b if !contains(var.handed_over_buckets, k) }
  # ARNs by name (not by resource), so they stay valid after a handover.
  bucket_arn = { for k, b in local.all_buckets : k => "arn:${local.partition}:s3:::${b.name}" }
}

resource "aws_s3_bucket" "this" {
  for_each = local.buckets

  bucket = each.value.name
  tags   = each.value.tags

  # Only for the final teardown (RUNBOOK step 10, phase B): lets destroy empty
  # a versioned bucket. Also requires removing prevent_destroy below.
  force_destroy = var.force_destroy_data

  # Ticket PDFs and backups are customer data (staging's are test data, but the same rule keeps it simple): never let a destroy wipe them.
  # Final teardown (RUNBOOK step 10 phase B) removes them deliberately.
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each                = local.buckets
  bucket                  = aws_s3_bucket.this[each.key].id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id

  rule {
    id     = "noncurrent-versions"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = each.value.noncurrent_days
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  dynamic "rule" {
    for_each = each.value.retention > 0 ? [1] : []
    content {
      id     = "expire-current"
      status = "Enabled"
      filter {}
      expiration {
        days = each.value.retention
      }
    }
  }
}

# Deny anything that is not TLS.
data "aws_iam_policy_document" "tls_only" {
  for_each = local.buckets
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]
    # ARNs from the bucket NAMES (same strings): known at plan time, so adding a
    # bucket never shows the other buckets' policies as "updated".
    resources = [
      local.bucket_arn[each.key],
      "${local.bucket_arn[each.key]}/*",
    ]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "this" {
  for_each = local.buckets
  bucket   = aws_s3_bucket.this[each.key].id
  policy   = data.aws_iam_policy_document.tls_only[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.this]
}
