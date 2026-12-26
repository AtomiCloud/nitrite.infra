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
  mock_data "aws_servicequotas_service_quota" {
    defaults = { value = 40 }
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
mock_provider "tls" {}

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
    error_message = "with no KTMB values, exactly the 3 optional Airwallex + 2 optional Google parameters (placeholders) are planned, for prod AND staging"
  }
  assert {
    condition     = aws_ssm_parameter.user["staging:zinc/ATOMI_Payment__Airwallex__ClientId"].name == "/nitrite-staging/raichu/zinc/ATOMI_Payment__Airwallex__ClientId" && aws_ssm_parameter.user["zinc/ATOMI_Payment__Airwallex__ClientId"].name == "/nitrite/raichu/zinc/ATOMI_Payment__Airwallex__ClientId"
    error_message = "staging params go under /nitrite-staging/raichu, prod ones stay under /nitrite/raichu"
  }
  assert {
    condition     = length(aws_ssm_parameter.generated) == 19 && aws_ssm_parameter.generated["staging:zinc/ATOMI_Encryption__Secret"].name == "/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret" && aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].name == "/nitrite/raichu/zinc/ATOMI_Encryption__Secret"
    error_message = "staging has its OWN 10 generated keys (incl. its multi-slot passport key, the 3 quote service keys and silicon's cookie secret), prod has 9 (incl. its own passport key, silicon's cookie secret and the 2 Argo CD read keys); the prod keys keep their names (and addresses)"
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
    condition = (
      aws_acm_certificate.backoffice_staging.domain_name == "backoffice.staging.snatcherseal.com" &&
      length(cloudflare_dns_record.acm_validation_backoffice_staging) == 1 &&
      aws_acm_certificate.staging.domain_name == "staging.snatcherseal.com" &&
      length(cloudflare_dns_record.acm_validation_staging) == 3
    )
    error_message = "silicon (backoffice) staging has its OWN certificate with one name and one record; no existing certificate or record changes"
  }
  assert {
    condition = (
      aws_acm_certificate.backoffice.domain_name == "backoffice.snatcherseal.com" &&
      length(cloudflare_dns_record.acm_validation_backoffice) == 1 &&
      length(cloudflare_dns_record.acm_validation) == 4
    )
    error_message = "silicon (backoffice) prod has its OWN certificate with one name and one record; the brand certificate and its records do not change"
  }
  assert {
    condition = (
      aws_acm_certificate.grafana.domain_name == "grafana.snatcherseal.com" &&
      length(cloudflare_dns_record.acm_validation_grafana) == 1 &&
      length(cloudflare_dns_record.acm_validation) == 4
    )
    error_message = "Grafana has its OWN certificate with one name and one record; the existing ones do not change"
  }
  assert {
    condition = (
      aws_ssm_parameter.generated["staging:silicon/LOGTO_COOKIE_SECRET"].name == "/nitrite-staging/raichu/silicon/LOGTO_COOKIE_SECRET" &&
      random_password.generated["staging:silicon/LOGTO_COOKIE_SECRET"].length == 48 &&
      aws_ssm_parameter.generated["silicon/LOGTO_COOKIE_SECRET"].name == "/nitrite/raichu/silicon/LOGTO_COOKIE_SECRET" &&
      random_password.generated["silicon/LOGTO_COOKIE_SECRET"].length == 48 &&
      length([for k in keys(aws_ssm_parameter.generated) : k if strcontains(k, "silicon/")]) == 2
    )
    error_message = "silicon's cookie secret: one per environment, each in its own tree, its own value (never argon's), 48 characters"
  }
  assert {
    condition = (
      aws_s3_bucket.this["backup"].bucket == "snatcherseal-nitrite-raichu-backup" &&
      aws_s3_bucket.this["staging_backup"].bucket == "snatcherseal-nitrite-raichu-staging-backup" &&
      aws_s3_bucket_lifecycle_configuration.this["backup"].rule[0].noncurrent_version_expiration[0].noncurrent_days == 30 &&
      aws_s3_bucket_lifecycle_configuration.this["backup"].rule[1].expiration[0].days == 30 &&
      aws_s3_bucket_lifecycle_configuration.this["staging_backup"].rule[0].noncurrent_version_expiration[0].noncurrent_days == 3 &&
      aws_s3_bucket_lifecycle_configuration.this["staging_backup"].rule[1].expiration[0].days == 14 &&
      aws_s3_bucket_lifecycle_configuration.this["staging_store"].rule[0].noncurrent_version_expiration[0].noncurrent_days == 30 &&
      length(aws_s3_bucket_lifecycle_configuration.this["staging_store"].rule) == 1
    )
    error_message = "production's buckets keep their retention (backup 30 days, old versions 30); only the staging backup bucket is short (14 days, old versions 3)"
  }
  assert {
    condition = (
      aws_eks_pod_identity_association.pod["zinc_maindb_staging"].namespace == "nitrite-staging" &&
      aws_eks_pod_identity_association.pod["zinc_maindb_staging"].service_account == "zinc-maindb" &&
      aws_eks_pod_identity_association.pod["lithium_maindb_staging"].namespace == "nitrite-staging" &&
      aws_eks_pod_identity_association.pod["lithium_maindb_staging"].service_account == "lithium-maindb" &&
      aws_eks_pod_identity_association.pod["zinc_maindb"].namespace == "nitrite" &&
      aws_eks_pod_identity_association.pod["lithium_maindb"].namespace == "nitrite"
    )
    error_message = "staging's two database roles live in nitrite-staging; prod's two stay in nitrite (same addresses)"
  }
  assert {
    condition = (
      output.database_backup_resources["zinc_maindb"] == tolist(["arn:aws:s3:::snatcherseal-nitrite-raichu-backup", "arn:aws:s3:::snatcherseal-nitrite-raichu-backup/cnpg/zinc-maindb/*"]) &&
      output.database_backup_resources["lithium_maindb"] == tolist(["arn:aws:s3:::snatcherseal-nitrite-raichu-backup", "arn:aws:s3:::snatcherseal-nitrite-raichu-backup/cnpg/lithium-maindb/*"]) &&
      output.database_backup_resources["zinc_maindb_staging"] == tolist(["arn:aws:s3:::snatcherseal-nitrite-raichu-staging-backup", "arn:aws:s3:::snatcherseal-nitrite-raichu-staging-backup/cnpg/zinc-maindb/*"]) &&
      output.database_backup_resources["lithium_maindb_staging"] == tolist(["arn:aws:s3:::snatcherseal-nitrite-raichu-staging-backup", "arn:aws:s3:::snatcherseal-nitrite-raichu-staging-backup/cnpg/lithium-maindb/*"])
    )
    error_message = "a staging database role reaches ONLY the staging backup bucket and only its own prefix; production's roles never name staging"
  }
  assert {
    condition = (
      aws_ssm_parameter.generated["argocd/REPO_KEY"].name == "/nitrite/raichu/argocd/REPO_KEY" &&
      tls_private_key.generated["argocd/REPO_KEY"].algorithm == "ED25519" &&
      aws_ssm_parameter.generated["argocd/REPO_KEY_ZINC"].name == "/nitrite/raichu/argocd/REPO_KEY_ZINC" &&
      alltrue([for k in keys(aws_ssm_parameter.generated) : tls_private_key.generated[k].algorithm == "ED25519" if strcontains(k, "argocd/")]) &&
      toset([for k in keys(aws_ssm_parameter.generated) : k if strcontains(k, "argocd/")]) == toset(["argocd/REPO_KEY", "argocd/REPO_KEY_ZINC"])
    )
    error_message = "Argo CD gets one ed25519 read key per repo it reads (infra, zinc; none for tin, helium, argon: their charts are copies in this repo), all in the PROD tree"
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
    condition     = keys(aws_s3_bucket.this) == ["backup", "staging_backup", "staging_store"] && length(aws_s3_bucket_policy.this) == 3
    error_message = "a handed-over bucket must leave this stack (no re-create after state rm)"
  }
}

