# App secrets live in SSM Parameter Store (SecureString, AWS-managed aws/ssm
# key, standard tier = free) under /<platform>/<landscape>/<service>/<ENV_NAME>.
# External Secrets Operator copies them into k8s Secrets. This is the same
# shape as DurianCloud's Infisical folders, so moving is a store swap.
#
# Three kinds of secret (docs/SECRETS.md has the full list):
#   1. GENERATED HERE: random keys nobody needs to know (encryption keys,
#      cookie secrets) and the zinc S3 key. Values exist only in AWS + the
#      encrypted state bucket; never in git, never printed.
#   2. OWNER-SUPPLIED: synced from `fy secret` by scripts/sync-secrets.
#      Terraform never sees them.
#   3. POST-LOGTO: Logto app ids/secrets, written by scripts/put-secret after
#      Logto is up. Terraform never sees them.

# ---------- 1a. random keys ----------
locals {
  generated = {
    # zinc: AES key for data at rest (required at startup).
    "zinc/ATOMI_Encryption__Secret" = 48
    # zinc: HMAC key for "I have updated my card" email links (>= 16 chars).
    "zinc/ATOMI_Payment__Card__EmailTokenKey" = 32
    # tin: key that encrypts FindStore / ReserveDto payloads in the KV stores.
    "tin/ATOMI_ENCRYPTOR__KEY" = 32
    # argon: Logto session cookie (>= 32 chars).
    "argon/LOGTO_COOKIE_SECRET" = 48
  }
}

resource "random_password" "generated" {
  for_each = local.generated

  length  = each.value
  special = false # safe in env vars, URLs and YAML without quoting
}

resource "aws_ssm_parameter" "generated" {
  for_each = local.generated

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = random_password.generated[each.key].result
  tags = {
    "durian.cloud/service" = split("/", each.key)[0]
    "durian.cloud/secret"  = "generated"
  }

  # Losing the zinc encryption key loses data: never let a refactor recreate it.
  lifecycle {
    prevent_destroy = true
    ignore_changes  = [value]
  }
}

# ---------- 1b. zinc ticket-store S3 key ----------
# zinc's BlockStorage client takes a static access key (MinIO-style), so it
# cannot use Pod Identity yet. This IAM user can ONLY touch the store bucket.
# Drop it once zinc reads the default AWS credential chain.
resource "aws_iam_user" "zinc_store" {
  name = "${local.cluster_name}-zinc-ticketstore"
  tags = local.svc_tags.ticketstore
}

data "aws_iam_policy_document" "zinc_store" {
  statement {
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.this["store"].arn]
  }
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.this["store"].arn}/*"]
  }
}

resource "aws_iam_user_policy" "zinc_store" {
  name   = "ticketstore"
  user   = aws_iam_user.zinc_store.name
  policy = data.aws_iam_policy_document.zinc_store.json
}

resource "aws_iam_access_key" "zinc_store" {
  user = aws_iam_user.zinc_store.name
}

resource "aws_ssm_parameter" "zinc_store_key" {
  for_each = {
    "zinc/ATOMI_BlockStorage__MAIN__AccessKey" = aws_iam_access_key.zinc_store.id
    "zinc/ATOMI_BlockStorage__MAIN__SecretKey" = aws_iam_access_key.zinc_store.secret
  }

  name  = "${local.ssm_prefix}/${each.key}"
  type  = "SecureString"
  value = each.value
  tags = {
    "durian.cloud/service" = "zinc"
    "durian.cloud/module"  = "ticketstore"
    "durian.cloud/secret"  = "generated"
  }
}
