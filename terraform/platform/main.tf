# Platform stack: the in-cluster bootstrap that used to be hand steps.
#   1. Argo CD (values: gitops/bootstrap/argocd-values.yaml)
#   2. the root Application (gitops/bootstrap/root.yaml)
# Everything after that is GitOps: Argo CD syncs gitops/clusters/raichu-emerald.
#
# Run after terraform/cluster (scripts/up). The cluster is found by NAME, so
# this stack needs no remote-state wiring to terraform/cluster.

data "aws_eks_cluster" "this" {
  name = "${var.landscape}-${var.mark}"
}

locals {
  gitops = "${path.module}/../../gitops/bootstrap"
  root   = yamldecode(file("${local.gitops}/root.yaml"))
}

resource "helm_release" "argocd" {
  name             = "argocd"
  repository       = "https://argoproj.github.io/argo-helm"
  chart            = "argo-cd"
  version          = var.argocd_chart_version
  namespace        = "argocd"
  create_namespace = true

  values = [file("${local.gitops}/argocd-values.yaml")]

  wait    = true
  timeout = 900 # first pods wait for an Auto Mode node
}

# The root Application, from the SAME file a human would kubectl-apply.
# argocd-apps takes the Application spec plus namespace/labels per entry.
resource "helm_release" "root" {
  name       = "argocd-root"
  repository = "https://argoproj.github.io/argo-helm"
  chart      = "argocd-apps"
  version    = var.argocd_apps_chart_version
  namespace  = "argocd"

  values = [yamlencode({
    applications = {
      (local.root.metadata.name) = merge(local.root.spec, {
        namespace        = local.root.metadata.namespace
        additionalLabels = try(local.root.metadata.labels, {})
      })
    }
  })]

  depends_on = [helm_release.argocd]
}
