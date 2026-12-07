import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/** Load outside image-validation catches: a missing codec is a deployment fault. */
export function loadHeicDecoder() {
  return require("libheif-js/wasm-bundle.js");
}

/**
 * Decode a phone photo's primary image, including its orientation transforms.
 * Auxiliary depth/thumbnail images are not separate photos. The packaged codec
 * supports HEVC, not AV1; even an AVIF with forged HEIC brands must fail decode.
 * The original Buffer is never modified. Returned RGBA bytes own their memory.
 * @param {Buffer} bytes
 * @param {ReturnType<typeof loadHeicDecoder>} lib
 */
export async function decodeHeic(bytes, lib) {
  if (!bytes.length || bytes.length > 10 * 1024 * 1024)
    throw new Error("Invalid HEIC image size");
  const decoder = new lib.HeifDecoder();
  /** @type {Array<{is_primary(): boolean, get_width(): number, get_height(): number, display(target: {data: Uint8ClampedArray, width: number, height: number}, callback: (result: {data: Uint8ClampedArray} | null) => void): void, free(): void}>} */
  let images = [];
  try {
    images = decoder.decode(bytes);
    const image = images.find((item) => item.is_primary()) || images[0];
    if (!image) throw new Error("Invalid HEIC image");
    const width = image.get_width();
    const height = image.get_height();
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      width > 12000 ||
      height > 12000 ||
      width * height > 40_000_000
    )
      throw new Error("Image dimensions exceed policy");
    const rgba = await new Promise((resolve, reject) => {
      image.display(
        { data: new Uint8ClampedArray(width * height * 4), width, height },
        (result) =>
          result
            ? resolve(result.data)
            : reject(new Error("Cannot decode HEIC image")),
      );
    });
    return {
      data: Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength),
      width,
      height,
      channels: /** @type {const} */ (4),
    };
  } finally {
    for (const image of images) image.free();
    if (decoder.decoder) lib.heif_context_free(decoder.decoder);
  }
}
