# The node cap (gitops/platform/nodes/nodepool.yaml) only works if AWS lets this
# account run that many on-demand vCPU in the region. Terraform READS the live
# quota and warns in the plan while it is below the cap; pods would wait at peak.
#
# Raises are requested by hand (RUNBOOK "Day-2", row "Node cap"). Not with the
# provider's quota RESOURCE: it files its own request, shows a clean plan while
# AWS is still deciding, and asks again after a refusal.

locals {
  # The one source of the cap.
  node_cap_vcpu = tonumber(yamldecode(file("${path.module}/../../gitops/platform/nodes/nodepool.yaml")).spec.limits.cpu)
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
