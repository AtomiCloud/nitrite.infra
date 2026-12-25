variable "region" {
  description = "AWS region of the cluster."
  type        = string
  default     = "ap-southeast-1"
}

variable "landscape" {
  description = "DurianCloud landscape (LPSM L)."
  type        = string
  default     = "raichu"
}

variable "platform" {
  description = "DurianCloud platform (LPSM P); the SSM tree /<platform>/<landscape>/ of terraform/cluster."
  type        = string
  default     = "nitrite"
}

variable "mark" {
  description = "DurianCloud cluster mark; must match terraform/cluster."
  type        = string
  default     = "emerald"
}

variable "argocd_chart_version" {
  description = "argo-cd Helm chart version (argo-helm)."
  type        = string
  default     = "10.20.12"
}

variable "argocd_apps_chart_version" {
  description = "argocd-apps Helm chart version (argo-helm); renders the root Application."
  type        = string
  default     = "2.0.10"
}
