# API Gateway v2 HTTP API fronting the api Lambda. One integration for the app
# routes — every key in api_routes targets it, and the Lambda dispatches on
# event.routeKey — plus a second integration for the admin Insights routes,
# which a dedicated DuckDB-carrying Lambda serves (analytics.tf), and a third
# for the anonymous best-effort intakes (intake_routes → the intake Lambda,
# lambda.tf), isolated so PostHog latency never consumes api concurrency, and
# Lambda-free ones for client analytics events and error reports
# (client-events.tf → SQS). Device routes attach the custom device-token
# authorizer (ADR 0010), admin routes attach the Cognito JWT authorizer, and
# only the explicit `route_is_open` bootstrap/health/intake routes are
# anonymous. The route set mirrors backend/scripts/local-api.mjs and
# backend/src/lambda/api.js.

locals {
  api_routes = [
    "POST /site-code",
    # Device bootstrap (Option 4 device auth — docs/adr/0010): open, no authorizer.
    "POST /v1/devices",
    "POST /v1/devices/token:refresh",
    "POST /app/v1/enrollment/redeem",
    "POST /app/v1/manager-access/request",
    "GET /app/v1/device-bindings",
    "POST /app/v1/device-bindings/select",
    # Home Screen session handoff (notes/pwa-session-handoff-plan.md): issue
    # is authorized; redeem is open (listed in route_is_open below).
    "POST /app/v1/session-handoff",
    "DELETE /app/v1/session-handoff",
    "POST /app/v1/session-handoff/redeem",
    "POST /app/v1/manager/staff-grants",
    "GET /app/v1/manager/staff-grants/current",
    "DELETE /app/v1/manager/staff-grants/{grantId}",
    "GET /app/v1/manager/device-bindings",
    "POST /app/v1/manager/device-bindings/{bindingId}/revoke",
    "GET /app/v1/manager/reports/checks",
    "GET /app/v1/manager/reports/tasks",
    "GET /app/v1/manager/reports/task-updates",
    "GET /v1/sites:search",
    # Site config
    "GET /v1/site",
    "GET /v1/site-admin",
    "PATCH /v1/site-admin",
    "GET /v1/provider-sites",
    # Everything below is authorizer-protected (except /health + the intakes).
    "POST /v1/checks",
    "GET /v1/checks",
    "GET /v1/checks:capture-guidance",
    "POST /v1/checks/{checkId}/artifacts:presign",
    "POST /v1/checks/{checkId}/artifacts",
    "DELETE /v1/checks/{checkId}/artifacts/{artifactId}",
    "PATCH /v1/checks/{checkId}/artifacts/{artifactId}/location",
    "POST /v1/checks/{checkId}/complete",
    "GET /v1/checks/{checkId}/artifacts/{artifactId}/media",
    "GET /v1/checks/{checkId}/artifacts/{artifactId}/duplicates",
    "POST /v1/checks:evidence",
    "GET /v1/checks/{checkId}",
    "GET /v1/care-work",
    "POST /v1/care-work",
    "GET /v1/care-work/{workId}",
    "DELETE /v1/care-work/{workId}",
    "POST /v1/care-work/{workId}/photos:presign",
    "GET /v1/care-work/{workId}/photos/{photoId}/media",
    "GET /v1/complaints",
    "POST /v1/complaints",
    "GET /v1/complaints/{complaintId}",
    "DELETE /v1/complaints/{complaintId}",
    "POST /v1/complaints/{complaintId}/analysis:retry",
    "POST /v1/complaints/{complaintId}/artifacts:presign",
    "POST /v1/complaints/{complaintId}/artifacts",
    "DELETE /v1/complaints/{complaintId}/artifacts/{artifactId}",
    "GET /v1/complaints/{complaintId}/artifacts/{artifactId}/media",
    "GET /v1/tasks",
    "GET /v1/home",
    "POST /v1/exceptions",
    "GET /v1/exceptions",
    "GET /v1/exceptions/{exceptionId}",
    "DELETE /v1/exceptions/{exceptionId}",
    "POST /v1/duplicates:batch",
    "POST /v1/tasks/{taskId}/duplicate:separate",
    "GET /v1/tasks/{taskId}/details",
    "GET /v1/checks/{checkId}/artifacts/{artifactId}/conditions/{conditionId}",
    "PATCH /v1/tasks/{taskId}/action",
    "POST /v1/tasks/{taskId}/custom-action",
    "POST /v1/311-requests:batch",
    "POST /v1/tasks/{taskId}/complete",
    "GET /v1/tasks/{taskId}/updates",
    "POST /v1/tasks/{taskId}/updates",
    "POST /v1/tasks/{taskId}/updates/{updateId}/document",
    "POST /v1/tasks/{taskId}/update-media",
    "GET /v1/tasks/{taskId}/311-requests/{srNum}",
    "GET /v1/guidance/pending",
    "POST /v1/assessments:evaluate",
    "GET /v1/assessments/{assessmentId}/guidance",
    "POST /v1/assessments/{assessmentId}/conditions/{conditionId}/answers",
    "POST /v1/checks/{checkId}/artifacts/{artifactId}/conditions/{conditionId}",
    "POST /v1/checks/{checkId}/artifacts/{artifactId}/conditions/{conditionId}/reject",
    "GET /admin/v1/providers",
    "GET /admin/v1/training",
    "POST /admin/v1/training",
    "GET /admin/v1/training/{sessionId}",
    "GET /admin/v1/session",
    "PUT /admin/v1/filters",
    "GET /admin/v1/system-controls",
    "PUT /admin/v1/system-controls",
    "GET /admin/v1/system-status",
    "POST /admin/v1/system-status/recovery",
    "GET /admin/v1/system-status/recovery",
    "GET /admin/v1/system-status/{siteId}/{kind}",
    "GET /admin/v1/system-status/{siteId}/media/{checkId}/{artifactId}",
    "GET /admin/v1/system-status/{siteId}/duplicates/{taskId}",
    "GET /admin/v1/sites/{siteId}/complaints/{complaintId}",
    "GET /admin/v1/sites/{siteId}/record-photos",
    "GET /admin/v1/notifications",
    "PUT /admin/v1/notifications",
    "GET /admin/v1/profile",
    "PUT /admin/v1/profile",
    "GET /admin/v1/policy/draft",
    "PUT /admin/v1/policy/draft",
    "DELETE /admin/v1/policy/draft",
    "POST /admin/v1/policy/draft/reset",
    "POST /admin/v1/policy/draft/start",
    "POST /admin/v1/policy/draft/review-translations",
    "POST /admin/v1/policy/validate",
    "POST /admin/v1/policy/translations",
    "POST /admin/v1/policy/preview",
    "POST /admin/v1/policy/import",
    "POST /admin/v1/policy/releases",
    "GET /admin/v1/policy/releases",
    "GET /admin/v1/policy/releases/{releaseId}",
    "POST /admin/v1/policy/publish",
    "POST /admin/v1/policy/rollback",
    "GET /admin/v1/admin-users",
    "POST /admin/v1/admin-users",
    "POST /admin/v1/admin-users/lookup",
    "PUT /admin/v1/admin-users/{username}/role",
    "POST /admin/v1/admin-users/{username}/suspend",
    "POST /admin/v1/admin-users/{username}/reinstate",
    "POST /admin/v1/admin-users/{username}/reinvite",
    "POST /admin/v1/admin-users/{username}/reset-password",
    "POST /admin/v1/providers",
    "GET /admin/v1/providers/{providerId}",
    "PATCH /admin/v1/providers/{providerId}",
    "DELETE /admin/v1/providers/{providerId}",
    "GET /admin/v1/programs",
    "GET /admin/v1/program-managers",
    "POST /admin/v1/program-managers",
    "PATCH /admin/v1/program-managers/{userId}",
    "GET /admin/v1/oversight-options",
    "POST /admin/v1/oversight-options",
    "POST /admin/v1/address-suggestions",
    "POST /admin/v1/programs",
    "GET /admin/v1/people",
    "POST /admin/v1/people",
    "PATCH /admin/v1/people/{personId}",
    "POST /admin/v1/people/{personId}/archive",
    "POST /admin/v1/people/{personId}/devices:revoke",
    "POST /admin/v1/providers/{providerId}/manager-memberships/{membershipId}/transfer",
    "GET /admin/v1/programs/{programId}",
    "PATCH /admin/v1/programs/{programId}",
    "DELETE /admin/v1/programs/{programId}",
    "POST /admin/v1/programs/{programId}/users",
    "POST /admin/v1/programs/{programId}/users/{userId}/devices:revoke",
    "PATCH /admin/v1/programs/{programId}/users/{userId}",
    "DELETE /admin/v1/programs/{programId}/users/{userId}",
    "POST /admin/v1/providers/{providerId}/programs",
    "POST /admin/v1/providers/{providerId}/sites",
    "GET /admin/v1/sites/{siteId}",
    "POST /admin/v1/sites/{siteId}/reassign",
    "POST /admin/v1/sites/{siteId}/users",
    "DELETE /admin/v1/sites/{siteId}/users/{userId}",
    "PUT /admin/v1/sites/{siteId}/compliance-managers",
    "GET /admin/v1/sites/{siteId}/terms",
    "POST /admin/v1/sites/{siteId}/terms",
    "POST /admin/v1/sites/{siteId}/terms:cancel-change",
    "POST /admin/v1/sites/{siteId}/terms:close",
    "POST /admin/v1/sites/{siteId}/letter:resend",
    "GET /admin/v1/sites/{siteId}/perimeter",
    "PUT /admin/v1/sites/{siteId}/perimeter",
    "PUT /admin/v1/sites/{siteId}/deliberate-311",
    "GET /admin/v1/sites/{siteId}/manager-memberships",
    "POST /admin/v1/sites/{siteId}/manager-memberships",
    "PATCH /admin/v1/sites/{siteId}/manager-memberships/{membershipId}",
    "DELETE /admin/v1/sites/{siteId}/manager-memberships/{membershipId}",
    "GET /admin/v1/sites/{siteId}/grants",
    "POST /admin/v1/sites/{siteId}/manager-grants",
    "DELETE /admin/v1/sites/{siteId}/grants/{grantId}",
    "GET /admin/v1/providers/{providerId}/manager-memberships",
    "POST /admin/v1/providers/{providerId}/manager-memberships",
    "PATCH /admin/v1/providers/{providerId}/manager-memberships/{membershipId}",
    "DELETE /admin/v1/providers/{providerId}/manager-memberships/{membershipId}",
    "POST /admin/v1/providers/{providerId}/manager-memberships/{membershipId}/reinstate",
    "GET /admin/v1/providers/{providerId}/grants",
    "POST /admin/v1/providers/{providerId}/manager-grants",
    "DELETE /admin/v1/providers/{providerId}/grants/{grantId}",
    "POST /admin/v1/providers/{providerId}/manager-enrollments/{enrollmentId}/revoke",
    "POST /admin/v1/site-imports/preview",
    "GET /admin/v1/site-imports",
    "POST /admin/v1/site-imports/{importId}/apply",
    "GET /admin/v1/site-imports/{importId}",
    "GET /admin/v1/site-imports/{importId}/conflicts.csv",
    "PATCH /admin/v1/sites/{siteId}",
    "POST /admin/v1/sites/{siteId}/compliance-letters:presign",
    "DELETE /admin/v1/sites/{siteId}",
    "POST /admin/v1/sites/{siteId}/setup-codes",
    "GET /admin/v1/sites/{siteId}/devices",
    "DELETE /admin/v1/sites/{siteId}/devices/{deviceId}",
    "POST /admin/v1/sites/{siteId}/device-bindings:revoke",
    "POST /admin/v1/sites/{siteId}/device-bindings:revoke-all",
    "POST /admin/v1/sites/{siteId}/device-bindings/{bindingId}/suspend",
    "GET /admin/v1/physical-devices/{physicalDeviceId}",
    "POST /admin/v1/physical-devices/{physicalDeviceId}/revoke",
    "GET /admin/v1/emergency-site-revocations/sites",
    "POST /admin/v1/emergency-site-revocations:preview",
    "POST /admin/v1/emergency-site-revocations",
    "GET /health",
    "GET /v1/311-media",
  ]

  # Admin Insights (ADR 0013): served by aws_lambda_function.analytics_query,
  # never the app api function — DuckDB + a 2 GB footprint stay out of the
  # operational path. analytics-query.test.js fails if this list and
  # reportingRoutes in backend/src/handlers/admin-reporting.js differ.
  analytics_routes = [
    "GET /admin/v1/reporting/overview",
    "GET /admin/v1/reporting/sites/{siteId}",
    "GET /admin/v1/reporting/issues",
    "GET /admin/v1/reporting/issues/{issueId}",
    "GET /admin/v1/reporting/activity",
    "GET /admin/v1/reporting/checks",
    "GET /admin/v1/reporting/checks/{checkId}",
    "GET /admin/v1/reporting/scope-options",
    "POST /admin/v1/reporting/trends",
    "POST /admin/v1/reporting/exports",
    "POST /admin/v1/reports/insights",
    "GET /admin/v1/reports/insights",
    "GET /admin/v1/reports/{jobId}",
    "DELETE /admin/v1/reports/{jobId}",
  ]

  # Best-effort public intakes, served by the intake Lambda (lambda.tf) and
  # always anonymous. backend/src/lambda/intake.js serves this plus
  # POST /v1/client-events and POST /v1/client-errors, which the gateway sends
  # straight to SQS instead (client-events.tf) — the handlers there are the
  # local-dev path and a fallback, not deployed routes.
  intake_routes = [
    "POST /v1/feedback",
  ]

  # Anonymous routes on the main API integration. Device and admin routes
  # select their respective authorizers below.
  route_is_open = {
    "POST /site-code"                     = true
    "POST /v1/devices"                    = true
    "POST /v1/devices/token:refresh"      = true
    "POST /app/v1/enrollment/redeem"      = true
    "POST /app/v1/session-handoff/redeem" = true
    "POST /app/v1/manager-access/request" = true
    "GET /v1/sites:search"                = true
    "GET /v1/311-media"                   = true
    "GET /health"                         = true
  }

  # Route keys are "METHOD /path". Determine admin scope from the path rather
  # than enumerating methods so new PUT/HEAD/etc. admin routes fail closed onto
  # Cognito instead of accidentally receiving the device authorizer.
  route_is_admin = {
    for route in local.api_routes : route => can(regex("^[A-Z]+ /admin/", route))
  }
}

