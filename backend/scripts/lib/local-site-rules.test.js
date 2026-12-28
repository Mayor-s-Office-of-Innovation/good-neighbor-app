import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { comparisonEnv, startLocalSiteRules } from "./local-site-rules.mjs";

it("keeps emulated AWS credentials and endpoints out of the comparison service", () => {
  const env = comparisonEnv(
    {
      LOCAL_COMPARISON_AWS_PROFILE: "dev",
      AWS_ACCESS_KEY_ID: "fixture",
      AWS_SECRET_ACCESS_KEY: "fixture",
      AWS_ENDPOINT_URL: "http://localhost:9000",
      ANALYZER_API_KEY: "fixture",
    },
    "temporary",
  );
  expect(env.AWS_PROFILE).toBe("dev");
  for (const key of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_ENDPOINT_URL",
    "ANALYZER_API_KEY",
  ])
    expect(env).not.toHaveProperty(key);
});
it("uses the comparison endpoint and credential together, independently of duplicate detection", async () => {
  const env = {
    EXCEPTION_MODE: "active",
    DUPLICATE_ANALYZER_API_KEY: "fixture",
    DUPLICATE_ANALYZER_BASE_URL: "http://localhost:4184/",
    ANALYZER_API_KEY: "different",
  };
  await startLocalSiteRules(env);
  expect(env).toMatchObject({
    EXCEPTION_API_KEY: "fixture",
    EXCEPTION_BASE_URL: env.DUPLICATE_ANALYZER_BASE_URL,
  });
});
it("respects explicit credentials and disabled mode even with a local profile", async () => {
  for (const config of [
    {
      EXCEPTION_MODE: "active",
      EXCEPTION_API_KEY: "fixture",
      EXCEPTION_BASE_URL: "https://example.test/",
    },
    { EXCEPTION_MODE: "off" },
  ]) {
    const env = { ...config, LOCAL_COMPARISON_AWS_PROFILE: "dev" };
    await startLocalSiteRules(env);
    expect(env).toEqual({ ...config, LOCAL_COMPARISON_AWS_PROFILE: "dev" });
  }
});

it("keeps the worker running without a comparison endpoint if startup fails", async () => {
  const env = { EXCEPTION_MODE: "active", LOCAL_COMPARISON_AWS_PROFILE: "dev" };
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
  });
  const launch = () => {
    Promise.resolve().then(() => child.emit("exit", 1));
    return child;
  };
  await startLocalSiteRules(env, /** @type {any} */ (launch));
  expect(env).not.toHaveProperty("EXCEPTION_API_KEY");
  expect(env).not.toHaveProperty("EXCEPTION_BASE_URL");
});
