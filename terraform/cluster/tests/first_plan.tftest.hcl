# Plan-only test with MOCK providers: no cloud calls, no credentials.
# Proves the FIRST plan of a fresh cluster stack works (review finding: ACM
# validation records must not be keyed on values unknown at plan time), and
# that the restore guard and required token behave.
#   terraform -chdir=terraform/cluster init -backend=false && terraform -chdir=terraform/cluster test

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-southeast-1a", "ap-southeast-1b", "ap-southeast-1c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
}
mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  cloudflare_dns_token = "test-token-not-real-0123456789"
}

run "first_build_plans" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  assert {
    condition     = length(cloudflare_dns_record.acm_validation) == 4
    error_message = "expected one ACM validation record per brand name"
  }
  assert {
    condition     = length(aws_ssm_parameter.user) == 10
    error_message = "with no KTMB values, exactly the 10 optional parameters (placeholders) are planned"
  }
}

run "restore_without_derived_fails" {
  command         = plan
  expect_failures = [aws_ssm_parameter.generated]
}

run "restore_with_derived_plans" {
  command = plan
  variables {
    derived_secrets = {
      zinc  = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin   = { encryptor_key = "c0000000000000000000000000000000" }
      argon = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
    }
  }
}

run "missing_cloudflare_token_fails" {
  command = plan
  variables {
    cloudflare_dns_token        = ""
    allow_new_generated_secrets = true
  }
  expect_failures = [var.cloudflare_dns_token]
}
