# Platform-level alarms. Context and conventions: docs/runbooks/observability.md.
#
# alarms.tf watches what the CODE says (marker / level metric filters). This
# file watches what the PLATFORM says — the AWS/* namespaces — so failures the
# code never gets to log (crashes, timeouts, throttles, a queue backing up,
# messages dead-lettering, the gateway timing out an integration) still page.
# Same SNS topic, same recipients. Thresholds are starting points; tune after
# a couple of weeks of real data.

# ---- Queue ------------------------------------------------------------------

# Highest-value alarm here: before it, a photo that exhausted its 5 retries
# landed in the DLQ silently and the user saw "Analysis didn't finish" with
# nobody paged.
resource "aws_cloudwatch_metric_alarm" "submissions_dlq_not_empty" {
  alarm_name          = "${local.name_prefix}-submissions-dlq-not-empty"
  alarm_description   = "Background work exhausted retries. New 311 jobs have their own 311-dlq alarm; historical 311 messages may remain here. Diagnose by job type and logs before recovery through the approved workflow. See docs/runbooks/sf311.md."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  period              = 300
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.submissions_dlq.name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

# The worker is falling behind (analyzer slow, concurrency cap hit, or the
# worker is failing and redelivering). 600 s is well before the 1800 s
# visibility timeout × 5 receives that precede dead-lettering, so this fires
# while the backlog is still recoverable.
resource "aws_cloudwatch_metric_alarm" "submissions_queue_backlog" {
  alarm_name          = "${local.name_prefix}-submissions-queue-backlog"
  alarm_description   = "The oldest background message is over 10 minutes old. Check the general worker and job type; new 311 jobs use a separate queue and backlog alarm. Historical 311 jobs can still drain here."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 600
  period              = 300
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.submissions.name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

# ---- Lambda -----------------------------------------------------------------

locals {
  # Function → error threshold per 5 min. The intake is best-effort public
  # traffic, so it gets a higher bar than the user-facing api/authorizer and
  # the worker. Errors here are invocation errors the platform counts
  # (uncaught throw, timeout, out-of-memory) — a superset of what the
  # logServerError filters see, since a timeout or OOM never reaches them.
  lambda_error_alarms = {
    api          = { function = aws_lambda_function.api.function_name, threshold = 3 }
    analysis     = { function = aws_lambda_function.analysis.function_name, threshold = 3 }
    worker       = { function = aws_lambda_function.worker.function_name, threshold = 3 }
    "311-worker" = { function = aws_lambda_function.sf311.function_name, threshold = 1 }
    authorizer   = { function = aws_lambda_function.authorizer.function_name, threshold = 3 }
    intake       = { function = aws_lambda_function.intake.function_name, threshold = 5 }
    # Queue consumer for analytics events: not in the request path, so its
    # throttles are expected back-pressure (reserved = mapping concurrency)
    # and are deliberately absent from lambda_throttle_alarms; the queue-age
    # alarm in client-events.tf covers "not keeping up".
    "client-events-consumer" = { function = aws_lambda_function.client_events_consumer.function_name, threshold = 5 }
    # Both run rarely, so one failure is worth a look. Like the consumer above,
    # neither gets a throttle alarm: each is reserved to what its trigger sends.
    "analytics-projection" = { function = aws_lambda_function.analytics_projection.function_name, threshold = 1 }
    "insights-jobs"        = { function = aws_lambda_function.insights_jobs.function_name, threshold = 1 }
  }

  # Watch both reserved capacity and shared account-pool exhaustion.
  lambda_throttle_alarms = {
    api          = aws_lambda_function.api.function_name
    authorizer   = aws_lambda_function.authorizer.function_name
    worker       = aws_lambda_function.worker.function_name
    "311-worker" = aws_lambda_function.sf311.function_name
    analysis     = aws_lambda_function.analysis.function_name
  }
}

# ---- DynamoDB stream consumers ----------------------------------------------

locals {
  # Both read the application table's stream. IteratorAge is how far behind
  # the newest record each consumer is; it climbs when the function is
  # throttled or cannot keep up, and every record behind it on that shard
  # waits. Neither mapping reports this any other way.
  stream_age_alarms = {
    # Revocation, compliance-letter and 311 outbox dispatch, and the
    # system-status projection (the revocation_outbox mapping in lambda.tf).
    worker = {
      function = aws_lambda_function.worker.function_name
      actions  = [aws_sns_topic.alarms.arn]
      runbook  = "docs/runbooks/recovery.md"
    }
    # Duplicate-detection dispatch (duplicates.tf). Disabled mappings emit no
    # metric, which reads as not breaching.
    "duplicate-dispatch" = {
      function = aws_lambda_function.duplicate_dispatch.function_name
      actions  = local.duplicate_alarm_actions
      runbook  = "docs/runbooks/duplicate-detection.md"
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "stream_age" {
  for_each = local.stream_age_alarms

  alarm_name          = "${local.name_prefix}-${each.key}-stream-age"
  alarm_description   = "The ${each.key} Lambda is more than 5 minutes behind the application table's stream. The function is throttled or cannot keep up; later records on the same shard are waiting. Check the function's throttles, errors and log group. See ${each.value.runbook}."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 300000 # milliseconds
  period              = 300
  namespace           = "AWS/Lambda"
  metric_name         = "IteratorAge"
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = each.value.function
  }

  alarm_actions = each.value.actions
  ok_actions    = each.value.actions

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "lambda_errors" {
  for_each = local.lambda_error_alarms

  alarm_name          = "${local.name_prefix}-${each.key}-lambda-errors"
  alarm_description   = "The ${each.key} Lambda reported invocation errors (uncaught throw, timeout, or out-of-memory). Timeouts and OOMs never reach the logServerError filters, so this is the only alarm for them. Check the function's log group for Task timed out / Runtime exited lines."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = each.value.threshold
  period              = 300
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = each.value.function
  }

  alarm_actions = contains(["api", "authorizer"], each.key) ? [] : [aws_sns_topic.alarms.arn]
  ok_actions    = contains(["api", "authorizer"], each.key) ? [] : [aws_sns_topic.alarms.arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "lambda_throttles" {
  for_each = local.lambda_throttle_alarms

  alarm_name          = "${local.name_prefix}-${each.key}-lambda-throttles"
  alarm_description   = "The ${each.key} Lambda was throttled. Check function reservations, event-source caps, and account concurrency usage."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  period              = 300
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  statistic           = "Sum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = each.value
  }

  alarm_actions = contains(["api", "authorizer"], each.key) ? [] : [aws_sns_topic.alarms.arn]
  ok_actions    = contains(["api", "authorizer"], each.key) ? [] : [aws_sns_topic.alarms.arn]

  tags = var.tags
}

# Early warning that analyzer calls are approaching the worker's 300 s
# timeout (a timeout surfaces as a Lambda error + a redelivery, so catching the
# climb first is cheaper than catching the cliff).
resource "aws_cloudwatch_metric_alarm" "worker_duration_high" {
  alarm_name          = "${local.name_prefix}-worker-duration-high"
  alarm_description   = "Worker p95 duration is above 4 minutes against a 5-minute timeout: analyzer calls are running long. Check AnalyzerLatencyMs by Kind before the next step is a timeout and a redelivery."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 240000
  period              = 300
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  extended_statistic  = "p95"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.worker.function_name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

# ---- API Gateway ------------------------------------------------------------

# The gateway's own view of failures: includes integration timeouts (the api
# Lambda's 29 s cap) and authorizer failures that the Lambda log groups never
# record as a 5xx.
resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  alarm_name          = "${local.name_prefix}-api-5xx"
  alarm_description   = "API Gateway returned more than 5 server errors in 5 minutes. Query the api_gw access-log group on status >= 500 and integrationErr to see whether it is the Lambda, the authorizer, or a gateway timeout."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 5
  period              = 300
  namespace           = "AWS/ApiGateway"
  metric_name         = "5xx"
  statistic           = "Sum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    ApiId = aws_apigatewayv2_api.http.id
  }

  alarm_actions = []
  ok_actions    = []

  tags = var.tags
}

# ---- DynamoDB ---------------------------------------------------------------

# On-demand tables still throttle on a hot partition (one busy SITE# key) or
# during a burst beyond the previous peak. Any throttle is a failed app call.
resource "aws_cloudwatch_metric_alarm" "dynamodb_throttles" {
  alarm_name          = "${local.name_prefix}-dynamodb-throttles"
  alarm_description   = "The app table throttled reads or writes. On-demand capacity still throttles a hot partition; find the busy SITE# key via Contributor Insights or the api logs around the alarm time."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  treat_missing_data  = "notBreaching"

  metric_query {
    id = "throttles"
    # DynamoDB publishes a throttle metric only in periods where throttling
    # happened; without FILL a read-only throttle burst would leave `writes`
    # missing and the sum missing, and the alarm would never evaluate.
    expression  = "FILL(reads, 0) + FILL(writes, 0)"
    label       = "Read + write throttle events"
    return_data = true
  }

  metric_query {
    id = "reads"
    metric {
      namespace   = "AWS/DynamoDB"
      metric_name = "ReadThrottleEvents"
      period      = 300
      stat        = "Sum"
      dimensions = {
        TableName = aws_dynamodb_table.app.name
      }
    }
  }

  metric_query {
    id = "writes"
    metric {
      namespace   = "AWS/DynamoDB"
      metric_name = "WriteThrottleEvents"
      period      = 300
      stat        = "Sum"
      dimensions = {
        TableName = aws_dynamodb_table.app.name
      }
    }
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

# ---- Uptime (Route53 health check) -----------------------------------------
#
# An external probe of the public app hostname's /health route (CloudFront →
# API Gateway → api Lambda), checked every 30 s from Route53's global
# checkers. Route53 publishes the HealthCheckStatus / HealthCheckPercentageHealthy
# metrics in us-east-1 ONLY, and a CloudWatch alarm can only notify an SNS
# topic in its own region — hence the us-east-1 topic + key below (also used
# by the CloudFront-scoped WAF alarm in alarms.tf, whose metric lives there
# too). Recipients are the same var.alarm_emails list, so each address gets a
# second confirmation email for the us-east-1 topic.

locals {
  # Prefer the custom domain (what users and the WAF see); fall back to the
  # distribution's own hostname for alias-less deployments.
  app_public_host = length(var.frontend_domain_names) > 0 ? var.frontend_domain_names[0] : aws_cloudfront_distribution.frontend.domain_name
}

resource "aws_route53_health_check" "app" {
  fqdn              = local.app_public_host
  port              = 443
  type              = "HTTPS"
  resource_path     = "/health"
  request_interval  = 30
  failure_threshold = 3
  measure_latency   = false
  enable_sni        = true

  tags = merge(var.tags, { Name = "${local.name_prefix}-app-health" })
}

resource "aws_kms_key" "alarms_us_east_1" {
  provider = aws.us_east_1

  description             = "KMS key for the ${var.application} ${var.environment} us-east-1 alarm topic"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The account-root grant is the AWS-required anchor that lets IAM
        # policies in this account administer the key at all (without it the
        # key is unmanageable and Terraform cannot delete or rotate it). It
        # grants nothing to any user by itself; the same statement opens
        # aws_kms_key.app and aws_kms_key.smtp_secrets (main.tf).
        Sid    = "EnableIamUserPermissions"
        Effect = "Allow"
        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }
        Action   = "kms:*"
        Resource = "*"
      },
      {
        # Mirrors AllowCloudWatchAlarmsPublish on aws_kms_key.app (main.tf).
        Sid    = "AllowCloudWatchAlarmsPublish"
        Effect = "Allow"
        Principal = {
          Service = "cloudwatch.amazonaws.com"
        }
        Action = [
          "kms:Decrypt",
          "kms:GenerateDataKey*"
        ]
        Resource = "*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = "${data.aws_caller_identity.current.account_id}"
          }
        }
      }
    ]
  })
  tags = var.tags
}

