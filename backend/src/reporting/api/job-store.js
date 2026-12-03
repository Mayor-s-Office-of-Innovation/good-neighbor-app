// Each requester has their own prefix; files leave only through a link that expires in minutes.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { SendMessageCommand } from "@aws-sdk/client-sqs";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { setImmediate } from "node:timers";

/** @typedef {{ send: (cmd: any) => Promise<any> }} Sender */

/**
 * @param {{ s3: Sender, presignClient?: any, bucket: string, prefix?: string }} opts
 * @returns {import("./jobs.js").JobStore}
 */
export function s3JobStore({
  s3,
  presignClient = s3,
  bucket,
  prefix = "insights-jobs",
}) {
  /**
   * @param {string} owner
   * @param {string} jobId
   */
  const recordKey = (owner, jobId) => `${prefix}/${owner}/${jobId}.json`;
  /**
   * @param {string} owner
   * @param {string} jobId
   */
  const resultKey = (owner, jobId) => `${prefix}/${owner}/${jobId}.out`;
  /**
   * @param {string} key
   * @param {Record<string, any>} record
   * @param {Record<string, any>} [extra]
   */
  const write = (key, record, extra = {}) =>
    s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: JSON.stringify(record),
        ContentType: "application/json",
        ...extra,
      }),
    );
  /** @param {unknown} err */
  const lostRace = (err) => {
    const status = /** @type {any} */ (err)?.$metadata?.httpStatusCode;
    return status === 412 || status === 409;
  };
  /**
   * @param {string} owner
   * @param {string} jobId
   */
  const read = async (owner, jobId) => {
    try {
      const res = await s3.send(
        new GetObjectCommand({
          Bucket: bucket,
          Key: recordKey(owner, jobId),
        }),
      );
      return {
        record: JSON.parse(await res.Body.transformToString()),
        version: String(res.ETag),
      };
    } catch (err) {
      // Needs s3:ListBucket, or S3 answers a missing key with 403 and every new job fails.
      if (/** @type {any} */ (err)?.name === "NoSuchKey") return null;
      throw err;
    }
  };
  return {
    async list(owner, since) {
      const ownerPrefix = `${prefix}/${owner}/`;
      /** @type {import("./jobs.js").JobRecord[]} */
      const records = [];
      let token;
      do {
        const page = await s3.send(
          new ListObjectsV2Command({
            Bucket: bucket,
            Prefix: ownerPrefix,
            ContinuationToken: token,
          }),
        );
        const ids = (page.Contents ?? [])
          .filter(
            (/** @type {any} */ item) => item.LastModified?.getTime() >= since,
          )
          .map(
            (/** @type {any} */ item) =>
              item.Key?.slice(ownerPrefix.length).match(
                /^([a-f0-9]{32})\.json$/,
              )?.[1],
          )
          .filter(Boolean);
        for (let start = 0; start < ids.length; start += 8) {
          const batch = await Promise.all(
            ids.slice(start, start + 8).map((/** @type {string} */ id) =>
              read(owner, id).catch((err) => {
                if (err instanceof SyntaxError) return null;
                throw err;
              }),
            ),
          );
          for (const found of batch) if (found) records.push(found.record);
        }
        token = page.NextContinuationToken;
      } while (token);
      return records;
    },
    async create(owner, jobId, record) {
      try {
        // A double click sends two creates; only the first may win.
        await write(recordKey(owner, jobId), record, { IfNoneMatch: "*" });
        return true;
      } catch (err) {
        if (lostRace(err)) return false;
        throw err;
      }
    },
    read,
    async get(owner, jobId) {
      return (await read(owner, jobId))?.record ?? null;
    },
    async put(owner, jobId, record, version) {
      try {
        const res = await write(
          recordKey(owner, jobId),
          record,
          version ? { IfMatch: version } : {},
        );
        return String(res?.ETag);
      } catch (err) {
        if (version && lostRace(err)) return null;
        throw err;
      }
    },
    async putResult(owner, jobId, body, contentType) {
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: resultKey(owner, jobId),
          Body: body,
          ContentType: contentType,
        }),
      );
    },
    async deleteResult(owner, jobId) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: resultKey(owner, jobId),
        }),
      );
    },
    resultUrl(owner, jobId, filename, seconds) {
      const safe = filename.replace(/[^A-Za-z0-9._-]/g, "_");
      return getSignedUrl(
        presignClient,
        new GetObjectCommand({
          Bucket: bucket,
          Key: resultKey(owner, jobId),
          ResponseContentDisposition: `attachment; filename="${safe}"`,
        }),
        { expiresIn: seconds },
      );
    },
  };
}

// Queued, so it runs in its own invocation with its own time limit.
/**
 * @param {{ sqs: Sender, queueUrl: string }} opts
 * @returns {(ref: { ownerKey: string, jobId: string }) => Promise<void>}
 */
export function sqsStarter({ sqs, queueUrl }) {
  return async (ref) => {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: JSON.stringify({ insightsJob: ref }),
      }),
    );
  };
}

// For the local API, which runs the job in-process after replying.
/**
 * @param {() => (ref: { ownerKey: string, jobId: string }) => Promise<void>} runner
 * @returns {(ref: { ownerKey: string, jobId: string }) => Promise<void>}
 */
export function inProcessStarter(runner) {
  return async (ref) => {
    setImmediate(() => {
      runner()(ref).catch((err) =>
        console.error("[insights] local job failed", err),
      );
    });
  };
}
