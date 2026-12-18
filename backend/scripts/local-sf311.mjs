// Local fake for SF311 HUB/Verint CreateSR/UpdateSR. It records payloads and
// returns HUB-shaped success responses without making any external requests.

import { createServer } from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.env.LOCAL_SF311_PORT ?? 3999);
const SERVICE_CAPABILITIES = ["latest-updates-v1", "request-by-number-v1"];
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const LOG_PATH = resolve(
  process.env.LOCAL_SF311_LOG_PATH ??
    resolve(SCRIPT_DIR, "../.local/sf311-requests.jsonl"),
);

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "authorization,content-type",
};

/**
 * @param {import("node:http").IncomingMessage} req
 * @returns {Promise<string>}
 */
function readBody(req) {
  return new Promise((resolveBody, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  res.writeHead(status, {
    ...CORS_HEADERS,
    "content-type": "application/json",
  });
  res.end(JSON.stringify(body, null, 2));
}

/**
 * @returns {Promise<unknown[]>}
 */
async function readRequests() {
  try {
    const text = await readFile(LOG_PATH, "utf8");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/**
 * @param {unknown} entry
 */
async function appendRequest(entry) {
  await mkdir(dirname(LOG_PATH), { recursive: true });
  await writeFile(LOG_PATH, `${JSON.stringify(entry)}\n`, { flag: "a" });
}

/**
 * @param {number} number
 * @returns {string}
 */
function fakeSrNumber(number) {
  return `LOCAL-SR-${String(number).padStart(6, "0")}`;
}

const server = createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);

  if (method === "OPTIONS") {
    res.writeHead(204, {
      ...CORS_HEADERS,
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }

  try {
    if (method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        service: "fake-sf311",
        capabilities: SERVICE_CAPABILITIES,
      });
      return;
    }

    if (method === "GET" && url.pathname === "/requests") {
      sendJson(res, 200, { requests: await readRequests() });
      return;
    }

    if (method === "DELETE" && url.pathname === "/requests") {
      await rm(LOG_PATH, { force: true });
      sendJson(res, 200, { ok: true, cleared: LOG_PATH });
      return;
    }

    if (method === "GET" && url.pathname.includes("lookup")) {
      sendJson(res, 200, {
        data: [
          { NatureofRequest: "1.1.4.7.20.0", ResponsibleAgency: "76" },
          { NatureofRequest: "1.1.4.7.9.0", ResponsibleAgency: "76" },
          { NatureofRequest: "1.1.4.7.12.0", ResponsibleAgency: "76" },
          { NatureofRequest: "1.1.4.7.15.0", ResponsibleAgency: "76" },
          { NatureofRequest: "1.23.1.1.1.0", ResponsibleAgency: "76" },
        ],
      });
      return;
    }

    const lookup = url.pathname.match(/^\/get_request_by_srnum\/([^/]+)$/);
    if (method === "GET" && (lookup || url.pathname.startsWith("/latest/"))) {
      const requests = await readRequests();
      const records = requests
        .filter((entry) => entry?.kind === "createsr")
        .map((entry) => ({
          SRNum: entry.response?.SRNum,
          SourceAgencyReceiveDate: entry.receivedAt,
          ResponsibleAgency: entry.payload?.ResponsibleAgency || "1",
          LocationDescription: entry.payload?.LocationDescription,
          Status: "9",
          Updates: requests
            .filter(
              (update) =>
                update?.kind === "updatesr" &&
                (update.payload?.SRnum ?? update.payload?.SRNum) ===
                  entry.response?.SRNum,
            )
            .map((update) => ({
              ...update.payload,
              UpdateID: update.response?.UpdateID,
            })),
        }));
      if (lookup) {
        const ticket = records.find((row) => row.SRNum === lookup[1]);
        const { Updates = [], ...summary } = ticket || {};
        sendJson(res, 200, {
          data: {
            return_code: "0",
            CreateSR_Request: ticket
              ? [{ ...summary, SourceAgency: "76" }]
              : [],
            UpdateSR_Request: Updates.map((update) => ({
              ...update,
              SRNum: lookup[1],
              ReturnCode: "0",
            })),
          },
        });
        return;
      }
      sendJson(res, 200, {
        data: { return_code: "0", service_requests: records },
      });
      return;
    }

    if (method === "POST" && url.pathname.includes("updatesr")) {
      const bodyText = await readBody(req);
      const payload = bodyText ? JSON.parse(bodyText) : {};
      const priorRequests = await readRequests();
      const updateId = priorRequests.length + 1;
      const entry = {
        receivedAt: new Date().toISOString(),
        kind: "updatesr",
        method,
        path: url.pathname,
        authorizationPresent: Boolean(req.headers.authorization),
        payload,
        response: { UpdateID: updateId },
      };
      await appendRequest(entry);
      console.log(
        `[sf311] update sr=${payload.SRnum ?? payload.SRNum ?? "unknown"} ` +
          `type=${payload.UpdateType ?? "unknown"} update=${updateId}`,
      );
      sendJson(res, 200, {
        UpdateID: updateId,
        error_description: "",
        return_code: 0,
      });
      return;
    }

    if (method === "POST") {
      const bodyText = await readBody(req);
      const payload = bodyText ? JSON.parse(bodyText) : {};
      const priorRequests = await readRequests();
      const srNum = fakeSrNumber(priorRequests.length + 1);
      const entry = {
        receivedAt: new Date().toISOString(),
        kind: "createsr",
        method,
        path: url.pathname,
        authorizationPresent: Boolean(req.headers.authorization),
        payload,
        response: { SRNum: srNum },
      };
      await appendRequest(entry);
      console.log(
        `[sf311] ${payload.NatureofRequest ?? "unknown"} ` +
          `agency=${payload.ResponsibleAgency ?? ""} sr=${srNum}`,
      );
      sendJson(res, 200, {
        data: {
          return_code: "0",
          return_message: "Local fake CreateSR success",
          SRNum: srNum,
        },
      });
      return;
    }

    sendJson(res, 404, { error: "not found", method, path: url.pathname });
  } catch (error) {
    console.error("[sf311] request failed:", error);
    sendJson(res, 500, { error: "local fake sf311 error" });
  }
});

server.on("error", async (err) => {
  if (/** @type {NodeJS.ErrnoException} */ (err).code !== "EADDRINUSE") {
    console.error("[sf311] server error:", err);
    process.exitCode = 1;
    return;
  }
  // A fake sf311 is already bound to the port. Any instance is equivalent
  // (stateless; same script, same env), so a concurrent `npm run dev` lane or
  // an already-running standalone copy should NOT crash the dev stack
  // (concurrently -k would tear everything down). Reuse it — but DO NOT exit:
  // under `concurrently -k` a lane that exits (even 0) marks the service dead
  // and SIGTERMs every other lane. Park until the stack is torn down.
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/health`, {
      // A non-HTTP squatter may accept and never answer — don't hang on it.
      signal: AbortSignal.timeout(1500),
    });
    const body = /** @type {{ service?: unknown, capabilities?: unknown }} */ (
      await res.json()
    );
    if (
      res.ok &&
      body.service === "fake-sf311" &&
      Array.isArray(body.capabilities) &&
      SERVICE_CAPABILITIES.every((capability) =>
        body.capabilities.includes(capability),
      )
    ) {
      console.log(
        `[sf311] port ${PORT} already serves fake-sf311 — reusing it (idling while the stack runs)`,
      );
      // Park on a REAL handle, not just a pending promise: after the failed
      // listen() and the probe, the process holds no active handles, and a
      // never-resolving promise does NOT keep Node's event loop alive — the
      // process would drain and exit 0, which `concurrently -k` treats as a
      // dead service and SIGTERMs the whole stack. An unref'd server re-arms
      // when signals arrive and keeps one live handle while idling.
      const park = createServer(() => {});
      park.on("error", () => {});
      park.listen(0, "127.0.0.1"); // any free ephemeral port
      const idle = /** @type {Promise<void>} */ (new Promise(() => {}));
      process.on("SIGINT", () => process.exit(0));
      process.on("SIGTERM", () => process.exit(0));
      await idle;
      park.close();
      return;
    }
    console.error(
      `[sf311] port ${PORT} is serving an incompatible or stale fake SF311 — ` +
        "stop the old backend process, then restart npm run dev -w backend",
    );
    process.exitCode = 1;
  } catch {
    console.error(
      `[sf311] port ${PORT} is held by an unresponsive process — free it and retry`,
    );
    process.exitCode = 1;
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`[sf311] fake server listening on http://127.0.0.1:${PORT}`);
  console.log(`[sf311] CreateSR URL: http://127.0.0.1:${PORT}/createsr`);
  console.log(`[sf311] UpdateSR URL: http://127.0.0.1:${PORT}/updatesr`);
  console.log(`[sf311] lookup URL:   http://127.0.0.1:${PORT}/lookup`);
  console.log(
    `[sf311] ticket URL:   http://127.0.0.1:${PORT}/get_request_by_srnum/{mysr}`,
  );
  console.log(`[sf311] requests:     http://127.0.0.1:${PORT}/requests`);
  console.log(`[sf311] log file:     ${LOG_PATH}`);
});
