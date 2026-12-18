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
  mock_data "aws_ssm_parameters_by_path" {
    defaults = { names = [] }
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
    condition     = length(aws_ssm_parameter.user) == 6
    error_message = "with no KTMB values, exactly the 3 optional Airwallex parameters (placeholders) are planned, for prod AND staging"
  }
  assert {
    condition     = aws_ssm_parameter.user["staging:zinc/ATOMI_Payment__Airwallex__ClientId"].name == "/nitrite-staging/raichu/zinc/ATOMI_Payment__Airwallex__ClientId" && aws_ssm_parameter.user["zinc/ATOMI_Payment__Airwallex__ClientId"].name == "/nitrite/raichu/zinc/ATOMI_Payment__Airwallex__ClientId"
    error_message = "staging params go under /nitrite-staging/raichu, prod ones stay under /nitrite/raichu"
  }
  assert {
    condition     = length(aws_ssm_parameter.generated) == 10 && aws_ssm_parameter.generated["staging:zinc/ATOMI_Encryption__Secret"].name == "/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret" && aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].name == "/nitrite/raichu/zinc/ATOMI_Encryption__Secret"
    error_message = "staging has its OWN 5 generated keys; the prod keys keep their names (and addresses)"
  }
  assert {
    condition     = aws_acm_certificate.brand.domain_name == "snatcherseal.com" && toset(aws_acm_certificate.brand.subject_alternative_names) == toset(["www.snatcherseal.com", "auth.snatcherseal.com", "api.snatcherseal.com"])
    error_message = "the PROD certificate must not change (adding staging never replaces the cert the ALB uses)"
  }
  assert {
    condition     = aws_acm_certificate.staging.domain_name == "staging.snatcherseal.com" && toset(aws_acm_certificate.staging.subject_alternative_names) == toset(["auth.staging.snatcherseal.com", "api.staging.snatcherseal.com"])
    error_message = "staging names are on their own certificate"
  }
  assert {
    condition     = length(cloudflare_dns_record.acm_validation_staging) == 3 && length(cloudflare_dns_record.acm_validation) == 4
    error_message = "one validation record per staging name, prod's 4 records unchanged"
  }
  assert {
    condition     = aws_eks_pod_identity_association.pod["zinc_api_staging"].namespace == "nitrite-staging" && aws_s3_bucket.this["staging_store"].bucket == "snatcherseal-nitrite-raichu-staging-store"
    error_message = "staging zinc gets its own bucket and Pod Identity in nitrite-staging"
  }
}

run "apex_always_validated" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    brand_hostnames             = { site = "app", www = "www", auth = "auth", api = "api" }
  }
  assert {
    condition     = contains(keys(cloudflare_dns_record.acm_validation), "snatcherseal.com") && length(cloudflare_dns_record.acm_validation) == 5
    error_message = "the apex (certificate primary domain) must always get a validation record"
  }
}

run "partial_derived_fails" {
  command = plan
  variables {
    derived_secrets = { zinc = { encryption_secret = "a0000000000000000000000000000000" } }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "existing_ssm_keys_without_derived_fail" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "handed_over_store_bucket_leaves_config" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    handed_over_buckets         = ["store"]
  }
  assert {
    condition     = keys(aws_s3_bucket.this) == ["backup", "staging_store"] && length(aws_s3_bucket_policy.this) == 2
    error_message = "a handed-over bucket must leave this stack (no re-create after state rm)"
  }
}

run "rotation_of_one_key_plans" {
  command = plan
  variables {
    rotate_generated_secrets = ["argon/LOGTO_COOKIE_SECRET"]
    derived_secrets = {
      zinc          = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000" }
      tin           = { encryptor_key = "c0000000000000000000000000000000" }
      staging_zinc  = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin   = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
    }
  }
}

run "rotating_the_zinc_key_is_refused" {
  command = plan
  variables {
    rotate_generated_secrets = ["zinc/ATOMI_Encryption__Secret"]
  }
  expect_failures = [var.rotate_generated_secrets]
}

run "restore_without_derived_fails" {
  command         = plan
  expect_failures = [aws_ssm_parameter.generated]
}

run "restore_with_derived_plans" {
  command = plan
  variables {
    derived_secrets = {
      zinc          = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000" }
      tin           = { encryptor_key = "c0000000000000000000000000000000" }
      argon         = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc  = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin   = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
    }
  }
}

# D19: staging added to a RUNNING prod. derived.sops.yaml has the 4 prod keys
# (live in SSM), staging keys are new.
run "adding_staging_needs_the_explicit_flag" {
  command = plan
  variables {
    derived_secrets = {
      zinc  = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin   = { encryptor_key = "c0000000000000000000000000000000" }
      argon = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "adding_staging_with_the_flag_mints_only_staging_keys" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc  = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin   = { encryptor_key = "c0000000000000000000000000000000" }
      argon = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].value) == "a0000000000000000000000000000000"
    error_message = "the prod zinc data key must come from derived.sops.yaml, never a new value"
  }
}

# A live STAGING key missing from derived.sops.yaml is refused like a prod one.
run "live_staging_key_missing_from_derived_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc  = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin   = { encryptor_key = "c0000000000000000000000000000000" }
      argon = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "missing_cloudflare_token_fails" {
  command = plan
  variables {
    cloudflare_dns_token        = ""
    allow_new_generated_secrets = true
  }
  expect_failures = [var.cloudflare_dns_token]
}

