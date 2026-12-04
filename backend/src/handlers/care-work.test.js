import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  DeleteCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  deleteObject: vi.fn(),
  headObject: vi.fn(),
  getObjectBytes: vi.fn(),
  presignGet: vi.fn(),
  presignPut: vi.fn(),
  putObject: vi.fn(),
  setObjectTags: vi.fn(),
  downscaleImage: vi.fn(),
  storeThumbnail: vi.fn(),
}));
vi.mock("../db.js", () => ({ ddb: { send: mocks.send } }));
vi.mock("../s3.js", () => mocks);
vi.mock("../media/downscale.js", () => ({
  downscaleImage: mocks.downscaleImage,
  DownscaleError: class extends Error {},
}));
vi.mock("../media/thumbnail.js", () => ({
  storeThumbnail: mocks.storeThumbnail,
  thumbnailKeyFor: (/** @type {string} */ key) => `${key}.thumb.webp`,
}));
import {
  createCareWork,
  deleteCareWork,
  listCareWork,
  getCareWork,
  getCarePhoto,
  presignCarePhoto,
} from "./care-work.js";
const ID = "11111111-1111-4111-8111-111111111111";
const PHOTO = "22222222-2222-4222-8222-222222222222";
const NOW = Math.floor(new Date("2026-10-16T12:00:00Z").getTime() / 1000);
/** @param {any} [body] @param {string} [site] @param {string} [actor] @returns {any} */
function event(body, site = "site-a", actor = "device-a") {
  return {
    body: JSON.stringify(body),
    pathParameters: { workId: ID, photoId: PHOTO },
    requestContext: {
      authorizer: { jwt: { claims: { "custom:siteId": site, sub: actor } } },
    },
  };
}
const payload = () => ({
  workId: ID,
  kind: "power_washed",
  note: "",
  photoIds: [],
});
/** @type {Map<string, any>} */
let records;
beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
  vi.stubEnv("DYNAMO_TABLE", "test");
  vi.stubEnv("S3_UPLOAD_BUCKET", "uploads");
  vi.stubEnv("SQS_QUEUE_URL", "queue");
  records = new Map();
  mocks.send.mockImplementation(async (command) => {
    if (command instanceof GetCommand)
      return {
        Item: records.get(`${command.input.Key?.pk}/${command.input.Key?.sk}`),
      };
    if (command instanceof QueryCommand) return { Items: [] };
    if (command instanceof TransactWriteCommand) {
      for (const op of command.input.TransactItems || [])
        if (op.Put?.Item)
          records.set(`${op.Put.Item.pk}/${op.Put.Item.sk}`, op.Put.Item);
    }
    return {};
  });
  mocks.presignPut.mockResolvedValue("https://upload.test");
  mocks.presignGet.mockResolvedValue("https://download.test");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
