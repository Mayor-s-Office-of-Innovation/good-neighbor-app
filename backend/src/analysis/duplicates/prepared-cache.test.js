import { readFile } from "node:fs/promises";
import { it, expect, vi } from "vitest";
import sharp from "sharp";
import { reusableImage } from "./prepared-cache.js";
it("reuses normalized bytes across evaluations and rejects corrupt cached bytes", async () => {
  const input = await sharp({
    create: { width: 32, height: 32, channels: 3, background: "#345678" },
  })
    .png()
    .toBuffer();
  /** @type {Map<string,Awaited<ReturnType<typeof import('./image-features.js').prepareImage>>>} */
  const cache = new Map();
  const load = vi.fn(async () => input);
  const options = {
    identity: "immutable-object",
    contentType: "image/png",
    load,
    read: async (/** @type {string} */ k) => cache.get(k),
    write: async (
      /** @type {string} */ k,
      /** @type {Awaited<ReturnType<typeof import('./image-features.js').prepareImage>>} */ value,
    ) => {
      cache.set(k, value);
    },
  };
  const first = await reusableImage(options),
    second = await reusableImage(options);
  expect(first.preparationCacheHit).toBe(false);
  expect(second.preparationCacheHit).toBe(true);
  expect(second.image).toEqual(first.image);
  expect(load).toHaveBeenCalledOnce();
  for (const [k, value] of cache)
    cache.set(k, { ...value, image: { ...value.image, base64: "corrupt" } });
  expect((await reusableImage(options)).preparationCacheHit).toBe(false);
  expect(load).toHaveBeenCalledTimes(2);
});

it("prepares and caches HEIC for comparison without replacing its original", async () => {
  const bytes = await readFile(
    new URL("../../media/fixtures/synthetic.heic", import.meta.url),
  );
  const original = Buffer.from(bytes);
  /** @type {Awaited<ReturnType<typeof import('./image-features.js').prepareImage>> | undefined} */
  let cached;
  const load = vi.fn(async () => bytes);
  const options = {
    identity: "synthetic-heic",
    contentType: "image/heic",
    load,
    read: async () => cached,
    write: async (
      /** @type {string} */ _key,
      /** @type {NonNullable<typeof cached>} */ value,
    ) => {
      cached = value;
    },
  };
  const first = await reusableImage(options);
  const second = await reusableImage(options);
  expect(first.image.content_type).toBe("image/jpeg");
  expect(first.perceptualHash).toMatch(/^[01]{64}$/);
  expect(
    await sharp(Buffer.from(first.image.base64, "base64")).metadata(),
  ).toMatchObject({ format: "jpeg" });
  expect(second.preparationCacheHit).toBe(true);
  expect(load).toHaveBeenCalledOnce();
  expect(bytes).toEqual(original);
});
