output "hosts" {
  value = local.dev_fqdns
}

output "certificate_status" {
  value = aws_acm_certificate.dev.status
}

output "backoffice_certificate_status" {
  value = aws_acm_certificate.backoffice.status
}

# Never printed by a plain `terraform output`; read only by `scripts/dev-env mail-secret`.
output "ses_access_key_id" {
  value     = aws_iam_access_key.logto_ses.id
  sensitive = true
}

output "ses_secret_access_key" {
  value     = aws_iam_access_key.logto_ses.secret
  sensitive = true
}