describe("Site-scoped proactive care", () => {
  it("keeps an offline event date and a separate receipt date across retries", async () => {
    const createdAt = "2026-10-15T23:55:00-07:00";
    const first = await createCareWork(event({ ...payload(), createdAt }));
    expect(first.statusCode).toBe(201);
    const saved = records.get(`SITE#site-a/CARE_WORK#${ID}`);
    expect(saved).toMatchObject({
      createdAt: "2026-10-16T06:55:00.000Z",
      receivedAt: "2026-10-16T12:00:00.000Z",
      gsi1sk: `2026-10-16T06:55:00.000Z#${ID}`,
    });
    vi.setSystemTime((NOW + 86400) * 1000);
    expect(
      (await createCareWork(event({ ...payload(), createdAt }))).body,
    ).toBe(first.body);
    expect(
      (
        await createCareWork(
          event({ ...payload(), createdAt: "2026-10-16T07:05:00Z" }),
        )
      ).statusCode,
    ).toBe(409);
  });

  it.each(["", null, "2026-02-30T12:00:00Z"])(
    "rejects an invalid care event time %j",
    async (createdAt) => {
      const result = await createCareWork(event({ ...payload(), createdAt }));
      expect(result.statusCode).toBe(400);
      expect(records.size).toBe(0);
    },
  );
  it("logs receipt time for a fast device clock and still matches its replay", async () => {
    const createdAt = "2026-10-16T12:05:01Z";
    const first = await createCareWork(event({ ...payload(), createdAt }));
    expect(first.statusCode).toBe(201);
    const item = records.get(`SITE#site-a/CARE_WORK#${ID}`);
    expect(item.createdAt).toBe(item.receivedAt);
    const replay = await createCareWork(event({ ...payload(), createdAt }));
    expect(replay.statusCode).toBe(200);
    expect(replay.body).toBe(first.body);
  });
  it("logs a fixed option without evidence for a year and returns the same record on replay", async () => {
    const first = await createCareWork(event(payload()));
    expect(first.statusCode).toBe(201);
    const item = records.get(`SITE#site-a/CARE_WORK#${ID}`);
    expect(item).toMatchObject({
      type: "careWork",
      expiresAt: NOW + 365 * 86400,
      photos: [],
      gsi1pk: "SITE#site-a#CARE_WORK",
    });
    expect(item).not.toHaveProperty("checkId");
    expect(item).not.toHaveProperty("taskId");
    expect((await createCareWork(event(payload()))).body).toBe(first.body);
    expect(
      mocks.send.mock.calls.filter(
        ([command]) => command instanceof TransactWriteCommand,
      ),
    ).toHaveLength(1);
    expect(mocks.putObject).not.toHaveBeenCalled();
  });
  it("requires custom text, validates kinds and photo counts, and rejects invalid JSON", async () => {
    for (const body of [
      { ...payload(), kind: "other", note: "  " },
      { ...payload(), kind: "unknown" },
      { ...payload(), note: "x".repeat(4001) },
      { ...payload(), photoIds: [PHOTO, PHOTO] },
      { ...payload(), photoIds: Array(6).fill(PHOTO) },
    ])
      expect((await createCareWork(event(body))).statusCode).toBe(400);
    expect((await createCareWork({ ...event(), body: "{" })).statusCode).toBe(
      400,
    );
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it("never edits an existing log and shares it with other devices at the same Site", async () => {
    await createCareWork(
      event({ ...payload(), kind: "other", note: "Swept the steps" }),
    );
    expect(
      (await createCareWork(event({ ...payload(), note: "changed" })))
        .statusCode,
    ).toBe(409);
    expect(
      (await getCareWork(event(undefined, "site-a", "device-b"))).statusCode,
    ).toBe(200);
    expect((await getCareWork(event(undefined, "site-b"))).statusCode).toBe(
      404,
    );
  });
  it("filters expired records before asynchronous TTL deletion", async () => {
    await createCareWork(event(payload()));
    vi.setSystemTime((NOW + 365 * 86400 + 1) * 1000);
    expect((await getCareWork(event())).statusCode).toBe(404);
    expect((await createCareWork(event(payload()))).statusCode).toBe(410);
    await listCareWork(event());
    const query = mocks.send.mock.calls.find(
      ([command]) => command instanceof QueryCommand,
    )?.[0];
    expect(query.input.FilterExpression).toContain("expiresAt > :now");
    expect(query.input.ExpressionAttributeValues[":deleted"]).toBe("deleted");
  });
  it("bounds pagination and refuses a cursor from another tenant", async () => {
    const token = Buffer.from(
      JSON.stringify({
        pk: "SITE#site-b",
        sk: `CARE_WORK#${ID}`,
        gsi1pk: "SITE#site-b#CARE_WORK",
        gsi1sk: "now",
      }),
    ).toString("base64url");
    expect(
      (
        await listCareWork({
          ...event(),
          queryStringParameters: { nextToken: token },
        })
      ).statusCode,
    ).toBe(400);
    await listCareWork(event());
    expect(mocks.send.mock.calls.at(-1)?.[0].input).toMatchObject({
      Limit: 50,
      ScanIndexForward: false,
      ExpressionAttributeValues: { ":pk": "SITE#site-a#CARE_WORK" },
    });
  });
  it("reserves quotas before signing a Site-prefixed, pending, no-overwrite upload", async () => {
    expect(
      (
        await presignCarePhoto(
          event({ contentType: "image/jpeg", contentLength: 12 }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      mocks.send.mock.calls.find(
        ([command]) => command instanceof TransactWriteCommand,
      )?.[0].input.TransactItems,
    ).toHaveLength(4);
    expect(mocks.presignPut).toHaveBeenCalledWith(
      expect.objectContaining({
        bucket: "uploads",
        key: expect.stringMatching(/^care-work\/site-a\//),
        tagging: "state=pending",
        contentLength: 12,
      }),
    );
    expect(
      (
        await presignCarePhoto(
          event({ contentType: "image/svg+xml", contentLength: 12 }),
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await presignCarePhoto(
          event({ contentType: "image/jpeg", contentLength: 11 * 1024 * 1024 }),
        )
      ).statusCode,
    ).toBe(400);
  });
  it("renews an owned upload URL without reserving quota twice", async () => {
    const body = {
      photoId: PHOTO,
      contentType: "image/jpeg",
      contentLength: 3,
    };
    records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
      createdBy: "device-a",
      contentLength: 3,
      contentType: "image/jpeg",
      createdAt: NOW,
      expiresAt: NOW + 86400,
    });
    expect((await presignCarePhoto(event(body))).statusCode).toBe(200);
    expect(
      mocks.send.mock.calls.every(([command]) => command instanceof GetCommand),
    ).toBe(true);
    expect(
      (await presignCarePhoto(event(body, "site-a", "device-b"))).statusCode,
    ).toBe(409);
    expect(
      (await presignCarePhoto(event({ ...body, contentLength: 4 }))).statusCode,
    ).toBe(409);
    expect(mocks.presignPut).toHaveBeenCalledTimes(1);
  });
  it("creates a supplied UUID once and reuses it after a lost response", async () => {
    const body = {
      photoId: PHOTO,
      contentType: "image/jpeg",
      contentLength: 3,
    };
    const first = await presignCarePhoto(event(body));
    for (let i = 0; i < 6; i++) {
      const retry = await presignCarePhoto(event(body));
      expect(retry.statusCode).toBe(200);
      expect(JSON.parse(retry.body).expiresAt).toBe(
        JSON.parse(first.body).expiresAt,
      );
    }
    expect(
      mocks.send.mock.calls.filter(
        ([command]) => command instanceof TransactWriteCommand,
      ),
    ).toHaveLength(1);
  });
  it("re-reads a concurrent winner instead of charging twice", async () => {
    const original = mocks.send.getMockImplementation();
    if (!original) throw new Error("Missing test database implementation");
    let raced = false;
    mocks.send.mockImplementation(async (command) => {
      if (command instanceof TransactWriteCommand && !raced) {
        raced = true;
        await original(command);
        throw Object.assign(new Error(), {
          name: "TransactionCanceledException",
        });
      }
      return original(command);
    });
    expect(
      (
        await presignCarePhoto(
          event({
            photoId: PHOTO,
            contentType: "image/jpeg",
            contentLength: 3,
          }),
        )
      ).statusCode,
    ).toBe(200);
    expect(
      mocks.send.mock.calls.filter(
        ([command]) => command instanceof TransactWriteCommand,
      ),
    ).toHaveLength(1);
  });
  it("reclaims five expired slots before TTL deletion while preserving daily quota charges", async () => {
    const reservations = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [
        `old-${i}`,
        { bytes: 5 * 1024 * 1024, expiresAt: NOW - 1 },
      ]),
    );
    records.set(`SITE#site-a/CARE_QUOTA#${ID}`, {
      revision: "old",
      reservations,
      expiresAt: NOW - 1,
    });
    expect(
      (
        await presignCarePhoto(
          event({
            photoId: PHOTO,
            contentType: "image/jpeg",
            contentLength: 3,
          }),
        )
      ).statusCode,
    ).toBe(200);
    const budget = records.get(`SITE#site-a/CARE_QUOTA#${ID}`);
    expect(Object.keys(budget.reservations)).toEqual([PHOTO]);
    /** @type {NonNullable<import("@aws-sdk/lib-dynamodb").TransactWriteCommandInput["TransactItems"]>} */
    const transaction =
      mocks.send.mock.calls.find(
        ([command]) => command instanceof TransactWriteCommand,
      )?.[0].input.TransactItems || [];
    expect(transaction.filter((op) => op.Update)).toHaveLength(1);
    expect(
      transaction
        .filter((op) => op.Update)
        .every((op) => op.Update?.Key?.pk === "SITE#site-a"),
    ).toBe(true);
    expect(
      transaction.find((op) => op.Put?.Item?.revision)?.Put
        ?.ExpressionAttributeValues,
    ).toEqual({ ":revision": "old" });
  });
  it("does not reclaim live reservations, including pre-upgrade counters", async () => {
    for (const budget of [
      {
        revision: "live",
        reservations: Object.fromEntries(
          Array.from({ length: 5 }, (_, i) => [
            `live-${i}`,
            { bytes: 3, expiresAt: NOW + 1 },
          ]),
        ),
      },
      { reservedCount: 5, reservedBytes: 15, expiresAt: NOW + 1 },
    ]) {
      records.set(`SITE#site-a/CARE_QUOTA#${ID}`, budget);
      expect(
        (
          await presignCarePhoto(
            event({
              photoId: PHOTO,
              contentType: "image/jpeg",
              contentLength: 3,
            }),
          )
        ).statusCode,
      ).toBe(409);
    }
    expect(mocks.presignPut).not.toHaveBeenCalled();
  });
  it("returns explicit expiry with the affected photo ID but replays an already saved log first", async () => {
    const body = {
      photoId: PHOTO,
      contentType: "image/jpeg",
      contentLength: 3,
    };
    await presignCarePhoto(event(body));
    vi.setSystemTime((NOW + 86401) * 1000);
    expect(JSON.parse((await presignCarePhoto(event(body))).body)).toEqual({
      error: "upload_expired",
      photoId: PHOTO,
    });
    expect(
      JSON.parse(
        (await createCareWork(event({ ...payload(), photoIds: [PHOTO] }))).body,
      ),
    ).toEqual({ error: "photo_expired", photoId: PHOTO });
    await createCareWork(event(payload()));
    expect((await createCareWork(event(payload()))).statusCode).toBe(200);
    expect(JSON.parse((await presignCarePhoto(event(body))).body).error).toBe(
      "work_already_logged",
    );
  });
  it("does not sign when reservation quotas fail", async () => {
    mocks.send.mockImplementation(async (command) => {
      if (command instanceof TransactWriteCommand)
        throw Object.assign(new Error(), {
          name: "TransactionCanceledException",
        });
      return {};
    });
    expect(
      (
        await presignCarePhoto(
          event({ contentType: "image/jpeg", contentLength: 12 }),
        )
      ).statusCode,
    ).toBe(409);
    expect(mocks.presignPut).not.toHaveBeenCalled();
  });
  it("validates and strips photo metadata into a separate 30-day key without analysis", async () => {
    records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
      createdBy: "device-a",
      contentLength: 3,
      contentType: "image/jpeg",
      createdAt: NOW,
      expiresAt: NOW + 86400,
    });
    mocks.headObject.mockResolvedValue({
      contentType: "image/jpeg",
      contentLength: 3,
      metadata: { "declared-bytes": "3" },
    });
    mocks.getObjectBytes.mockResolvedValue({ bytes: Buffer.from("raw") });
    mocks.downscaleImage.mockResolvedValue({
      bytes: Buffer.from("normalized"),
      contentType: "image/jpeg",
    });
    expect(
      (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
        .statusCode,
    ).toBe(201);
    const key = `care-work/site-a/${ID}/${PHOTO}.jpg`;
    expect(mocks.putObject).toHaveBeenCalledWith({
      bucket: "uploads",
      key,
      body: Buffer.from("normalized"),
      contentType: "image/jpeg",
    });
    expect(mocks.setObjectTags).toHaveBeenCalledWith({
      bucket: "uploads",
      key,
      tags: { state: "active" },
    });
    const saved = records.get(`SITE#site-a/CARE_WORK#${ID}`);
    expect(saved.photos[0].expiresAt).toBe(NOW + 30 * 86400);
    expect(saved.photos[0]).not.toHaveProperty("thumbS3Key");
    expect((await getCarePhoto(event())).statusCode).toBe(200);
    vi.setSystemTime((NOW + 30 * 86400) * 1000);
    expect((await getCarePhoto(event())).statusCode).toBe(410);
    expect((await getCareWork(event())).statusCode).toBe(200);
    expect(mocks.presignGet).toHaveBeenCalledTimes(1);
  });
  it("stores a thumbnail beside the photo and signs it for the detail screen", async () => {
    records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
      createdBy: "device-a",
      contentLength: 3,
      contentType: "image/jpeg",
      createdAt: NOW,
      expiresAt: NOW + 86400,
    });
    mocks.headObject.mockResolvedValue({
      contentType: "image/jpeg",
      contentLength: 3,
      metadata: { "declared-bytes": "3" },
    });
    mocks.getObjectBytes.mockResolvedValue({ bytes: Buffer.from("raw") });
    mocks.downscaleImage.mockResolvedValue({
      bytes: Buffer.from("normalized"),
      contentType: "image/jpeg",
    });
    const key = `care-work/site-a/${ID}/${PHOTO}.jpg`;
    mocks.storeThumbnail.mockResolvedValue(`${key}.thumb.webp`);
    mocks.presignGet.mockImplementation(async ({ key }) => `https://s3/${key}`);
    expect(
      (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
        .statusCode,
    ).toBe(201);
    expect(mocks.storeThumbnail).toHaveBeenCalledWith({
      bucket: "uploads",
      s3Key: key,
      bytes: Buffer.from("normalized"),
    });
    expect(records.get(`SITE#site-a/CARE_WORK#${ID}`).photos[0]).toMatchObject({
      s3Key: key,
      thumbS3Key: `${key}.thumb.webp`,
    });
    expect(JSON.parse((await getCarePhoto(event())).body)).toEqual({
      downloadUrl: `https://s3/${key}`,
      thumbnailUrl: `https://s3/${key}.thumb.webp`,
    });
  });
  it("saves the log without a thumbnail when the thumbnail write fails", async () => {
    records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
      createdBy: "device-a",
      contentLength: 3,
      contentType: "image/jpeg",
      createdAt: NOW,
      expiresAt: NOW + 86400,
    });
    mocks.headObject.mockResolvedValue({
      contentType: "image/jpeg",
      contentLength: 3,
      metadata: { "declared-bytes": "3" },
    });
    mocks.getObjectBytes.mockResolvedValue({ bytes: Buffer.from("raw") });
    mocks.downscaleImage.mockResolvedValue({
      bytes: Buffer.from("normalized"),
      contentType: "image/jpeg",
    });
    mocks.storeThumbnail.mockRejectedValue(new Error("encode failed"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(
      (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
        .statusCode,
    ).toBe(201);
    expect(
      records.get(`SITE#site-a/CARE_WORK#${ID}`).photos[0],
    ).not.toHaveProperty("thumbS3Key");
    const body = JSON.parse((await getCarePhoto(event())).body);
    expect(body.downloadUrl).toBe("https://download.test");
    expect(body).not.toHaveProperty("thumbnailUrl");
  });
  it("rejects another device's reservation and unsigned size metadata", async () => {
    records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
      createdBy: "device-b",
      contentLength: 3,
      contentType: "image/jpeg",
      createdAt: NOW,
      expiresAt: NOW + 86400,
    });
    expect(
      (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
        .statusCode,
    ).toBe(400);
    expect(mocks.headObject).not.toHaveBeenCalled();
    records.get(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`).createdBy =
      "device-a";
    mocks.headObject.mockResolvedValue({
      contentType: "image/jpeg",
      contentLength: 3,
    });
    expect(
      (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
        .statusCode,
    ).toBe(400);
    expect(mocks.getObjectBytes).not.toHaveBeenCalled();
  });
  it("refuses corrupted stored media pointers to other paths", async () => {
    await createCareWork(event(payload()));
    records.get(`SITE#site-a/CARE_WORK#${ID}`).photos = [
      { photoId: PHOTO, s3Key: "checks/other/private", expiresAt: NOW + 1000 },
    ];
    expect((await getCarePhoto(event())).statusCode).toBe(404);
    expect(mocks.presignGet).not.toHaveBeenCalled();
    const key = `care-work/site-a/${ID}/${PHOTO}.jpg`;
    records.get(`SITE#site-a/CARE_WORK#${ID}`).photos = [
      {
        photoId: PHOTO,
        s3Key: key,
        thumbS3Key: "checks/other/private.thumb.webp",
        expiresAt: NOW + 1000,
      },
    ];
    expect(JSON.parse((await getCarePhoto(event())).body)).not.toHaveProperty(
      "thumbnailUrl",
    );
    expect(mocks.presignGet).toHaveBeenCalledTimes(1);
  });
});

it.each(["offered_services_at_site", "picked_up_needles"])(
  "saves the new care option %s",
  async (kind) => {
    const result = await createCareWork(event({ ...payload(), kind }));
    expect(result.statusCode).toBe(201);
    expect(records.get(`SITE#site-a/CARE_WORK#${ID}`).kind).toBe(kind);
  },
);

describe("care deletion", () => {
  const key = `SITE#site-a/CARE_WORK#${ID}`;
  beforeEach(async () => {
    await createCareWork(event(payload()));
    const original = mocks.send.getMockImplementation();
    mocks.send.mockImplementation(async (command) => {
      if (command instanceof TransactWriteCommand) {
        for (const op of command.input.TransactItems || []) {
          if (op.Update) {
            expect(op.Update.Key).toEqual({
              pk: "SITE#site-a",
              sk: `CARE_WORK#${ID}`,
            });
            expect(op.Update.ConditionExpression).toContain(
              "attribute_not_exists(#status)",
            );
            records.get(key).status = "deleting";
          }
          if (op.Delete?.Key)
            records.delete(`${op.Delete.Key.pk}/${op.Delete.Key.sk}`);
        }
      }
      return original?.(command);
    });
    mocks.send.mockClear();
  });
  it("permits another device at the same Site, removes the action projection, and prevents resurrection", async () => {
    expect(
      (await deleteCareWork(event(undefined, "site-a", "device-b"))).statusCode,
    ).toBe(200);
    expect(records.get(key)).toEqual({
      pk: "SITE#site-a",
      sk: `CARE_WORK#${ID}`,
      type: "careWork",
      status: "deleted",
      expiresAt: NOW + 365 * 86400,
    });
    const writes = mocks.send.mock.calls.filter(
      ([c]) => c instanceof TransactWriteCommand,
    );
    expect(writes[0][0].input.TransactItems[1].Delete.Key).toEqual({
      pk: "STATUS#site-a",
      sk: `2026-10-16T12:00:00.000Z#actions#${ID}`,
    });
    expect((await getCareWork(event())).statusCode).toBe(404);
    expect((await getCarePhoto(event())).statusCode).toBe(404);
    expect((await createCareWork(event(payload()))).statusCode).toBe(410);
    expect((await deleteCareWork(event())).statusCode).toBe(200);
    expect(
      (
        await presignCarePhoto(
          event({
            photoId: PHOTO,
            contentType: "image/jpeg",
            contentLength: 10,
          }),
        )
      ).statusCode,
    ).toBe(409);
  });
  it("cannot delete another Site's log or accept an invalid ID or missing Site claim", async () => {
    expect((await deleteCareWork(event(undefined, "site-b"))).statusCode).toBe(
      404,
    );
    expect(
      (await deleteCareWork({ ...event(), pathParameters: { workId: "bad" } }))
        .statusCode,
    ).toBe(400);
    await expect(
      deleteCareWork({ ...event(), requestContext: { authorizer: {} } }),
    ).rejects.toThrow("no custom:siteId claim");
    expect(mocks.deleteObject).not.toHaveBeenCalled();
    expect(records.get(key).status).toBeUndefined();
  });
  it("deletes raw images, normalized images and thumbnails, including unused paginated reservations", async () => {
    const unused = "33333333-3333-4333-8333-333333333333";
    records.get(key).photos = [
      {
        photoId: PHOTO,
        s3Key: "other-site/private",
        thumbS3Key: "other-site/private.thumb",
      },
    ];
    const reservation = {
      pk: "SITE#site-a",
      sk: `CARE_UPLOAD#${ID}#${unused}`,
    };
    const original = mocks.send.getMockImplementation();
    let pages = 0;
    mocks.send.mockImplementation(async (command) => {
      if (command instanceof QueryCommand) {
        expect(command.input.ConsistentRead).toBe(true);
        return ++pages === 1
          ? { Items: [], LastEvaluatedKey: reservation }
          : { Items: [reservation] };
      }
      return original?.(command);
    });
    await deleteCareWork(event());
    expect(pages).toBe(2);
    for (const id of [PHOTO, unused]) {
      const raw = `care-work/site-a/${ID}/${id}`;
      for (const key of [raw, `${raw}.jpg`, `${raw}.jpg.thumb.webp`])
        expect(mocks.deleteObject).toHaveBeenCalledWith({
          bucket: "uploads",
          key,
        });
    }
    expect(mocks.deleteObject).toHaveBeenCalledTimes(6);
    expect(
      mocks.send.mock.calls.some(
        ([c]) =>
          c instanceof DeleteCommand && c.input.Key?.sk === reservation.sk,
      ),
    ).toBe(true);
  });
  it("keeps deletion retryable after an object-store failure and does not serve media", async () => {
    records.get(key).photos = [{ photoId: PHOTO }];
    mocks.deleteObject.mockRejectedValueOnce(new Error("unavailable"));
    await expect(deleteCareWork(event())).rejects.toThrow("unavailable");
    expect(records.get(key).status).toBe("deleting");
    expect((await getCarePhoto(event())).statusCode).toBe(404);
    expect((await createCareWork(event(payload()))).statusCode).toBe(410);
    mocks.deleteObject.mockResolvedValue({});
    expect((await deleteCareWork(event())).statusCode).toBe(200);
  });
  it("rejects a racing lock failure instead of deleting media", async () => {
    // Fail the lock, after the consistent read.
    mocks.send
      .mockReset()
      .mockResolvedValueOnce({ Item: records.get(key) })
      .mockRejectedValueOnce(
        Object.assign(new Error("conflict"), {
          name: "TransactionCanceledException",
        }),
      );
    expect((await deleteCareWork(event())).statusCode).toBe(409);
    expect(mocks.deleteObject).not.toHaveBeenCalled();
  });
});

it("cleans late derivatives when a concurrent create loses to deletion", async () => {
  records.set(`SITE#site-a/CARE_UPLOAD#${ID}#${PHOTO}`, {
    createdBy: "device-a",
    contentLength: 3,
    contentType: "image/jpeg",
    createdAt: NOW,
    expiresAt: NOW + 86400,
  });
  mocks.headObject.mockResolvedValue({
    contentType: "image/jpeg",
    contentLength: 3,
    metadata: { "declared-bytes": "3" },
  });
  mocks.getObjectBytes.mockResolvedValue({ bytes: Buffer.from("raw") });
  mocks.downscaleImage.mockResolvedValue({
    bytes: Buffer.from("jpeg"),
    contentType: "image/jpeg",
  });
  const original = mocks.send.getMockImplementation();
  mocks.send.mockImplementation(async (command) => {
    if (command instanceof TransactWriteCommand) {
      records.set(`SITE#site-a/CARE_WORK#${ID}`, { status: "deleted" });
      throw Object.assign(new Error("lost create"), {
        name: "TransactionCanceledException",
      });
    }
    return original?.(command);
  });
  expect(
    (await createCareWork(event({ ...payload(), photoIds: [PHOTO] })))
      .statusCode,
  ).toBe(410);
  expect(mocks.putObject).toHaveBeenCalledOnce();
  expect(mocks.deleteObject).toHaveBeenCalledTimes(3);
  for (const suffix of ["", ".jpg", ".jpg.thumb.webp"])
    expect(mocks.deleteObject).toHaveBeenCalledWith({
      bucket: "uploads",
      key: `care-work/site-a/${ID}/${PHOTO}${suffix}`,
    });
});
