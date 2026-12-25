import { afterEach, expect, it, vi } from "vitest";
import { autoProofEnabled } from "./auto-proof-rollout.js";
afterEach(() => vi.unstubAllEnvs());
it("defaults off, permits exact pilot IDs and requires explicit global enablement", () => {
  vi.stubEnv("AUTO_PROOF_ENABLED", undefined);
  vi.stubEnv("AUTO_PROOF_SITE_IDS", undefined);
  expect(autoProofEnabled("test")).toBe(false);
  vi.stubEnv("AUTO_PROOF_SITE_IDS", " test, other,*, ,invalid#id");
  vi.stubEnv("AUTO_PROOF_ENABLED", "1");
  expect(autoProofEnabled("test")).toBe(true);
  expect(autoProofEnabled("other")).toBe(true);
  for (const id of ["Test", "tes", "test-2", "invalid#id", "*", ""])
    expect(autoProofEnabled(id)).toBe(false);
  vi.stubEnv("AUTO_PROOF_ENABLED", "true");
  expect(autoProofEnabled("test-2")).toBe(true);
  expect(autoProofEnabled("bad#key")).toBe(false);
});
