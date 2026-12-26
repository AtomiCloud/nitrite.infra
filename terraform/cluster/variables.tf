variable "region" {
  description = "AWS region. ap-southeast-1 = Singapore, next to JB/Woodlands."
  type        = string
  default     = "ap-southeast-1"
}

variable "landscape" {
  description = "DurianCloud landscape (LPSM L). raichu = production, Singapore. See docs/DECISIONS.md D1."
  type        = string
  default     = "raichu"
}

variable "mark" {
  description = "DurianCloud cluster mark. Cluster = landscape x mark. Must not be 'ruby' (BunnyBooker) or 'opal' (DOKS). OWNER DECISION, see docs/DECISIONS.md D2."
  type        = string
  default     = "emerald"

  validation {
    condition     = !contains(["ruby", "opal"], var.mark)
    error_message = "mark 'ruby' is BunnyBooker production and 'opal' is the DOKS mark; pick another."
  }
}

variable "platform" {
  description = "DurianCloud platform (LPSM P). SnatcherSeal's technical code."
  type        = string
  default     = "nitrite"
}

variable "kubernetes_version" {
  description = "EKS Kubernetes version. 1.37 is the newest EKS standard-support version on 2026-12-15."
  type        = string
  default     = "1.37"
}

variable "vpc_cidr" {
  description = "VPC CIDR. Chosen so it does not overlap common DurianCloud/BunnyBooker ranges; change before first apply if it clashes with anything you plan to peer."
  type        = string
  default     = "10.80.0.0/16"
}

variable "az_count" {
  description = "Number of AZs. EKS needs at least 2."
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2
    error_message = "EKS requires subnets in at least two AZs."
  }
}

variable "primary_az" {
  description = "The ONE AZ that runs everything that costs money per AZ: worker nodes (gitops/platform/nodes), EBS volumes (StorageClass gp3) and the NAT gateway. The second AZ only holds the subnets EKS and the ALB require (free). Owner order 2026-12-18: single AZ, no cross-AZ cost. docs/plans/single-az.md."
  type        = string
  default     = "ap-southeast-1b"
}

variable "public_access_cidrs" {
  description = "CIDRs that may reach the public EKS API endpoint. Auth is still IAM. Narrow to your own IPs when known."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "control_plane_log_types" {
  description = "EKS control-plane log types sent to CloudWatch. Empty = off (saves money)."
  type        = list(string)
  default     = []
}

variable "brand_domain" {
  description = "SnatcherSeal brand zone (Cloudflare, AtomiCloud account). Owner decision D5."
  type        = string
  default     = "snatcherseal.com"
}

variable "brand_hostnames" {
  description = "Public names on the brand ACM certificate, relative to brand_domain. \"\" = the apex. The DNS records themselves come from external-dns (Ingress hosts)."
  type        = map(string)
  default = {
    site = ""     # argon (SnatcherSeal site)
    www  = "www"  # 301 -> apex (argon chart redirect Ingress)
    auth = "auth" # lithium / Logto
    api  = "api"  # zinc
  }
}

variable "backoffice_staging_hostname" {
  description = "STAGING name of silicon (the staff site), relative to brand_domain. On its OWN ACM certificate (acm.tf), so no existing certificate changes. The DNS record comes from external-dns (its Ingress host)."
  type        = string
  default     = "backoffice.staging"
  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)*\\.staging$", var.backoffice_staging_hostname))
    error_message = "backoffice_staging_hostname must end in .staging (it is a staging name; the apex and prod names are not allowed)."
  }
}

variable "backoffice_hostname" {
  description = "PROD name of silicon (the staff site), relative to brand_domain. On its OWN ACM certificate (acm.tf), so the brand certificate the ALB uses never changes. The DNS record comes from external-dns (its Ingress host)."
  type        = string
  default     = "backoffice"
  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.backoffice_hostname)) && !contains(concat(values(var.brand_hostnames), values(var.staging_hostnames), ["www", var.grafana_hostname]), var.backoffice_hostname)
    error_message = "backoffice_hostname must be one plain name that no site uses (never the apex, www, auth, api or grafana)."
  }
}

variable "grafana_hostname" {
  description = "Public name of Grafana (monitoring), relative to brand_domain. On its OWN ACM certificate (acm.tf). The DNS record comes from external-dns (its Ingress host)."
  type        = string
  default     = "grafana"
  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.grafana_hostname)) && !contains(concat(values(var.brand_hostnames), values(var.staging_hostnames), ["www"]), var.grafana_hostname)
    error_message = "grafana_hostname must be one plain name that no site uses (never the apex, www, auth or api)."
  }
}

variable "staging_hostnames" {
  description = "STAGING public names (namespace nitrite-staging), relative to brand_domain. On their OWN ACM certificate (acm.tf), so the prod certificate never changes. DNS records come from external-dns (Ingress hosts)."
  type        = map(string)
  default = {
    site = "staging"      # argon (staging site)
    auth = "auth.staging" # lithium / Logto (staging)
    api  = "api.staging"  # zinc (staging)
  }
  validation {
    condition     = alltrue([for h in values(var.staging_hostnames) : h != ""])
    error_message = "staging_hostnames may not contain the apex (\"\"): that name belongs to prod."
  }
}

variable "alias_domain" {
  description = "DurianCloud LPSM alias base, e.g. raichu.cluster.durian.cloud. Empty = no alias certificate. Its validation records go in the durian.cloud zone by hand (the Cloudflare token only covers the brand zone)."
  type        = string
  default     = ""
}

variable "alias_hostnames" {
  description = "LPSM alias names relative to alias_domain (<module>.<service>.<platform>)."
  type        = list(string)
  default = [
    "web.argon.nitrite",
    "auth.lithium.nitrite",
    "api.zinc.nitrite",
  ]
}

variable "bucket_prefix" {
  description = "Prefix for the store/backup bucket names. Fixed (no account id) so the names can live in the public gitops values. Change it if a name is already taken."
  type        = string
  default     = "snatcherseal-nitrite-raichu"
}

variable "ticket_retention_days" {
  description = "Days to keep ticket PDFs in the store bucket. 0 = forever."
  type        = number
  default     = 0
}

variable "backup_retention_days" {
  description = "Days to keep Postgres base backups + WAL in the backup bucket."
  type        = number
  default     = 30
}

variable "staging_backup_retention_days" {
  description = "Days to keep STAGING Postgres base backups + WAL (current objects) in the staging backup bucket."
  type        = number
  default     = 14
}

variable "staging_backup_noncurrent_days" {
  description = "Days to keep OLD VERSIONS in the staging backup bucket (3 = three days of history)."
  type        = number
  default     = 3
}

variable "force_destroy_data" {
  description = "Final teardown only: allow terraform to empty and delete the store/backup buckets. Also requires removing the prevent_destroy blocks (RUNBOOK step 10 phase B)."
  type        = bool
  default     = false
}

variable "cluster_admin_arns" {
  description = "Extra IAM principals (users/roles) that get cluster-admin through EKS access entries, so someone other than the creator can run terraform/platform and kubectl. Do NOT list the IAM identity that created the cluster (it already has an entry). ARNs hold the account id: set this in the gitignored terraform.tfvars, never in git."
  type        = list(string)
  default     = []
}
