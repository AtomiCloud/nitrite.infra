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

variable "domain" {
  description = "Public DNS base for SnatcherSeal hostnames. Empty = no ACM certificate yet. OWNER DECISION D5 (e.g. 'raichu.cluster.durian.cloud' or a SnatcherSeal brand domain)."
  type        = string
  default     = ""
}

variable "public_hostnames" {
  description = "Hostnames (relative to var.domain) that get a TLS certificate on the shared ALB. LPSM order: <module>.<service>.<platform>."
  type        = list(string)
  default = [
    "api.zinc.nitrite",
    "web.argon.nitrite",
    "auth.lithium.nitrite",
    # Logto admin console is NOT public: reach it with kubectl port-forward.
  ]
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

variable "force_destroy_data" {
  description = "Final teardown only: allow terraform to empty and delete the store/backup buckets. Also requires removing the prevent_destroy blocks (RUNBOOK step 12 phase B)."
  type        = bool
  default     = false
}
