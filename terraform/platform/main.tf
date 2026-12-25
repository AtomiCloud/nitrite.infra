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
  # The address Argo CD reads this repo from (ssh, with the key above). gitops/bootstrap/root.yaml and every Application use
  # the very same string (gitops/argo-repo.test.ts).
  infra_repo = "git@github.com:AtomiCloud/nitrite.infra.git"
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

# Argo CD's READ-ONLY key for THIS repo (it is private). It has to be here, not in gitops: Argo CD starts BEFORE the
# secrets operator, and the root Application below already needs the key. The key is made by terraform/cluster
# (ssm.tf, argocd/REPO_KEY) and lives in SSM; a rotation = rerun cluster, then this stack. Argo CD finds the Secret by
# its label and URL. The URL here MUST be the one in gitops/bootstrap/root.yaml and every Application (a test checks).
data "aws_ssm_parameter" "argocd_repo_key" {
  name            = "/${var.platform}/${var.landscape}/argocd/REPO_KEY"
  with_decryption = true
}

resource "kubernetes_secret_v1" "argocd_repo_infra" {
  metadata {
    name      = "argocd-repo-nitrite-infra"
    namespace = "argocd"
    labels    = { "argocd.argoproj.io/secret-type" = "repository" }
  }
  type = "Opaque"
  data = {
    type          = "git"
    url           = local.infra_repo
    sshPrivateKey = data.aws_ssm_parameter.argocd_repo_key.value
  }

  depends_on = [helm_release.argocd, kubernetes_secret_v1.argocd_repo_infra]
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
