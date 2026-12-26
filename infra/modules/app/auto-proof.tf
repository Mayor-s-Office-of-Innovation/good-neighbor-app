# The existing background stream consumer already sees check completions.
# Keep all inference off that consumer and off the duplicate queue.
variable "enable_auto_proof" {
  type        = bool
  default     = false
  description = "Enable automatic proof for ALL sites. Leave false for a site pilot."
}

variable "auto_proof_site_ids" {
  type        = set(string)
  default     = []
  description = "Exact site IDs enabled independently of the global auto-proof switch."
  validation {
    condition     = alltrue([for id in var.auto_proof_site_ids : can(regex("^[a-zA-Z0-9_-]{1,256}$", id))]) && length(join(",", var.auto_proof_site_ids)) <= 512
    error_message = "Use comma-free site IDs (letters, digits, underscores, hyphens), at most 512 characters combined including separators."
  }
}

locals {
  auto_proof_environment = {
    AUTO_PROOF_ENABLED  = tostring(var.enable_auto_proof)
    AUTO_PROOF_SITE_IDS = join(",", sort(tolist(var.auto_proof_site_ids)))
  }
}

resource "aws_secretsmanager_secret" "auto_proof_key" {
  #checkov:skip=CKV2_AWS_57:Rotate the dedicated API Gateway credential out of band with the analyzer service.
  name        = "${local.name_prefix}-auto-proof-key"
  description = "Dedicated /v1/auto-proof API key, provisioned outside Terraform."
  kms_key_id  = aws_kms_key.app.arn
  tags        = var.tags
}
resource "aws_sqs_queue" "auto_proof_dlq" {
  name                      = "${local.name_prefix}-auto-proof-dlq"
  kms_master_key_id         = aws_kms_key.app.arn
  message_retention_seconds = 1209600
  tags                      = var.tags
}
resource "aws_sqs_queue" "auto_proof" {
  name                       = "${local.name_prefix}-auto-proof"
  kms_master_key_id          = aws_kms_key.app.arn
  visibility_timeout_seconds = 5400
  message_retention_seconds  = 345600
  redrive_policy             = jsonencode({ deadLetterTargetArn = aws_sqs_queue.auto_proof_dlq.arn, maxReceiveCount = 5 })
  tags                       = var.tags
}
data "archive_file" "auto_proof" {
  type        = "zip"
  source_dir  = "${path.module}/../../../backend/dist/auto-proof-worker"
  output_path = "${path.module}/dist/auto-proof-worker.zip"
}
resource "aws_cloudwatch_log_group" "auto_proof" {
  #checkov:skip=CKV_AWS_338:Match the 30-day evidence retention policy used by background photo workers.
  name              = "/aws/lambda/${local.name_prefix}-auto-proof-worker"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.app.arn
  tags              = var.tags
}
resource "aws_iam_role" "auto_proof" {
  name               = "${local.name_prefix}-auto-proof-worker"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}
resource "aws_iam_role_policy" "auto_proof" {
  #checkov:skip=CKV_AWS_355:X-Ray trace and telemetry actions have no resource-level scope.
  role = aws_iam_role.auto_proof.id
  policy = jsonencode({ Version = "2012-10-17", Statement = [
    { Effect = "Allow", Action = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"], Resource = "*" },
    { Effect = "Allow", Action = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:ConditionCheckItem", "dynamodb:PutItem"], Resource = aws_dynamodb_table.app.arn,
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["SITE#?*"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    { Effect = "Allow", Action = ["dynamodb:Query"], Resource = "${aws_dynamodb_table.app.arn}/index/GSI2",
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["SITE#?*#TASK#completed"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    { Effect = "Allow", Action = ["dynamodb:Query"], Resource = "${aws_dynamodb_table.app.arn}/index/GSI1",
      Condition = {
        "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["SITE#?*#UPDATE"] }
        Null                      = { "dynamodb:LeadingKeys" = "false" }
      }
    },
    # HeadObject needs ListBucket to distinguish expired photos (404) from access failures (403).
    { Effect = "Allow", Action = ["s3:ListBucket"], Resource = aws_s3_bucket.uploads.arn },
    { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${aws_s3_bucket.uploads.arn}/checks/*" },
    { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = aws_secretsmanager_secret.auto_proof_key.arn },
    { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"], Resource = aws_sqs_queue.auto_proof.arn },
    { Effect = "Allow", Action = ["sqs:SendMessage"], Resource = aws_sqs_queue.auto_proof_dlq.arn },
    { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = aws_kms_key.app.arn },
    { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.auto_proof.arn}:*" }
  ] })
}
resource "aws_lambda_function" "auto_proof" {
  #checkov:skip=CKV_AWS_117:Requires HTTPS access to the analyzer and AWS managed endpoints.
  #checkov:skip=CKV_AWS_272:Code signing is not configured for application Lambdas.
  function_name                  = "${local.name_prefix}-auto-proof-worker"
  role                           = aws_iam_role.auto_proof.arn
  runtime                        = "nodejs24.x"
  handler                        = "index.handler"
  filename                       = data.archive_file.auto_proof.output_path
  source_code_hash               = data.archive_file.auto_proof.output_base64sha256
  memory_size                    = 1024
  timeout                        = 900
  reserved_concurrent_executions = 2
  kms_key_arn                    = aws_kms_key.app.arn
  tracing_config { mode = "Active" }
  dead_letter_config { target_arn = aws_sqs_queue.auto_proof_dlq.arn }
  environment {
    variables = merge(local.auto_proof_environment, {
      DYNAMO_TABLE                  = aws_dynamodb_table.app.name
      S3_UPLOAD_BUCKET              = aws_s3_bucket.uploads.bucket
      AUTO_PROOF_BASE_URL           = var.analyzer_base_url
      AUTO_PROOF_API_KEY_SECRET_ARN = aws_secretsmanager_secret.auto_proof_key.arn
    })
  }
  depends_on = [aws_iam_role_policy.auto_proof, aws_cloudwatch_log_group.auto_proof]
  tags       = var.tags
}
resource "aws_lambda_event_source_mapping" "auto_proof" {
  event_source_arn        = aws_sqs_queue.auto_proof.arn
  function_name           = aws_lambda_function.auto_proof.arn
  enabled                 = true # Drain and discard jobs for disabled sites, including during rollback.
  batch_size              = 1
  function_response_types = ["ReportBatchItemFailures"]
  scaling_config { maximum_concurrency = 2 }
}
resource "aws_cloudwatch_metric_alarm" "auto_proof_dead_letters" {
  alarm_name          = "${local.name_prefix}-auto-proof-dead-letters"
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  dimensions          = { QueueName = aws_sqs_queue.auto_proof_dlq.name }
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "auto_proof_queue_backlog" {
  alarm_name          = "${local.name_prefix}-auto-proof-queue-backlog"
  alarm_description   = "Oldest waiting auto-proof job exceeds fifteen minutes across two five-minute periods. Check worker errors, throttles and analyzer latency."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateAgeOfOldestMessage"
  dimensions          = { QueueName = aws_sqs_queue.auto_proof.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 2
  threshold           = 900
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = var.tags
}
