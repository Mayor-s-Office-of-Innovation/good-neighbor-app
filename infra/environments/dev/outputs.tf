output "frontend_bucket_name" {
  description = "S3 bucket for frontend assets."
  value       = module.app.frontend_bucket_name
}

output "compliance_letter_bucket_name" {
  description = "S3 bucket for durable compliance-letter PDFs and previews."
  value       = module.app.compliance_letter_bucket_name
}

output "submission_queue_url" {
  description = "SQS queue URL for offline submissions."
  value       = module.app.submission_queue_url
}

output "dynamodb_table_name" {
  description = "Single-table DynamoDB store name (DYNAMO_TABLE)."
  value       = module.app.dynamodb_table_name
}

output "api_url" {
  description = "Base invoke URL of the HTTP API (for the frontend build + /health smoke test)."
  value       = module.app.api_url
}

output "cloudfront_distribution_id" {
  description = "CloudFront distribution id (env-scoped cache invalidation)."
  value       = module.app.cloudfront_distribution_id
}

output "cloudfront_domain_name" {
  description = "CloudFront domain name serving the frontend."
  value       = module.app.cloudfront_domain_name
}

output "frontend_dns_name_servers" {
  description = "Authoritative name servers for the delegated dev.goodneighborsf.org hosted zone."
  value       = aws_route53_zone.frontend_subdomain.name_servers
}

output "admin_frontend_bucket_name" {
  description = "S3 bucket for admin frontend assets."
  value       = module.app.admin_frontend_bucket_name
}

output "admin_cloudfront_distribution_id" {
  description = "CloudFront distribution id for admin frontend cache invalidation."
  value       = module.app.admin_cloudfront_distribution_id
}

output "admin_cloudfront_domain_name" {
  description = "CloudFront domain name serving the admin frontend."
  value       = module.app.admin_cloudfront_domain_name
}

output "admin_cognito_client_id" {
  description = "Cognito app client id for the central admin console."
  value       = module.app.admin_cognito_client_id
}

output "cognito_user_pool_id" {
  description = "Cognito user pool id for admin account management."
  value       = module.app.cognito_user_pool_id
}

output "cognito_managed_login_domain" {
  description = "Cognito managed-login domain for admin OAuth redirects."
  value       = module.app.cognito_managed_login_domain
}

output "city_smtp_relay_secret_arn" {
  description = "Secret container for the City Proofpoint username/password."
  value       = module.app.city_smtp_relay_secret_arn
}

output "mail_manager_ingress_secret_arn" {
  description = "Secret container for the Mail Manager SMTP ingress password."
  value       = module.app.mail_manager_ingress_secret_arn
}

output "mail_manager_ingress_hostname" {
  description = "Authenticated Mail Manager SMTP hostname after relay enablement."
  value       = module.app.mail_manager_ingress_hostname
}

output "mail_manager_ingress_username" {
  description = "Authenticated Mail Manager SMTP username after relay enablement."
  value       = module.app.mail_manager_ingress_username
}

output "sf311_queue_url" {
  value = module.app.sf311_queue_url
}

output "sf311_dlq_url" {
  value = module.app.sf311_dlq_url
}

output "cloudwatch_omni_sign_in_url" {
  description = "CloudWatch Omni sign-in URL for dev; null until enabled."
  value       = module.app.cloudwatch_omni_sign_in_url
}

output "terraform_plan_role_arn" {
  description = "Read-only role for plan-dev.yml; set it as AWS_PLAN_ROLE_ARN in the dev-plan GitHub Environment."
  value       = module.app.terraform_plan_role_arn
}

output "provisioning_client_role_arn" {
  description = "Role ARN to assume when invoking the provisioning API."
  value       = module.app.provisioning_client_role_arn
}

output "provisioning_signing_host" {
  description = "API Gateway origin host used for provisioning SigV4 signatures."
  value       = module.app.provisioning_signing_host
}
