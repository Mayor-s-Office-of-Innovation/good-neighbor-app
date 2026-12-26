# Offline checks of module-level security hardening invariants, on a mock AWS
# provider that needs no credentials.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_resource "aws_cloudfront_function" {
    defaults = {
      arn = "arn:aws:cloudfront::aws:function/mock"
    }
  }
  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      arn = "arn:aws:cloudfront::aws:distribution/EMOCK"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::aws:role/mock"
    }
  }
  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-west-2:aws:key/mock"
    }
  }
  mock_resource "aws_lambda_function" {
    defaults = {
      arn = "arn:aws:lambda:us-west-2:aws:function:mock"
    }
  }
  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-west-2:aws:mock"
      id  = "https://sqs.us-west-2.amazonaws.com/aws/mock"
    }
  }
  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-west-2:aws:mock"
    }
  }
  mock_resource "aws_s3_bucket" {
    defaults = {
      arn = "arn:aws:s3:::mock"
    }
  }
  mock_resource "aws_apigatewayv2_api" {
    defaults = {
      execution_arn = "arn:aws:execute-api:us-west-2:aws:mock"
    }
  }
  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id = "us-west-2_mock"
    }
  }
}

mock_provider "aws" {
  alias = "us_east_1"

  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-east-1:aws:alarms-us-east-1"
    }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = {
      arn = "arn:aws:wafv2:us-east-1:aws:global/webacl/mock/00000000"
    }
  }
  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:aws:certificate/mock"
      domain_validation_options = [
        {
          domain_name           = "media.example.org"
          resource_record_name  = "_validation.media.example.org"
          resource_record_type  = "CNAME"
          resource_record_value = "_validation.acm-validations.aws"
        },
      ]
    }
  }
}

mock_provider "archive" {}

# Synthetic 12-digit mock account ID assembled without a literal account token.
override_data {
  target = data.aws_caller_identity.current
  values = {
    account_id = 1e11
  }
}

variables {
  application                   = "good-neighbor"
  environment                   = "test"
  data_classification           = "internal"
  tags                          = {}
  bedrock_model_id              = "test-model"
  setup_code_email_identity_arn = "arn:aws:ses:us-west-2:aws:identity/example.org"
  provider_app_url              = "https://example.org/"
  sf311_media_domain_name       = "media.example.org"
  sf311_media_zone_id           = "Z0000000000000"
}

