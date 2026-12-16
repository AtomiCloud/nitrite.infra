# EKS Pod Identity (the agent is built into Auto Mode): each in-cluster
# ServiceAccount that needs AWS gets ONE role with ONE narrow policy.
# No node-wide permissions, no static keys inside the cluster.

data "aws_iam_policy_document" "pod_assume" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
  }
}

locals {
  ssm_prefix = "/${var.platform}/${var.landscape}"
  # Cluster-level platform secrets (external-dns token), outside the app tree.
  platform_ssm_prefix = "/platform/${local.cluster_name}"

  pod_roles = {
    # External Secrets: ONE controller + ONE role per secret tree, so a
    # namespace that can write ExternalSecrets can never reach the other tree.
    # (A store prefix alone is not a boundary: ESO's calls use the controller's
    # role.) Each role: Get* on its own prefix only. No ssm:DescribeParameters:
    # it cannot be scoped to a path, and only ESO `find` needs it (never used).
    #   eso               main controller (ns external-secrets): app tree
    #                     /nitrite/raichu, ClusterSecretStore aws-ssm (ns nitrite)
    #   eso_external_dns  scoped controller (ns external-dns, controller class
    #                     external-dns): /platform/<cluster>/external-dns only
    eso = {
      namespace       = "external-secrets"
      service_account = "external-secrets"
      statements      = local.ssm_read_statements[local.ssm_prefix]
    }
    eso_external_dns = {
      namespace       = "external-dns"
      service_account = "external-secrets-dns"
      statements      = local.ssm_read_statements["${local.platform_ssm_prefix}/external-dns"]
    }

    # CNPG instance pods (barman-cloud plugin sidecar): read/write their own
    # prefix in the backup bucket. CNPG names the SA after the Cluster.
    zinc_maindb = {
      namespace       = local.app_namespace
      service_account = "zinc-maindb"
      statements      = local.backup_statements["zinc-maindb"]
    }
    lithium_maindb = {
      namespace       = local.app_namespace
      service_account = "lithium-maindb"
      statements      = local.backup_statements["lithium-maindb"]
    }

    # zinc API + migration: ticket PDFs in the store bucket (default AWS chain).
    zinc_api = {
      namespace       = local.app_namespace
      service_account = "zinc-api"
      statements = [
        {
          actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
          resources = [aws_s3_bucket.this["store"].arn]
        },
        {
          actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
          resources = ["${aws_s3_bucket.this["store"].arn}/*"]
        },
      ]
    }
  }

  ssm_read_statements = {
    for p in [local.ssm_prefix, "${local.platform_ssm_prefix}/external-dns"] : p => [
      {
        actions = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
        resources = [
          "arn:${local.partition}:ssm:${var.region}:${local.account_id}:parameter${p}",
          "arn:${local.partition}:ssm:${var.region}:${local.account_id}:parameter${p}/*",
        ]
      },
      {
        # SecureString with the AWS-managed aws/ssm key, only via SSM.
        actions   = ["kms:Decrypt"]
        resources = ["*"]
        via_ssm   = true
      },
    ]
  }

  backup_statements = {
    for c in ["zinc-maindb", "lithium-maindb"] : c => [
      {
        actions   = ["s3:GetBucketLocation"]
        resources = [aws_s3_bucket.this["backup"].arn]
      },
      {
        # Each database may list only its own prefix. IfExists: barman's
        # HeadBucket check needs s3:ListBucket with NO prefix; a strict StringLike
        # would 403 it and break WAL archiving. Object reads/writes are scoped below.
        actions       = ["s3:ListBucket"]
        resources     = [aws_s3_bucket.this["backup"].arn]
        list_prefixes = ["cnpg/${c}", "cnpg/${c}/*"]
      },
      {
        actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
        resources = ["${aws_s3_bucket.this["backup"].arn}/cnpg/${c}/*"]
      },
    ]
  }
}

data "aws_iam_policy_document" "pod" {
  for_each = local.pod_roles

  dynamic "statement" {
    for_each = each.value.statements
    content {
      actions   = statement.value.actions
      resources = statement.value.resources

      dynamic "condition" {
        for_each = try(statement.value.via_ssm, false) ? [1] : []
        content {
          test     = "StringEquals"
          variable = "kms:ViaService"
          values   = ["ssm.${var.region}.amazonaws.com"]
        }
      }

      dynamic "condition" {
        for_each = try(statement.value.list_prefixes, null) == null ? [] : [1]
        content {
          test     = "StringLikeIfExists"
          variable = "s3:prefix"
          values   = statement.value.list_prefixes
        }
      }
    }
  }
}

resource "aws_iam_role" "pod" {
  for_each = local.pod_roles

  name               = "${local.cluster_name}-${replace(each.key, "_", "-")}"
  assume_role_policy = data.aws_iam_policy_document.pod_assume.json
}

resource "aws_iam_role_policy" "pod" {
  for_each = local.pod_roles

  name   = "access"
  role   = aws_iam_role.pod[each.key].id
  policy = data.aws_iam_policy_document.pod[each.key].json
}

resource "aws_eks_pod_identity_association" "pod" {
  for_each = local.pod_roles

  cluster_name    = aws_eks_cluster.this.name
  namespace       = each.value.namespace
  service_account = each.value.service_account
  role_arn        = aws_iam_role.pod[each.key].arn
}
