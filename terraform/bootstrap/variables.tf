variable "region" {
  description = "AWS region for the state bucket and lock table."
  type        = string
  default     = "ap-southeast-1"
}

variable "landscape" {
  description = "DurianCloud landscape (LPSM L). raichu = production, Singapore."
  type        = string
  default     = "raichu"
}

variable "platform" {
  description = "DurianCloud platform (LPSM P). SnatcherSeal's technical code."
  type        = string
  default     = "nitrite"
}

variable "force_destroy_state" {
  description = "Final teardown only (RUNBOOK step 10 phase B): allow destroy to empty the state bucket, all versions. Also needs prevent_destroy removed."
  type        = bool
  default     = false
}
