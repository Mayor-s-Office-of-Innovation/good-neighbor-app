terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.71"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }

  backend "s3" {
    bucket         = "good-neighbor-app-terraform-state"
    key            = "dev/terraform.tfstate"
    region         = "us-west-2"
    dynamodb_table = "good-neighbor-app-terraform-locks"
    encrypt        = true
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = local.common_tags
  }
}

# CLOUDFRONT-scoped WAF must be created in us-east-1; the module takes this as an
# aliased provider.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = local.common_tags
  }
}

locals {
  common_tags = {
    Application        = var.application
    ApplicationOwner   = var.application_owner
    Environment        = var.environment
    DataClassification = var.data_classification
    InternetExposure   = var.internet_exposure
    AssetCriticality   = var.asset_criticality
    Compliance         = var.compliance
  }
}

module "app" {
  # DEV is a linked account: tag activation belongs to the billing payer.
  # CI forgets the old activation state without calling the Cost Explorer API.
  manage_application_cost_allocation_tag = false
  source                                 = "../../modules/app"
  setup_code_email_identity_arn          = aws_sesv2_email_identity.setup_codes.arn
  provider_app_url                       = "https://${local.frontend_domain_name}/"
  # The authenticated relay was verified directly against Proofpoint before enablement.
  provision_city_smtp_relay_foundation = true
  enable_city_smtp_relay               = true
  city_smtp_from_address               = "goodneighbor-dev@sf.gov"
  enable_cognito_custom_email_sender   = true
  cognito_admin_app_url                = "https://ds7mtnddz2r23.cloudfront.net/"

  providers = {
    aws           = aws
    aws.us_east_1 = aws.us_east_1
  }

  application                              = var.application
  environment                              = var.environment
  data_classification                      = var.data_classification
  bedrock_model_id                         = var.bedrock_model_id
  duplicate_comparison_requests_per_second = 3
  # Measured saturation of the shared 3/s gate; production keeps the module default.
  duplicate_worker_maximum_concurrency = 20
  enable_duplicate_detection           = var.enable_duplicate_detection
  enable_policy_editor                 = var.enable_policy_editor
  enable_cloudwatch_omni               = var.enable_cloudwatch_omni
  cloudwatch_omni_members              = var.cloudwatch_omni_members
  cloudwatch_omni_sso_permission_sets  = var.cloudwatch_omni_sso_permission_sets
  enable_auto_proof                    = var.enable_auto_proof
  auto_proof_site_ids                  = var.auto_proof_site_ids
  exception_mode                       = var.exception_mode
  exception_site_ids                   = var.exception_site_ids
  analyzer_base_url                    = "https://ipipaqh985.execute-api.us-east-1.amazonaws.com/dev"
  enable_311_submission                = true
  enable_311_async_filing              = true
  enable_dashboard_support_chat        = true
  enable_support_chat                  = true
  # PostHog feedback survey (see docs/runbooks/feedback-ops.md §3): plain
  # identifiers, not secrets. The phc_ ingest key itself is set out-of-band
  # via put-secret-value on gnp-dev-posthog-project-api-key.
  feedback_survey_id      = "01a0633b-35d7-0000-9917-4ad2f1a7aa60"
  feedback_question_id    = "256e7e9d-9579-489a-ad5f-bcdd1b8e6baf"
  alarm_emails            = var.alarm_emails
  tags                    = local.common_tags
  sf311_media_domain_name = "media.${local.frontend_domain_name}"
  sf311_media_zone_id     = aws_route53_zone.frontend_subdomain.zone_id

  frontend_domain_names           = [local.frontend_domain_name]
  frontend_certificate_arn        = aws_acm_certificate_validation.frontend.certificate_arn
  media_signing_public_key_pem    = var.media_signing_public_key_pem
  duplicate_alarm_route_confirmed = var.duplicate_alarm_route_confirmed
  posthog_digest_route_confirmed  = var.posthog_digest_route_confirmed

  # Dev only: plan-dev.yml plans dev, and prod plans run in its own deploy job.
  plan_role_github_subject = "repo:Mayor-s-Office-of-Innovation/good-neighbor-app:environment:dev-plan"
  plan_role_state_object   = "good-neighbor-app-terraform-state/dev/terraform.tfstate"
  plan_role_lock_table     = "good-neighbor-app-terraform-locks"
}