resource "aws_kms_alias" "alarms_us_east_1" {
  provider = aws.us_east_1

  name          = "alias/${local.name_prefix}-alarms-us-east-1"
  target_key_id = aws_kms_key.alarms_us_east_1.key_id
}

resource "aws_sns_topic" "alarms_us_east_1" {
  provider = aws.us_east_1

  name              = "${local.name_prefix}-alarms-us-east-1"
  kms_master_key_id = aws_kms_key.alarms_us_east_1.arn
  tags              = var.tags
}

resource "aws_sns_topic_subscription" "alarm_emails_us_east_1" {
  provider = aws.us_east_1
  for_each = toset(var.alarm_emails)

  topic_arn = aws_sns_topic.alarms_us_east_1.arn
  protocol  = "email"
  endpoint  = each.value
}

resource "aws_cloudwatch_metric_alarm" "app_health_check" {
  provider = aws.us_east_1

  alarm_name          = "${local.name_prefix}-app-health-check"
  alarm_description   = "Route53 health checkers cannot get a 2xx/3xx from https://${local.app_public_host}/health for 3 consecutive minutes. Missing data is treated as unhealthy. Check CloudFront, API Gateway, and the api Lambda in that order."
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 1
  period              = 60
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  statistic           = "Minimum"
  treat_missing_data  = "breaching"

  dimensions = {
    HealthCheckId = aws_route53_health_check.app.id
  }

  alarm_actions = [aws_sns_topic.alarms_us_east_1.arn]
  ok_actions    = [aws_sns_topic.alarms_us_east_1.arn]

  tags = var.tags
}

