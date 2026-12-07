import { decodeHeic, loadHeicDecoder } from "./heic.js";

// Image downscale seam for the analyze worker. The worker calls this before
// base64-encoding media for the analyzer; keeping it behind a function lets the
// worker inject a stub in tests and lets us swap the real implementation in
// without touching the worker.
//
// Implementation notes:
// - `.rotate()` with no args applies the EXIF orientation tag (camera photos
//   carry it) and strips the tag, so the analyzer sees upright pixels.
// - `.flatten({ background: white })` composites any alpha channel onto white
//   before the JPEG encoder drops it — transparent PNG/WebP uploads would
//   otherwise become opaque black (the encoder's zero-fill), materially
//   changing the image the analyzer assesses.
// - Long edge ≤ 1568px matches the analyzer's documented working size; larger
//   inputs are pure upload cost and were rejected outright (413
//   `input_too_large`) at full camera resolution before this existed.
// - HEIC uses libheif to decode the primary photo into upright RGBA pixels.
// - Re-encode to JPEG q80 normalizes camera output to something
//   the analyzer accepts and bounds the base64 payload (< ~1 MB typical).
// - Throws `DownscaleError` (a permanent, non-retryable condition) when the
//   bytes are not a decodable image: the worker maps that to an ANALYSIS#
//   failed marker instead of redelivering to the DLQ. Bytes can be corrupt
//   even when presign pinned an image content-type — the type is declared by
//   the uploader, never verified.
// - `sharp` is imported lazily, on first use. The api Lambda bundles this
//   module through care-work.js and guidance/app-actions.js, so a static
//   import loaded the native libvips addon on EVERY api cold start — on the
//   order of 100–300 ms at 512 MB — although only two routes ever downscale.
//   The dynamic import resolves once per container (module cache); the
//   worker, which always downscales, pays the same cost it did before.

/** @type {Promise<typeof import("sharp").default> | undefined} */
let sharpModule;

/**
 * Load sharp on first use (see the header note).
 * @returns {Promise<typeof import("sharp").default>}
 */
function loadSharp() {
  sharpModule ??= import("sharp").then((m) => m.default);
  return sharpModule;
}

/**
 * A permanent downscale failure: the bytes are not a decodable image. Maps to
 * the worker's terminal failed-marker path (like `input_too_large`), never a
 * redelivery.
 */
export class DownscaleError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = "undecodable_input") {
    super(message);
    this.code = code;
  }
}

/**
 * @typedef {object} DownscaleResult
 * @property {Buffer} bytes
 * @property {string} contentType
 */

/** Long-edge cap fed to the analyzer (px). */
const MAX_EDGE_PX = 1568;
/** JPEG re-encode quality. */
const JPEG_QUALITY = 80;
/** Matte color alpha channels composite onto before JPEG drops them. */
const FLATTEN_BACKGROUND = { r: 255, g: 255, b: 255 };
const MAX_INPUT_PIXELS = 40_000_000;
const MAX_INPUT_EDGE = 12_000;
/**
 * Formats sharp may decode directly here. HEIF is deliberately absent: the prebuilt
 * libvips bundled with sharp has an AV1 decoder (aom) but no HEVC decoder, so
 * it cannot decode a real HEIC photo, and any "heif" it can decode is AVIF.
 * The codec sharp reports comes from the container's brand labels, which the
 * uploader controls, so it can't be used to tell the two apart.
 * @type {Record<string, string>}
 */
const TYPE_BY_FORMAT = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};
/** ISO-BMFF brands that mean HEVC-coded HEIC/HEIF (phones use these). */
const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "hevm",
  "hevs",
]);
/**
 * Generic HEIF brands. AVIF files use these too, so they only count as HEIC
 * when the compatible-brand list also names a HEIC brand and no AVIF brand.
 */
