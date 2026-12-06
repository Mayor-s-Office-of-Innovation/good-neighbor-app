// Caller-side client for the Street Conditions analysis service (ours, deployed
// standalone). It is a *thin* HTTP transport, not a domain layer: it stamps
// GNP's non-negotiable invariants onto every request and maps the service's
// documented error shape to a typed error — nothing more. Adapting the response
// into our stored shape is `adapt-scorecard.js`'s job, kept separate so the wire
// contract and our persistence stay decoupled.
//
// Invariants (see security-review.md, analyzer-auth + media-handling):
//   - `x-api-key` (GNP's per-consumer key) is a *server-side* credential — held
//     by our Lambda (Secrets Manager in prod, env for local), never on device.
//   - `store_input:false` always — the analyzer must never retain our media;
//     GNP owns retention (own S3 bucket + ~7-day lifecycle).
//   - rubric is pinned to the version we vendored types for (contract.js).
//
// Endpoints, per the service's OpenAPI + the reference tester
// (../street-conditions-analysis/tools/local-endpoint-tester/server.mjs):
//   POST /v1/analyses  — auth: x-api-key
//   GET  /v1/rubrics   — no auth
//
// Dependency-free: uses global fetch (Node 22). Tests inject `fetchImpl`/`sleep`
// so no network or timers are touched.

import { RUBRIC_ID, RUBRIC_VERSION } from "./contract.js";

/** @typedef {import("./contract.js").AnalysisResponse} AnalysisResponse */

/**
 * The service's documented error `code`s (error-response.schema.json). Kept as a
 * plain typedef — we don't switch on them beyond surfacing, but naming them
 * documents what a caller can expect on `.code`.
 * @typedef {"invalid_request" | "unknown_rubric" | "unsupported_input_type" | "unauthorized" | "forbidden_rubric" | "model_invoke_failed" | "model_unavailable" | "model_access_denied" | "invalid_model_response" | "evidence_retrieval_failed" | "analyzer_timeout"} AnalyzerErrorCode
 */

/**
 * Our own code, never sent by the service: the client gave up waiting
 * (per-attempt `requestTimeoutMs` or the overall `totalBudgetMs`). Callers on
 * the API request path map it to a 504 so the gateway never has to answer for
 * a held execution with its own 503.
 */
export const ANALYZER_TIMEOUT_CODE = "analyzer_timeout";

/** HTTP statuses worth a retry: throttling, gateway/model transients, 5xx. */
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const ERROR_BODY_TIMEOUT_MS = 5000;

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A failed analyzer call. `retryable` reflects whether the client already
 * exhausted its retries on a transient class (so the caller can decide to
 * re-queue vs. dead-letter); `code`/`details` are the service's error body when
 * present.
 */
export class AnalyzerError extends Error {
  /**
   * @param {string} message
   * @param {object} [opts]
   * @param {number} [opts.status]
   * @param {AnalyzerErrorCode | string} [opts.code]
   * @param {string[]} [opts.details]
   * @param {boolean} [opts.retryable]
   * @param {unknown} [opts.cause]
   */
  constructor(
    message,
    { status, code, details, retryable = false, cause } = {},
  ) {
    super(message);
    this.name = "AnalyzerError";
    /** @type {number | undefined} */
    this.status = status;
    /** @type {AnalyzerErrorCode | string | undefined} */
    this.code = code;
    /** @type {string[] | undefined} */
    this.details = details;
    /** @type {boolean} */
    this.retryable = retryable;
    if (cause !== undefined) this.cause = cause;
  }
}

/**
 * A `metadata` block in the service's wire shape (snake_case). Same required
 * fields as the response's `AssessmentMetadata`, so we reuse that type.
 * @typedef {import("./contract.js").AssessmentMetadata} AnalyzeMetadata
 */

