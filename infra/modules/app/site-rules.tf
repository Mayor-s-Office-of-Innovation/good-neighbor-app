resource "aws_sqs_queue" "site_rules" {
  name                       = "${local.name_prefix}-site-rules"
  kms_master_key_id          = aws_kms_key.app.arn
  message_retention_seconds  = 345600
  visibility_timeout_seconds = 720 # Six times the worker timeout.
  tags                       = var.tags
}

resource "aws_sqs_queue" "site_rules_dlq" {
  name                       = "${local.name_prefix}-site-rules-dlq"
  visibility_timeout_seconds = 1800
  kms_master_key_id          = aws_kms_key.app.arn
  message_retention_seconds  = 1209600
  tags                       = var.tags
}

resource "aws_sqs_queue_redrive_policy" "site_rules" {
  queue_url = aws_sqs_queue.site_rules.id
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.site_rules_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_cloudwatch_log_group" "site_rules" {
  name              = "/aws/lambda/${local.name_prefix}-site-rules"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.app.arn
  tags              = var.tags
}

resource "aws_lambda_function" "site_rules" {
  #checkov:skip=CKV_AWS_117:Analyzer and AWS APIs require public egress; no VPC-only data.
  #checkov:skip=CKV_AWS_272:Code signing not set up for this app yet; tracked follow-up.
  function_name                  = "${local.name_prefix}-site-rules"
  role                           = aws_iam_role.worker.arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  filename                       = data.archive_file.worker.output_path
  source_code_hash               = data.archive_file.worker.output_base64sha256
  memory_size                    = 1024
  timeout                        = 120
  reserved_concurrent_executions = 4
  kms_key_arn                    = aws_kms_key.app.arn

  tracing_config {
    mode = "Active"
  }
  dead_letter_config {
    target_arn = aws_sqs_queue.site_rules_dlq.arn
  }
  environment {
    # Share the existing image preparation bundle and translation queue.
    variables = merge(aws_lambda_function.worker.environment[0].variables, {
      DUPLICATE_COMPARISON_REQUESTS_PER_SECOND = tostring(var.duplicate_comparison_requests_per_second)
    })
  }
  depends_on = [aws_cloudwatch_log_group.site_rules, aws_iam_role_policy.worker]
  tags       = var.tags
}

resource "aws_lambda_event_source_mapping" "site_rules" {
  event_source_arn                   = aws_sqs_queue.site_rules.arn
  function_name                      = aws_lambda_function.site_rules.arn
  batch_size                         = 1
  maximum_batching_window_in_seconds = 0
  function_response_types            = ["ReportBatchItemFailures"]
  # Each invocation runs at most three concurrent comparisons.
  # This is a ceiling, not provisioned/warm SQS polling capacity.
  scaling_config {
    maximum_concurrency = 4
  }
  tags       = var.tags
  depends_on = [aws_iam_role_policy.worker]
}

resource "aws_cloudwatch_metric_alarm" "site_rules_dlq" {
  alarm_name          = "${local.name_prefix}-site-rules-dlq"
  alarm_description   = "Site rule processing exhausted retries. Findings remain visible on timeout."
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "ApproximateNumberOfMessagesVisible"
  namespace           = "AWS/SQS"
  period              = 60
  statistic           = "Maximum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  dimensions          = { QueueName = aws_sqs_queue.site_rules_dlq.name }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}
