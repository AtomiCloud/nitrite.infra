# Bootstrap stack: the remote-state bucket + lock table for every stack, and
# the KMS key SOPS encrypts secrets/*.sops.yaml to (next to the age key).
#
# First run keeps LOCAL state; scripts/tf then moves it INTO the bucket it
# just made (key nitrite/raichu/bootstrap.tfstate) via a generated, gitignored
# backend_override.tf, so no state lives only on one laptop. RUNBOOK step 2.

terraform {
  required_version = ">= 1.11.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = local.tags
  }
}

data "aws_caller_identity" "current" {}

locals {
  # LPSM-shaped tags. This stack belongs to the nitrite platform in the raichu
  # landscape; module "tfstate" is the platform's IaC state.
  tags = {
    "durian.cloud/landscape"  = var.landscape
    "durian.cloud/platform"   = var.platform
    "durian.cloud/service"    = "infra"
    "durian.cloud/module"     = "tfstate"
    "durian.cloud/managed-by" = "terraform"
    "durian.cloud/stack"      = "bootstrap"
  }
  # Bucket names are global, so the account id keeps them unique.
  state_bucket = "${var.platform}-${var.landscape}-tfstate-${data.aws_caller_identity.current.account_id}"
  lock_table   = "${var.platform}-${var.landscape}-tflock"
}

resource "aws_s3_bucket" "state" {
  bucket = local.state_bucket
  # Final teardown only (RUNBOOK 10 phase B): lets destroy remove every version.
  force_destroy = var.force_destroy_state
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket                  = aws_s3_bucket.state.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Old state versions are kept 90 days, then expire (pennies).
resource "aws_s3_bucket_lifecycle_configuration" "state" {
  bucket = aws_s3_bucket.state.id
  rule {
    id     = "expire-noncurrent"
    status = "Enabled"
    filter {}
    noncurrent_version_expiration {
      noncurrent_days = 90
    }
  }
}

# DynamoDB lock table (asked for explicitly). Terraform >= 1.11 can also lock
# with an S3 lockfile (`use_lockfile = true`); the cluster backend turns on BOTH,
# so either can be dropped later without a migration.
resource "aws_dynamodb_table" "lock" {
  name         = local.lock_table
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "LockID"

  attribute {
    name = "LockID"
    type = "S"
  }

  point_in_time_recovery {
    enabled = false
  }

  lifecycle {
    prevent_destroy = true
  }
}

# KMS key that SOPS encrypts secrets/*.sops.yaml to, next to the age key
# (secrets/.sops.yaml). Anyone with kms:Decrypt on it in this account can read
# the secrets without the age key. The default key policy hands control to IAM
# in this account. ~$1/month.
resource "aws_kms_key" "sops" {
  description             = "SOPS key for ${var.platform}.infra (${var.landscape}) secrets/*.sops.yaml"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags = {
    "durian.cloud/module" = "sops"
  }
  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "sops" {
  name          = "alias/${var.platform}-${var.landscape}-sops"
  target_key_id = aws_kms_key.sops.key_id
}
