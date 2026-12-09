# CloudFront distribution that serves the frontend SPA from the private S3
# bucket via Origin Access Control (OAC). The bucket stays fully private; only
# CloudFront (this distribution, by SourceArn) can read it, and the CMK grants
# it kms:Decrypt (see aws_kms_key.app policy). History-API routing needs the
# SPA fallback below: unknown paths resolve to index.html so deep-link refreshes
# work.

data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

resource "aws_cloudfront_origin_access_control" "frontend" {
  name                              = "${local.name_prefix}-frontend-oac"
  description                       = "OAC for the ${local.name_prefix} frontend bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_origin_access_control" "admin_frontend" {
  name                              = "${local.name_prefix}-admin-frontend-oac"
  description                       = "OAC for the ${local.name_prefix} admin frontend bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_function" "admin_spa_rewrite" {
  name    = "${local.name_prefix}-admin-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Rewrite admin SPA navigation requests to index.html while leaving API routes untouched."
  publish = true
  code    = <<-EOT
function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (uri === "/health" || uri.indexOf("/admin/v1/") === 0) {
    return request;
  }

  if (uri === "/" || uri.slice(-1) === "/" || uri.indexOf(".") === -1) {
    request.uri = "/index.html";
  }

  return request;
}
EOT
}

resource "aws_cloudfront_function" "frontend_spa_rewrite" {
  name    = "${local.name_prefix}-frontend-spa-rewrite"
  runtime = "cloudfront-js-2.0"
  comment = "Rewrite provider SPA navigation requests to index.html while leaving API routes untouched."
  publish = true
  code    = <<-EOT
  function handler(event) {
    var request = event.request;
    var uri = request.uri;

    // API routes pass through untouched — the API's own 403/404 JSON must
    // never be rewritten into the SPA by the distribution-wide error pages.
    // Keep this list in lockstep with the API cache behaviors below and
    // local.api_routes in api.tf. /checks/ (plural; the SPA's own route is
    // /check) is check media with its own behaviour and function (media.tf);
    // it is listed so a request that misses it is never served the SPA.
    if (uri.indexOf("/v1/") === 0 ||
        uri.indexOf("/app/v1/") === 0 ||
        uri.indexOf("/integrations/v1/") === 0 ||
        uri.indexOf("/site-code") === 0 ||
        uri.indexOf("/health") === 0 ||
        uri.indexOf("/checks/") === 0) {
      return request;
    }

    if (uri === "/" || uri.slice(-1) === "/" || uri.indexOf(".") === -1) {
      request.uri = "/index.html";
    }

    return request;
  }
  EOT
}

# Overwrite caller input before forwarding a viewer identity to the API.
resource "aws_cloudfront_function" "code_viewer_identity" {
  name    = "${local.name_prefix}-code-viewer-identity"
  runtime = "cloudfront-js-2.0"
  comment = "Forward the transport viewer IP for authenticated origin rate limits."
  publish = true
  code    = <<-EOT
function handler(event) {
  event.request.headers["x-code-viewer-ip"] = { value: event.viewer.ip };
  return event.request;
}
EOT
}

resource "aws_cloudfront_distribution" "frontend" {
  #checkov:skip=CKV_AWS_86:Standard access logs record every viewer IP for a year and nothing reads them; API Gateway access logs (no IP) and CloudFront metrics cover operations.
  #checkov:skip=CKV_AWS_310:Single-origin static SPA; origin failover is N/A until there is a second origin.
  #checkov:skip=CKV_AWS_374:Public citywide app — no geo restriction is intentional.
  #checkov:skip=CKV2_AWS_47:Log4j is covered by AWSManagedRulesKnownBadInputsRuleSet (active, non-override) on the attached WAF ACL.
  #checkov:skip=CKV2_AWS_42:Custom SSL is configured whenever frontend_domain_names is non-empty; the default certificate branch exists only for no-alias deployments.
  # API rollout depends on this resource completing global viewer-header
  # propagation; do not return as soon as CloudFront accepts the update.
  wait_for_deployment = true
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${local.name_prefix} frontend"
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  web_acl_id          = aws_wafv2_web_acl.web.arn
  aliases             = var.frontend_certificate_arn != "" ? var.frontend_domain_names : []

  origin {
    domain_name              = aws_s3_bucket.frontend.bucket_regional_domain_name
    origin_id                = "frontend-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.frontend.id
  }

  # Check media read with signed cookies (media.tf). Present only once the
  # environment has a signing key pair.
  dynamic "origin" {
    for_each = local.media_cookies_enabled ? [1] : []
    content {
      domain_name              = aws_s3_bucket.uploads.bucket_regional_domain_name
      origin_id                = "uploads-media-s3"
      origin_access_control_id = aws_cloudfront_origin_access_control.uploads_media[0].id
    }
  }

  origin {
    domain_name = replace(aws_apigatewayv2_api.http.api_endpoint, "https://", "")
    origin_id   = "api-gateway"

    custom_header {
      name  = "x-support-origin"
      value = aws_secretsmanager_secret_version.support_origin.secret_string
    }

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "frontend-s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.frontend_spa_rewrite.arn
    }
  }

  # /checks/* is check media at its object key: a request without valid signed
  # cookies is a 403 at the edge and never reaches S3.
  dynamic "ordered_cache_behavior" {
    for_each = local.media_cookies_enabled ? [1] : []
    content {
      path_pattern               = "/checks/*"
      target_origin_id           = "uploads-media-s3"
      viewer_protocol_policy     = "https-only"
      allowed_methods            = ["GET", "HEAD"]
      cached_methods             = ["GET", "HEAD"]
      compress                   = false
      trusted_key_groups         = [aws_cloudfront_key_group.media[0].id]
      cache_policy_id            = aws_cloudfront_cache_policy.media[0].id
      response_headers_policy_id = aws_cloudfront_response_headers_policy.media[0].id
      function_association {
        event_type   = "viewer-request"
        function_arn = aws_cloudfront_function.media_path[0].arn
      }
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/v1/*"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.code_viewer_identity.arn
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/app/v1/*"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.code_viewer_identity.arn
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/integrations/v1/*"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "https-only"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
  }

  ordered_cache_behavior {
    path_pattern               = "/site-code"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.code_viewer_identity.arn
    }
  }

  ordered_cache_behavior {
    path_pattern               = "/health"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.security.id
  }

  # SPA fallback is viewer-side only (aws_cloudfront_function.frontend_spa_rewrite):
  # navigation URIs are rewritten to /index.html BEFORE the S3 origin, so deep
  # links resolve without error pages. Error-page mapping must stay OFF for
  # this distribution — a distribution-wide custom_error_response would also
  # rewrite API 403/404 JSON from the api-gateway origin into index.html with
  # status 200 (the 2026-09-14 dev incident: see
  # ../notes/good-neighbor/api-response-integrity-plan.md).

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.frontend_certificate_arn == ""
    acm_certificate_arn            = var.frontend_certificate_arn != "" ? var.frontend_certificate_arn : null
    ssl_support_method             = var.frontend_certificate_arn != "" ? "sni-only" : null
    minimum_protocol_version       = var.frontend_certificate_arn != "" ? "TLSv1.2_2021" : null
  }

  tags = var.tags
}

resource "aws_cloudfront_distribution" "admin" {
  #checkov:skip=CKV_AWS_86:Standard access logs record every viewer IP for a year and nothing reads them; API Gateway access logs (no IP) and CloudFront metrics cover operations.
  #checkov:skip=CKV_AWS_310:Single-origin static admin SPA; origin failover is N/A until there is a second origin.
  #checkov:skip=CKV_AWS_374:City admin app — no geo restriction is intentional.
  #checkov:skip=CKV_AWS_174:Custom SSL is configured with TLSv1.2_2021 whenever admin_domain_names is non-empty; the default certificate branch exists only for no-alias deployments.
  #checkov:skip=CKV2_AWS_47:Log4j is covered by AWSManagedRulesKnownBadInputsRuleSet (active, non-override) on the attached WAF ACL.
  #checkov:skip=CKV2_AWS_42:Custom SSL is configured whenever admin_domain_names is non-empty; the default certificate branch exists only for no-alias deployments.
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "${local.name_prefix} admin frontend"
  default_root_object = "index.html"
  price_class         = "PriceClass_100"
  web_acl_id          = aws_wafv2_web_acl.web.arn
  aliases             = var.admin_certificate_arn != "" ? var.admin_domain_names : []

  origin {
    domain_name              = aws_s3_bucket.admin_frontend.bucket_regional_domain_name
    origin_id                = "admin-frontend-s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.admin_frontend.id
  }

  origin {
    domain_name = replace(aws_apigatewayv2_api.http.api_endpoint, "https://", "")
    origin_id   = "api-gateway"

    custom_header {
      name  = "x-support-origin"
      value = aws_secretsmanager_secret_version.support_origin.secret_string
    }

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id           = "admin-frontend-s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.optimized.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.admin_security.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.admin_spa_rewrite.arn
    }
  }

  # Same-origin recovery probes must reach JSON health, never the SPA fallback.
  ordered_cache_behavior {
    path_pattern               = "/health"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD", "OPTIONS"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.admin_security.id
  }

  ordered_cache_behavior {
    path_pattern               = "/admin/v1/*"
    target_origin_id           = "api-gateway"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods             = ["GET", "HEAD", "OPTIONS"]
    compress                   = true
    cache_policy_id            = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.admin_security.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.admin_certificate_arn == ""
    acm_certificate_arn            = var.admin_certificate_arn != "" ? var.admin_certificate_arn : null
    ssl_support_method             = var.admin_certificate_arn != "" ? "sni-only" : null
    minimum_protocol_version       = var.admin_certificate_arn != "" ? "TLSv1.2_2021" : null
  }

  tags = var.tags
}

# S3 server-access log delivery uses the logging.s3.amazonaws.com bucket policy
# in main.tf (matching infra/bootstrap/prod-state), so ACLs stay disabled.
resource "aws_s3_bucket_ownership_controls" "access_logs" {
  bucket = aws_s3_bucket.access_logs.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# Only this CloudFront distribution may read the frontend bucket; require TLS.
resource "aws_s3_bucket_policy" "frontend" {
  bucket = aws_s3_bucket.frontend.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowCloudFrontServiceGetObject"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.frontend.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.frontend.arn
          }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.frontend.arn,
          "${aws_s3_bucket.frontend.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.frontend]
}

resource "aws_s3_bucket_policy" "admin_frontend" {
  bucket = aws_s3_bucket.admin_frontend.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowCloudFrontServiceGetObject"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.admin_frontend.arn}/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.admin.arn
          }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource = [
          aws_s3_bucket.admin_frontend.arn,
          "${aws_s3_bucket.admin_frontend.arn}/*",
        ]
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.admin_frontend]
}
