# Execution roles for the app Lambdas. Scoped to this env's table / bucket /
# queue / key / secret ARNs — no wildcard resources except X-Ray (which has no
# resource-level permissions), called out with an inline skip.

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

locals {
  dynamo_resources = [
    aws_dynamodb_table.app.arn,
    "${aws_dynamodb_table.app.arn}/index/*",
  ]

  dynamo_actions = [
    "dynamodb:GetItem",
    "dynamodb:BatchGetItem",
    "dynamodb:Query",
    "dynamodb:PutItem",
    "dynamodb:UpdateItem",
    "dynamodb:DeleteItem",
    "dynamodb:BatchWriteItem",
    "dynamodb:ConditionCheckItem",
    "dynamodb:TransactGetItems",
    "dynamodb:TransactWriteItems",
  ]
}

# ---- Cognito custom email sender role ---------------------------------------

resource "aws_iam_role" "cognito_email_sender" {
  count = var.enable_cognito_custom_email_sender ? 1 : 0

  name               = "${local.name_prefix}-cognito-email-sender"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}

data "aws_iam_policy_document" "cognito_email_sender" {
  count = var.enable_cognito_custom_email_sender ? 1 : 0

  statement {
    sid       = "DecryptCognitoMessageSecrets"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.cognito_email[0].arn]
  }

  statement {
    sid       = "ReadMailManagerIngressSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.mail_manager_ingress[0].arn]
  }

  statement {
    sid       = "DecryptMailManagerIngressSecret"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.smtp_secrets[0].arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.cognito_email_sender[0].arn}:*"]
  }

  statement {
    sid       = "XRay"
    effect    = "Allow"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "cognito_email_sender" {
  count = var.enable_cognito_custom_email_sender ? 1 : 0

  #checkov:skip=CKV_AWS_355:X-Ray PutTraceSegments/PutTelemetryRecords have no resource-level scope; "*" is required.
  name   = "${local.name_prefix}-cognito-email-sender"
  role   = aws_iam_role.cognito_email_sender[0].id
  policy = data.aws_iam_policy_document.cognito_email_sender[0].json
}

# ---- api Lambda role ----------------------------------------------------------

resource "aws_iam_role" "api" {
  name               = "${local.name_prefix}-api"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}

data "aws_iam_policy_document" "api" {
  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [] : [1]
    content {
      sid       = "SendSetupCodeEmails"
      effect    = "Allow"
      actions   = ["ses:SendEmail"]
      resources = [var.setup_code_email_identity_arn]

      condition {
        test     = "StringEquals"
        variable = "ses:FromAddress"
        values   = [var.setup_code_email_from]
      }
    }
  }

  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [1] : []
    content {
      sid       = "ReadMailManagerIngressSecret"
      effect    = "Allow"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [aws_secretsmanager_secret.mail_manager_ingress[0].arn]
    }
  }

  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [1] : []
    content {
      sid       = "DecryptMailManagerIngressSecret"
      effect    = "Allow"
      actions   = ["kms:Decrypt"]
      resources = [aws_kms_key.smtp_secrets[0].arn]
    }
  }

  statement {
    sid       = "Dynamo"
    effect    = "Allow"
    actions   = local.dynamo_actions
    resources = local.dynamo_resources
  }

  statement {
    sid    = "ManageCityProgramManagers"
    effect = "Allow"
    actions = [
      "cognito-idp:AdminAddUserToGroup",
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminDeleteUser",
      "cognito-idp:AdminDisableUser",
      "cognito-idp:AdminEnableUser",
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminListGroupsForUser",
      "cognito-idp:AdminRemoveUserFromGroup",
      "cognito-idp:AdminResetUserPassword",
      "cognito-idp:AdminUpdateUserAttributes",
      "cognito-idp:AdminDeleteUserAttributes",
      "cognito-idp:AdminUserGlobalSignOut",
      "cognito-idp:ListUsersInGroup",
      "cognito-idp:ListUsers",
    ]
    resources = [aws_cognito_user_pool.users.arn]
  }

  # HeadObject returns 404 for missing uploads only with ListBucket permission.
  # Scope to the upload bucket; no access to other buckets is granted.
  statement {
    sid       = "IdentifyMissingUploads"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.uploads.arn]
  }

  statement {
    sid    = "UploadsObjects"
    effect = "Allow"
    actions = [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
      "s3:PutObjectTagging",
    ]
    resources = ["${aws_s3_bucket.uploads.arn}/*"]
  }

  statement {
    sid    = "ComplaintObjects"
    effect = "Allow"
    actions = [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
      "s3:PutObjectTagging",
    ]
    resources = ["${aws_s3_bucket.complaints.arn}/*"]
  }

  statement {
    sid    = "ComplianceLetterObjects"
    effect = "Allow"
    actions = [
      "s3:DeleteObject",
      "s3:GetObject",
      "s3:PutObject",
      "s3:PutObjectTagging",
    ]
    resources = ["${aws_s3_bucket.compliance_letters.arn}/*"]
  }

  statement {
    sid       = "EnqueueSubmissions"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.submissions.arn, aws_sqs_queue.analysis.arn]
  }

  statement {
    sid       = "UseAppKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.app.arn]
  }

  statement {
    sid       = "ReadDeviceTokenSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.device_token_key.arn]
  }

  statement {
    sid       = "ReadMediaSigningSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.media_signing_key.arn]
  }

  statement {
    sid       = "ReadAnalyzerSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.analyzer_api_key.arn]
  }

  dynamic "statement" {
    for_each = var.enable_policy_editor ? [aws_secretsmanager_secret.analyzer_publisher_api_key.arn] : []
    content {
      sid       = "ReadAnalyzerPublisherSecret"
      effect    = "Allow"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [statement.value]
    }
  }

  statement {
    sid       = "ReadSf311Secret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.sf311_basic_auth.arn]
  }

  statement {
    sid       = "ReadSupportOriginSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.support_origin.arn]
  }

  statement {
    sid       = "DecryptSupportOriginSecret"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.support_origin.arn]
  }

  statement {
    sid    = "InvokeBedrockDescriptionValidator"
    effect = "Allow"
    actions = [
      "bedrock:InvokeModel",
      "bedrock:InvokeModelWithResponseStream",
    ]
    resources = [
      "arn:aws:bedrock:${data.aws_region.current.name}::foundation-model/${var.bedrock_model_id}",
    ]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.api.arn}:*"]
  }

  statement {
    sid       = "XRay"
    effect    = "Allow"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "api" {
  #checkov:skip=CKV_AWS_355:X-Ray PutTraceSegments/PutTelemetryRecords have no resource-level scope; "*" is required.
  #checkov:skip=CKV_AWS_290:Write actions are scoped to this env's own table/bucket/queue ARNs.
  name   = "${local.name_prefix}-api"
  role   = aws_iam_role.api.id
  policy = data.aws_iam_policy_document.api.json
}

# ---- intake Lambda role -------------------------------------------------------
# PostHog egress only: read the ingest key, decrypt with the app key, log.
# No table, no bucket, no queue — the intakes store nothing of their own.

resource "aws_iam_role" "intake" {
  name               = "${local.name_prefix}-intake"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}

data "aws_iam_policy_document" "intake" {
  statement {
    sid       = "ReadPosthogSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.posthog_project_api_key.arn]
  }

  statement {
    sid       = "UseAppKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.app.arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.intake.arn}:*"]
  }

  statement {
    sid       = "XRay"
    effect    = "Allow"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "intake" {
  #checkov:skip=CKV_AWS_355:X-Ray PutTraceSegments/PutTelemetryRecords have no resource-level scope; "*" is required.
  name   = "${local.name_prefix}-intake"
  role   = aws_iam_role.intake.id
  policy = data.aws_iam_policy_document.intake.json
}

# ---- authorizer Lambda role ---------------------------------------------------
# Read-only by design: verify token + device/site/membership reads + read the
# signing key. Legacy provider memberships also need a provider-scoped Query.
# No write, no S3, no SQS.

resource "aws_iam_role" "authorizer" {
  name               = "${local.name_prefix}-authorizer"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}

data "aws_iam_policy_document" "authorizer" {
  statement {
    sid       = "ReadDeviceItems"
    effect    = "Allow"
    actions   = ["dynamodb:GetItem"]
    resources = [aws_dynamodb_table.app.arn]
  }

  statement {
    sid       = "QueryLegacyProviderMemberships"
    effect    = "Allow"
    actions   = ["dynamodb:Query"]
    resources = [aws_dynamodb_table.app.arn]

    condition {
      test     = "ForAllValues:StringLike"
      variable = "dynamodb:LeadingKeys"
      values   = ["PROVIDER#*"]
    }

    condition {
      test     = "Null"
      variable = "dynamodb:LeadingKeys"
      values   = ["false"]
    }
  }

  statement {
    sid       = "ReadDeviceTokenSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.device_token_key.arn]
  }

  statement {
    sid       = "UseAppKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.app.arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.authorizer.arn}:*"]
  }

  statement {
    sid       = "XRay"
    effect    = "Allow"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "authorizer" {
  #checkov:skip=CKV_AWS_355:X-Ray PutTraceSegments/PutTelemetryRecords have no resource-level scope; "*" is required.
  name   = "${local.name_prefix}-authorizer"
  role   = aws_iam_role.authorizer.id
  policy = data.aws_iam_policy_document.authorizer.json
}

# ---- worker Lambda role -------------------------------------------------------

resource "aws_iam_role" "worker" {
  name               = "${local.name_prefix}-worker"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
  tags               = var.tags
}

data "aws_iam_policy_document" "worker" {
  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [] : [1]
    content {
      sid       = "SendComplianceLetters"
      effect    = "Allow"
      actions   = ["ses:SendEmail"]
      resources = [var.setup_code_email_identity_arn]

      condition {
        test     = "StringEquals"
        variable = "ses:FromAddress"
        values   = [var.setup_code_email_from]
      }
    }
  }

  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [1] : []
    content {
      sid       = "ReadMailManagerIngressSecret"
      effect    = "Allow"
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [aws_secretsmanager_secret.mail_manager_ingress[0].arn]
    }
  }

  dynamic "statement" {
    for_each = var.enable_city_smtp_relay ? [1] : []
    content {
      sid       = "DecryptMailManagerIngressSecret"
      effect    = "Allow"
      actions   = ["kms:Decrypt"]
      resources = [aws_kms_key.smtp_secrets[0].arn]
    }
  }


  statement {
    sid       = "ReverseGeocodePhoto"
    effect    = "Allow"
    actions   = ["geo-places:ReverseGeocode"]
    resources = ["arn:aws:geo-places:${data.aws_region.current.name}::provider/default"]
  }
  statement {
    sid       = "Dynamo"
    effect    = "Allow"
    actions   = local.dynamo_actions
    resources = local.dynamo_resources
  }

  # Silent 311 submissions snapshot images into the lease-specific prefix.
  statement {
    sid       = "Write311AttachmentCopies"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.uploads.arn}/sf311-media/*"]
  }

  statement {
    sid       = "ReadAndClassifyUploads"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObjectTagging"]
    resources = ["${aws_s3_bucket.uploads.arn}/*"]
  }

  # The analyze worker stores a card thumbnail (`<key>.thumb.webp`) beside each
  # check photo (backend/src/media/thumbnail.js). The resource pattern is what
  # keeps originals write-once: only keys ending in the thumbnail suffix under
  # the checks prefix are writable. PutObjectTagging (above) covers the
  # lifecycle tag sent with the same PUT.
  statement {
    sid       = "WriteCheckThumbnails"
    effect    = "Allow"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.uploads.arn}/checks/*.thumb.webp"]
  }


  statement {
    sid       = "ReadAndClassifyComplaints"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObjectTagging"]
    resources = ["${aws_s3_bucket.complaints.arn}/*"]
  }

  statement {
    sid       = "ReadWriteComplianceLetters"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.compliance_letters.arn}/compliance-letters/*"]
  }

  statement {
    sid    = "ConsumeQueue"
    effect = "Allow"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.submissions.arn, aws_sqs_queue.analysis.arn, aws_sqs_queue.analysis_dlq.arn, aws_sqs_queue.site_rules.arn]
  }

  statement {
    sid       = "BackoffSf311Jobs"
    effect    = "Allow"
    actions   = ["sqs:ChangeMessageVisibility"]
    resources = [aws_sqs_queue.submissions.arn]
  }

  statement {
    sid       = "EnqueueRevocationReconciliation"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.submissions.arn, aws_sqs_queue.sf311.arn, aws_sqs_queue.auto_proof.arn, aws_sqs_queue.site_rules.arn]
  }

  statement {
    sid    = "ReadRevocationOutboxStream"
    effect = "Allow"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
      "dynamodb:ListStreams",
    ]
    resources = [aws_dynamodb_table.app.stream_arn]
  }

  statement {
    sid       = "SendToDlq"
    effect    = "Allow"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.submissions_dlq.arn, aws_sqs_queue.analysis_dlq.arn, aws_sqs_queue.site_rules_dlq.arn]
  }

  statement {
    sid       = "ReadAnalyzerSecret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = concat([aws_secretsmanager_secret.analyzer_api_key.arn], contains(["active", "shadow"], var.exception_mode) ? [aws_secretsmanager_secret.duplicate_analyzer_key.arn] : [])
  }

  statement {
    sid       = "ReadSf311Secret"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.sf311_basic_auth.arn]
  }

  statement {
    sid       = "UseAppKey"
    effect    = "Allow"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.app.arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.worker.arn}:*", "${aws_cloudwatch_log_group.analysis.arn}:*", "${aws_cloudwatch_log_group.site_rules.arn}:*"]
  }

  statement {
    sid       = "XRay"
    effect    = "Allow"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "worker" {
  #checkov:skip=CKV_AWS_355:X-Ray PutTraceSegments/PutTelemetryRecords have no resource-level scope; "*" is required.
  #checkov:skip=CKV_AWS_290:Write actions are scoped to this env's own table/queue/DLQ ARNs.
  name   = "${local.name_prefix}-worker"
  role   = aws_iam_role.worker.id
  policy = data.aws_iam_policy_document.worker.json
}
