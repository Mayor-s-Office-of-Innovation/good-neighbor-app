locals {
  provisioning_vercel_issuer = var.provisioning_vercel_oidc == null ? "" : (
    var.provisioning_vercel_oidc.issuer_mode == "team" ? "oidc.vercel.com/${var.provisioning_vercel_oidc.team}" : "oidc.vercel.com"
  )
  provisioning_vercel_audience = var.provisioning_vercel_oidc == null ? "" : "https://vercel.com/${var.provisioning_vercel_oidc.team}"
  provisioning_vercel_subject  = var.provisioning_vercel_oidc == null ? "" : "owner:${var.provisioning_vercel_oidc.team}:project:${var.provisioning_vercel_oidc.project}:environment:${var.provisioning_vercel_oidc.environment}"


  provisioning_routes = toset([
    "GET /integrations/v1/providers",
    "GET /integrations/v1/programs",
    "GET /integrations/v1/sites",
    "GET /integrations/v1/provider-managers",
    "GET /integrations/v1/site-managers",
    "GET /integrations/v1/operations/{operationId}",
    "POST /integrations/v1/providers",
    "POST /integrations/v1/programs",
    "POST /integrations/v1/sites",
    "POST /integrations/v1/provider-managers",
    "POST /integrations/v1/site-managers",
    "POST /integrations/v1/site-team-invitations",
  ])
}

resource "aws_apigatewayv2_route" "provisioning" {
  for_each = local.provisioning_routes

  api_id             = aws_apigatewayv2_api.http.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.api.id}"
  authorization_type = "AWS_IAM"
}

resource "aws_iam_openid_connect_provider" "provisioning_vercel" {
  count = var.provisioning_vercel_oidc == null ? 0 : 1

  url            = "https://${local.provisioning_vercel_issuer}"
  client_id_list = [local.provisioning_vercel_audience]
  tags           = var.tags
}

resource "aws_iam_role" "provisioning_client" {
  count = length(aws_iam_openid_connect_provider.provisioning_vercel)

  name = "${local.name_prefix}-provisioning"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.provisioning_vercel[0].arn }
      Condition = {
        StringEquals = {
          "${local.provisioning_vercel_issuer}:aud" = local.provisioning_vercel_audience
          "${local.provisioning_vercel_issuer}:sub" = local.provisioning_vercel_subject
        }
      }
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "provisioning_client" {
  count = length(aws_iam_role.provisioning_client)

  name = "invoke-provisioning"
  role = aws_iam_role.provisioning_client[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "execute-api:Invoke"
      Resource = [
        for route in local.provisioning_routes :
        "${aws_apigatewayv2_api.http.execution_arn}/$default/${replace(replace(route, " /", "/"), "{operationId}", "*")}"
      ]
    }]
  })
}

variable "provisioning_vercel_oidc" {
  description = "Exact Vercel team, project, environment, and issuer mode trusted to provision Good Neighbor access. Null disables access."
  type = object({
    team        = string
    project     = string
    environment = string
    issuer_mode = optional(string, "team")
  })
  default = null

  validation {
    condition = var.provisioning_vercel_oidc == null ? true : (
      can(regex("^[a-zA-Z0-9][a-zA-Z0-9_-]*$", var.provisioning_vercel_oidc.team)) &&
      can(regex("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$", var.provisioning_vercel_oidc.project)) &&
      contains(["preview", "production"], var.provisioning_vercel_oidc.environment) &&
      contains(["team", "global"], var.provisioning_vercel_oidc.issuer_mode)
    )
    error_message = "Set exact Vercel team and project slugs, a preview or production environment, and issuer mode team or global."
  }
}

output "provisioning_client_role_arn" {
  description = "Role the configured integration workload assumes for SigV4 requests."
  value       = try(aws_iam_role.provisioning_client[0].arn, null)
}

output "provisioning_signing_host" {
  description = "API Gateway origin host used when signing requests sent through the CloudFront API URL."
  value       = replace(aws_apigatewayv2_api.http.api_endpoint, "https://", "")
}