/**
 * One wire media item. Image needs base64 + content_type; text needs ≥5 chars.
 * Passed through verbatim — the worker (Step C) produces these from downscaled
 * S3 media, so translating a naming convention here would be busywork.
 * @typedef {{ type: "image", content_type: "image/jpeg" | "image/png" | "image/webp", base64: string, metadata?: object }} ImageMedia
 * @typedef {{ type: "text", text: string, metadata?: object }} TextMedia
 * @typedef {ImageMedia | TextMedia} AnalyzeMedia
 * @typedef {{ type: "image", image: Omit<ImageMedia, "type"> } | { type: "text", text: string }} ClassifierEvidence
 */

/**
 * Build the exact body `POST /v1/analyses` expects, stamping GNP's invariants:
 * pinned rubric, `store_input:false`, and (optionally) caller identity/trace.
 * The service schema is `additionalProperties:false` at the top level and on
 * each media item, so this returns only known keys.
 * @param {object} input
 * @param {AnalyzeMetadata} input.metadata
 * @param {AnalyzeMedia[]} input.media
 * @param {string} [input.requestId] threaded to `caller.request_id` for tracing
 * @param {{rubricId: string, rubricVersion: string}} [input.rubric] version pinned to the originating check
 * @param {string} [input.appId] threaded to `caller.app_id`
 * @param {string} [input.language] BCP-47 tag the analyzer writes the
 *   `translations` copies of `user_friendly_label`/`description` in
 *   (en/es/vi/fil/zh-Hant; unknown tags fall back to English there)
 * @returns {Record<string, unknown>}
 */
export function buildAnalyzeRequest({
  metadata,
  media,
  requestId,
  appId,
  language,
  rubric = { rubricId: RUBRIC_ID, rubricVersion: RUBRIC_VERSION },
}) {
  /** @type {Record<string, string>} */
  const caller = {};
  if (appId !== undefined) caller.app_id = appId;
  if (requestId !== undefined) caller.request_id = requestId;

  return {
    rubric_id: rubric.rubricId,
    rubric_version: rubric.rubricVersion,
    metadata,
    media,
    // Never let the analyzer persist our media — GNP owns retention.
    storage: { store_input: false, return_signed_urls: false },
    ...(language ? { language } : {}),
    ...(Object.keys(caller).length > 0 ? { caller } : {}),
  };
}

/**
 * @typedef {object} AnalyzerClientOptions
 * @property {string} baseUrl service base, e.g. https://analysis.example.org/
 * @property {string} apiKey GNP's per-consumer key (server-side only)
 * @property {string} [publisherApiKey] dedicated rubric publication credential
 * @property {typeof fetch} [fetchImpl] injectable transport (tests)
 * @property {number} [maxRetries] retries on transient failures (default 2)
 * @property {number} [baseDelayMs] backoff base, doubled per attempt (default 200)
 * @property {(ms: number) => Promise<void>} [sleep] injectable delay (tests)
 * @property {number} [requestTimeoutMs] abort one attempt (connect, headers
 *   and body, error bodies included) after this long. A timed-out attempt is
 *   NOT retried: the service may still be processing it, and the amendment
 *   POSTs are not idempotent upstream (each accepted rejection gets its own
 *   id), so a replay could commit twice. Only failures with a known outcome
 *   retry: a transport error before any response, or a retryable HTTP status.
 *   Unset = no per-attempt limit (the workers rely on their function timeout).
 * @property {number} [totalBudgetMs] wall-clock cap across every attempt and
 *   backoff; the last attempt is shortened to fit. Unset = no cap.
 * @property {() => number} [now] injectable clock (tests)
 */

/** @typedef {import("./contract.js").RubricRef} RubricRef */
/** @typedef {import("./contract.js").RubricPublication} RubricPublication */
/** @typedef {import("./contract.js").RubricPublicationRequest} RubricPublicationRequest */

/**
 * @param {RubricRef} rubric
 * @returns {string}
 */
function publicationPath({ id, version }) {
  if (
    ![id, version].every((segment) =>
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(segment),
    )
  ) {
    throw new Error("Invalid analyzer rubric reference");
  }
  return `/v1/rubrics/${id}/versions/${version}/publication`;
}

