terraform {
  required_version = ">= 1.11.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.30"
    }
  }

  # Partial config: the values come from terraform/cluster/backend.hcl, which
  # RUNBOOK step 3 writes from the bootstrap outputs (it holds the account id,
  # so it is gitignored).
  backend "s3" {}
}

provider "aws" {
  region = var.region

  # Every resource gets the LPSM coordinate + cluster identity. Resources that
  # belong to one service/module add durian.cloud/service and /module on top.
  default_tags {
    tags = local.base_tags
  }
}

# Token comes from CLOUDFLARE_API_TOKEN (scripts/aws-env maps it from
# fy secret SNATCHERSEAL_CLOUDFLARE_DNS_TOKEN). Nothing configured here.
provider "cloudflare" {}