resource "aws_apigatewayv2_authorizer" "admin_jwt" {
  api_id           = aws_apigatewayv2_api.http.id
  name             = "${local.name_prefix}-admin-jwt"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.authorization"]

  jwt_configuration {
    audience = [aws_cognito_user_pool_client.admin.id]
    issuer   = "https://${aws_cognito_user_pool.users.endpoint}"
  }
}

resource "aws_apigatewayv2_api" "http" {
  name          = "${local.name_prefix}-http"
  protocol_type = "HTTP"

  tags = var.tags
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "intake" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.intake.invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "analytics_query" {
  api_id                 = aws_apigatewayv2_api.http.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.analytics_query.invoke_arn
  integration_method     = "POST"
  payload_format_version = "2.0"
}

# Device-token REQUEST authorizer (Option 4 device auth). Verifies the Bearer
# JWT + DEVICE# revocation state (backend/src/lambda/authorizer.js) and injects
# the claim-shaped context handlers read. Identity source = the Authorization
# header, which is also the cache key: a verdict is reused for 60 s per access
# token, so one /today load (dozens of gated calls) runs the authorizer once or
# twice instead of every time (~55 ms warm and 2–3 DynamoDB reads per uncached
# call). The cost is that device revocation, suspension, Site deactivation and
# membership removal take up to 60 s to bite instead of the next request; the
# access token itself still expires after 15 min regardless (ADR 0010).
resource "aws_apigatewayv2_authorizer" "device_token" {
  api_id                            = aws_apigatewayv2_api.http.id
  name                              = "${local.name_prefix}-device-token"
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.authorizer.invoke_arn
  identity_sources                  = ["$request.header.authorization"]
  authorizer_payload_format_version = "2.0"
  # The Lambda returns the payload-v2 SIMPLE response ({ isAuthorized,
  # context }) — without this flag API Gateway expects an IAM policy and
  # rejects the verdict at runtime.
  enable_simple_responses          = true
  authorizer_result_ttl_in_seconds = 60
}

resource "aws_apigatewayv2_route" "routes" {
  # The checkov skip for CKV_AWS_309 applies ONLY to the open routes below
  # (bootstrap + health + best-effort intakes): they are anonymous by design.
  # Every other route attaches the device-token authorizer (Option 4), which
  # satisfies the control — protected routes carry no skip.
  for_each = toset(local.api_routes)

  api_id    = aws_apigatewayv2_api.http.id
  route_key = each.value
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"

  # Open routes skip the authorizer; everything else requires the device token
  # (REQUEST-type Lambda authorizer ⇒ authorization_type CUSTOM — NONE, the
  # default, would ignore authorizer_id and leave the route anonymous).
  # `route_is_open` lists ONLY the anonymous routes; `try(..., false)` treats an
  # unlisted route as protected — a bare map lookup on an absent key is a hard
  # plan-time "Invalid index" error, and the default is fail-closed.
  #checkov:skip=CKV_AWS_309:Open routes only (bootstrap/health/intakes) are anonymous by design; all other routes attach the device-token authorizer.
  authorization_type = try(local.route_is_open[each.value], false) ? null : local.route_is_admin[each.value] ? "JWT" : "CUSTOM"
  authorizer_id      = try(local.route_is_open[each.value], false) ? null : local.route_is_admin[each.value] ? aws_apigatewayv2_authorizer.admin_jwt.id : aws_apigatewayv2_authorizer.device_token.id

  lifecycle {
    precondition {
      condition     = length(regexall("\\{[^}/]+\\}[^/]+", each.value)) == 0
      error_message = "API Gateway path parameters must occupy an entire path segment: ${each.value}"
    }
  }
}

# Admin Insights routes: always the admin JWT authorizer, always the
# analytics-query integration. Kept as a separate resource so the app route
# set above stays a plain list.
resource "aws_apigatewayv2_route" "analytics" {
  for_each = toset(local.analytics_routes)

  api_id             = aws_apigatewayv2_api.http.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.analytics_query.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.admin_jwt.id
}

# Best-effort intakes: anonymous by design (sendBeacon from the field app
# carries no credentials), always the intake integration.
resource "aws_apigatewayv2_route" "intake" {
  #checkov:skip=CKV_AWS_309:Public best-effort intakes (client errors/events, feedback) are anonymous by design; payloads are allowlist-scrubbed and the Lambda's reserved concurrency bounds abuse.
  for_each = toset(local.intake_routes)

  api_id    = aws_apigatewayv2_api.http.id
  route_key = each.value
  target    = "integrations/${aws_apigatewayv2_integration.intake.id}"
}

resource "aws_cloudwatch_log_group" "api_gw" {
  name              = "/aws/apigateway/${local.name_prefix}-http"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.app.arn
  tags              = var.tags
}

# Read each environment's regional account quotas; do not request increases.
data "aws_servicequotas_service_quota" "api_gateway_rate" {
  service_code = "apigateway"
  quota_name   = "Throttle rate"
}

data "aws_servicequotas_service_quota" "api_gateway_burst" {
  service_code = "apigateway"
  quota_name   = "Throttle burst rate"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.http.id
  name        = "$default"
  auto_deploy = true

  # Privacy: the viewer IP ($context.identity.sourceIp) is deliberately NOT
  # logged. Per-caller correlation during investigations uses the device
  # authorizer's pseudonymous subject and site (flat context keys the Lambda
  # authorizer returns) on device routes, and the Cognito user sub from the
  # JWT authorizer's claims on admin routes; each is blank on the other's
  # routes. Unauthenticated routes correlate by requestId.
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_gw.arn
    format = jsonencode({
      requestId       = "$context.requestId"
      sub             = "$context.authorizer.sub"
      siteId          = "$context.authorizer.siteId"
      adminSub        = "$context.authorizer.claims.sub"
      requestTime     = "$context.requestTime"
      httpMethod      = "$context.httpMethod"
      routeKey        = "$context.routeKey"
      status          = "$context.status"
      protocol        = "$context.protocol"
      responseLength  = "$context.responseLength"
      integrationErr  = "$context.integrationErrorMessage"
      integrationStat = "$context.integrationStatus"
    })
  }

  route_settings {
    # API Gateway requires the route to exist before accepting its settings.
    route_key              = aws_apigatewayv2_route.support.route_key
    throttling_burst_limit = 5
    throttling_rate_limit  = 2
  }

  route_settings {
    route_key              = aws_apigatewayv2_route.dashboard_support.route_key
    throttling_burst_limit = 5
    throttling_rate_limit  = 2
  }

  # The queue-backed intakes have no Lambda reservation bounding what reaches
  # them, and the per-IP WAF rules only see CloudFront traffic, so the stage
  # bounds ingress for every caller. Sized far above legitimate traffic (a
  # perimeter check is 15 to 20 event beacons over several minutes; the client
  # caps error reports at 5 per window) and below what five consumers drain
  # (100 bodies per batch). A throttled beacon is dropped; the client never
  # retries telemetry.
  route_settings {
    route_key              = aws_apigatewayv2_route.client_intake["client_events"].route_key
    throttling_burst_limit = 200
    throttling_rate_limit  = 100
  }

  route_settings {
    route_key              = aws_apigatewayv2_route.client_intake["client_errors"].route_key
    throttling_burst_limit = 40
    throttling_rate_limit  = 20
  }


  default_route_settings {
    # Match account capacity instead of imposing a lower application ceiling.
    # Keep explicit values: removing this block can retain old settings, while
    # omitting its limits can send zero and reject all requests (provider #30373).
    # Account quota changes are picked up on the next Terraform deployment.
    throttling_burst_limit = data.aws_servicequotas_service_quota.api_gateway_burst.value
    throttling_rate_limit  = data.aws_servicequotas_service_quota.api_gateway_rate.value
  }

  tags = var.tags
}
