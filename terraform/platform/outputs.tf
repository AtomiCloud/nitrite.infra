output "argocd_namespace" {
  value = helm_release.argocd.namespace
}

output "argocd_ui" {
  description = "No public endpoint. Password: read it in your own terminal (never in chat)."
  value       = "scripts/ss kubectl -n argocd port-forward svc/argocd-server 8080:80  # user admin; password: kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d"
}
