import { it, expect, vi } from "vitest";
import { QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { autoProof, eligibleForProof } from "./auto-proof.js";
const send = vi.hoisted(() => vi.fn());
vi.mock("../db.js", () => ({ ddb: { send } }));
const task = {
  pk: "SITE#a",
  sk: "TASK#task",
  taskId: "task",
  checkId: "old",
  status: "completed",
  kind: "action",
  category: "Litter",
  canBeInProgress: false,
  completedAt: "2026-01-01T01:00:00Z",
  updatedAt: "2026-01-01T01:00:00Z",
  sourceArtifactIds: ["before"],
};
const photo = {
  pk: "SITE#a",
  sk: "CHECK#new#ART#p",
  checkId: "new",
  artifactId: "p",
  s3Key: "new.jpg",
  capturedAt: "2026-01-01T02:00:00Z",
  capturedAtSource: "client",
};
it("restricts proof to recent, completed, unproven onsite litter and later captures", () => {
  expect(eligibleForProof(task, photo)).toBe(true);
  for (const change of [
    { status: "open" },
    { proofAddedAt: "saved" },
    { autoProofDeclined: true },
    { category: "Graffiti" },
    { kind: "escalation" },
    { sourceArtifactIds: [] },
    { checkId: "new" },
  ])
    expect(eligibleForProof({ ...task, ...change }, photo)).toBeFalsy();
  for (const change of [
    { capturedAtSource: "server" },
    { capturedAt: task.completedAt },
    { capturedAt: "2026-01-03" },
    { capturedAt: "2025-12-31" },
  ])
    expect(eligibleForProof(task, { ...photo, ...change })).toBeFalsy();
});
it.each([
  "certain",
  "legacy-custom",
  "uncertain",
  "invalid",
  "failed",
  "wrong-target",
  "missing-version",
  "unscreened",
  "missing-photos",
  "missing-model",
  "partial",
  "identical",
])("writes only confirmed proof: %s", async (kind) => {
  const legacy = kind === "legacy-custom";
  const snapshot = legacy
    ? {
        ...task,
        createdAt: "2025-12-15T00:00:00Z",
        completionMethod: "custom_action",
        resolvedAt: task.completedAt,
        canBeInProgress: true,
      }
    : task;
  send.mockReset().mockImplementation(async (command) => {
    if (command instanceof QueryCommand) {
      if (command.input.IndexName === "GSI1") {
        expect(command.input.KeyConditionExpression).toContain(
          "gsi1sk BETWEEN :start AND :end",
        );
        expect(command.input.ExpressionAttributeValues).toEqual({
          ":updates": "SITE#a#UPDATE",
          ":completed": "task_completed",
          ":start": "2025-12-31T02:00:00.000Z",
          ":end": "2026-01-01T02:00:00.000Z",
        });
        if (!command.input.ExclusiveStartKey)
          return {
            Items: [],
            LastEvaluatedKey: { pk: "SITE#a", sk: "cursor" },
          };
        return { Items: [{ taskId: task.taskId }] };
      }
      if (command.input.IndexName === "GSI2") {
        expect(command.input.ExpressionAttributeValues?.[":work"]).toBe(
          "SITE#a#TASK#completed",
        );
        return { Items: legacy ? [] : [task] };
      }
      const missing = Array.from({ length: 12 }, (_, i) => ({
        ...photo,
        sk: photo.sk + i,
        s3Key: "missing",
      }));
      return {
        Items: kind === "missing-photos" ? [...missing, photo] : [photo],
      };
    }
    if (command.input.Key?.sk === task.sk) return { Item: snapshot };
    return {};
  });
  const compare = vi.fn(async () => ({
    purpose: "litter_resolution",
    comparison_version:
      kind === "missing-version"
        ? undefined
        : kind === "unscreened"
          ? "issue-structured-v14"
          : "litter-resolution-ocr-v1",
    model:
      kind === "missing-model"
        ? undefined
        : { provider: "bedrock", model_id: "proof-model" },
    ...(kind === "partial" ? { status: "partial" } : {}),
    candidate_id: kind === "wrong-target" ? "other" : "after",
    proven: kind === "invalid" ? "true" : kind !== "uncertain",
  }));
  await autoProof({
    table: "test",
    siteId: "a",
    checkId: "new",
    get: async (_, key) => {
      expect(key.pk).toBe("SITE#a");
      if (key.sk === "CHECK#new")
        return {
          flowType: "perimeter",
          issueCount: 0,
          photoCount: 1,
          status: "completed",
        };
      if (key.sk.includes("ANALYSIS"))
        return {
          status: kind === "failed" ? "failed" : "analyzed",
          concerns: [],
        };
      return { ...key, s3Key: "old.jpg", capturedAt: "2026-01-01T00:00:00Z" };
    },
    loadImage: async (row) => ({
      image:
        row.s3Key === "missing"
          ? undefined
          : kind === "identical"
            ? { base64: "same" }
            : row.s3Key,
    }),
    compare,
  });
  expect(compare).toHaveBeenCalledTimes(
    kind === "failed" || kind === "identical" ? 0 : 1,
  );
  const writes = send.mock.calls.filter(
    ([c]) => c instanceof TransactWriteCommand,
  );
  expect(writes).toHaveLength(
    kind === "certain" || legacy || kind === "missing-photos" ? 1 : 0,
  );
  if (kind === "certain") {
    expect(compare).toHaveBeenCalledWith({
      purpose: "litter_resolution",
      mode: "image",
      source: { id: "before", image: "old.jpg" },
      candidates: [{ id: "after", image: "new.jpg" }],
    });
    const tx = writes[0][0].input.TransactItems;
    expect(tx).toHaveLength(7);
    expect(tx[2].ConditionCheck.Key.sk).toBe("CHECK#new");
    expect(tx[3].ConditionCheck.ConditionExpression).toContain(
      "concerns = :empty",
    );
    expect(tx[4].Put.Item).toMatchObject({
      type: "resolution_proof",
      photoKeys: ["p"],
      sourceCheckId: "new",
      autoProof: true,
    });
    expect(tx[6].Put.Item).toMatchObject({
      autoProofUpdateId: tx[4].Put.Item.updateId,
      proofAddedAt: tx[4].Put.Item.occurredAt,
      completedAt: task.completedAt,
      status: "completed",
    });
    expect(tx[6].Put.ConditionExpression).toContain(
      "attribute_not_exists(proofAddedAt)",
    );
  }
});
