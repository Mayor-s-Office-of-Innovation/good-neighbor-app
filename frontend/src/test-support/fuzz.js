import assert from "node:assert/strict";
import process from "node:process";

/** @typedef {() => number} Random */

/**
 * Mulberry32. Each seed starts its own stream, including seed zero.
 * @param {number} seed
 * @returns {Random}
 */
function randomFor(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {Random} random
 * @param {number} below
 * @returns {number}
 */
export function whole(random, below) {
  return Math.floor(random() * below);
}

/**
 * @template T
 * @param {Random} random
 * @param {readonly T[]} choices
 * @returns {T}
 */
export function one(random, choices) {
  return choices[whole(random, choices.length)];
}

/**
 * Run a synchronous property with synthetic, JSON-serializable inputs.
 * Replay a single failure with FUZZ_SEED=<seed> FUZZ=1 npm run test:fuzz.
 * @template T
 * @param {(random: Random) => T} generate
 * @param {(input: T) => void} check
 */
export function many(generate, check) {
  const count = Number(process.env.FUZZ ?? 400);
  const first = Number(process.env.FUZZ_SEED ?? 1);
  assert(
    Number.isSafeInteger(count) && count > 0,
    "FUZZ must be a positive integer",
  );
  assert(Number.isSafeInteger(first), "FUZZ_SEED must be an integer");

  for (let i = 0; i < count; i++) {
    const seed = first + i;
    let json = "";
    try {
      const input = generate(randomFor(seed));
      json = JSON.stringify(input);
      check(input);
    } catch (error) {
      const replay = `FUZZ_SEED=${seed} FUZZ=1 ${json}`;
      if (!(error instanceof Error)) throw new Error(replay, { cause: error });
      error.message = `${replay}\n${error.message}`;
      throw error;
    }
  }
}
