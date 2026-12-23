# Cost guard for the node cap (gitops/platform/nodes/nodepool.yaml, docs/COST.md
# "Peak size and the node cap").
#
#   cap      the NodePool limit (32 vCPU) is what STOPS a runaway.
#   quota    AWS's own limit on on-demand vCPU for this account and region. It
#            was 16, below the cap: Karpenter hits it first and pods wait. The
#            raise to 40 is requested by hand, once (RUNBOOK "Day-2"). Terraform
#            only READS the live value and warns while it is too low: the
#            provider's quota RESOURCE would file its own request, show a clean
#            plan while AWS is still deciding, and ask again after a refusal.
#   budgets  mail when spend is above plan. They only warn, they stop nothing.
#
# The bill is paid from credits, so net cost is ~0: the budgets EXCLUDE credits
# and refunds, or they would never fire. AWS refreshes budget data a few times a
# day, so an alert can come up to about a day after the spend.

variable "cost_alarm_emails" {
  description = "Who gets the cost alarm mails. REQUIRED, no default on purpose: a checkout without it must stop, not drop the alarms. The owner chooses the address. Set it in the gitignored terraform.tfvars, never commit."
  type        = set(string)
  validation {
    condition     = length(var.cost_alarm_emails) >= 1 && length(var.cost_alarm_emails) <= 10 && alltrue([for e in var.cost_alarm_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "cost_alarm_emails needs 1 to 10 email addresses (10 is the AWS limit per notification)."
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
  description = "The EC2 quota we need for running on-demand standard (A,C,D,H,I,M,R,T,Z) vCPU in this region. Must be at least the NodePool cpu limit; the rest is room for a node replacement (gitops/node-cap.test.ts checks it)."
  type        = number
  default     = 40
}

data "aws_servicequotas_service_quota" "on_demand_vcpu" {
  service_code = "ec2"
  quota_code   = "L-1216C47A" # Running On-Demand Standard instances
}

check "on_demand_vcpu_quota" {
  assert {
    condition     = data.aws_servicequotas_service_quota.on_demand_vcpu.value >= var.on_demand_vcpu_quota
    error_message = "AWS allows only ${data.aws_servicequotas_service_quota.on_demand_vcpu.value} on-demand vCPU here, we need ${var.on_demand_vcpu_quota}: the node cap is out of reach and pods will wait at peak. See RUNBOOK \"Day-2\", row \"Node cap\"."
  }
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

  dynamic "notification" {
    for_each = toset(each.value.on)
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = 100
      threshold_type             = "PERCENTAGE"
      notification_type          = notification.value
      subscriber_email_addresses = var.cost_alarm_emails
    }
  }
}