# ---- KTMB per environment (owner, !A98) ----
# Default (until launch): ktmb_prod.* unset -> prod keeps the current account (test bed).
run "prod_ktmb_falls_back_to_the_current_account" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ktmb_email                  = "staging@example.com"
    ktmb_password               = "staging-pw"
    ktmb_prod_password          = "__UNSET__"
    ktmb_prod_email             = "__UNSET__"
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["tin/KTMB_EMAIL"].value) == "staging@example.com" && nonsensitive(aws_ssm_parameter.user["staging:tin/KTMB_EMAIL"].value) == "staging@example.com"
    error_message = "until ktmb_prod.* is sealed, prod must keep the current account (no outage)"
  }
  assert {
    condition     = startswith(output.prod_ktmb_account, "ktmb (the current account")
    error_message = "the output must say prod uses the current account (test bed until launch)"
  }
}

run "prod_ktmb_switches_when_both_keys_are_sealed" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ktmb_email                  = "staging@example.com"
    ktmb_password               = "staging-pw"
    ktmb_prod_email             = "prod@example.com"
    ktmb_prod_password          = "prod-pw"
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["tin/KTMB_EMAIL"].value) == "prod@example.com" && nonsensitive(aws_ssm_parameter.user["tin/KTMB_PASSWORD"].value) == "prod-pw"
    error_message = "prod tin must use ktmb_prod.* once both are sealed"
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["staging:tin/KTMB_EMAIL"].value) == "staging@example.com" && nonsensitive(aws_ssm_parameter.user["staging:tin/KTMB_PASSWORD"].value) == "staging-pw"
    error_message = "staging tin always uses ktmb.* (the current account)"
  }
}

run "prod_ktmb_half_pair_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ktmb_email                  = "staging@example.com"
    ktmb_password               = "staging-pw"
    ktmb_prod_email             = "prod@example.com"
  }
  expect_failures = [aws_ssm_parameter.user]
}

run "prod_ktmb_same_as_staging_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ktmb_email                  = "staging@example.com"
    ktmb_password               = "staging-pw"
    ktmb_prod_email             = "staging@example.com"
    ktmb_prod_password          = "other-pw"
  }
  expect_failures = [aws_ssm_parameter.user]
}

# zinc PR 36: Pii:ReferenceKey added to RUNNING envs. derived.sops.yaml and SSM
# hold the 8 older keys; the 2 PII keys (prod + staging) are new. The apply needs
# allow_new_generated_secrets=true once, mints ONLY those 2, and every live key
# keeps its derived value.
run "adding_pii_reference_key_needs_the_explicit_flag" {
  command = plan
  variables {
    derived_secrets = {
      zinc          = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin           = { encryptor_key = "c0000000000000000000000000000000" }
      argon         = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc  = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000" }
      staging_tin   = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "adding_pii_reference_key_with_the_flag_keeps_live_keys" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc          = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin           = { encryptor_key = "c0000000000000000000000000000000" }
      argon         = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc  = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000" }
      staging_tin   = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].value) == "a0000000000000000000000000000000" && nonsensitive(aws_ssm_parameter.generated["staging:zinc/ATOMI_Encryption__Secret"].value) == "e0000000000000000000000000000000"
    error_message = "live zinc data keys must come from derived.sops.yaml, never a new value"
  }
  assert {
    condition     = aws_ssm_parameter.generated["zinc/ATOMI_Pii__ReferenceKey"].name == "/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey" && aws_ssm_parameter.generated["staging:zinc/ATOMI_Pii__ReferenceKey"].name == "/nitrite-staging/raichu/zinc/ATOMI_Pii__ReferenceKey"
    error_message = "the PII reference key lands at the path the zinc ExternalSecret reads, per env"
  }
  assert {
    condition     = random_password.generated["zinc/ATOMI_Pii__ReferenceKey"].length >= 64 && random_password.generated["staging:zinc/ATOMI_Pii__ReferenceKey"].length >= 64
    error_message = "Pii:ReferenceKey needs >= 32 random bytes (64 alphanumerics)"
  }
}

# Pii:KnownNetworks in gitops/nitrite/values/zinc.yaml must equal these
# (gitops/environments.test.ts recomputes them from variables.tf).
run "alb_subnet_cidrs_output" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  assert {
    condition     = output.alb_subnet_cidrs == ["10.80.0.0/24", "10.80.1.0/24"]
    error_message = "the ALB (public) subnets moved: update Pii:KnownNetworks in gitops/nitrite/values/zinc.yaml"
  }
}

# Single AZ (docs/plans/single-az.md): the NAT sits in var.primary_az (1b),
# next to the nodes, not in the first AZ.
run "nat_in_primary_az" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  # Known subnet ids at plan time, so the NAT's real subnet_id can be checked.
  override_resource {
    target          = aws_subnet.public[0]
    values          = { id = "subnet-public-1a" }
    override_during = plan
  }
  override_resource {
    target          = aws_subnet.public[1]
    values          = { id = "subnet-public-1b" }
    override_during = plan
  }
  assert {
    condition     = aws_nat_gateway.this.subnet_id == "subnet-public-1b"
    error_message = "the NAT gateway must use the public subnet of ap-southeast-1b, not public[0]"
  }
  assert {
    condition     = local.primary_az_index == 1 && aws_subnet.public[local.primary_az_index].availability_zone == "ap-southeast-1b"
    error_message = "the NAT gateway must be in the public subnet of var.primary_az (ap-southeast-1b)"
  }
}

run "primary_az_outside_the_vpc_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    primary_az                  = "ap-southeast-1c"
  }
  expect_failures = [aws_nat_gateway.this]
}
