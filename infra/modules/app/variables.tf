variable "application" {
  description = "Application name."
  type        = string
}

variable "environment" {
  description = "Deployment environment."
  type        = string
}

variable "s3_bucket_name_prefix" {
  description = "Optional compact prefix for generated S3 bucket names. Empty preserves the application/environment name prefix."
  type        = string
  default     = ""

  validation {
    condition     = var.s3_bucket_name_prefix == "" || can(regex("^[a-z0-9][a-z0-9-]{0,19}[a-z0-9]$", var.s3_bucket_name_prefix))
    error_message = "S3 bucket name prefix must be empty or 2-21 lowercase letters, digits, and hyphens, beginning and ending with a letter or digit."
  }
}

variable "data_classification" {
  description = "Data classification."
  type        = string
}

variable "tags" {
  description = "Required CCSF common tags."
  type        = map(string)
}

variable "analyzer_base_url" {
  description = "Base URL of the external analyzer service (empty until it deploys)."
  type        = string
  default     = ""
}

variable "sf311_test_site_ids" {
  description = "Explicit test sites eligible for retirement of rejected open 311 filings."
  type        = set(string)
  default     = []
  validation {
    condition     = alltrue([for id in var.sf311_test_site_ids : can(regex("^[a-zA-Z0-9_-]{1,256}$", id))])
    error_message = "Provide individual site IDs without separators."
  }
}

variable "enable_311_submission" {
  description = "Enable backend CreateSR submissions to SF311 HUB when task app actions run."
  type        = bool
  default     = false
}

variable "enable_311_async_filing" {
  description = "File user-confirmed 311 tickets in the background SF311 job worker instead of inside the API request. Only applies when enable_311_submission is on."
  type        = bool
  default     = false
}

variable "sf311_createsr_url" {
  description = "SF311 HUB CreateSR endpoint URL."
  type        = string
  default     = "https://oicdev-axallnoytkrb-px.integration.us-phoenix-1.ocp.oraclecloud.com/ic/api/integration/v1/flows/rest/CREATESR/2.0/servicerequest"
}

variable "sf311_updatesr_url" {
  description = "SF311 HUB UpdateSR endpoint URL for service request photo attachments."
  type        = string
  default     = "https://oicdev-axallnoytkrb-px.integration.us-phoenix-1.ocp.oraclecloud.com/ic/api/integration/v1/flows/rest/UPDATESRREST/1.0/"
}

variable "sf311_agency_lookup_url" {
  description = "SF311 HUB agency lookup endpoint URL."
  type        = string
  default     = "https://oicdev-axallnoytkrb-px.integration.us-phoenix-1.ocp.oraclecloud.com/ic/api/integration/v1/flows/rest/HUBWEB/1.0/lookup_agency_table"
}

variable "sf311_get_request_url" {
  description = "SF311 HUB single request endpoint URL; {mysr} is replaced at runtime."
  type        = string
  default     = "https://oicdev-axallnoytkrb-px.integration.us-phoenix-1.ocp.oraclecloud.com/ic/api/integration/v1/flows/rest/HUBWEB/1.0/get_request_by_srnum/{mysr}"
}

variable "sf311_default_responsible_agency" {
  description = "Optional fallback ResponsibleAgency value if the HUB lookup response does not map the selected service code."
  type        = string
  default     = ""
}

variable "sf311_classifier_service_code_map" {
  description = "JSON object mapping classifier labels to SF311 service codes, keyed by classifier id."
  type        = string
  default     = ""
}

variable "frontend_domain_names" {
  description = "Custom domain names to attach to the frontend CloudFront distribution."
  type        = list(string)
  default     = []
}

variable "frontend_certificate_arn" {
  description = "ACM certificate ARN in us-east-1 for the frontend custom domains. Empty uses the default CloudFront certificate."
  type        = string
  default     = ""

  validation {
    condition     = length(var.frontend_domain_names) == 0 || trimspace(var.frontend_certificate_arn) != ""
    error_message = "frontend_certificate_arn must be set when frontend_domain_names is non-empty."
  }
}