run "rotation_of_one_key_plans" {
  command = plan
  variables {
    rotate_generated_secrets = ["argon/LOGTO_COOKIE_SECRET"]
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
      staging_quote   = { quote_token = "t00000000000000000000000000000000000000000000000", db_password = "w000000000000000000000000000000000000000", deploy_key = "not-a-real-key" }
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
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
      staging_quote   = { quote_token = "t00000000000000000000000000000000000000000000000", db_password = "w000000000000000000000000000000000000000", deploy_key = "not-a-real-key" }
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
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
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
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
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

# Email (ses.tf): both envs by default since the owner prod batch (2026-12-21, SES production access granted).
run "email_both_envs_by_default" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  assert {
    condition     = toset(keys(aws_iam_user.logto_ses)) == toset(["prod", "staging"]) && contains(data.aws_iam_policy_document.pod["zinc_api"].statement[0].actions, "ses:SendEmail")
    error_message = "by default BOTH Logtos get an SES key and prod zinc may send"
  }
}

# An env can still be left out of email_envs (e.g. rollback of prod email).
run "email_staging_only" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    email_envs                  = ["staging"]
  }
  assert {
    condition     = keys(aws_iam_user.logto_ses) == ["staging"] && aws_iam_user.logto_ses["staging"].name == "raichu-emerald-lithium-ses-staging"
    error_message = "with email_envs = [staging] only STAGING Logto gets an SES key"
  }
  assert {
    condition     = length(aws_ssm_parameter.logto_ses) == 4 && aws_ssm_parameter.logto_ses["prod:SES_ACCESS_KEY_ID"].value == "__UNSET__" && aws_ssm_parameter.logto_ses["prod:SES_SECRET_ACCESS_KEY"].name == "/nitrite/raichu/lithium/SES_SECRET_ACCESS_KEY" && aws_ssm_parameter.logto_ses["staging:SES_ACCESS_KEY_ID"].name == "/nitrite-staging/raichu/lithium/SES_ACCESS_KEY_ID"
    error_message = "both envs always have the two lithium SES parameters; prod holds the placeholder until it is enabled"
  }
  assert {
    condition     = aws_sesv2_email_identity.brand.email_identity == "snatcherseal.com" && length(cloudflare_dns_record.ses_dkim) == 3 && aws_sesv2_email_identity_mail_from_attributes.brand.mail_from_domain == "mail.snatcherseal.com"
    error_message = "domain identity with 3 DKIM CNAMEs and the mail. MAIL FROM"
  }
  assert {
    condition     = cloudflare_dns_record.dmarc.content == "\"v=DMARC1; p=none; adkim=r; aspf=r\"" && cloudflare_dns_record.ses_mail_from_spf.name == "mail.snatcherseal.com"
    error_message = "DMARC monitor-only; SPF on the MAIL FROM name, never the apex (Lark's)"
  }
  assert {
    condition     = length(aws_sesv2_email_identity.sandbox_recipient) == 0
    error_message = "no sandbox recipients unless set in tfvars"
  }
  assert {
    condition = (
      toset(data.aws_iam_policy_document.logto_ses.statement[0].actions) == toset(["ses:SendEmail"])
      && one(data.aws_iam_policy_document.logto_ses.statement[0].condition).test == "StringEquals"
      && one(data.aws_iam_policy_document.logto_ses.statement[0].condition).variable == "ses:FromAddress"
      && toset(one(data.aws_iam_policy_document.logto_ses.statement[0].condition).values) == toset(["noreply@snatcherseal.com"])
    )
    error_message = "Logto's key may only ses:SendEmail with From = noreply@snatcherseal.com"
  }
  assert {
    condition = (
      toset(data.aws_iam_policy_document.pod["zinc_api_staging"].statement[0].actions) == toset(["ses:SendEmail"])
      && toset(one(data.aws_iam_policy_document.pod["zinc_api_staging"].statement[0].condition).values) == toset(["noreply@snatcherseal.com"])
      && alltrue([for st in data.aws_iam_policy_document.pod["zinc_api"].statement : !contains(st.actions, "ses:SendEmail")])
    )
    error_message = "staging zinc may send (From-pinned); prod zinc may not while prod is not in email_envs"
  }
}

