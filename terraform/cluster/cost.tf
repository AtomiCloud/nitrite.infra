# Cost guard for the node cap (gitops/platform/nodes/nodepool.yaml, docs/COST.md
# "Peak size and the node cap").
#
#   cap      the NodePool cpu limit is the main brake on a runaway.
#   quota    AWS's own limit on on-demand vCPU for this account and region. It
#            is 16, the same as the cap. If it is ever below the cap, Karpenter
#            hits it first and pods wait. Raises are requested by hand
#            (RUNBOOK "Day-2"). Terraform only READS the live value: the
#            provider's quota RESOURCE would file its own request, show a clean
#            plan while AWS is still deciding, and ask again after a refusal.
#   budgets  mail when spend passes a fixed line. They stop nothing, and slow
#            growth below the line (e.g. one extra node all month) stays silent.
#
# The bill is paid from credits, so net cost is ~0: the budgets EXCLUDE credits
# and refunds, or they would never fire. AWS refreshes budget data a few times a
# day, so an alert can come a day or more after the spend.

variable "cost_alarm_emails" {
  description = "Who gets the cost alarm mails. REQUIRED, no default on purpose: a checkout without it must stop, not drop the alarms. The owner chooses the address. Set it in the gitignored terraform.tfvars, never commit."
  type        = set(string)
  validation {
    condition     = length(var.cost_alarm_emails) >= 1 && length(var.cost_alarm_emails) <= 10 && alltrue([for e in var.cost_alarm_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "cost_alarm_emails needs 1 to 10 email addresses (10 is the AWS limit per notification)."
  }
}

variable "daily_cost_alarm_usd" {
  description = "Alarm when one day costs more than this, before credits. Today is about $11.3 a day; the on-demand cap full all day is about $17.4, plus spot nodes and CPU credits."
  type        = number
  default     = 18
}

variable "monthly_cost_alarm_usd" {
  description = "Alarm when a month costs, or is forecast to cost, more than this, before credits. Today is about $345; the on-demand cap full all month is about $530."
  type        = number
  default     = 500
}

check "on_demand_vcpu_quota" {
  # Inside the check on purpose: if the quota API fails, that is a warning too,
  # not an error that blocks every cluster plan.
  data "aws_servicequotas_service_quota" "on_demand_vcpu" {
    service_code = "ec2"
    quota_code   = "L-1216C47A" # Running On-Demand Standard instances
  }

  assert {
    condition     = data.aws_servicequotas_service_quota.on_demand_vcpu.value >= local.node_cap_vcpu
    error_message = "AWS allows only ${data.aws_servicequotas_service_quota.on_demand_vcpu.value} on-demand vCPU here, the node cap is ${local.node_cap_vcpu}: the cap is out of reach and pods will wait at peak. See RUNBOOK \"Day-2\", row \"Node cap\"."
  }
}

locals {
  # The one source of the cap. Read here so the warning below follows it.
  node_cap_vcpu = tonumber(yamldecode(file("${path.module}/../../gitops/platform/nodes/nodepool.yaml")).spec.limits.cpu)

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
