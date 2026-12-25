variable "region" {
  description = "AWS region (the cluster's: ap-southeast-1)."
  type        = string
  default     = "ap-southeast-1"
}

variable "landscape" {
  type    = string
  default = "raichu"
}

variable "mark" {
  type    = string
  default = "emerald"
}

variable "platform" {
  type    = string
  default = "nitrite"
}

variable "brand_domain" {
  description = "The zone."
  type        = string
  default     = "snatcherseal.com"
}

variable "dev_hostnames" {
  description = "The two public names of dev. site = argon, auth = Logto. zinc has no public name."
  type        = map(string)
  default = {
    site = "dev"
    auth = "auth.dev"
  }
}

variable "backoffice_hostname" {
  description = "Name of silicon (the staff site) on dev, relative to brand_domain. On its OWN certificate."
  type        = string
  default     = "backoffice.dev"
}

variable "email_from" {
  description = "The one sender dev's Logto may use. Must be the From that terraform/cluster's SES identity already allows."
  type        = string
  default     = "noreply@snatcherseal.com"
}

variable "cloudflare_dns_token" {
  description = "REQUIRED. Cloudflare API token (Zone:Read + DNS:Edit, snatcherseal.com only): the same as terraform/cluster (scripts/tf gives it from SOPS)."
  type        = string
  nullable    = false
  sensitive   = true

  validation {
    condition     = length(var.cloudflare_dns_token) >= 20
    error_message = "cloudflare.dns_token is missing or too short in secrets/secrets.sops.yaml (bun scripts/secrets/import.ts cloudflare)."
  }
}