# ---- Admin site uptime and CloudFront errors --------------------------------
#
# The app check above asks for /health, which CloudFront passes to the API. It
# says nothing about the admin hostname (its own distribution, certificate and
# DNS record) or about either distribution failing to serve pages. These two
# close that gap; both metrics exist in us-east-1 only, like the app check.

locals {
  # Aliases are attached only when a certificate is configured (cloudfront.tf).
  admin_public_host = var.admin_certificate_arn != "" && length(var.admin_domain_names) > 0 ? var.admin_domain_names[0] : aws_cloudfront_distribution.admin.domain_name

  cloudfront_5xx_alarms = {
    app = {
      distribution = aws_cloudfront_distribution.frontend.id
      serves       = "the field app and its API"
    }
    admin = {
      distribution = aws_cloudfront_distribution.admin.id
      serves       = "the admin site and its API"
    }
  }
}

# Asks for the page itself, not /health: the API is already probed through the
# app hostname, and "/" also fails when the admin bucket stops serving.
resource "aws_route53_health_check" "admin" {
  fqdn              = local.admin_public_host
  port              = 443
  type              = "HTTPS"
  resource_path     = "/"
  request_interval  = 30
  failure_threshold = 3
  measure_latency   = false
  enable_sni        = true

  tags = merge(var.tags, { Name = "${local.name_prefix}-admin-health" })
}

