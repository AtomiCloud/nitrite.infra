data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition

  # DurianCloud names: a physical cluster is <landscape>-<mark> (e.g. raichu-emerald).
  # Its own VPC carries the same name (own-VPC-per-cluster, cluster-vpc.md).
  cluster_name = "${var.landscape}-${var.mark}"

  azs = slice(data.aws_availability_zones.available.names, 0, var.az_count)
  # Index of var.primary_az in azs (-1 if absent: the NAT precondition stops that).
  primary_az_index = contains(local.azs, var.primary_az) ? index(local.azs, var.primary_az) : -1

  # /24 public (LB + NAT only), /20 private (Auto Mode nodes AND pods take VPC IPs).
  public_subnet_cidrs  = [for i in range(var.az_count) : cidrsubnet(var.vpc_cidr, 8, i)]     # 10.80.0.0/24, 10.80.1.0/24
  private_subnet_cidrs = [for i in range(var.az_count) : cidrsubnet(var.vpc_cidr, 4, i + 1)] # 10.80.16.0/20, 10.80.32.0/20

  base_tags = {
    "durian.cloud/landscape"  = var.landscape
    "durian.cloud/platform"   = var.platform
    "durian.cloud/mark"       = var.mark
    "durian.cloud/cluster"    = local.cluster_name
    "durian.cloud/managed-by" = "terraform"
    "durian.cloud/stack"      = "cluster"
  }

  # Tags for resources that belong to one LPSM service/module.
  svc_tags = {
    for k, v in {
      ticketstore = { service = "zinc", module = "ticketstore" }
      backup      = { service = "infra", module = "backup" }
      } : k => {
      "durian.cloud/service" = v.service
      "durian.cloud/module"  = v.module
    }
  }

  # Namespace every SnatcherSeal workload runs in (one platform = one namespace,
  # same as DurianCloud's per-platform namespace on a shared cluster).
  # PROD = var.platform ("nitrite"); STAGING = "<platform>-staging" (D19).
  app_namespace     = var.platform
  staging_namespace = "${var.platform}-staging"
}
