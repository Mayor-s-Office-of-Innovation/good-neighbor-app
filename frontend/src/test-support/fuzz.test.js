import assert from "node:assert/strict";
import { afterEach, it, vi } from "vitest";
import { many, whole } from "./fuzz.js";

afterEach(() => vi.unstubAllEnvs());

it("replays a case alone from its seed, including zero", () => {
  vi.stubEnv("FUZZ_SEED", "0");
  vi.stubEnv("FUZZ", "3");
  const draws = () => {
    /** @type {number[]} */
    const values = [];
    many(
      (random) => whole(random, 1000),
      (n) => values.push(n),
    );
    return values;
  };
  assert.deepEqual(draws(), [266, 627, 734]);
  vi.stubEnv("FUZZ_SEED", "2");
  vi.stubEnv("FUZZ", "1");
  assert.deepEqual(draws(), [734]);
});

it("preserves the assertion and reports the input before the check changed it", () => {
  vi.stubEnv("FUZZ_SEED", "7");
  vi.stubEnv("FUZZ", "1");
  assert.throws(
    () =>
      many(
        () => ({ count: 1 }),
        (input) => {
          input.count++;
          assert.equal(input.count, 1);
        },
      ),
    {
      name: "AssertionError",
      message: /^FUZZ_SEED=7 FUZZ=1 \{"count":1\}\n/,
      actual: 2,
      expected: 1,
    },
  );
});

it("fails an async check instead of dropping its promise", () => {
  vi.stubEnv("FUZZ_SEED", "7");
  vi.stubEnv("FUZZ", "1");
  assert.throws(
    () =>
      many(
        () => 1,
        async () => {},
      ),
    {
      message: /^FUZZ_SEED=7 FUZZ=1 1\nmany\(\) cannot wait for an async check/,
    },
  );
});

it.each(["0", "-1", "1.5", "invalid"])("rejects FUZZ=%s", (count) => {
  vi.stubEnv("FUZZ", count);
  assert.throws(
    () =>
      many(
        () => 1,
        () => {},
      ),
    /FUZZ must be a positive integer/,
  );
});