run "email_prod_enabled" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    email_envs                  = ["staging", "prod"]
    dmarc_rua                   = "dmarc@snatcherseal.com"
  }
  assert {
    condition     = toset(keys(aws_iam_user.logto_ses)) == toset(["prod", "staging"]) && aws_iam_user.logto_ses["prod"].name == "raichu-emerald-lithium-ses"
    error_message = "prod gets its own Logto SES user"
  }
  assert {
    condition     = cloudflare_dns_record.dmarc.content == "\"v=DMARC1; p=none; adkim=r; aspf=r; rua=mailto:dmarc@snatcherseal.com\""
    error_message = "rua only when given"
  }
  assert {
    condition     = contains(data.aws_iam_policy_document.pod["zinc_api"].statement[0].actions, "ses:SendEmail")
    error_message = "prod zinc may send once prod is in email_envs"
  }
}

run "email_unknown_env_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    email_envs                  = ["dev"]
  }
  expect_failures = [var.email_envs]
}

run "dkim_zone_cell_prefixed_ok" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ses_dkim_signing_zone       = "a31d.dkim.ap-southeast-1.amazonses.com"
  }
  assert {
    condition     = length(cloudflare_dns_record.ses_dkim) == 3
    error_message = "a cell-prefixed SES signing zone is accepted"
  }
}

run "dkim_zone_must_be_ses" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    ses_dkim_signing_zone       = "example.com"
  }
  expect_failures = [var.ses_dkim_signing_zone]
}

