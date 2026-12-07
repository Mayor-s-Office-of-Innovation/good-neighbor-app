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

/** Identify supported signatures without decoding or changing the original.
 * A generic HEIF container alone is not proof of HEVC (AVIF uses it too).
 * @param {Uint8Array} bytes
 * @returns {string | undefined}
 */
export function imageType(bytes) {
  const ascii = (start, end) =>
    String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (ascii(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (bytes.length < 12 || ascii(4, 8) !== "ftyp") return undefined;
  const major = ascii(8, 12);
  const size = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(0);
  const brands = [major];
  for (
    let offset = 16;
    offset + 4 <= Math.min(size, bytes.length, 1024);
    offset += 4
  )
    brands.push(ascii(offset, offset + 4));
  if (brands.some((brand) => brand === "avif" || brand === "avis"))
    return undefined;
  if (
    HEIC_BRANDS.has(major) ||
    (["mif1", "msf1"].includes(major) &&
      brands.some((brand) => HEIC_BRANDS.has(brand)))
  )
    return "image/heic";
  return undefined;
}
