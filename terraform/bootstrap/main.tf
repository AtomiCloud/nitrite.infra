# Bootstrap stack: the remote-state bucket and lock table for terraform/cluster.
#
# This stack keeps LOCAL state (terraform/bootstrap/terraform.tfstate, gitignored).
# It owns only two tiny, protected resources; if the local state is lost they can
# be re-adopted with `terraform import`. See RUNBOOK.md step 2.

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
