/** A rendition must be a known sibling of its original, never an arbitrary key.
 * @param {Record<string, any>} artifact
 */
export function displayKeyFor(artifact) {
  return [".display.webp", ".display.jpg"].some(
    (suffix) => artifact.displayS3Key === `${artifact.s3Key}${suffix}`,
  )
    ? artifact.displayS3Key
    : artifact.s3Key;
}