run "google_client_defaults_to_the_placeholder_in_both_trees" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["lithium/GOOGLE_CLIENT_ID"].value) == "__UNSET__" && nonsensitive(aws_ssm_parameter.user["staging:lithium/GOOGLE_CLIENT_SECRET"].value) == "__UNSET__"
    error_message = "unsealed Google client = the placeholder (the provisioner then fails closed), never an empty value"
  }
  assert {
    condition     = aws_ssm_parameter.user["lithium/GOOGLE_CLIENT_ID"].name == "/nitrite/raichu/lithium/GOOGLE_CLIENT_ID" && aws_ssm_parameter.user["staging:lithium/GOOGLE_CLIENT_ID"].name == "/nitrite-staging/raichu/lithium/GOOGLE_CLIENT_ID"
    error_message = "the Google client sits under lithium/ in each env's own SSM tree"
  }
}

run "google_client_sealed_reaches_both_trees" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    google_client_id            = "1234-abc.apps.googleusercontent.com"
    google_client_secret        = "GOCSPX-test"
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["lithium/GOOGLE_CLIENT_ID"].value) == "1234-abc.apps.googleusercontent.com" && nonsensitive(aws_ssm_parameter.user["staging:lithium/GOOGLE_CLIENT_ID"].value) == "1234-abc.apps.googleusercontent.com"
    error_message = "one OAuth client serves both envs: the sealed id lands in both trees"
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.user["lithium/GOOGLE_CLIENT_SECRET"].value) == "GOCSPX-test" && nonsensitive(aws_ssm_parameter.user["staging:lithium/GOOGLE_CLIENT_SECRET"].value) == "GOCSPX-test"
    error_message = "the sealed secret lands in both trees"
  }
}

# zinc PR 51 (multi-slot): Booking:PassportKeySecret added to the RUNNING staging env only.
# derived.sops.yaml and SSM hold every older key; the apply needs the flag once, mints ONLY
# the staging passport key, and every live key keeps its derived value.
run "adding_staging_passport_key_needs_the_explicit_flag" {
  command = plan
  variables {
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "adding_staging_passport_key_with_the_flag_keeps_live_keys" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.generated["staging:zinc/ATOMI_Pii__ReferenceKey"].value) == "q000000000000000000000000000000000000000000000000000000000000000" && nonsensitive(aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].value) == "a0000000000000000000000000000000"
    error_message = "live keys must come from derived.sops.yaml, never a new value"
  }
  assert {
    condition     = aws_ssm_parameter.generated["staging:zinc/ATOMI_Booking__PassportKeySecret"].name == "/nitrite-staging/raichu/zinc/ATOMI_Booking__PassportKeySecret" && aws_ssm_parameter.generated["zinc/ATOMI_Booking__PassportKeySecret"].name == "/nitrite/raichu/zinc/ATOMI_Booking__PassportKeySecret"
    error_message = "each env has its own passport key where its zinc ExternalSecret reads it"
  }
  assert {
    condition     = random_password.generated["staging:zinc/ATOMI_Booking__PassportKeySecret"].length >= 64
    error_message = "Booking:PassportKeySecret needs >= 32 random bytes (64 alphanumerics)"
  }
}

