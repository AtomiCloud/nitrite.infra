# Plan-only test with a MOCK provider: no cloud calls, no credentials.
# D-SOPS-KMS (age only): the bootstrap stack creates NO SOPS KMS key by default.
#   terraform -chdir=terraform/bootstrap init -backend=false && terraform -chdir=terraform/bootstrap test

mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
}

run "no_kms_key_by_default" {
  command = plan
  assert {
    condition     = length(aws_kms_key.sops) == 0 && length(aws_kms_alias.sops) == 0
    error_message = "SOPS is age only (D-SOPS-KMS): no KMS key unless sops_kms_key = true"
  }
  assert {
    condition     = output.sops_kms_key_arn == null
    error_message = "sops_kms_key_arn must be null when the key is off"
  }
}

run "kms_key_only_when_asked" {
  command = plan
  variables {
    sops_kms_key = true
  }
  assert {
    condition     = length(aws_kms_key.sops) == 1
    error_message = "sops_kms_key = true creates exactly one key"
  }
}
