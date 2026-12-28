import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { clearTimeout, setTimeout } from "node:timers";

// Keep the local DynamoDB/MinIO credentials out of the Bedrock process.
export function comparisonEnv(env, keyFile) {
  return {
    HOME: env.HOME,
    PATH: env.PATH,
    AWS_REGION: env.AWS_REGION || "us-east-1",
    AWS_PROFILE: env.LOCAL_COMPARISON_AWS_PROFILE,
    COMPARISON_KEY_FILE: keyFile,
    COMPARISON_PORT: "4189",
  };
}

export async function startLocalSiteRules(env = process.env, launch = spawn) {
  if (!["active", "shadow"].includes(env.EXCEPTION_MODE)) return;
  if (env.EXCEPTION_API_KEY || env.EXCEPTION_SECRET_ARN) return;
  if (!env.LOCAL_COMPARISON_AWS_PROFILE || env.EXCEPTION_BASE_URL) {
    if (
      !env.EXCEPTION_BASE_URL &&
      env.DUPLICATE_ANALYZER_BASE_URL &&
      env.DUPLICATE_ANALYZER_API_KEY
    ) {
      env.EXCEPTION_BASE_URL = env.DUPLICATE_ANALYZER_BASE_URL;
      env.EXCEPTION_API_KEY = env.DUPLICATE_ANALYZER_API_KEY;
    } else {
      console.warn(
        "[worker] Site rule matching unavailable. Configure LOCAL_COMPARISON_AWS_PROFILE or the comparison endpoint and key.",
      );
    }
    return;
  }
  let dir;
  try {
    dir = await mkdtemp(join(tmpdir(), "gn-site-rules-"));
    await launchService(env, launch, dir);
  } catch {
    console.warn(
      "[worker] Site rule comparison unavailable. Check the analyzer checkout, dependencies and port 4189. Checks will continue.",
    );
  } finally {
    if (dir)
      await rm(dir, { recursive: true, force: true }).catch(() =>
        console.warn(
          "[worker] Could not remove temporary comparison directory",
        ),
      );
  }
}

async function launchService(env, launch, dir) {
  const keyFile = join(dir, "comparison.key");
  const script = fileURLToPath(
    new URL(
      "../../../../street-conditions-analysis/scripts/serve-image-comparisons.mjs",
      import.meta.url,
    ),
  );
  const child = launch(process.execPath, [script], {
    env: comparisonEnv(env, keyFile),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const stop = () => child.kill();
  process.once("exit", stop);
  let exited = false;
  child.once("exit", () => {
    exited = true;
    process.off("exit", stop);
    if (env.EXCEPTION_BASE_URL === "http://127.0.0.1:4189/") {
      delete env.EXCEPTION_API_KEY;
      delete env.EXCEPTION_BASE_URL;
      console.warn("[worker] Site rule comparison service stopped");
    }
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Comparison startup timed out")),
        15000,
      );
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Comparison service exited during startup"));
      });
      let output = "";
      child.stdout.on("data", function ready(chunk) {
        output += chunk;
        if (output.includes("image-comparisons listening on loopback")) {
          clearTimeout(timer);
          child.stdout.off("data", ready);
          child.stdout.pipe(process.stdout, { end: false });
          resolve();
        }
      });
    });
    const key = await readFile(keyFile, "utf8");
    if (exited || !key.trim())
      throw new Error("Comparison service unavailable");
    env.EXCEPTION_API_KEY = key;
    env.EXCEPTION_BASE_URL = "http://127.0.0.1:4189/";
    console.log("[worker] Site rule comparison service ready");
  } catch (error) {
    process.off("exit", stop);
    if (!exited) stop();
    throw error;
  }
}