# Internal quote service (gitops/charts/quote), STAGING ONLY: its token, DB password and
# deploy key added to the RUNNING envs. derived.sops.yaml and SSM hold every older key.
run "adding_staging_quote_keys_needs_the_explicit_flag" {
  command = plan
  variables {
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite-staging/raichu/zinc/ATOMI_Booking__PassportKeySecret", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "adding_staging_quote_keys_with_the_flag_keeps_live_keys" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing
    values = { names = ["/nitrite/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/zinc/ATOMI_Encryption__Secret", "/nitrite-staging/raichu/zinc/ATOMI_Payment__Card__EmailTokenKey", "/nitrite-staging/raichu/zinc/ATOMI_Pii__ReferenceKey", "/nitrite-staging/raichu/zinc/ATOMI_Booking__PassportKeySecret", "/nitrite-staging/raichu/tin/ATOMI_ENCRYPTOR__KEY", "/nitrite-staging/raichu/argon/LOGTO_COOKIE_SECRET"] }
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.generated["staging:zinc/ATOMI_Booking__PassportKeySecret"].value) == "k000000000000000000000000000000000000000000000000000000000000000" && nonsensitive(aws_ssm_parameter.generated["zinc/ATOMI_Encryption__Secret"].value) == "a0000000000000000000000000000000"
    error_message = "live keys must come from derived.sops.yaml, never a new value"
  }
  assert {
    condition = (
      aws_ssm_parameter.generated["staging:quote/QUOTE_TOKEN"].name == "/nitrite-staging/raichu/quote/QUOTE_TOKEN" &&
      aws_ssm_parameter.generated["staging:quote/DB_PASSWORD"].name == "/nitrite-staging/raichu/quote/DB_PASSWORD" &&
      aws_ssm_parameter.generated["staging:quote/DEPLOY_KEY"].name == "/nitrite-staging/raichu/quote/DEPLOY_KEY" &&
      length([for k in keys(aws_ssm_parameter.generated) : k if strcontains(k, "quote/")]) == 3 &&
      length([for k in keys(aws_ssm_parameter.generated) : k if strcontains(k, "quote/") && !startswith(k, "staging:")]) == 0
    )
    error_message = "the quote keys land in the STAGING tree only (token, DB password, deploy key); prod has none"
  }
  assert {
    condition     = tls_private_key.generated["staging:quote/DEPLOY_KEY"].algorithm == "ED25519" && random_password.generated["staging:quote/QUOTE_TOKEN"].length >= 48 && random_password.generated["staging:quote/QUOTE_TOKEN"].special == false && random_password.generated["staging:quote/DB_PASSWORD"].special == false
    error_message = "ed25519 deploy key; token >= 48 alphanumerics; no special chars (the DB password goes into a postgres:// URL)"
  }
}

# The SSH deploy key is guarded like every generated key: live in SSM but missing from
# derived.sops.yaml = refused (even with the flag); a named rotation takes the fresh key.
run "live_quote_deploy_key_missing_from_derived_fails" {
  command = plan
  variables {
    allow_new_generated_secrets = true
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
      staging_quote   = { quote_token = "t00000000000000000000000000000000000000000000000", db_password = "w000000000000000000000000000000000000000" }
    }
  }
  override_data {
    target = data.aws_ssm_parameters_by_path.existing_staging
    values = { names = ["/nitrite-staging/raichu/quote/DEPLOY_KEY"] }
  }
  expect_failures = [aws_ssm_parameter.generated]
}

run "rotating_the_quote_deploy_key_takes_the_fresh_key" {
  command = plan
  variables {
    rotate_generated_secrets = ["staging:quote/DEPLOY_KEY"]
    derived_secrets = {
      zinc            = { encryption_secret = "a0000000000000000000000000000000", email_token_key = "b0000000000000000000000000000000", pii_reference_key = "p000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "j000000000000000000000000000000000000000000000000000000000000000" }
      tin             = { encryptor_key = "c0000000000000000000000000000000" }
      argon           = { logto_cookie_secret = "d00000000000000000000000000000000000000000000000" }
      staging_zinc    = { encryption_secret = "e0000000000000000000000000000000", email_token_key = "f0000000000000000000000000000000", pii_reference_key = "q000000000000000000000000000000000000000000000000000000000000000", passport_key_secret = "k000000000000000000000000000000000000000000000000000000000000000" }
      staging_tin     = { encryptor_key = "g0000000000000000000000000000000" }
      staging_argon   = { logto_cookie_secret = "h00000000000000000000000000000000000000000000000" }
      staging_silicon = { logto_cookie_secret = "s00000000000000000000000000000000000000000000000" }
      argocd          = { repo_key = "not-a-real-key", repo_key_zinc = "not-a-real-key" }
      silicon         = { logto_cookie_secret = "l00000000000000000000000000000000000000000000000" }
      staging_quote   = { quote_token = "t00000000000000000000000000000000000000000000000", db_password = "w000000000000000000000000000000000000000", deploy_key = "old-key-from-derived" }
    }
  }
  override_resource {
    target          = tls_private_key.generated
    values          = { private_key_openssh = "fresh-key-from-state" }
    override_during = plan
  }
  assert {
    condition     = nonsensitive(aws_ssm_parameter.generated["staging:quote/DEPLOY_KEY"].value) == "fresh-key-from-state" && nonsensitive(aws_ssm_parameter.generated["staging:quote/QUOTE_TOKEN"].value) == "t00000000000000000000000000000000000000000000000"
    error_message = "a named rotation takes the fresh SSH key; every other key keeps its derived value"
  }
}

run "aws_vcpu_quota_too_low_warns" {
  command = plan
  variables {
    allow_new_generated_secrets = true
  }
  override_data {
    target = data.aws_servicequotas_service_quota.on_demand_vcpu
    values = { value = 31 } # one below the NodePool cap of 32
  }
  expect_failures = [check.on_demand_vcpu_quota]
}
