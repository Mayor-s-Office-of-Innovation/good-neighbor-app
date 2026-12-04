import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db.js";
import { putObject } from "../s3.js";

/** Store a compatible viewer image without overwriting the HEIC original.
 * Input has already been normalized and stripped of metadata by downscaleImage.
 * @param {{bucket: string, s3Key: string, bytes: Buffer}} input
 */
export async function storeDisplayImage({ bucket, s3Key, bytes }) {
  const { default: sharp } = await import("sharp");
  const key = `${s3Key}.display.webp`;
  await putObject({
    bucket,
    key,
    body: await sharp(bytes).webp({ quality: 85 }).toBuffer(),
    contentType: "image/webp",
    tagging: "state=active",
  });
  return key;
}

/** @param {{tableName: string, key: {pk: string, sk: string}, displayS3Key: string}} input */
export function recordDisplayImage({ tableName, key, displayS3Key }) {
  return ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: key,
      UpdateExpression: "SET displayS3Key = :k",
      ConditionExpression: "attribute_exists(sk)",
      ExpressionAttributeValues: { ":k": displayS3Key },
    }),
  );
}
