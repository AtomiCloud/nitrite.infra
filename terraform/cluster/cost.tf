# Cost guard for the node cap (gitops/platform/nodes/nodepool.yaml, docs/COST.md
# "Peak size and the node cap").
#
#   cap      the NodePool limit (32 vCPU) is what STOPS a runaway.
#   quota    AWS allows this account only 16 on-demand vCPU in the region by
#            default, below the cap: Karpenter would hit it first and pods would
#            wait. The request below raises it (AWS may take hours to approve).
#   budgets  mail when spend is above plan. They only warn, they stop nothing.
#
# The bill is paid from credits, so net cost is ~0: the budgets EXCLUDE credits
# and refunds, or they would never fire. AWS refreshes budget data a few times a
# day, so an alert can come up to about a day after the spend.
#
# Rollback note: removing the quota resource only drops it from state. AWS does
# not lower the quota.

variable "cost_alarm_emails" {
  description = "Who gets the cost alarm mails. Personal addresses: set them in the gitignored terraform.tfvars, never commit. Empty = the budgets exist but mail nobody (the plan warns)."
  type        = set(string)
  default     = []
  validation {
    condition     = length(var.cost_alarm_emails) <= 10 && alltrue([for e in var.cost_alarm_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "cost_alarm_emails takes at most 10 email addresses (AWS limit per notification)."
  }
}

variable "daily_cost_alarm_usd" {
  description = "Alarm when one day costs more than this, before credits. Peak size is about $17.5 a day."
  type        = number
  default     = 20
}

variable "monthly_cost_alarm_usd" {
  description = "Alarm when a month costs, or is forecast to cost, more than this, before credits. Peak size is about $530, plus about $32 per full ticket release."
  type        = number
  default     = 600
}

variable "on_demand_vcpu_quota" {
  description = "EC2 quota for running on-demand standard (A,C,D,H,I,M,R,T,Z) vCPU in this region. Must be at least the NodePool cpu limit; the rest is room for a node replacement (gitops/node-cap.test.ts checks it)."
  type        = number
  default     = 40
}

resource "aws_servicequotas_service_quota" "on_demand_vcpu" {
  service_code = "ec2"
  quota_code   = "L-1216C47A" # Running On-Demand Standard instances
  value        = var.on_demand_vcpu_quota
}

locals {
  cost_budgets = {
    daily = {
      unit   = "DAILY"
      amount = var.daily_cost_alarm_usd
      on     = ["ACTUAL"] # AWS has no forecast alert for daily budgets
    }
    monthly = {
      unit   = "MONTHLY"
      amount = var.monthly_cost_alarm_usd
      on     = ["ACTUAL", "FORECASTED"]
    }
  }
}

resource "aws_budgets_budget" "cost" {
  for_each = local.cost_budgets

  name         = "${local.cluster_name}-${each.key}"
  budget_type  = "COST"
  time_unit    = each.value.unit
  limit_amount = tostring(each.value.amount)
  limit_unit   = "USD"

  cost_types {
    include_credit = false
    include_refund = false
  }

  # AWS refuses a notification without a subscriber.
  dynamic "notification" {
    for_each = length(var.cost_alarm_emails) > 0 ? toset(each.value.on) : toset([])
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = 100
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value
      subscriber_email_addresses = var.cost_alarm_emails
    }
  }
}

check "cost_alarm_has_a_reader" {
  assert {
    condition     = length(var.cost_alarm_emails) > 0
    error_message = "cost_alarm_emails is empty: the cost budgets mail nobody. Set it in the gitignored terraform/cluster/terraform.tfvars (applying without that file also REMOVES the alarms)."
  }
}
