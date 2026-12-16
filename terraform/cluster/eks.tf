# EKS Auto Mode cluster. Auto Mode runs Karpenter, the AWS LB controller, the
# EBS CSI driver, VPC CNI, CoreDNS, kube-proxy and the Pod Identity agent for us,
# so there are no node groups, no add-ons and no IRSA/OIDC provider here.

# ---------- IAM: cluster role ----------
data "aws_iam_policy_document" "cluster_assume" {
  statement {
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "cluster" {
  name               = "${local.cluster_name}-eks-cluster"
  assume_role_policy = data.aws_iam_policy_document.cluster_assume.json
}

# Exactly the AWS-managed set EKS Auto Mode requires; nothing custom.
resource "aws_iam_role_policy_attachment" "cluster" {
  for_each = toset([
    "AmazonEKSClusterPolicy",
    "AmazonEKSComputePolicy",
    "AmazonEKSBlockStoragePolicy",
    "AmazonEKSLoadBalancingPolicy",
    "AmazonEKSNetworkingPolicy",
  ])
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/${each.value}"
}

# ---------- IAM: node role (Auto Mode managed instances) ----------
data "aws_iam_policy_document" "node_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "node" {
  name               = "${local.cluster_name}-eks-node"
  assume_role_policy = data.aws_iam_policy_document.node_assume.json
}

resource "aws_iam_role_policy_attachment" "node" {
  for_each = toset([
    "AmazonEKSWorkerNodeMinimalPolicy",
    # Pull-only (not the deprecated ...ReadOnly). Harmless while images live on GHCR.
    "AmazonEC2ContainerRegistryPullOnly",
  ])
  role       = aws_iam_role.node.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/${each.value}"
}

# ---------- Cluster ----------
resource "aws_eks_cluster" "this" {
  name     = local.cluster_name
  version  = var.kubernetes_version
  role_arn = aws_iam_role.cluster.arn

  # Auto Mode requires these to be off: it brings its own networking/storage.
  bootstrap_self_managed_addons = false

  access_config {
    # API-only access entries (no aws-auth ConfigMap). The IAM user that runs
    # `terraform apply` becomes cluster admin; nobody else has access.
    authentication_mode                         = "API"
    bootstrap_cluster_creator_admin_permissions = true
  }

  compute_config {
    enabled = true
    # Only the built-in "system" pool (tainted CriticalAddonsOnly; it also makes
    # EKS create the "default" NodeClass). The built-in general-purpose pool is
    # OFF on purpose: every workload lands on gitops/platform/nodes/nodepool.yaml,
    # which allows cheap burstable types and carries a hard CPU/memory cap.
    node_pools    = ["system"]
    node_role_arn = aws_iam_role.node.arn
  }

  kubernetes_network_config {
    elastic_load_balancing {
      enabled = true
    }
  }

  storage_config {
    block_storage {
      enabled = true
    }
  }

  vpc_config {
    # Control-plane ENIs and Auto Mode nodes live in the private subnets only.
    # Load balancers find the public subnets by their kubernetes.io/role/elb tag.
    subnet_ids              = aws_subnet.private[*].id
    endpoint_private_access = true
    endpoint_public_access  = true
    public_access_cidrs     = var.public_access_cidrs
  }

  # Never slide into EKS extended support (6x the control-plane price).
  upgrade_policy {
    support_type = "STANDARD"
  }

  enabled_cluster_log_types = var.control_plane_log_types

  depends_on = [
    aws_iam_role_policy_attachment.cluster,
    aws_route_table_association.private,
    aws_route.private_nat,
  ]
}

# ---------- Extra cluster admins (optional) ----------
resource "aws_eks_access_entry" "admin" {
  for_each = toset(var.cluster_admin_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
}

resource "aws_eks_access_policy_association" "admin" {
  for_each = toset(var.cluster_admin_arns)

  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
  policy_arn    = "arn:${local.partition}:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [aws_eks_access_entry.admin]
}
