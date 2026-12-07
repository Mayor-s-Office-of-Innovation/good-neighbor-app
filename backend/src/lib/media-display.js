// A HEIC/HEIF upload keeps its original at `s3Key` and gets one JPEG display
// copy beside it (media/display.js), recorded on the row as `displayS3Key`.
// These helpers are the only place that knows the suffix or the HEIC types.

const DISPLAY_SUFFIX = ".display.jpg";

/** @param {unknown} contentType */
export const isHeic = (contentType) =>
  contentType === "image/heic" || contentType === "image/heif";

/** Where an original's display copy lives. @param {string} s3Key */
export const displayKeyOf = (s3Key) => `${s3Key}${DISPLAY_SUFFIX}`;

/** The image to show: the display copy when the row has one, else the original.
 * A display copy must be the known sibling of its original, never an arbitrary key.
 * @param {Record<string, any>} artifact
 * @returns {string}
 */
export function displayKeyFor(artifact) {
  return typeof artifact.s3Key === "string" &&
    artifact.displayS3Key === displayKeyOf(artifact.s3Key)
    ? artifact.displayS3Key
    : artifact.s3Key;
}

/** What image processors should read: the already-decoded display copy saves a
 * second HEIC decode. Rows without one fall back to the original.
 * @param {Record<string, any>} artifact
 * @returns {{ key: string, contentType: string }}
 */
export function imageSourceFor(artifact) {
  const key = displayKeyFor(artifact);
  return {
    key,
    contentType: key === artifact.s3Key ? artifact.contentType : "image/jpeg",
  };
}