variable "admin_domain_names" {
  description = "Custom domain names to attach to the admin CloudFront distribution."
  type        = list(string)
  default     = []
}

variable "admin_certificate_arn" {
  description = "ACM certificate ARN in us-east-1 for the admin custom domains. Empty uses the default CloudFront certificate."
  type        = string
  default     = ""

  validation {
    condition     = length(var.admin_domain_names) == 0 || trimspace(var.admin_certificate_arn) != ""
    error_message = "admin_certificate_arn must be set when admin_domain_names is non-empty."
  }
}

variable "admin_callback_urls" {
  description = "Additional OAuth callback URLs for the admin Cognito app client."
  type        = list(string)
  default     = []
}

variable "admin_logout_urls" {
  description = "Additional OAuth logout URLs for the admin Cognito app client."
  type        = list(string)
  default     = []
}

variable "cognito_domain_prefix" {
  description = "Cognito managed-login domain prefix. Empty defaults to the env name prefix."
  type        = string
  default     = ""
}

variable "bedrock_model_id" {
  description = "Bedrock model or inference profile ID for description validation."
  type        = string
}

variable "posthog_host" {
  description = "PostHog ingest host for client-error forwarding (US cloud default; forwarder is log-only until the egress sign-off)."
  type        = string
  default     = "https://us.i.posthog.com"
}

variable "feedback_survey_id" {
  description = "PostHog survey UUID that receives `survey sent` feedback events (API-type survey, one open-text question). Either ID unset = feedback forwarder stays log-only (the kill switch)."
  type        = string
  default     = ""
}

variable "feedback_question_id" {
  description = "PostHog question UUID inside feedback_survey_id; the response key is $survey_response_<this>."
  type        = string
  default     = ""
}
variable "setup_code_email_identity_arn" {
  description = "SES identity permitted to send setup-code emails."
  type        = string
}

variable "setup_code_email_from" {
  description = "Verified setup-code sender address."
  type        = string
  default     = "codes@goodneighborsf.org"
}

variable "setup_code_email_reply_to" {
  description = "Optional monitored support reply-to address."
  type        = string
  default     = ""
}

variable "enable_city_smtp_relay" {
  description = "Create the SES Mail Manager gateway to the City Proofpoint SMTP relay. Enable only after both SMTP secret values have been populated out-of-band."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_city_smtp_relay || var.provision_city_smtp_relay_foundation
    error_message = "The City SMTP relay cannot be enabled unless its environment foundation is provisioned."
  }
}

variable "provision_city_smtp_relay_foundation" {
  description = "Create the environment's SMTP KMS key, empty secret containers, log group, and alarms. Enable in dev first; add prod only after dev verification."
  type        = bool
  default     = false
}

variable "city_smtp_relay_host" {
  description = "Public City SMTP relay hostname used by SES Mail Manager."
  type        = string
  default     = "smtp-us.ser.proofpoint.com"
}

variable "city_smtp_relay_port" {
  description = "City SMTP submission port; Proofpoint recommends 587 with STARTTLS."
  type        = number
  default     = 587

  validation {
    condition     = var.city_smtp_relay_port == 587
    error_message = "The approved Proofpoint integration must use authenticated submission on port 587."
  }
}

variable "city_smtp_from_address" {
  description = "Only envelope sender that the environment's Mail Manager rule relays to Proofpoint."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_city_smtp_relay || can(regex("^[^@]+@sf\\.gov$", var.city_smtp_from_address))
    error_message = "An enabled City SMTP relay requires an @sf.gov sender address."
  }
}

variable "enable_cognito_custom_email_sender" {
  description = "Route Cognito user-pool email through the City SMTP relay using a custom sender Lambda."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_cognito_custom_email_sender || var.enable_city_smtp_relay
    error_message = "The Cognito custom email sender requires the City SMTP relay to be enabled."
  }
}

