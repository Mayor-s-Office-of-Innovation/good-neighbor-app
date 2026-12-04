import { getObjectBytes, putObject } from "../s3.js";
import { sniffImageType, downscaleImage, DownscaleError } from "./downscale.js";

export class InvalidTaskPhoto extends Error {}

/** @param {Buffer} bytes @returns {Promise<Buffer>} */
export async function heicDisplayImage(bytes) {
  if (
    !bytes.length ||
    bytes.length > 10 * 1024 * 1024 ||
    sniffImageType(bytes) !== "image/heic"
  )
    throw new InvalidTaskPhoto("Invalid HEIC image");
  try {
    const result = await downscaleImage(bytes, "image/heic", {
      maxEdge: 2048,
      quality: 85,
    });
    return result.bytes;
  } catch (error) {
    if (error instanceof DownscaleError)
      throw new InvalidTaskPhoto("Cannot decode HEIC image");
    throw error;
  }
}

/** Preserve the upload, storing a displayable JPEG beside it under the same retention policy.
 * @param {{bucket: string, key: string, contentType: string, contentLength: number}} input
 * @returns {Promise<string | undefined>}
 */
export async function storeTaskPhotoDisplay({
  bucket,
  key,
  contentType,
  contentLength,
}) {
  if (!["image/heic", "image/heif"].includes(contentType)) return undefined;
  const object = await getObjectBytes({ bucket, key });
  if (
    object.bytes.length !== contentLength ||
    object.contentType !== contentType
  )
    throw new InvalidTaskPhoto("Upload changed during registration");
  const body = await heicDisplayImage(object.bytes);
  const displayS3Key = `${key}.display.jpg`;
  await putObject({
    bucket,
    key: displayS3Key,
    body,
    contentType: "image/jpeg",
    tagging: "state=registered",
  });
  return displayS3Key;
}