run "storage_and_transport_hardening" {
  command = apply

  # Distinguish uploads from the other mocked buckets in IAM assertions.
  override_resource {
    target = aws_s3_bucket.uploads
    values = { arn = "arn:aws:s3:::mock-uploads" }
  }

  plan_options {
    target = [
      aws_acm_certificate.sf311_media,
      aws_cloudfront_function.sf311_media_path,
      aws_cloudwatch_metric_alarm.admin_health_check,
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog,
      aws_cloudwatch_metric_alarm.cloudfront_5xx,
      aws_cloudwatch_metric_alarm.stream_age,
      aws_cognito_user_pool.users,
      aws_cognito_user_pool_client.admin,
      aws_dynamodb_table.app,
      aws_iam_role_policy.analytics_export,
      aws_iam_role_policy.api,
      aws_iam_role_policy.authorizer,
      aws_iam_role_policy.client_events_gateway,
      aws_iam_role_policy.auto_proof,
      aws_iam_role_policy.duplicate_dispatch,
      aws_iam_role_policy.duplicate_worker,
      aws_iam_role_policy.support,
      aws_kms_key.alarms_us_east_1,
      aws_kms_key.app,
      aws_lambda_event_source_mapping.auto_proof,
      aws_lambda_event_source_mapping.revocation_outbox,
      aws_lambda_function.api,
      aws_lambda_function.support,
      aws_lambda_permission.analytics_lake_s3,
      aws_s3_bucket_ownership_controls.access_logs,
      aws_s3_bucket_server_side_encryption_configuration.access_logs,
      aws_s3_bucket_policy.access_logs,
      aws_s3_bucket_policy.frontend,
      aws_s3_bucket_policy.admin_frontend,
      aws_s3_bucket_policy.analytics_lake,
      aws_sqs_queue_policy.tls_only,
      aws_sns_topic_policy.tls_only,
      aws_sns_topic_policy.alarms_us_east_1_tls_only,
      aws_wafv2_web_acl.web,
    ]
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.namespace == "AWS/SQS" &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.metric_name == "ApproximateAgeOfOldestMessage" &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.dimensions["QueueName"] == aws_sqs_queue.auto_proof.name &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.statistic == "Maximum" &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.comparison_operator == "GreaterThanThreshold" &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.threshold == 900 &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.period == 300 &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.evaluation_periods == 2 &&
      aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.treat_missing_data == "notBreaching" &&
      one(aws_cloudwatch_metric_alarm.auto_proof_queue_backlog.alarm_actions) == aws_sns_topic.alarms.arn
    )
    error_message = "Alert the stage topic when the oldest waiting proof job exceeds 15 minutes in two consecutive five-minute periods."
  }

  assert {
    condition = (
      one([for s in jsondecode(aws_iam_role_policy.auto_proof.policy).Statement :
        s.Resource if s.Effect == "Allow" && contains(s.Action, "s3:ListBucket")
      ]) == aws_s3_bucket.uploads.arn &&
      one([for s in jsondecode(aws_iam_role_policy.auto_proof.policy).Statement :
        s.Resource if s.Effect == "Allow" && contains(s.Action, "s3:GetObject")
      ]) == "${aws_s3_bucket.uploads.arn}/checks/*"
    )
    error_message = "Auto-proof must distinguish missing photos using ListBucket on uploads and limit object reads to checks/*."
  }

  assert {
    condition = (
      aws_lambda_function.auto_proof.environment[0].variables.AUTO_PROOF_ENABLED == "false" &&
      aws_lambda_function.auto_proof.environment[0].variables.AUTO_PROOF_SITE_IDS == "" &&
      aws_lambda_function.api.environment[0].variables.AUTO_PROOF_ENABLED == "false" &&
      aws_lambda_event_source_mapping.auto_proof.enabled &&
      aws_lambda_event_source_mapping.auto_proof.event_source_arn == aws_sqs_queue.auto_proof.arn &&
      aws_lambda_function.auto_proof.reserved_concurrent_executions == 2 &&
      one(aws_lambda_event_source_mapping.auto_proof.scaling_config).maximum_concurrency == 2 &&
      !strcontains(aws_iam_role_policy.auto_proof.policy, "DUP_COMPARISON_PACER") &&
      !strcontains(jsonencode(aws_lambda_function.auto_proof.environment), "DUPLICATE_")
    )
    error_message = "Proof must consume its own queue with bounded concurrency and no duplicate credentials or comparison pacer."
  }

  assert {
    condition     = aws_dynamodb_table.app.deletion_protection_enabled == true
    error_message = "The application DynamoDB table must have deletion protection enabled."
  }

  assert {
    condition = (
      aws_lambda_event_source_mapping.revocation_outbox.bisect_batch_on_function_error == true
      && aws_lambda_event_source_mapping.revocation_outbox.maximum_retry_attempts == -1
      && aws_lambda_event_source_mapping.revocation_outbox.maximum_record_age_in_seconds == 82800
      && one(one(aws_lambda_event_source_mapping.revocation_outbox.destination_config).on_failure).destination_arn == aws_sqs_queue.submissions_dlq.arn
    )
    error_message = "The outbox stream mapping must bisect failed batches, keep retrying with no retry cap so an outage heals on its own, and leave a dead-letter message for a record it gives up on at 23 hours."
  }

  assert {
    condition = alltrue([
      for key in ["worker", "duplicate-dispatch"] :
      aws_cloudwatch_metric_alarm.stream_age[key].metric_name == "IteratorAge"
      && aws_cloudwatch_metric_alarm.stream_age[key].threshold == 300000
      && aws_cloudwatch_metric_alarm.stream_age[key].treat_missing_data == "notBreaching"
    ])
    error_message = "Both DynamoDB stream consumers must alarm when they fall more than 5 minutes behind."
  }

  assert {
    condition = (
      aws_route53_health_check.admin.resource_path == "/"
      && aws_cloudwatch_metric_alarm.admin_health_check.metric_name == "HealthCheckStatus"
      && aws_cloudwatch_metric_alarm.admin_health_check.treat_missing_data == "breaching"
      && aws_cloudwatch_metric_alarm.admin_health_check.alarm_actions == toset([aws_sns_topic.alarms_us_east_1.arn])
    )
    error_message = "The admin hostname must have its own uptime check that alarms, including when the check reports nothing."
  }

  assert {
    condition = alltrue([
      for key in ["app", "admin"] :
      aws_cloudwatch_metric_alarm.cloudfront_5xx[key].threshold == 5
      && alltrue([
        for query in aws_cloudwatch_metric_alarm.cloudfront_5xx[key].metric_query :
        one(query.metric).period == 60 if length(query.metric) > 0
      ])
      && aws_cloudwatch_metric_alarm.cloudfront_5xx[key].alarm_actions == toset([aws_sns_topic.alarms_us_east_1.arn])
    ])
    error_message = "Both CloudFront distributions must alarm on 5xx responses, counted one minute at a time."
  }

  assert {
    condition     = one(aws_s3_bucket_ownership_controls.access_logs.rule).object_ownership == "BucketOwnerEnforced"
    error_message = "The access-logs bucket must use BucketOwnerEnforced instead of legacy ACLs."
  }

  assert {
    condition     = one(aws_s3_bucket_server_side_encryption_configuration.access_logs.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    error_message = "S3 server-access-log delivery requires SSE-S3 (AES256), not SSE-KMS."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_s3_bucket_policy.access_logs.policy).Statement : (
        s.Effect == "Allow"
        && s.Principal.Service == "logging.s3.amazonaws.com"
        && s.Action == "s3:PutObject"
        && length(s.Resource) == 4
        && s.Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id
      )
      if s.Sid == "AllowS3LogDelivery"
    ])
    error_message = "The access-logs bucket policy must allow logging.s3.amazonaws.com to deliver logs from all four logged buckets in this account."
  }

  assert {
    condition = alltrue([
      for policy in [
        aws_s3_bucket_policy.access_logs.policy,
        aws_s3_bucket_policy.frontend.policy,
        aws_s3_bucket_policy.admin_frontend.policy,
        aws_s3_bucket_policy.analytics_lake.policy,
        ] : anytrue([
          for s in jsondecode(policy).Statement : (
            s.Effect == "Deny"
            && s.Condition.Bool["aws:SecureTransport"] == "false"
          )
          if s.Sid == "DenyInsecureTransport"
      ])
    ])
    error_message = "Every hardened S3 bucket policy must deny requests when aws:SecureTransport is false."
  }

  assert {
    condition     = length(aws_sqs_queue_policy.tls_only) == 15
    error_message = "Expected TLS-only queue policies on all 15 SQS queues."
  }

  assert {
    condition = alltrue([
      for p in values(aws_sqs_queue_policy.tls_only) : anytrue([
        for s in jsondecode(p.policy).Statement : (
          s.Effect == "Deny"
          && s.Action == "sqs:*"
          && s.Condition.Bool["aws:SecureTransport"] == "false"
        )
        if s.Sid == "DenyInsecureTransport"
      ])
    ])
    error_message = "Every SQS queue policy must deny non-TLS transport."
  }

  assert {
    condition = alltrue([
      for policy in concat(
        [for p in values(aws_sns_topic_policy.tls_only) : p.policy],
        [aws_sns_topic_policy.alarms_us_east_1_tls_only.policy],
        ) : (
        anytrue([
          for s in jsondecode(policy).Statement : (
            s.Effect == "Deny"
            && s.Principal == "*"
            && s.Condition.Bool["aws:SecureTransport"] == "false"
          )
          if s.Sid == "DenyInsecureTransport"
        ])
        && anytrue([
          for s in jsondecode(policy).Statement : (
            s.Effect == "Allow"
            && s.Principal.Service == "cloudwatch.amazonaws.com"
            && s.Action == "SNS:Publish"
            && s.Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id
          )
          if s.Sid == "AllowCloudWatchAlarmsPublish"
        ])
      )
    ])
    error_message = "Every SNS topic policy must deny non-TLS transport while preserving CloudWatch Alarms publish permissions."
  }

  assert {
    # SNS topic policies accept this documented action set, not SNS:* or
    # identity-policy-only actions such as CreateTopic and Unsubscribe.
    # Publish also covers PublishBatch; SNS:PublishBatch is not a policy action.
    condition = alltrue([
      for policy in concat(
        [for p in values(aws_sns_topic_policy.tls_only) : p.policy],
        [aws_sns_topic_policy.alarms_us_east_1_tls_only.policy],
        ) : alltrue([
          for sid in ["AllowAccountAccess", "DenyInsecureTransport"] : anytrue([
            for s in jsondecode(policy).Statement : (
              try(toset([for action in s.Action : lower(action)]), toset([])) == toset([
                "sns:addpermission",
                "sns:deletetopic",
                "sns:getdataprotectionpolicy",
                "sns:gettopicattributes",
                "sns:listsubscriptionsbytopic",
                "sns:listtagsforresource",
                "sns:publish",
                "sns:putdataprotectionpolicy",
                "sns:removepermission",
                "sns:settopicattributes",
                "sns:subscribe",
              ])
            )
            if s.Sid == sid
          ])
      ])
    ])
    error_message = "SNS account access and TLS denies must enumerate the supported topic-policy actions in both regions; service wildcards are rejected by SNS."
  }

  assert {
    condition = alltrue([
      for p in concat(
        values(aws_sns_topic_policy.tls_only),
        [aws_sns_topic_policy.alarms_us_east_1_tls_only],
        ) : anytrue([
          for s in jsondecode(p.policy).Statement : (
            s.Effect == "Allow"
            && s.Principal.AWS == "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
            && s.Resource == p.arn
          )
          if s.Sid == "AllowAccountAccess"
      ])
    ])
    error_message = "SNS policies must preserve account IAM delegation scoped to each topic."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_sns_topic_policy.tls_only["alarms"].policy).Statement : (
        s.Effect == "Allow"
        && s.Principal.Service == "cloudformation.amazonaws.com"
        && s.Action == "SNS:Publish"
      )
      if s.Sid == "AllowCloudFormationPublish"
    ])
    error_message = "The primary alarms topic must preserve CloudFormation stack notification publishing."
  }

  assert {
    condition = (
      aws_cognito_user_pool.users.user_pool_tier == "PLUS"
      && one(aws_cognito_user_pool.users.user_pool_add_ons).advanced_security_mode == "AUDIT"
    )
    error_message = "Cognito must record authentication events in Plus audit-only mode."
  }

  assert {
    condition     = contains(one(aws_cognito_user_pool.users.user_attribute_update_settings).attributes_require_verification_before_update, "email")
    error_message = "Cognito user pool must require email verification before updating an email attribute."
  }

  assert {
    condition     = !contains(aws_cognito_user_pool_client.admin.write_attributes, "email") && !contains(aws_cognito_user_pool_client.admin.write_attributes, "email_verified")
    error_message = "The admin Cognito app client must not allow self-service writes to email or email_verified."
  }

  assert {
    condition = (
      aws_cognito_user_pool_client.admin.access_token_validity <= 15
      && one(aws_cognito_user_pool_client.admin.token_validity_units).access_token == "minutes"
      && aws_cognito_user_pool_client.admin.id_token_validity <= 15
      && one(aws_cognito_user_pool_client.admin.token_validity_units).id_token == "minutes"
    )
    error_message = "Admin access and ID tokens must stay short-lived (<= 15 minutes) so suspensions and demotions bite quickly."
  }

  assert {
    condition = (
      !contains(keys(aws_lambda_function.support.environment[0].variables), "SUPPORT_ORIGIN_TOKEN")
      && contains(keys(aws_lambda_function.support.environment[0].variables), "SUPPORT_ORIGIN_TOKEN_SECRET_ARN")
      && !contains(keys(aws_lambda_function.api.environment[0].variables), "SHORT_CODE_ORIGIN_TOKEN")
      && contains(keys(aws_lambda_function.api.environment[0].variables), "SHORT_CODE_ORIGIN_TOKEN_SECRET_ARN")
    )
    error_message = "Origin verification tokens must be referenced by Secrets Manager ARN, never passed as plaintext Lambda environment variables."
  }

  assert {
    condition = (
      contains(keys(aws_lambda_function.support.environment[0].variables), "SUPPORT_ORIGIN_TOKEN_VERSION")
      && contains(keys(aws_lambda_function.api.environment[0].variables), "SHORT_CODE_ORIGIN_TOKEN_VERSION")
    )
    error_message = "Both origin-token consumers must carry the secret version id so a rotation restarts them instead of leaving the old token cached."
  }

  assert {
    condition = alltrue([
      for doc in [data.aws_iam_policy_document.support, data.aws_iam_policy_document.api] : (
        anytrue([
          for s in doc.statement :
          contains(s.actions, "secretsmanager:GetSecretValue") && contains(s.resources, aws_secretsmanager_secret.support_origin.arn)
        ])
        && anytrue([
          for s in doc.statement :
          contains(s.actions, "kms:Decrypt") && contains(s.resources, aws_kms_key.support_origin.arn)
        ])
      )
    ])
    error_message = "Both support and api Lambda roles must be granted GetSecretValue and kms:Decrypt on the support_origin secret and key."
  }

  assert {
    condition = anytrue([
      for rule in aws_wafv2_web_acl.web.rule : (
        length(rule.override_action[0].none) == 1
        && rule.statement[0].managed_rule_group_statement[0].name == "AWSManagedRulesAmazonIpReputationList"
        && rule.statement[0].managed_rule_group_statement[0].vendor_name == "AWS"
        && rule.visibility_config[0].sampled_requests_enabled == false
      )
      if rule.name == "AWSManagedRulesAmazonIpReputationList"
    ])
    error_message = "WAF ACL must include AWSManagedRulesAmazonIpReputationList in blocking mode with request sampling disabled."
  }

  assert {
    condition = alltrue([
      for rule in aws_wafv2_web_acl.web.rule : alltrue(concat(
        [
          for b in try(rule.statement[0].rate_based_statement[0].scope_down_statement[0].byte_match_statement, []) :
          contains([for t in b.text_transformation : t.type], "URL_DECODE")
          && contains([for t in b.text_transformation : t.type], "NORMALIZE_PATH")
        ],
        [
          for s in try(rule.statement[0].rate_based_statement[0].scope_down_statement[0].or_statement[0].statement, []) :
          contains([for t in s.byte_match_statement[0].text_transformation : t.type], "URL_DECODE")
          && contains([for t in s.byte_match_statement[0].text_transformation : t.type], "NORMALIZE_PATH")
        ],
      ))
      if contains([
        "SupportRateLimit",
        "ClientErrorsRateLimit",
        "FeedbackRateLimit",
        "DeviceAuthRateLimit",
        "EnrollmentCodeRateLimit",
        "ManagerAccessRateLimit",
        "ClientEventsRateLimit",
      ], rule.name)
    ])
    error_message = "Every path-scoped WAF rate-limit rule must apply URL_DECODE and NORMALIZE_PATH to prevent percent-encoding and slash-normalization bypasses."
  }

  assert {
    condition     = aws_lambda_permission.analytics_lake_s3.source_account == data.aws_caller_identity.current.account_id
    error_message = "S3 invoke permission on analytics_convert must pin source_account to prevent confused-deputy invocation."
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.authorizer.statement : (
        s.sid == "QueryLegacyProviderMemberships"
        && anytrue([
          for c in s.condition : c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && contains(c.values, "false")
        ])
      )
    ])
    error_message = "Authorizer ForAllValues DynamoDB LeadingKeys condition must pair with Null = false."
  }

  assert {
    condition = anytrue([
      for s in data.aws_iam_policy_document.analytics_export.statement : (
        s.sid == "WatermarkItem"
        && anytrue([
          for c in s.condition : c.test == "ForAllValues:StringEquals" && c.variable == "dynamodb:LeadingKeys" && contains(c.values, "ANALYTICS#EXPORT")
        ])
        && anytrue([
          for c in s.condition : c.test == "Null" && c.variable == "dynamodb:LeadingKeys" && contains(c.values, "false")
        ])
      )
    ])
    error_message = "analytics_export WatermarkItem DynamoDB access must be scoped to ANALYTICS#EXPORT."
  }

  assert {
    condition = alltrue([
      for policy in [
        aws_iam_role_policy.duplicate_dispatch.policy,
        aws_iam_role_policy.duplicate_worker.policy,
        ] : alltrue([
          for s in jsondecode(policy).Statement : (
            try(s.Condition["ForAllValues:StringLike"]["dynamodb:LeadingKeys"], null) != null
            && try(s.Condition.Null["dynamodb:LeadingKeys"], null) == "false"
          )
          if contains(s.Action, "dynamodb:PutItem")
      ])
    ])
    error_message = "duplicate_dispatch and duplicate_worker dynamodb:PutItem statements must enforce LeadingKeys conditions."
  }

  assert {
    condition = anytrue([
      for s in jsondecode(aws_kms_key.app.policy).Statement :
      !contains(try(tolist(s.Condition.ArnLike["kms:EncryptionContext:aws:logs:arn"]), [s.Condition.ArnLike["kms:EncryptionContext:aws:logs:arn"]]), "arn:aws:logs:${data.aws_region.current.name}:${data.aws_caller_identity.current.account_id}:log-group:*")
      if s.Sid == "AllowCloudWatchLogs"
    ])
    error_message = "aws_kms_key.app AllowCloudWatchLogs must scope to this application's log-group prefixes, not log-group:*."
  }
}

run "sf311_media_edge_restriction" {
  command = apply

  plan_options {
    target = [
      aws_cloudfront_distribution.sf311_media,
    ]
  }

  assert {
    condition = anytrue([
      for fa in one(aws_cloudfront_distribution.sf311_media.default_cache_behavior).function_association :
      fa.event_type == "viewer-request" && fa.function_arn == aws_cloudfront_function.sf311_media_path.arn
    ])
    error_message = "sf311_media CloudFront distribution must attach sf311_media_path viewer-request function to restrict paths to /v1/311-media."
  }
}
