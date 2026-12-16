output "argocd_namespace" {
  value = helm_release.argocd.namespace
}

output "argocd_ui" {
  description = "No public endpoint. Both commands go through scripts/ss (it selects the repo's .kube/config). Read the password in your own terminal, never in chat."
  value = {
    port_forward = "scripts/ss kubectl -n argocd port-forward svc/argocd-server 8080:80"
    password     = "scripts/ss kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d"
  }
}