variable "cognito_admin_app_url" {
  description = "Environment-specific Good Neighbor compliance app URL included in Cognito invitations."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_cognito_custom_email_sender || startswith(var.cognito_admin_app_url, "https://")
    error_message = "An enabled Cognito custom email sender requires an HTTPS compliance app URL."
  }
}

variable "provider_app_url" {
  description = "Public HTTPS provider app URL used in setup-code emails."
  type        = string

  validation {
    condition     = startswith(var.provider_app_url, "https://")
    error_message = "Provider app URL must use HTTPS."
  }
}

variable "media_signing_public_key_pem" {
  description = "PEM-encoded RSA public key for CloudFront signed media cookies (media.tf). Empty disables the /checks/* media behaviour and the feature; the private key is set out-of-band in Secrets Manager."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.media_signing_public_key_pem) == "" || startswith(trimspace(var.media_signing_public_key_pem), "-----BEGIN PUBLIC KEY-----")
    error_message = "media_signing_public_key_pem must be a PEM public key (-----BEGIN PUBLIC KEY-----) or empty."
  }
}

variable "sf311_media_domain_name" {
  description = "Dedicated HTTPS hostname for 311 bearer links, separate from logged SPA traffic."
  type        = string
}

variable "sf311_media_zone_id" {
  description = "Route53 hosted zone for the dedicated 311 media hostname and ACM validation."
  type        = string
}

variable "manage_application_cost_allocation_tag" {
  description = "Manage Application cost-tag activation only in an account allowed to do so. Linked accounts delegate activation to their billing management account."
  type        = bool
  default     = true
}

variable "daily_cost_warning_usd" {
  description = "Daily attributed application-cost warning in USD; notification only, not a spending cap."
  type        = number
  default     = 100

  validation {
    condition     = var.daily_cost_warning_usd > 0
    error_message = "The daily cost warning must be greater than zero USD."
  }
}

variable "enable_alarm_delivery_drills" {
  description = "Provision isolated test alarms in both regions for controlled notification delivery drills."
  type        = bool
  default     = false
}

variable "enable_cloudwatch_omni" {
  description = "Provision a CloudWatch Omni domain and space that forward only this module's log groups (omni.tf). Off until dev proves it."
  type        = bool
  default     = false
}

variable "cloudwatch_omni_domain_name" {
  description = "Omni domain name, which becomes the team sign-in URL and must be unique across all CloudWatch domains. Empty uses the application/environment name prefix."
  type        = string
  default     = ""

  validation {
    condition     = var.cloudwatch_omni_domain_name == "" || (can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.cloudwatch_omni_domain_name)) && !strcontains(var.cloudwatch_omni_domain_name, "--"))
    error_message = "Omni domain name must be empty or 3-63 lowercase letters, digits, and single hyphens, beginning and ending with a letter or digit."
  }
}

variable "cloudwatch_omni_identity_center_instance_arn" {
  description = "IAM Identity Center instance ARN to add IdP sign-in to the Omni domain. Must live in the same Region as the domain. Empty keeps IAM-only sign-in."
  type        = string
  default     = ""
}

variable "cloudwatch_omni_members" {
  description = "Omni space grants by name: principal type (IAM_ROLE, IAM_USER, IDC_USER, IDC_GROUP), principal id (role ARN or Identity Center id), and permission (READ, READ_WRITE_DELETE, SPACE_ADMIN)."
  type = map(object({
    principal_type = string
    principal_id   = string
    permission     = optional(string, "READ")
  }))
  default = {}

  validation {
    condition = alltrue([
      for m in values(var.cloudwatch_omni_members) :
      contains(["IAM_ROLE", "IAM_USER", "IDC_USER", "IDC_GROUP"], m.principal_type)
      && contains(["READ", "READ_WRITE_DELETE", "SPACE_ADMIN"], m.permission)
    ])
    error_message = "Each Omni member needs principal_type IAM_ROLE, IAM_USER, IDC_USER, or IDC_GROUP and permission READ, READ_WRITE_DELETE, or SPACE_ADMIN."
  }
}

