/**
 * @typedef {object} AppConfig
 * @property {string} uploadBucket
 * @property {string} [complaintBucket]
 * @property {string} [complianceLetterBucket]
 * @property {string} [analysisQueueUrl]
 * @property {string} [sf311QueueUrl]
 * @property {string} queueUrl
 * @property {string} dynamoTable
 * @property {string} [cognitoUserPoolId]
 * @property {string} [analyzerBaseUrl]
 * @property {string} [analyzerApiKey]
 * @property {string} [analyzerApiKeySecretArn]
 * @property {string} [analyzerPublisherApiKey]
 * @property {string} [analyzerPublisherApiKeySecretArn]
 * @property {string} [posthogProjectApiKey]
 * @property {string} [posthogApiKeySecretArn]
 * @property {string} [posthogFeedbackSurveyId]
 * @property {string} [posthogFeedbackQuestionId]
 * @property {string} [sf311MediaBaseUrl]
 * @property {string} [sf311CreateSrUrl]
 * @property {string} [sf311UpdateSrUrl]
 * @property {string} [sf311AgencyLookupUrl]
 * @property {string} [sf311GetRequestUrl]
 * @property {string} [sf311BasicAuthSecretArn]
 * @property {string} [sf311BasicAuthUser]
 * @property {string} [sf311BasicAuthPass]
 * @property {string} [sf311DefaultResponsibleAgency]
 * @property {string} [sf311ClassifierServiceCodeMap]
 * @property {boolean} [reverseGeocodingEnabled]
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {AppConfig}
 */
export function getConfig(env = process.env) {
  const required = {
    uploadBucket: env.S3_UPLOAD_BUCKET,
    queueUrl: env.SQS_QUEUE_URL,
    dynamoTable: env.DYNAMO_TABLE,
  };

  for (const [name, value] of Object.entries(required)) {
    if (!value) {
      throw new Error(`Missing required environment variable for ${name}`);
    }
  }

  const config = /** @type {AppConfig} */ (required);
  if (env.ANALYSIS_QUEUE_URL) config.analysisQueueUrl = env.ANALYSIS_QUEUE_URL;
  if (env.SF311_QUEUE_URL) config.sf311QueueUrl = env.SF311_QUEUE_URL;
  if (env.S3_COMPLAINT_BUCKET) {
    config.complaintBucket = env.S3_COMPLAINT_BUCKET;
  }
  if (env.S3_COMPLIANCE_LETTER_BUCKET) {
    config.complianceLetterBucket = env.S3_COMPLIANCE_LETTER_BUCKET;
  }
  if (env.COGNITO_USER_POOL_ID)
    config.cognitoUserPoolId = env.COGNITO_USER_POOL_ID;
  if (env.REVERSE_GEOCODING_ENABLED === "true") {
    config.reverseGeocodingEnabled = true;
  }

  // Analyzer wiring is optional at load time: the check/artifact API handlers
  // don't touch the analyzer, and leaving it optional lets the config load in
  // the local API and unit tests where no analyzer is configured. The analyze
  // worker validates its own needs (base URL + a key source) at invocation.
  if (env.ANALYZER_BASE_URL) config.analyzerBaseUrl = env.ANALYZER_BASE_URL;
  if (env.ANALYZER_API_KEY) config.analyzerApiKey = env.ANALYZER_API_KEY;
  if (env.ANALYZER_API_KEY_SECRET_ARN) {
    config.analyzerApiKeySecretArn = env.ANALYZER_API_KEY_SECRET_ARN;
  }

  if (env.ANALYZER_PUBLISHER_API_KEY)
    config.analyzerPublisherApiKey = env.ANALYZER_PUBLISHER_API_KEY;
  if (env.ANALYZER_PUBLISHER_API_KEY_SECRET_ARN)
    config.analyzerPublisherApiKeySecretArn =
      env.ANALYZER_PUBLISHER_API_KEY_SECRET_ARN;

  Object.assign(config, getPosthogConfig(env));

  if (env.SF311_MEDIA_BASE_URL)
    config.sf311MediaBaseUrl = env.SF311_MEDIA_BASE_URL;
  if (env.SF311_CREATESR_URL) config.sf311CreateSrUrl = env.SF311_CREATESR_URL;
  if (env.SF311_UPDATESR_URL) config.sf311UpdateSrUrl = env.SF311_UPDATESR_URL;
  if (env.SF311_AGENCY_LOOKUP_URL) {
    config.sf311AgencyLookupUrl = env.SF311_AGENCY_LOOKUP_URL;
  }
  if (
    !env.SF311_GET_REQUEST_URL &&
    /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(
      env.SF311_LATEST_UPDATES_URL || "",
    )
  ) {
    config.sf311GetRequestUrl =
      new URL("/get_request_by_srnum/", env.SF311_LATEST_UPDATES_URL).href +
      "{mysr}";
  }
  if (env.SF311_GET_REQUEST_URL) {
    config.sf311GetRequestUrl = env.SF311_GET_REQUEST_URL;
  }
  if (env.SF311_BASIC_AUTH_SECRET_ARN) {
    config.sf311BasicAuthSecretArn = env.SF311_BASIC_AUTH_SECRET_ARN;
  }
  if (env.SF311_BASIC_AUTH_USER) {
    config.sf311BasicAuthUser = env.SF311_BASIC_AUTH_USER;
  }
  if (env.SF311_BASIC_AUTH_PASS) {
    config.sf311BasicAuthPass = env.SF311_BASIC_AUTH_PASS;
  }
  if (env.SF311_DEFAULT_RESPONSIBLE_AGENCY) {
    config.sf311DefaultResponsibleAgency = env.SF311_DEFAULT_RESPONSIBLE_AGENCY;
  }
  if (env.SF311_CLASSIFIER_SERVICE_CODE_MAP) {
    config.sf311ClassifierServiceCodeMap =
      env.SF311_CLASSIFIER_SERVICE_CODE_MAP;
  }

  return config;
}

