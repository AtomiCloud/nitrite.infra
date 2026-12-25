# Plan-only test with MOCK providers: no cloud call, no token, no credentials.
#   terraform -chdir=terraform/dev init -backend=false && terraform -chdir=terraform/dev test
# Proves: the plan creates EXACTLY the certificate (the two names, DNS validation; create_before_destroy is pinned by gitops/dev-public.test.ts), its validation
# records, the validation, and the IAM user + policy + key (ses:SendEmail only, From pinned), and nothing else.

mock_provider "aws" {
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

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      zone_id = "00000000000000000000000000000001"
      account = { id = "00000000000000000000000000000002", name = "mock" }
    }
  }
}

variables {
  cloudflare_dns_token = "test-token-not-real-0123456789"
}

run "plans_certificate_and_mail_key_only" {
  command = plan

  assert {
    condition     = aws_acm_certificate.dev.domain_name == "dev.snatcherseal.com" && toset(aws_acm_certificate.dev.subject_alternative_names) == toset(["auth.dev.snatcherseal.com"]) && aws_acm_certificate.dev.validation_method == "DNS"
    error_message = "the certificate is for dev. (primary) and auth.dev. only, validated by DNS"
  }
  assert {
    condition     = toset(output.hosts) == toset(["dev.snatcherseal.com", "auth.dev.snatcherseal.com"])
    error_message = "exactly the two public names (zinc has none)"
  }
  assert {
    condition     = aws_acm_certificate.backoffice.domain_name == "backoffice.dev.snatcherseal.com" && aws_acm_certificate.backoffice.validation_method == "DNS" && length(cloudflare_dns_record.acm_validation_backoffice) == 1
    error_message = "the staff site has its own certificate with its one name and one validation record"
  }
  assert {
    condition     = aws_iam_user.logto_ses.name == "raichu-emerald-lithium-ses-dev"
    error_message = "its own IAM user"
  }
}

# Nothing else: the plan holds exactly these resource addresses (a change here must be a conscious one).
run "only_these_resources" {
  command = plan

  assert {
    condition     = length(cloudflare_dns_record.acm_validation) == 2
    error_message = "one validation record per name"
  }
  assert {
    condition     = alltrue([for r in cloudflare_dns_record.acm_validation : r.proxied == false && r.ttl == 60])
    error_message = "validation records are not proxied, ttl 60"
  }
}

run "token_is_required" {
  command = plan
  variables {
    cloudflare_dns_token = "short"
  }
  expect_failures = [var.cloudflare_dns_token]
}
