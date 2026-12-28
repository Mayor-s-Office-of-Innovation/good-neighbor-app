// Synthetic records and an isolated in-memory DynamoDB. Never reads production.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

import DynamoDbLocal from "dynamodb-local";
import {
  DynamoDBClient,
  CreateTableCommand,
  ListTablesCommand,
} from "@aws-sdk/client-dynamodb";
import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
const probe = createServer();
await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
const port = probe.address().port;
await new Promise((resolve) => probe.close(resolve));
Object.assign(process.env, {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "localtest",
  AWS_SECRET_ACCESS_KEY: "synthetic-test-only",
  AWS_SESSION_TOKEN: "",
  AWS_ENDPOINT_URL_DYNAMODB: `http://127.0.0.1:${port}`,
  DYNAMO_TABLE: "site-exceptions-test",
  EXCEPTION_MODE: "active",
  S3_UPLOAD_BUCKET: "test",
  SQS_QUEUE_URL: "local",
});
DynamoDbLocal.configureInstaller({
  installPath: fileURLToPath(
    new URL("../.local/dynamodb-local", import.meta.url),
  ),
});
import sharp from "sharp";
import { createServer as createHttpServer } from "node:http";
import { randomUUID } from "node:crypto";
test("create, replay, apply and remove a task or question exception atomically", async () => {
  const jpeg = await sharp({
    create: { width: 500, height: 320, channels: 3, background: "blue" },
  })
    .jpeg()
    .toBuffer();
  const batches = [];
  let throttleOnce = false;
  const server = createHttpServer(async (request, response) => {
    if (request.url === "/v1/image-comparisons") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const { candidates } = JSON.parse(body);
      batches.push(candidates.map((c) => c.id));
      if (throttleOnce) {
        throttleOnce = false;
        response.writeHead(429);
        response.end();
        return;
      }
      response.end(
        JSON.stringify({
          model: { model_id: "synthetic", provider: "bedrock" },
          comparison_version: "issue-structured-v14",
          decisions: [
            {
              conditionId: "bird",
              exceptionId: candidates[0].id,
              confidence: "high",
              materialChange: false,
              verdict: "same_accepted_condition",
              evidence: {
                scope: "selection",
                additionalGraffiti: false,
                artwork: "Blue bird with split tail",
                landmark: "Arched red brick entrance",
              },
            },
          ],
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "image/jpeg" });
    response.end(jpeg);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.AWS_ENDPOINT_URL_S3 = "http://127.0.0.1:" + server.address().port;
  process.env.EXCEPTION_BASE_URL = process.env.AWS_ENDPOINT_URL_S3;
  process.env.EXCEPTION_API_KEY = "fixture";
  await DynamoDbLocal.launch(port, null, ["-sharedDb"]);
  const client = new DynamoDBClient({});
  const { ddb } = await import("../src/db.js");
  const { configuredComparisonPacer } = await import(
    "../src/analysis/duplicates/request-pacing.js"
  );
  process.env.DUPLICATE_COMPARISON_REQUESTS_PER_SECOND = "1";
  const { siteExceptions, saveException } = await import(
    "../src/handlers/site-exceptions.js"
  );
  const { applicationWrites, candidatesForPhoto, verifyPhoto } = await import(
    "../src/analysis/site-exceptions.js"
  );
  const { storeEvaluatedAssessment } = await import(
    "../src/analysis/guidance/guidance-store.js"
  );
  const TableName = process.env.DYNAMO_TABLE;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await client.send(new ListTablesCommand({}));
        break;
      } catch (error) {
        if (attempt > 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    await client.send(
      new CreateTableCommand({
        TableName,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
    const pk = "SITE#s";
    const read = async (sk) =>
      (await ddb.send(new GetCommand({ TableName, Key: { pk, sk } }))).Item;
    for (const task of [false, true]) {
      const checkId = task ? "task" : "question",
        artifactId = "photo",
        conditionId = "bird",
        assessmentId = checkId + "-photo";
      const put = (sk, fields) =>
        ddb.send(new PutCommand({ TableName, Item: { pk, sk, ...fields } }));
      const concern = {
        conditionId,
        category: "Graffiti",
        // Both an unrated question and a severe task can be flagged manually.
        ...(task ? { rating: 5, safetyCritical: true } : {}),
        explanation: task ? "Possible hate speech" : "Blue mural",
      };
      await put("CHECK#" + checkId + "#ART#photo", {
        checkId,
        artifactId,
        s3Key: "synthetic.jpg",
      });
      await put("CHECK#" + checkId + "#ANALYSIS#photo", {
        status: "analyzed",
        analysisId: "synthetic",
        concerns: [concern],
      });
      const original = {
        siteId: "s",
        assessmentId,
        checkId,
        reportedAt: new Date().toISOString(),
        rawAssessment: { artifactId },
        conditions: [
          {
            conditionId,
            category: "Graffiti",
            severity: task ? 5 : 2,
            description: "Blue mural",
            sourceArtifactIds: [artifactId],
          },
        ],
      };
      const sibling = {
        ...original.conditions[0],
        conditionId: "sibling",
        severity: 2,
      };
      const result = await storeEvaluatedAssessment(
        task
          ? { ...original, conditions: [...original.conditions, sibling] }
          : original,
        { tableName: TableName, idFactory: () => "t" },
      );
      assert.equal(
        result.conditionItems[0].status,
        task ? "tasks_created" : "needs_answer",
      );
      if (task) assert.equal(result.conditionItems[1].status, "needs_answer");
      let current = result.conditionItems[0];
      if (task) {
        // Deleting the sibling refreshes the assessment and retains the original task.
        const revised = await storeEvaluatedAssessment(
          {
            ...original,
            previousAssessmentId: assessmentId,
            assessmentId: assessmentId + "-refresh",
          },
          { tableName: TableName },
        );
        current = revised.conditionItems[0];
        assert.deepEqual(current.taskIds, ["t"]);
        assert.notEqual(
          current.assessmentId,
          (await read("TASK#t")).assessmentId,
        );
      }
      const ctx = (method = "POST", site = "s", actor = "member") => ({
        requestContext: {
          http: { method },
          authorizer: {
            lambda: { "claims.custom:siteId": site, "claims.sub": actor },
          },
        },
      });
      const input = {
        checkId,
        artifactId,
        conditionId,
        ...(task
          ? { taskId: "t", mode: "selected", expectedTaskIds: ["t"] }
          : {}),
      };
      const save = async (patch) =>
        saveException({
          ...ctx(),
          body: JSON.stringify({ ...input, ...patch }),
        });
      process.env.EXCEPTION_SITE_IDS = "s-other,another";
      assert.equal(
        JSON.parse((await save({ preview: true })).body).eligible,
        false,
      );
      assert.equal(JSON.parse((await save({})).body).eligible, false);
      assert.equal((await siteExceptions(ctx("GET"))).statusCode, 404);
      process.env.EXCEPTION_SITE_IDS = task ? "s-other,s" : "";
      if (task) {
        const retained = await read("TASK#t");
        for (const patch of [
          { checkId: "other" },
          { conditionId: "other" },
          { sourceArtifactIds: ["other"] },
          { sourceArtifactIds: [artifactId, "other"] },
        ]) {
          await put("TASK#t", { ...retained, ...patch });
          assert.equal(
            JSON.parse((await save({ preview: true })).body).eligible,
            false,
          );
        }
        await put("TASK#t", retained);
        await put(current.sk, { ...current, taskIds: [] });
        assert.equal(
          JSON.parse((await save({ preview: true })).body).eligible,
          false,
        );
        await put(current.sk, current);
      }
      const preview = JSON.parse((await save({ preview: true })).body);
      assert.equal(preview.eligible, true);
      const operationId = randomUUID(),
        payload = {
          operationId,
          sourceVersion: preview.sourceVersion,
          region: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
        };
      const tiny = { x: 0.123, y: 0.123, width: 0.0001, height: 0.0001 };
      const rejected = await save({ ...payload, region: tiny });
      assert.equal(rejected.statusCode, 400);
      assert.equal(JSON.parse(rejected.body).code, "empty_region");
      assert.equal(await read("EXCEPTION#" + operationId), undefined);
      assert.equal(
        (await read(task ? "TASK#t" : result.conditionItems[0].sk)).status,
        task ? "open" : "needs_answer",
      );
      assert.equal(
        (await save({ ...payload, sourceVersion: "stale" })).statusCode,
        409,
      );
      assert.equal((await save(payload)).statusCode, 201);
      assert.equal((await save(payload)).statusCode, 200);
      assert.equal(
        (await read(task ? "TASK#t" : result.conditionItems[0].sk)).status,
        task ? "superseded" : "rejected",
      );
      const details = (method, site) =>
        siteExceptions({
          ...ctx(method, site, "other"),
          pathParameters: { exceptionId: operationId },
        });
      assert.equal((await details("GET", "other-site")).statusCode, 404);
      // Removed metadata would fill the first page of a descending UUID scan.
      for (let i = 0; i < 16; i++)
        await put("EXCEPTION#z" + i, { status: "removed" });
      const list = JSON.parse((await siteExceptions(ctx("GET"))).body);
      assert.deepEqual(
        list.items.map((row) => row.exceptionId),
        [operationId],
      );
      assert.equal(list.next, undefined);
      const refs = await candidatesForPhoto(TableName, "s");
      assert.equal(refs.length, 1);
      const invalid = { ...refs[0], exceptionId: randomUUID(), region: tiny };
      await put("EXCEPTION_IMAGE#" + invalid.exceptionId, { jpeg });
      const missing = { ...refs[0], exceptionId: randomUUID() };
      const verify = (batch, options) =>
        verifyPhoto(
          TableName,
          "s",
          jpeg,
          [
            {
              conditionId,
              category: "Graffiti",
              rating: 2,
              explanation: "Blue bird",
            },
          ],
          Promise.resolve(batch),
          options,
        );
      const before = batches.length;
      assert.deepEqual(await verify([invalid, missing]), []);
      assert.equal(batches.length, before);
      // A duplicate request owns the next second, even across URL spellings.
      const duplicatePace = configuredComparisonPacer(
        ddb,
        TableName,
        process.env.EXCEPTION_BASE_URL + "/",
      );
      await duplicatePace(AbortSignal.timeout(5000), () =>
        Promise.resolve(new Response()),
      );
      assert.deepEqual(await verify(refs, { deadlineMs: 150 }), []);
      assert.equal(batches.length, before);
      // The next review waits for the permit and reacquires it on HTTP 429.
      throttleOnce = true;
      const matches = await verify([invalid, refs[0], missing], {
        attempts: 2,
        deadlineMs: 6000,
      });
      assert.deepEqual(batches.slice(before), [[operationId], [operationId]]);
      assert.deepEqual(
        matches.map((m) => m.exceptionId),
        [operationId],
      );
      const writes = applicationWrites(
        TableName,
        "s",
        { checkId: "later", artifactId, analyzedAt: new Date().toISOString() },
        [{ conditionId, exceptionId: operationId, exceptionVersion: 1 }],
      );
      await ddb.send(new TransactWriteCommand({ TransactItems: writes }));
      await assert.rejects(
        ddb.send(new TransactWriteCommand({ TransactItems: writes })),
      );
      assert.equal(JSON.parse((await details("GET")).body).matchCount, 1);
      assert.equal((await details("DELETE")).statusCode, 200);
      assert.equal(await read("EXCEPTION_IMAGE#" + operationId), undefined);
      assert.equal(JSON.parse((await details("GET")).body).matches.length, 1);
      assert.equal((await candidatesForPhoto(TableName, "s")).length, 0);
      assert.equal(JSON.parse((await save(payload)).body).status, "removed");
      await assert.rejects(
        ddb.send(
          new TransactWriteCommand({
            TransactItems: applicationWrites(
              TableName,
              "s",
              {
                checkId: "other",
                artifactId,
                analyzedAt: new Date().toISOString(),
              },
              [{ conditionId, exceptionId: operationId, exceptionVersion: 1 }],
            ),
          }),
        ),
      );
    }
  } finally {
    server.close();
    client.destroy();
    await DynamoDbLocal.stop(port);
  }
});