resource "aws_cloudwatch_metric_alarm" "admin_health_check" {
  provider = aws.us_east_1

  alarm_name          = "${local.name_prefix}-admin-health-check"
  alarm_description   = "Route53 health checkers cannot get a 2xx/3xx from https://${local.admin_public_host}/ for 3 consecutive minutes. Missing data is treated as unhealthy. Check the admin hostname's DNS record and certificate, then the admin CloudFront distribution and its bucket. See docs/runbooks/observability.md."
  comparison_operator = "LessThanThreshold"
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 1
  period              = 60
  namespace           = "AWS/Route53"
  metric_name         = "HealthCheckStatus"
  statistic           = "Minimum"
  treat_missing_data  = "breaching"

  dimensions = {
    HealthCheckId = aws_route53_health_check.admin.id
  }

  alarm_actions = [aws_sns_topic.alarms_us_east_1.arn]
  ok_actions    = [aws_sns_topic.alarms_us_east_1.arn]

  tags = var.tags
}

# CloudFront publishes an error rate, not a count. A rate alone would page on
# one failed request in a quiet hour, so the alarm turns it into a count.
#
# The count is worked out one minute at a time. Within one minute the rate
# times the requests is exact. Over a longer period the rate is an average of
# the minutes that ignores how busy each one was, so a burst in one busy
# minute would be diluted by quiet minutes around it and missed.
#
# Bar: more than 5 in one minute. A fault that fails every request is caught
# sooner by the uptime checks; a slow trickle of API errors is counted by
# api-5xx. This alarm is for a burst at the edge.
#
# API errors pass through these distributions, so an API fault trips this and
# api-5xx together. This alarm alone means the fault is at the edge or the
# bucket: an edge function failing, or an origin CloudFront cannot reach.
resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  provider = aws.us_east_1
  for_each = local.cloudfront_5xx_alarms

  alarm_name          = "${local.name_prefix}-${each.key}-cloudfront-5xx"
  alarm_description   = "CloudFront answered more than 5 requests with a 5xx in one minute on the distribution serving ${each.value.serves}. If api-5xx is also in alarm, start with the API. If not, check the distribution's edge functions and origins. See docs/runbooks/observability.md."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 5
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "errors"
    expression  = "FILL(requests, 0) * FILL(rate, 0) / 100"
    label       = "5xx responses in the minute"
    return_data = true
  }

  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "Requests"
      period      = 60
      stat        = "Sum"
      dimensions = {
        DistributionId = each.value.distribution
        Region         = "Global"
      }
    }
  }

  metric_query {
    id = "rate"
    metric {
      namespace   = "AWS/CloudFront"
      metric_name = "5xxErrorRate"
      period      = 60
      stat        = "Average"
      dimensions = {
        DistributionId = each.value.distribution
        Region         = "Global"
      }
    }
  }

  alarm_actions = [aws_sns_topic.alarms_us_east_1.arn]
  ok_actions    = [aws_sns_topic.alarms_us_east_1.arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "analysis_dlq_not_empty" {
  alarm_name          = "${local.name_prefix}-analysis-dlq-not-empty"
  alarm_description   = "At least one foreground analysis message exhausted its retries in ${aws_sqs_queue.analysis_dlq.name}. The exhaustion consumer should publish a terminal artifact status and drain this queue. Check structured errors in ${aws_cloudwatch_log_group.analysis.name} if it remains nonempty. See docs/runbooks/observability.md."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  datapoints_to_alarm = 1
  threshold           = 1
  period              = 300
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.analysis_dlq.name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "analysis_queue_backlog" {
  alarm_name          = "${local.name_prefix}-analysis-queue-backlog"
  alarm_description   = "The oldest message on ${aws_sqs_queue.analysis.name} has waited more than 10 minutes. Check ${aws_lambda_function.analysis.function_name} error/throttle alarms, AnalyzerLatencyMs, and logs in ${aws_cloudwatch_log_group.analysis.name} for slow analysis or repeated failures."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 600
  period              = 300
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"

  dimensions = {
    QueueName = aws_sqs_queue.analysis.name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "analysis_duration_high" {
  alarm_name          = "${local.name_prefix}-analysis-duration-high"
  alarm_description   = "${aws_lambda_function.analysis.function_name} p95 duration is above 4 minutes against a 300-second timeout. Check AnalyzerLatencyMs by Kind and ${aws_cloudwatch_log_group.analysis.name} before calls time out and redeliver."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 240000
  period              = 300
  namespace           = "AWS/Lambda"
  metric_name         = "Duration"
  extended_statistic  = "p95"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.analysis.function_name
  }

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]

  tags = var.tags
}

resource "aws_cloudwatch_metric_alarm" "analysis_exhausted" {
  for_each            = toset(["photo", "text"])
  alarm_name          = "${local.name_prefix}-analysis-exhausted-${each.key}"
  alarm_description   = "Analysis exhausted its retry budget. Terminal artifact status enables safe user recovery; inspect AnalysisFailed logs before restarting."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  threshold           = 1
  period              = 300
  namespace           = local.ns
  metric_name         = "AnalysisExhausted"
  statistic           = "Sum"
  treat_missing_data  = "notBreaching"
  dimensions          = { Kind = each.key }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}
