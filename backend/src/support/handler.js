import { pacificDateKey } from "../lib/pacific-dates.js";
import { validateDashboardDataQuery } from "../../../frontend/src/domain/dashboard-data-query.js";
import { timingSafeEqual } from "node:crypto";
import { jsonResponse, readJsonBody } from "../http.js";
import { getOriginToken } from "../lib/origin-token.js";
import { isCentralAdmin } from "../lib/admin-principal.js";
import {
  DASHBOARD_KNOWLEDGE_VERSION,
  DASHBOARD_PROMPT,
  dashboardLiveQueries,
  dashboardSourceById,
} from "./dashboard-prompt.js";
import { converse } from "./bedrock.js";
import { KNOWLEDGE_VERSION, sourceById } from "./knowledge.js";
import { LOCALES, SYSTEM_PROMPT } from "./prompt.js";

/** @param {unknown} value @param {typeof sourceById} [allowedSources] */
export function validateAnswer(value, allowedSources = sourceById) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = /** @type {Record<string, any>} */ (value);
  if (Object.keys(result).sort().join() !== "answer,outcome,sourceIds")
    return null;
  if (!["answered", "unknown", "off_topic"].includes(result.outcome))
    return null;
  if (typeof result.answer !== "string" || !Array.isArray(result.sourceIds))
    return null;
  if (result.outcome !== "answered")
    return { outcome: result.outcome, answer: "", sources: [] };
  if (
    !result.answer.trim() ||
    result.answer.length > 1500 ||
    /[<>]|https?:\/\/|www\./i.test(result.answer)
  )
    return null;
  if (
    result.sourceIds.length < 1 ||
    result.sourceIds.length > 3 ||
    new Set(result.sourceIds).size !== result.sourceIds.length
  )
    return null;
  if (
    !result.sourceIds.every(
      (id) => typeof id === "string" && allowedSources.has(id),
    )
  )
    return null;
  return {
    outcome: "answered",
    answer: result.answer.trim(),
    sources: result.sourceIds.map((id) => allowedSources.get(id)),
  };
}