/**
 * Complaint evidence has a one-year retention boundary and must never fall
 * back to the 30-day check-photo bucket.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getComplaintBucket(env = process.env) {
  if (!env.S3_COMPLAINT_BUCKET) {
    throw new Error(
      "Missing required environment variable for complaintBucket",
    );
  }
  return env.S3_COMPLAINT_BUCKET;
}

/**
 * Compliance letters must never silently fall back to the expiring media
 * bucket. This validation stays scoped to letter operations so unrelated
 * commands do not need letter storage configured.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getComplianceLetterBucket(env = process.env) {
  if (!env.S3_COMPLIANCE_LETTER_BUCKET) {
    throw new Error(
      "Missing required environment variable for complianceLetterBucket",
    );
  }
  return env.S3_COMPLIANCE_LETTER_BUCKET;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getDynamoTableName(env = process.env) {
  if (!env.DYNAMO_TABLE) {
    throw new Error("Missing required environment variable for dynamoTable");
  }
  return env.DYNAMO_TABLE;
}

/**
 * Configuration for the standalone intake Lambda. It deliberately has no
 * dependency on the API's storage, queue, or database environment variables.
 * @typedef {Pick<AppConfig, "posthogProjectApiKey" | "posthogApiKeySecretArn" | "posthogFeedbackSurveyId" | "posthogFeedbackQuestionId">} PosthogConfig
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {PosthogConfig}
 */
export function getPosthogConfig(env = process.env) {
  /** @type {PosthogConfig} */
  const config = {};
  // PostHog forwarder wiring is likewise optional at load time: unset/empty
  // means the client-error forwarder runs in log-only mode (validate + log,
  // no egress) — the governance-gate default. See handlers/posthog-api-key.js.
  if (env.POSTHOG_PROJECT_API_KEY) {
    config.posthogProjectApiKey = env.POSTHOG_PROJECT_API_KEY;
  }
  if (env.POSTHOG_API_KEY_SECRET_ARN) {
    config.posthogApiKeySecretArn = env.POSTHOG_API_KEY_SECRET_ARN;
  }

  // Feedback survey wiring is optional at load time: with either ID unset the
  // feedback forwarder stays in log-only mode (validate + log, no egress) —
  // the pre-config default and the kill switch. Plain identifiers, not
  // secrets. See handlers/feedback-forwarder.js.
  if (env.FEEDBACK_SURVEY_ID) {
    config.posthogFeedbackSurveyId = env.FEEDBACK_SURVEY_ID;
  }
  if (env.FEEDBACK_QUESTION_ID) {
    config.posthogFeedbackQuestionId = env.FEEDBACK_QUESTION_ID;
  }

  return config;
}

/** Policy authoring is opt-in for each environment. */
export function isPolicyEditorEnabled() {
  return process.env.POLICY_EDITOR_ENABLED === "true";
}
