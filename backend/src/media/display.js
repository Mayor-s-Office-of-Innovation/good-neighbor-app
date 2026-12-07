import { deleteObject, getObjectBytes, putObject } from "../s3.js";
import { displayKeyOf, isHeic } from "../lib/media-display.js";
import { downscaleImage, DownscaleError } from "./downscale.js";

export class InvalidPhoto extends Error {}

/** @param {Buffer} bytes @returns {Promise<Buffer>} */
export async function heicDisplayImage(bytes) {
  try {
    const result = await downscaleImage(bytes, "image/heic", {
      maxEdge: 2048,
      quality: 85,
    });
    return result.bytes;
  } catch (error) {
    if (error instanceof DownscaleError)
      throw new InvalidPhoto("Cannot decode HEIC image");
    throw error;
  }
}

/** Keep a HEIC upload and store a JPEG beside it that every browser can show,
 * under the same retention policy. Runs at registration, before the row is
 * written, so a photo is viewable as soon as it exists; a caller whose row
 * write then fails must call removeDisplayImage. Other types need no copy.
 * @param {{bucket: string, key: string, contentType: string, contentLength: number}} input
 * @returns {Promise<string | undefined>}
 */
export async function storeDisplayImage({
  bucket,
  key,
  contentType,
  contentLength,
}) {
  if (!isHeic(contentType)) return undefined;
  const object = await getObjectBytes({ bucket, key });
  if (
    object.bytes.length !== contentLength ||
    object.contentType !== contentType
  )
    throw new InvalidPhoto("Upload changed during registration");
  const body = await heicDisplayImage(object.bytes);
  const displayS3Key = displayKeyOf(key);
  await putObject({
    bucket,
    key: displayS3Key,
    body,
    contentType: "image/jpeg",
    tagging: "state=registered",
  });
  return displayS3Key;
}

/** Best-effort removal of a display copy whose row was never written (for
 * example, the photo was deleted while it registered). A failure is logged;
 * the object then expires with the bucket's lifecycle rule.
 * @param {{bucket: string, displayS3Key: string | undefined}} input
 */
export async function removeDisplayImage({ bucket, displayS3Key }) {
  if (!displayS3Key) return;
  try {
    await deleteObject({ bucket, key: displayS3Key });
  } catch (error) {
    console.error(
      JSON.stringify({
        marker: "MediaObjectDeleteFailed",
        key: displayS3Key,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
