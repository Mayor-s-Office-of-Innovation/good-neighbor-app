// The single-table stream and raw PITR exports must only contain ciphertext.
// Bind the two derivatives to their site, exception and purpose before writing.
import {
  buildClient,
  CommitmentPolicy,
  KmsKeyringNode,
} from "@aws-crypto/client-node";
const { encrypt, decrypt } = buildClient(
  CommitmentPolicy.REQUIRE_ENCRYPT_REQUIRE_DECRYPT,
);
function keyring() {
  const generatorKeyId = process.env.EXCEPTION_KEY_ARN;
  if (generatorKeyId) return new KmsKeyringNode({ generatorKeyId });
  // The isolated synthetic harness runs with no cloud credentials or KMS.
  if (
    !process.env.AWS_LAMBDA_FUNCTION_NAME &&
    /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(
      process.env.AWS_ENDPOINT_URL_DYNAMODB ?? "",
    )
  )
    return null;
  throw new Error("Missing exception storage key");
}
/** @param {string} site @param {string} id @param {string} kind @param {Buffer} bytes */
export async function sealImage(site, id, kind, bytes) {
  const ring = keyring();
  if (!ring) return bytes;
  const { result } = await encrypt(ring, bytes, {
    encryptionContext: { site, id, kind, purpose: "issue-exception" },
  });
  return result;
}
/** @param {string} site @param {string} id @param {string} kind @param {Uint8Array} bytes */
export async function openImage(site, id, kind, bytes) {
  const ring = keyring();
  if (!ring) return Buffer.from(bytes);
  const { messageHeader, plaintext } = await decrypt(ring, Buffer.from(bytes));
  const context = messageHeader.encryptionContext;
  if (
    context.site !== site ||
    context.id !== id ||
    context.kind !== kind ||
    context.purpose !== "issue-exception"
  )
    throw new Error("Unexpected reference context");
  return plaintext;
}