/**
 * @typedef {object} AnalyzerClient
 * @property {(input: { metadata: AnalyzeMetadata, media: AnalyzeMedia[], requestId?: string, appId?: string, language?: string, rubric?: {rubricId: string, rubricVersion: string} }) => Promise<AnalysisResponse>} analyze
 * @property {(analysisId: string, conditionId: string, input: { description: string, requestId?: string, appId?: string, language?: string }) => Promise<unknown>} editCondition
 * @property {(analysisId: string, conditionId: string, input?: { reason?: { key: "not_a_problem" | "other", note?: string }, requestId?: string, appId?: string }) => Promise<unknown>} rejectCondition
 * @property {(input: { classifierId: string, evidence: ClassifierEvidence, requestId?: string, appId?: string }) => Promise<unknown>} classifyEvidence
 * @property {(input: { classifierId: string, image: { content_type: "image/jpeg" | "image/png" | "image/webp", base64: string, metadata?: object }, requestId?: string, appId?: string }) => Promise<unknown>} classifyImage
 * @property {(input: { items: import("./contract.js").TranslateRequestItem[], languages: string[], requestId?: string, appId?: string }) => Promise<import("./contract.js").TranslateResponse>} translate
 * @property {(input: { description?: string, files?: Array<{name:string, content_type:string, base64?:string, source_url?:string}>, requestId?: string, appId?: string }) => Promise<unknown>} extractComplaint
 *   text-only background translation of model-written label/description
 *   pairs into every requested locale (`POST /v1/translations`)
 * @property {() => Promise<unknown>} listRubrics
 * @property {(rubric: RubricRef) => Promise<RubricPublication>} verifyRubricPublication
 * @property {(publication: RubricPublicationRequest) => Promise<RubricPublication>} publishRubricVersion
 */

/**
 * @param {AnalyzerClientOptions} options
 * @returns {AnalyzerClient}
 */