const GENERIC_HEIF_BRANDS = new Set(["mif1", "msf1"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);
/** Upper bound on the `ftyp` box we read, so a bogus size can't make us scan far. */
const MAX_FTYP_BYTES = 1024;

/**
 * Read the ISO-BMFF `ftyp` box: the major brand and the compatible brands.
 * @param {Buffer} bytes
 * @returns {{ major: string, compatible: string[] } | undefined}
 */
function ftypBrands(bytes) {
  if (bytes.length < 12 || bytes.subarray(4, 8).toString("latin1") !== "ftyp")
    return undefined;
  const major = bytes.subarray(8, 12).toString("latin1");
  const size = bytes.readUInt32BE(0);
  const end = Math.min(size, bytes.length, MAX_FTYP_BYTES);
  /** @type {string[]} */
  const compatible = [];
  // Box layout: size(4) "ftyp"(4) major(4) minor version(4) compatible(4 each).
  for (let offset = 16; offset + 4 <= end; offset += 4)
    compatible.push(bytes.subarray(offset, offset + 4).toString("latin1"));
  return { major, compatible };
}

/**
 * Identify an allowed image type from its leading bytes, before any decoder
 * sees them. sharp picks its decoder from the bytes, not the declared type, so
 * without this an SVG (or any other libvips format) labeled `image/jpeg` would
 * be parsed by that format's library. HEIC is decoded separately with libheif; sharp only sees its decoded pixels.
 * @param {Buffer} bytes
 * @returns {string | undefined} the matching content type, if any
 */
export function sniffImageType(bytes) {
  const ascii = (/** @type {number} */ start, /** @type {number} */ end) =>
    bytes.subarray(start, end).toString("latin1");
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  )
    return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  const brands = ftypBrands(bytes);
  if (brands) {
    const all = [brands.major, ...brands.compatible];
    if (all.some((brand) => AVIF_BRANDS.has(brand))) return undefined;
    if (HEIC_BRANDS.has(brands.major)) return "image/heic";
    if (
      GENERIC_HEIF_BRANDS.has(brands.major) &&
      brands.compatible.some((brand) => HEIC_BRANDS.has(brand))
    )
      return "image/heic";
  }
  return undefined;
}

/**
 * Whether a detected type agrees with the uploader's declared type.
 * @param {string | undefined} detectedType
 * @param {string} contentType
 * @returns {boolean}
 */
function typeMatches(detectedType, contentType) {
  return (
    detectedType === contentType ||
    (detectedType === "image/heic" && contentType === "image/heif")
  );
}

/**
 * The ISO-BMFF major brand (bytes 8–12) when the file has an `ftyp` box, so a
 * rejected HEIC-family upload shows which brand it carried. Only printable
 * ASCII is reported; anything else is "invalid".
 * @param {Buffer} bytes
 * @returns {string | undefined}
 */
function containerBrand(bytes) {
  if (bytes.subarray(4, 8).toString("latin1") !== "ftyp") return undefined;
  const brand = bytes.subarray(8, 12).toString("latin1");
  return /^[\x20-\x7e]{4}$/.test(brand) ? brand : "invalid";
}

/**
 * Log one structured `ImageRejected` entry per rejected image, from every
 * caller (care work, complaints, perimeter checks, thumbnails, duplicates,
 * 311). CloudWatch metric filters count the marker; see
 * docs/runbooks/media-safeguards.md. Only format facts are logged — never
 * image bytes or anything that identifies the uploader.
 * @param {{ error: DownscaleError, stage: "signature" | "decode", bytes: Buffer, contentType: string, sniffedType: string | undefined }} input
 */
function logRejection({ error, stage, bytes, contentType, sniffedType }) {
  console.warn(
    JSON.stringify({
      marker: "ImageRejected",
      reason: error.code,
      stage,
      declaredType: String(contentType).slice(0, 100),
      signature: sniffedType ?? "unrecognized",
      brand: containerBrand(bytes),
      bytes: bytes.length,
      detail: error.message.slice(0, 200),
    }),
  );
}