variable "cloudwatch_omni_sso_permission_sets" {
  description = "Omni space permission (READ, READ_WRITE_DELETE, SPACE_ADMIN) by IAM Identity Center permission-set name, for example { PowerUserAccess = \"READ_WRITE_DELETE\" }. Grants the shared AWSReservedSSO role for each set, so everyone holding it in this account can sign in."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for p in values(var.cloudwatch_omni_sso_permission_sets) : contains(["READ", "READ_WRITE_DELETE", "SPACE_ADMIN"], p)])
    error_message = "Each Omni SSO permission must be READ, READ_WRITE_DELETE, or SPACE_ADMIN."
  }

  validation {
    condition     = alltrue([for k in keys(var.cloudwatch_omni_sso_permission_sets) : can(regex("^[A-Za-z0-9+=,.@_-]{1,32}$", k))])
    error_message = "Each key must be an IAM Identity Center permission-set name (1-32 characters of letters, digits, and + = , . @ _ -)."
  }
}

variable "plan_role_github_subject" {
  description = "OIDC subject of the GitHub Environment allowed to run read-only Terraform plans. Empty creates no plan role."
  type        = string
  default     = ""

  validation {
    condition     = var.plan_role_github_subject == "" || can(regex("^repo:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+:environment:[A-Za-z0-9_.-]+$", var.plan_role_github_subject))
    error_message = "plan_role_github_subject must be empty or match repo:<org>/<repo>:environment:<env> with no wildcards."
  }
}

variable "plan_role_state_object" {
  description = "<bucket>/<key> of this environment's Terraform state, which the plan role reads. Required with plan_role_github_subject."
  type        = string
  default     = ""

  validation {
    condition     = var.plan_role_github_subject == "" || can(regex("^[^/]+/.+$", var.plan_role_state_object))
    error_message = "With plan_role_github_subject set, plan_role_state_object must be <bucket>/<key>, or the plan role's deny would also block the state file."
  }
}

variable "plan_role_lock_table" {
  description = "Name of the DynamoDB table that locks this environment's Terraform state. The plan role may then read the state's checksum item from it, and nothing else. Empty leaves every item read denied, and a plan cannot check the checksum."
  type        = string
  default     = ""

  validation {
    condition     = var.plan_role_lock_table == "" || can(regex("^[A-Za-z0-9_.-]{3,255}$", var.plan_role_lock_table))
    error_message = "plan_role_lock_table must be empty or a DynamoDB table name, not an ARN."
  }
}

variable "plan_role_state_kms_key_arn" {
  description = "ARN of the customer KMS key that encrypts this environment's Terraform state, which the plan role may then decrypt through S3. Empty when the state uses S3's own encryption."
  type        = string
  default     = ""

  validation {
    condition     = var.plan_role_state_kms_key_arn == "" || can(regex("^arn:aws[a-z-]*:kms:[a-z0-9-]+:[0-9]{12}:key/[A-Za-z0-9-]+$", var.plan_role_state_kms_key_arn))
    error_message = "plan_role_state_kms_key_arn must be empty or a full KMS key ARN, not an alias."
  }
}

variable "enable_policy_editor" {
  description = "Enable supervisor policy authoring and the policy API body-size exceptions."
  type        = bool
  default     = false
}

variable "exception_mode" {
  description = "Graffiti exceptions. Shadow records proposed decisions only."
  type        = string
  default     = "active"
  validation {
    condition     = contains(["off", "manage", "shadow", "active"], var.exception_mode)
    error_message = "Use off, manage, shadow or active."
  }
}

variable "exception_site_ids" {
  type        = set(string)
  default     = []
  description = "Exact site IDs for graffiti exceptions. Empty enables all sites."
  validation {
    condition     = alltrue([for id in var.exception_site_ids : can(regex("^[a-zA-Z0-9_-]{1,256}$", id))]) && length(join(",", var.exception_site_ids)) <= 512
    error_message = "Use comma-free site IDs (letters, digits, underscores, hyphens), at most 512 characters combined including separators."
  }
}
