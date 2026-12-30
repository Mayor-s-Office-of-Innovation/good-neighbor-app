variable "aws_region" {
  description = "AWS region for the environment."
  type        = string
  default     = "us-west-2"
}

variable "application" {
  description = "Required CCSF Application tag."
  type        = string
  default     = "Good-Neighbor-App"
}

variable "application_owner" {
  description = "Required CCSF ApplicationOwner tag."
  type        = string
  default     = "innovation@sfgov.org"
}

variable "environment" {
  description = "Required CCSF Environment tag."
  type        = string
  default     = "dev"
}

variable "data_classification" {
  description = "Required CCSF DataClassification tag."
  type        = string
  default     = "sensitive"

  validation {
    condition     = contains(["public", "internal", "sensitive", "protected", "regulated"], var.data_classification)
    error_message = "Data classification must match the CCSF SDLC allowed values."
  }
}

variable "internet_exposure" {
  description = "Required CCSF InternetExposure tag."
  type        = string
  default     = "public-facing"

  validation {
    condition     = contains(["public-facing", "internal-only"], var.internet_exposure)
    error_message = "Internet exposure must be public-facing or internal-only."
  }
}

variable "asset_criticality" {
  description = "Required CCSF AssetCriticality tag."
  type        = string
  default     = "tier-2"

  validation {
    condition     = contains(["tier-1", "tier-2", "tier-3", "tier-4"], var.asset_criticality)
    error_message = "Asset criticality must match the CCSF resilience tiers."
  }
}

variable "compliance" {
  description = "Required CCSF Compliance tag. None means no current regulated regime."
  type        = string
  default     = "None"

  validation {
    condition     = length(trimspace(var.compliance)) > 0
    error_message = "Compliance must be non-empty; use None when no regulated regime applies."
  }
}

variable "bedrock_model_id" {
  description = "Bedrock model or inference profile ID for deployed description validation."
  type        = string
  default     = "anthropic.claude-sonnet-4-20250514-v1:0"
}

variable "enable_duplicate_detection" {
  type        = bool
  default     = true
  description = "Enable the isolated shadow matcher after the comparison endpoint and secret are provisioned."
}

variable "alarm_emails" {
  description = "Email addresses subscribed to the CloudWatch alarm SNS topics (home region + us-east-1). Each address receives one confirmation email per topic. Empty = topics exist, nobody is notified."
  type        = list(string)
  default     = ["aaron.hans@sf.gov"]
}

variable "media_signing_public_key_pem" {
  type        = string
  default     = ""
  description = "PEM public key for CloudFront signed media cookies; see the module variable of the same name and docs/runbooks/media-safeguards.md."
}

variable "enable_cloudwatch_omni" {
  type        = bool
  default     = false
  description = "Provision the CloudWatch Omni domain and space scoped to this application's log groups."
}

variable "cloudwatch_omni_members" {
  type = map(object({
    principal_type = string
    principal_id   = string
    permission     = optional(string, "READ")
  }))
  default     = {}
  description = "Omni space grants by name; see the module variable of the same name."
}

variable "cloudwatch_omni_sso_permission_sets" {
  type        = map(string)
  default     = {}
  description = "Omni permission by Identity Center permission-set name; see the module variable of the same name."
}

variable "duplicate_alarm_route_confirmed" {
  description = "Remove the original duplicate-alarm notification fallback only after confirming the separate topic subscriptions and verifying delivery."
  type        = bool
  default     = false
}

variable "posthog_digest_route_confirmed" {
  description = "Cut PostHog warnings over to the digest only after both forwarding paths and actual digest receipt are verified in this environment."
  type        = bool
  default     = false
}

variable "enable_policy_editor" {
  description = "Enable supervisor policy authoring and the policy API body-size exceptions."
  type        = bool
  default     = false
}

variable "enable_auto_proof" {
  type        = bool
  default     = false
  description = "Enable automatic proof for ALL sites. Leave false for a site pilot."
}

variable "auto_proof_site_ids" {
  type        = set(string)
  default     = []
  description = "Exact site IDs enabled independently of the global auto-proof switch."
}

variable "exception_mode" {
  description = "Site graffiti exceptions rollout mode."
  type        = string
  default     = "active"
}

variable "exception_site_ids" {
  description = "Only these sites use exceptions. Empty enables all sites."
  type        = set(string)
  default     = []
}