export function createAnalyzerClient({
  baseUrl,
  apiKey,
  publisherApiKey,
  fetchImpl = fetch,
  maxRetries = 2,
  baseDelayMs = 200,
  sleep = defaultSleep,
  requestTimeoutMs,
  totalBudgetMs,
  now = Date.now,
}) {
  if (!baseUrl) throw new Error("createAnalyzerClient: baseUrl is required");
  if (!apiKey) throw new Error("createAnalyzerClient: apiKey is required");
  for (const [name, value] of Object.entries({
    requestTimeoutMs,
    totalBudgetMs,
  })) {
    if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
      throw new Error(
        `createAnalyzerClient: ${name} must be a positive number`,
      );
    }
  }

  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  /**
   * @param {string} pathname
   * @returns {URL}
   */
  const resolve = (pathname) => new URL(pathname.replace(/^\//, ""), base);

  /**
   * Try to read the service's `{ error: { code, message, details } }` body.
   * @param {Response} res
   * @param {{abort: () => void}} controller
   * @param {number} maxMs how long to wait for the body before falling back
   *   to the HTTP status alone
   * @returns {Promise<{ code?: string, message?: string, details?: string[], retryable?: boolean }>}
   */
  const readError = async (res, controller, maxMs) => {
    let timer;
    try {
      const body = await Promise.race([
        res.json(),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            // Abort the underlying fetch body, then use HTTP-status fallback.
            controller.abort();
            resolve(undefined);
          }, maxMs);
        }),
      ]);
      return body && typeof body === "object" && body.error ? body.error : {};
    } catch {
      return {};
    } finally {
      clearTimeout(timer);
    }
  };

  /**
   * @param {string} pathname
   * @param {{ method: "GET" | "POST" | "PUT", body?: unknown, auth: boolean | "publisher" }} opts
   * @returns {Promise<unknown>}
   */
  const request = async (pathname, { method, body, auth }) => {
    const credential =
      auth === "publisher" ? publisherApiKey : auth ? apiKey : undefined;
    if (auth === "publisher" && !credential) {
      throw new Error("Analyzer rubric publisher key is not configured");
    }
    const url = resolve(pathname);
    const deadline =
      totalBudgetMs === undefined ? Infinity : now() + totalBudgetMs;
    const remainingMs = () => deadline - now();
    const timeoutError = () =>
      new AnalyzerError("Analyzer request timed out", {
        code: ANALYZER_TIMEOUT_CODE,
        retryable: true,
      });
    /**
     * Back off before another attempt, but only while attempts remain and the
     * backoff still leaves budget for that attempt; otherwise the failure in
     * hand is final and keeps its own status and code.
     * @param {number} attempt
     * @returns {Promise<boolean>} true once the backoff has been waited
     */
    const retryAfterBackoff = async (attempt) => {
      const delay = baseDelayMs * 2 ** attempt;
      if (attempt >= maxRetries || remainingMs() <= delay) return false;
      await sleep(delay);
      return true;
    };

    for (let attempt = 0; ; attempt++) {
      const remaining = remainingMs();
      if (remaining <= 0) throw timeoutError();
      // Arm the controller: one timer bounds the attempt (connect, headers,
      // and the success body); the error-body read below gets what is left.
      // The last attempt is cut short to fit the remaining budget so the whole
      // call, retries and backoff included, ends by `deadline`.
      const controller = new globalThis.AbortController();
      const attemptMs = Math.min(requestTimeoutMs ?? Infinity, remaining);
      const attemptDeadline = Number.isFinite(attemptMs)
        ? now() + attemptMs
        : Infinity;
      let timedOut = false;
      const timer = Number.isFinite(attemptMs)
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, attemptMs)
        : undefined;

      let res;
      let failed = false;
      /** @type {unknown} */
      let failure;
      try {
        res = await fetchImpl(url, {
          signal: controller.signal,
          method,
          ...(auth === "publisher" ? { redirect: "error" } : {}),
          headers: {
            accept: "application/json",
            ...(body !== undefined
              ? { "content-type": "application/json" }
              : {}),
            ...(credential ? { "x-api-key": credential } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (res.ok) return await res.json();
      } catch (err) {
        failed = true;
        failure = err;
      } finally {
        clearTimeout(timer);
      }

      // (`!res` is for the type checker: fetch either returned or threw.)
      if (failed || !res) {
        // Our own abort. The outcome upstream is unknown (the service may
        // finish the work after we hang up), so never replay: see the
        // `requestTimeoutMs` note on the options typedef.
        if (timedOut) throw timeoutError();
        // A 2xx whose body did not parse is the service's bug, not transport.
        if (res) throw failure;
        // Transport failure (DNS/connection/TLS) — retry, then give up.
        if (await retryAfterBackoff(attempt)) continue;
        // Security: the request that just failed carried the `x-api-key` header
        // (GNP's server-side analyzer credential), so the fetch error is on that
        // key's taint path. The worker pumps log this error whole on redelivery,
        // so we deliberately do NOT attach the raw fetch error as `cause` — that
        // would be the one edge by which the key could reach clear-text logs.
        // "network" + retryable is all the caller acts on; the HTTP-error path
        // below still carries status/code for diagnosis.
        throw new AnalyzerError("Analyzer request failed (network)", {
          retryable: true,
        });
      }

      // The error body gets what is left of the attempt and of the budget,
      // never more than ERROR_BODY_TIMEOUT_MS; past that the status decides.
      const err = await readError(
        res,
        controller,
        Math.max(
          0,
          Math.min(
            ERROR_BODY_TIMEOUT_MS,
            attemptDeadline - now(),
            remainingMs(),
          ),
        ),
      );
      // Read the contract before deciding: a retired model is a permanent 502.
      const permanentModelError = [
        "model_unavailable",
        "model_access_denied",
      ].includes(err.code || "");
      const retryable =
        !permanentModelError &&
        (typeof err.retryable === "boolean"
          ? err.retryable
          : err.code === "evidence_retrieval_failed" ||
            RETRYABLE_STATUS.has(res.status));
      if (retryable && (await retryAfterBackoff(attempt))) continue;

      throw new AnalyzerError(
        err.message || `Analyzer returned ${res.status}`,
        {
          status: res.status,
          code: err.code,
          details: err.details,
          retryable,
        },
      );
    }
  };

  return {
    extractComplaint({ description, files, requestId, appId }) {
      const caller = {};
      if (appId !== undefined) caller.app_id = appId;
      if (requestId !== undefined) caller.request_id = requestId;
      return request("/v1/complaints:extract", {
        method: "POST",
        auth: true,
        body: {
          ...(description ? { description } : {}),
          files: files || [],
          ...(Object.keys(caller).length ? { caller } : {}),
        },
      });
    },
    async analyze({ metadata, media, requestId, appId, language, rubric }) {
      const body = buildAnalyzeRequest({
        metadata,
        media,
        requestId,
        appId,
        language,
        rubric,
      });
      return /** @type {Promise<AnalysisResponse>} */ (
        request("/v1/analyses", { method: "POST", body, auth: true })
      );
    },
    editCondition(
      analysisId,
      conditionId,
      { description, requestId, appId, language },
    ) {
      /** @type {Record<string, string>} */
      const caller = {};
      if (appId !== undefined) caller.app_id = appId;
      if (requestId !== undefined) caller.request_id = requestId;
      return request(
        `/v1/analyses/${encodeURIComponent(analysisId)}/conditions/${encodeURIComponent(conditionId)}`,
        {
          method: "POST",
          body: {
            description,
            ...(language ? { language } : {}),
            ...(Object.keys(caller).length > 0 ? { caller } : {}),
          },
          auth: true,
        },
      );
    },
    rejectCondition(analysisId, conditionId, input = {}) {
      /** @type {Record<string, string>} */
      const caller = {};
      if (input.appId !== undefined) caller.app_id = input.appId;
      if (input.requestId !== undefined) caller.request_id = input.requestId;
      return request(
        `/v1/analyses/${encodeURIComponent(analysisId)}/conditions/${encodeURIComponent(conditionId)}/reject`,
        {
          method: "POST",
          body: {
            ...(input.reason ? { reason: input.reason } : {}),
            ...(Object.keys(caller).length > 0 ? { caller } : {}),
          },
          auth: true,
        },
      );
    },
    classifyImage({ classifierId, image, requestId, appId }) {
      /** @type {Record<string, string>} */
      const caller = {};
      if (appId !== undefined) caller.app_id = appId;
      if (requestId !== undefined) caller.request_id = requestId;
      return request(`/v1/classifiers/${encodeURIComponent(classifierId)}`, {
        method: "POST",
        body: {
          image,
          ...(Object.keys(caller).length > 0 ? { caller } : {}),
        },
        auth: true,
      });
    },
    classifyEvidence({ classifierId, evidence, requestId, appId }) {
      /** @type {Record<string, string>} */
      const caller = {};
      if (appId !== undefined) caller.app_id = appId;
      if (requestId !== undefined) caller.request_id = requestId;
      return request(`/v1/classifiers/${encodeURIComponent(classifierId)}`, {
        method: "POST",
        body: {
          ...(evidence.type === "image"
            ? { image: evidence.image }
            : { text: evidence.text }),
          ...(Object.keys(caller).length > 0 ? { caller } : {}),
        },
        auth: true,
      });
    },
    translate({ items, languages, requestId, appId }) {
      /** @type {Record<string, string>} */
      const caller = {};
      if (appId !== undefined) caller.app_id = appId;
      if (requestId !== undefined) caller.request_id = requestId;
      return /** @type {Promise<import("./contract.js").TranslateResponse>} */ (
        request("/v1/translations", {
          method: "POST",
          body: {
            languages,
            items,
            ...(Object.keys(caller).length > 0 ? { caller } : {}),
          },
          auth: true,
        })
      );
    },
    verifyRubricPublication(rubric) {
      return /** @type {Promise<RubricPublication>} */ (
        request(publicationPath(rubric), { method: "GET", auth: "publisher" })
      );
    },
    publishRubricVersion(publication) {
      return /** @type {Promise<RubricPublication>} */ (
        request(publicationPath(publication.artifact), {
          method: "PUT",
          body: publication,
          auth: "publisher",
        })
      );
    },
    listRubrics() {
      return request("/v1/rubrics", { method: "GET", auth: false });
    },
  };
}