// A decoded HEIC is a full-resolution RGBA frame (~100 MB at 24 MP, ~400 MB
// peak with the codec's own copies). Workers handle a batch's photos
// concurrently, so HEIC conversions queue here: one frame in memory at a time.
/** @type {Promise<unknown>} */
let heicQueue = Promise.resolve();
/** @returns {Promise<() => void>} resolves, in turn, with this caller's release */
function heicTurn() {
  /** @type {() => void} */
  let release = () => {};
  const previous = heicQueue;
  heicQueue = new Promise((resolve) => {
    release = () => resolve(undefined);
  });
  return previous.then(() => release);
}

/**
 * Fit an image within the analyzer's max working size before encoding.
 * Always emits JPEG (the analyzer's baseline type); small images pass through
 * the resize untouched (`withoutEnlargement`).
 * @param {Buffer} bytes
 * @param {string} contentType
 * @param {{maxEdge?: number, quality?: number}} [options]
 * @returns {Promise<DownscaleResult>}
 */
export async function downscaleImage(
  bytes,
  contentType,
  { maxEdge = MAX_EDGE_PX, quality = JPEG_QUALITY } = {},
) {
  // Outside the try: a sharp load failure (missing platform binary in the
  // zip) is an infrastructure fault that must surface as an error, never as
  // a permanent "undecodable image" rejection of the upload.
  const sharp = await loadSharp();
  let result;
  /** @type {"signature" | "decode"} */
  let stage = "signature";
  const sniffedType = sniffImageType(bytes);
  const heic =
    sniffedType === "image/heic" && typeMatches(sniffedType, contentType)
      ? loadHeicDecoder()
      : undefined;
  const release = heic ? await heicTurn() : undefined;
  try {
    // Check the file signature before sharp parses anything (see sniffImageType).
    if (!sniffedType || !typeMatches(sniffedType, contentType)) {
      throw new DownscaleError(
        `Undecodable image input (${contentType}): file signature ${sniffedType ?? "unrecognized"}`,
        sniffedType ? "image_type_mismatch" : "undecodable_input",
      );
    }
    stage = "decode";
    let input;
    if (heic) {
      const { data, ...raw } = await decodeHeic(bytes, heic);
      input = sharp(data, { raw });
    } else {
      input = sharp(bytes, {
        failOn: "error",
        limitInputPixels: MAX_INPUT_PIXELS,
        animated: false,
        pages: 1,
      });
      const metadata = await input.metadata();
      const detectedType = TYPE_BY_FORMAT[metadata.format];
      if (!detectedType || !typeMatches(detectedType, contentType)) {
        throw new DownscaleError(
          `Undecodable image input (${contentType}): declared type ${contentType} does not match decoded type ${detectedType ?? "unknown"}`,
          detectedType ? "image_type_mismatch" : "undecodable_input",
        );
      }
      if (
        !metadata.width ||
        !metadata.height ||
        metadata.width > MAX_INPUT_EDGE ||
        metadata.height > MAX_INPUT_EDGE ||
        (metadata.pages ?? 1) > 1
      ) {
        throw new Error("image dimensions or page count exceed policy");
      }
    }
    result = await input
      .rotate()
      .flatten({ background: FLATTEN_BACKGROUND })
      .resize({
        width: maxEdge,
        height: maxEdge,
        fit: "inside",
        withoutEnlargement: true,
      })
      .jpeg({ quality })
      .toBuffer({ resolveWithObject: true });
  } catch (err) {
    const error =
      err instanceof DownscaleError
        ? err
        : new DownscaleError(
            `Undecodable image input (${contentType}): ${err instanceof Error ? err.message : String(err)}`,
          );
    logRejection({ error, stage, bytes, contentType, sniffedType });
    throw error;
  } finally {
    release?.();
  }
  return {
    bytes: result.data,
    contentType: "image/jpeg",
  };
}
