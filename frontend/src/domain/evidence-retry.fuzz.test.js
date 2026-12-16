import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../test-support/fuzz.js";
import { nextRecovery } from "./evidence-retry.js";

const stages = [
  "start",
  "upload",
  "analyze",
  "observe",
  "restart",
  "evaluate",
  "complete",
];

it.each([
  // Previous attempts, minimum, midpoint, and just below the upper bound.
  [0, 1600, 2000, 2399.2],
  [1, 3200, 4000, 4798.4],
  [2, 6400, 8000, 9596.8],
])("applies jitter after %i previous retries", (attempts, low, base, high) => {
  const previous = { stage: "upload", attempts };
  const at = (sample) => {
    const next = nextRecovery(previous, "upload", { status: 503 }, 0, sample);
    assert.equal(next.state, "scheduled");
    return next.nextAttemptAt;
  };
  assert.equal(at(0), low);
  assert.equal(at(0.5), base);
  assert.equal(at(0.999), high);
});

it("blocks permanent failures even with a retry delay or exhausted budget", () => {
  many(
    (random) => ({
      stage: one(random, stages),
      attempts: whole(random, 4),
      status: one(random, [400, 401, 403, 404, 409, 413, 422, 499]),
      retryAfterMs: whole(random, 60_000),
    }),
    ({ stage, attempts, status, retryAfterMs }) => {
      const previous = { stage, attempts };
      const error = { status, retryAfterMs };
      assert.deepEqual(nextRecovery(previous, stage, error, 0, 0), {
        stage,
        attempts,
        state: "blocked",
      });
    },
  );
});

/** @param {import("../test-support/fuzz.js").Random} random */
function retryCycle(random) {
  const stage = one(random, stages);
  const otherStages = stages.filter((other) => other !== stage);
  return {
    stage,
    previous: { stage: one(random, otherStages), attempts: whole(random, 4) },
    now: 1_800_000_000_000 + whole(random, 86_400_000),
    failures: Array.from({ length: 4 }, () => ({
      status: one(random, [undefined, 0, 408, 429, 500, 503, 599]),
      retryAfterMs: one(random, [undefined, 0, whole(random, 10_000), 60_000]),
      sample: whole(random, 1000) / 1000,
    })),
  };
}

it("starts a fresh budget on a stage change and preserves it across reloads", () => {
  many(retryCycle, ({ stage, previous, now, failures }) => {
    const bounds = [
      [1600, 2400],
      [3200, 4800],
      [6400, 9600],
    ];
    for (const [i, { sample, ...error }] of failures.entries()) {
      const step = `failure ${i + 1}`;
      const restored = JSON.parse(JSON.stringify(previous));
      const next = nextRecovery(previous, stage, error, now, sample);
      assert.deepEqual(
        nextRecovery(restored, stage, error, now, sample),
        next,
        step,
      );
      if (i === 3) {
        assert.deepEqual(next, { stage, attempts: 3, state: "manual" }, step);
        return;
      }
      const [low, high] = bounds[i];
      const delay = low + (high - low) * sample;
      const nextAttemptAt = now + Math.max(delay, error.retryAfterMs ?? 0);
      assert.deepEqual(
        next,
        { stage, attempts: i + 1, state: "scheduled", nextAttemptAt },
        step,
      );
      previous = next;
      now = nextAttemptAt;
    }
  });
});