/** @param {string} text @param {boolean} dashboard */
function parseModelOutput(text, dashboard) {
  try {
    return JSON.parse(text);
  } catch (error) {
    // A complete query can arrive with a missing outer brace or a stray closing
    // bracket. These repairs change only the framing; validation still applies.
    if (
      dashboard &&
      /^\s*\{\s*"outcome"\s*:\s*"live"\s*,\s*"query"\s*:\s*\{/.test(text)
    ) {
      const trimmed = text.trimEnd();
      return JSON.parse(
        trimmed.endsWith("]}") ? trimmed.slice(0, -2) + "}" : trimmed + "}",
      );
    }
    throw error;
  }
}

/**
 * @param {any} response
 * @param {boolean} dashboard
 */
function decodeAnswer(response, dashboard) {
  /** @type {{ outcome: string, answer: string, sources: unknown[] } | { outcome: "live", query: string | import("../../../frontend/src/domain/dashboard-data-query.js").DashboardDataQuery } | { outcome: "period_too_long" } | null} */
  let answer = null;
  const content = response?.output?.message?.content;
  if (
    response?.stopReason === "end_turn" &&
    Array.isArray(content) &&
    content.length === 1 &&
    typeof content[0]?.text === "string" &&
    content[0].text.length <= 6000
  ) {
    try {
      const output = parseModelOutput(content[0].text, dashboard);
      if (
        dashboard &&
        output?.outcome === "live" &&
        Object.keys(output).every((key) =>
          ["outcome", "query", "sourceIds"].includes(key),
        ) &&
        (output.sourceIds === undefined ||
          (Array.isArray(output.sourceIds) &&
            output.sourceIds.every(
              (/** @type {unknown} */ id) =>
                typeof id === "string" && dashboardSourceById.has(id),
            )))
      ) {
        const query =
          typeof output.query === "string" &&
          Object.hasOwn(dashboardLiveQueries, output.query)
            ? output.query
            : validateDashboardDataQuery(output.query);
        if (query === "period_too_long") answer = { outcome: query };
        else if (query) answer = { outcome: "live", query };
      } else {
        answer = validateAnswer(
          output,
          dashboard ? dashboardSourceById : sourceById,
        );
      }
    } catch {
      /* fixed fallback */
    }
  }
  return answer;
}

/** @param {string | undefined} actual @param {string | undefined} expected */
function originMatches(actual, expected) {
  if (!actual || !expected) return false;
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Dependency injection keeps tests offline and never gives the model runtime tools.
 * @param {{
 *   invoke?: typeof converse,
 *   env?: NodeJS.ProcessEnv,
 *   log?: (entry: object) => void,
 *   resolveOriginToken?: (env: NodeJS.ProcessEnv) => Promise<string>,
 * }} [options]
 */
export function createSupportHandler({
  invoke = converse,
  env = process.env,
  log = (entry) => console.info(JSON.stringify(entry)),
  resolveOriginToken = (sourceEnv) =>
    getOriginToken(sourceEnv, {
      envKey: "SUPPORT_ORIGIN_TOKEN",
      secretArnKey: "SUPPORT_ORIGIN_TOKEN_SECRET_ARN",
    }),
} = {}) {
  /** @param {import("aws-lambda").APIGatewayProxyEventV2} event */
  return async (event) => {
    const dashboard = event.routeKey === "POST /admin/v1/support";
    const knowledgeVersion = dashboard
      ? DASHBOARD_KNOWLEDGE_VERSION
      : KNOWLEDGE_VERSION;
    if (dashboard && !isCentralAdmin(event))
      return jsonResponse(403, { error: "support_forbidden" });
    if (
      env[dashboard ? "DASHBOARD_SUPPORT_ENABLED" : "SUPPORT_ENABLED"] !==
      "true"
    )
      return jsonResponse(503, { error: "support_unavailable" });
    // Local harness supplies its own secret header; deployed Lambdas fetch the
    // token from Secrets Manager at cold start. There is no runtime bypass.
    // The read counts against the same 15 s budget as inference (see below),
    // so a slow cold-start read can't push the request past the Lambda timeout.
    const requestStarted = Date.now();
    let expectedOrigin;
    try {
      expectedOrigin = await resolveOriginToken(env);
    } catch {
      log({
        marker: "SupportUnavailable",
        durationMs: 0,
        knowledgeVersion,
      });
      return jsonResponse(503, { error: "support_unavailable" });
    }
    if (!originMatches(event.headers?.["x-support-origin"], expectedOrigin))
      return jsonResponse(403, { error: "support_forbidden" });
    if (event.requestContext?.http?.method !== "POST")
      return jsonResponse(405, { error: "method_not_allowed" });
    const raw = event.body || "";
    if (
      raw.length > 12000 ||
      Buffer.byteLength(
        event.isBase64Encoded ? Buffer.from(raw, "base64") : raw,
      ) > 8192
    )
      return jsonResponse(413, { error: "support_input_too_large" });
    let body;
    try {
      body = readJsonBody(event);
    } catch {
      return jsonResponse(400, { error: "invalid_json" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return jsonResponse(400, { error: "invalid_request" });
    const input = /** @type {Record<string, unknown>} */ (body);
    if (
      Object.keys(input).some((key) => !["question", "locale"].includes(key)) ||
      typeof input.question !== "string" ||
      input.question.trim().length < (dashboard ? 1 : 20) ||
      input.question.length > 1000 ||
      typeof input.locale !== "string" ||
      !Object.hasOwn(LOCALES, input.locale)
    )
      return jsonResponse(400, { error: "invalid_request" });
    const region = env.AWS_REGION || "";
    const modelId = env.SUPPORT_MODEL_ID || "";
    if (
      !/^[a-z]{2}-[a-z]+-\d$/.test(region) ||
      !/^[a-zA-Z0-9.:-]+$/.test(modelId)
    )
      return jsonResponse(503, { error: "support_unavailable" });
    const started = Date.now();
    const controller = new globalThis.AbortController();
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    try {
      // Race also bounds credential resolution, which does not accept a signal.
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(
          () => {
            controller.abort();
            reject(new Error("support_timeout"));
          },
          Math.max(0, 15000 - (Date.now() - requestStarted)),
        );
      });
      const messages = [
        {
          role: "user",
          content: [
            {
              text: JSON.stringify({
                language:
                  LOCALES[/** @type {keyof typeof LOCALES} */ (input.locale)],
                question: input.question.trim(),
                ...(dashboard && { today: pacificDateKey(new Date()) }),
              }),
            },
          ],
        },
      ];
      /** @param {string} system */
      const request = (system) =>
        invoke({
          region,
          modelId,
          signal: controller.signal,
          payload: {
            system: [{ text: system }],
            messages,
            inferenceConfig: { maxTokens: 400, temperature: 0 },
          },
        });
      const response = /** @type {any} */ (
        await Promise.race([
          request(dashboard ? DASHBOARD_PROMPT : SYSTEM_PROMPT),
          deadline,
        ])
      );
      let answer = decodeAnswer(response, dashboard);
      let inputTokens = safeTokens(response?.usage?.inputTokens);
      let outputTokens = safeTokens(response?.usage?.outputTokens);
      if (dashboard && !answer) {
        const retry = /** @type {any} */ (
          await Promise.race([
            request(
              DASHBOARD_PROMPT +
                "\nReturn one valid JSON object. For a single named month use YYYY-MM, never YYYY-MM-DD. For a date range use period range and put from and to directly on query. Keep every requested filter.",
            ),
            deadline,
          ])
        );
        answer = decodeAnswer(retry, true);
        inputTokens += safeTokens(retry?.usage?.inputTokens);
        outputTokens += safeTokens(retry?.usage?.outputTokens);
      }
      log({
        marker: "SupportResponse",
        outcome: answer?.outcome || "invalid_output",
        durationMs: Date.now() - started,
        knowledgeVersion,
        inputTokens,
        outputTokens,
      });
      return jsonResponse(200, {
        ...(answer || { outcome: "unknown", answer: "", sources: [] }),
        knowledgeVersion,
      });
    } catch {
      log({
        marker: "SupportUnavailable",
        durationMs: Date.now() - started,
        knowledgeVersion,
      });
      return jsonResponse(503, { error: "support_unavailable" });
    } finally {
      clearTimeout(timer);
    }
  };
}

/** @param {unknown} value */
function safeTokens(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

export const handler = createSupportHandler();
