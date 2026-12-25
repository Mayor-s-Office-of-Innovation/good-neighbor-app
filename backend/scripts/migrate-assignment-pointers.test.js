import { beforeEach, expect, it, vi } from "vitest";
import {
  ScanCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  TransactGetCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  providerBindingId,
  providerSelectionPartition,
} from "../src/lib/provider-enrollment.js";
import { migrateAssignmentPointers } from "./migrate-assignment-pointers.mjs";

beforeEach(() => vi.stubEnv("DYNAMO_TABLE", "test"));

/** @param {string} site @param {string} user @param {string} [program] */
const assignment = (site, user, program = "p") => ({
  pk: `SITE#${site}`,
  sk: `ASSIGNED_USER#${user}`,
  programId: program,
  userId: user,
  siteId: site,
});
/** @param {string} site @param {string} user @param {string} [program] */
const pointer = (site, user, program = "p") => ({
  pk: `PROGRAM#${program}`,
  sk: `USER_SITE#${user}#${site}`,
  programId: program,
  userId: user,
  siteId: site,
});
const id = ({ pk, sk }) => `${pk}|${sk}`;
const canceled = (codes) =>
  Object.assign(new Error("transaction canceled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

/**
 * Two scan pages can represent a stale/inconsistent scan. Transaction reads see
 * current records, and hooks model application writes between read and repair.
 * @param {any[]} rows @param {any[]} [currentRows]
 */
function fixture(rows, currentRows = rows) {
  const records = new Map(currentRows.map((row) => [id(row), { ...row }]));
  const half = Math.ceil(rows.length / 2);
  const beforeRead = vi.fn();
  const beforeWrite = vi.fn();
  const written = [];
  const send = vi.fn(async (command) => {
    if (command instanceof ScanCommand)
      return command.input.ExclusiveStartKey
        ? { Items: rows.slice(half) }
        : {
            Items: rows.slice(0, half),
            LastEvaluatedKey: { pk: "x", sk: "y" },
          };
    if (command instanceof TransactGetCommand) {
      beforeRead();
      return {
        Responses: command.input.TransactItems.map(({ Get }) => ({
          Item: structuredClone(records.get(id(Get.Key))),
        })),
      };
    }
    if (!(command instanceof TransactWriteCommand))
      throw new Error("unexpected command");
    beforeWrite();
    const items = command.input.TransactItems;
    const reasons = items.map(({ ConditionCheck, Put }) => {
      if (ConditionCheck) {
        const row = records.get(id(ConditionCheck.Key));
        const program = ConditionCheck.ExpressionAttributeValues[":program"];
        const matches = row?.programId === program;
        const valid =
          ConditionCheck.ConditionExpression === "programId = :program"
            ? matches
            : ConditionCheck.ConditionExpression ===
                "attribute_not_exists(programId) OR programId <> :program" &&
              !matches;
        return valid ? "None" : "ConditionalCheckFailed";
      }
      return Put?.ConditionExpression === "attribute_not_exists(pk)" &&
        records.has(id(Put.Item))
        ? "ConditionalCheckFailed"
        : "None";
    });
    if (reasons.some((code) => code !== "None")) throw canceled(reasons);
    for (const item of items) {
      if (item.Put)
        records.set(id(item.Put.Item), structuredClone(item.Put.Item));
      if (item.Delete) records.delete(id(item.Delete.Key));
    }
    written.push(...items);
    return {};
  });
  return {
    client: { send },
    records,
    beforeRead,
    beforeWrite,
    written: () => written,
  };
}

const rows = () => [
  assignment("a", "u1"),
  assignment("b", "u1"),
  pointer("a", "u1"),
  // A pointer whose assignment is gone.
  pointer("gone", "u2"),
  // Legacy row with no program id: can't be pointed at; reported, not guessed.
  { pk: "SITE#c", sk: "ASSIGNED_USER#u3" },
  { pk: "SITE#a", sk: "#META" },
];

it("reports missing and orphaned pointers without writing in dry-run mode", async () => {
  const f = fixture(rows());
  const report = await migrateAssignmentPointers({ client: f.client });
  expect(report).toEqual({
    mode: "dry-run",
    assignments: 3,
    pointers: 2,
    missing: 1,
    orphaned: 1,
    unlinkable: 1,
    missingSelections: 0,
    unindexedEnrollments: 0,
    missingCleanupRetries: 0,
  });
  expect(f.written()).toEqual([]);
});

it("guards each repair with the current assignment in the same transaction", async () => {
  const f = fixture(rows());
  const now = "2026-11-25T00:00:00.000Z";
  const report = await migrateAssignmentPointers({
    apply: true,
    client: f.client,
    now,
  });
  expect(report).toMatchObject({ mode: "apply", missing: 1, orphaned: 1 });
  expect(f.records.get(id(pointer("b", "u1")))).toEqual({
    ...pointer("b", "u1"),
    type: "programUserSitePointer",
    createdAt: now,
  });
  expect(f.records.has(id(pointer("gone", "u2")))).toBe(false);
  const transactions = f.client.send.mock.calls
    .filter(([command]) => command instanceof TransactWriteCommand)
    .map(([command]) => command.input.TransactItems);
  expect(transactions).toEqual([
    [
      {
        ConditionCheck: {
          TableName: "test",
          Key: { pk: "SITE#b", sk: "ASSIGNED_USER#u1" },
          ConditionExpression: "programId = :program",
          ExpressionAttributeValues: { ":program": "p" },
        },
      },
      {
        Put: {
          TableName: "test",
          Item: f.records.get(id(pointer("b", "u1"))),
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
    ],
    [
      {
        ConditionCheck: {
          TableName: "test",
          Key: { pk: "SITE#gone", sk: "ASSIGNED_USER#u2" },
          ConditionExpression:
            "attribute_not_exists(programId) OR programId <> :program",
          ExpressionAttributeValues: { ":program": "p" },
        },
      },
      {
        Delete: {
          TableName: "test",
          Key: { pk: "PROGRAM#p", sk: "USER_SITE#u2#gone" },
        },
      },
    ],
  ]);
  const verified = await migrateAssignmentPointers({
    client: fixture([...f.records.values()]).client,
  });
  expect(verified).toMatchObject({ missing: 0, orphaned: 0 });
});

it("does nothing when every assignment already has its pointer", async () => {
  const f = fixture([assignment("a", "u1"), pointer("a", "u1")]);
  const report = await migrateAssignmentPointers({
    apply: true,
    client: f.client,
  });
  expect(report).toMatchObject({ missing: 0, orphaned: 0 });
  expect(f.written()).toEqual([]);
});

it.each([false, true])(
  "ignores scan mismatches when the live pair is consistent (apply=%s)",
  async (apply) => {
    const livePointer = { ...pointer("a", "u1"), createdAt: "original" };
    const f = fixture(
      [pointer("a", "u1"), assignment("gone", "u2")],
      [assignment("a", "u1"), livePointer],
    );
    const report = await migrateAssignmentPointers({ apply, client: f.client });
    expect(report).toMatchObject({ missing: 0, orphaned: 0 });
    expect(f.written()).toEqual([]);
    expect(f.records.get(id(livePointer))).toEqual(livePointer);
  },
);

it("does not delete a pointer when its assignment is added after the transactional read", async () => {
  const p = pointer("a", "u1");
  const f = fixture([p]);
  f.beforeWrite.mockImplementationOnce(() =>
    f.records.set(id(assignment("a", "u1")), assignment("a", "u1")),
  );
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.beforeRead).toHaveBeenCalledTimes(2);
  expect(f.written()).toEqual([]);
  expect(f.records.get(id(p))).toEqual(p);
});

it("does not recreate a pointer when its assignment is removed after the transactional read", async () => {
  const a = assignment("a", "u1");
  const f = fixture([a]);
  f.beforeWrite.mockImplementationOnce(() => f.records.delete(id(a)));
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.beforeRead).toHaveBeenCalledTimes(2);
  expect(f.written()).toEqual([]);
  expect(f.records.has(id(pointer("a", "u1")))).toBe(false);
});

it("preserves a pointer created by a concurrent writer", async () => {
  const a = assignment("a", "u1");
  const livePointer = { ...pointer("a", "u1"), createdAt: "original" };
  const f = fixture([a]);
  f.beforeWrite.mockImplementationOnce(() =>
    f.records.set(id(livePointer), livePointer),
  );
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.beforeRead).toHaveBeenCalledTimes(2);
  expect(f.records.get(id(livePointer))).toEqual(livePointer);
  expect(f.written()).toEqual([]);
});

it("reconsiders the repair when an assignment changes programs during a retry", async () => {
  const a = assignment("a", "u1");
  const oldPointer = pointer("a", "u1");
  const nextPointer = pointer("a", "u1", "next");
  const f = fixture([a]);
  f.beforeWrite.mockImplementationOnce(() => {
    f.records.set(id(a), assignment("a", "u1", "next"));
    f.records.set(id(oldPointer), oldPointer);
    f.records.set(id(nextPointer), nextPointer);
  });
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.beforeRead).toHaveBeenCalledTimes(2);
  expect(f.records.has(id(oldPointer))).toBe(false);
  expect(f.records.get(id(nextPointer))).toEqual(nextPointer);
});

it("derives historical pointer identities from their keys", async () => {
  const p = { pk: "PROGRAM#p", sk: "USER_SITE#u1#a" };
  const f = fixture([p]);
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.records.has(id(p))).toBe(false);
});

it("handles multiple program pointers for the same assignment in separate transactions", async () => {
  const a = assignment("a", "u1", "new");
  const f = fixture([a, pointer("a", "u1", "old")]);
  await migrateAssignmentPointers({ apply: true, client: f.client });
  expect(f.records.has(id(pointer("a", "u1", "old")))).toBe(false);
  expect(f.records.has(id(pointer("a", "u1", "new")))).toBe(true);
});

it.each(["read", "write"])(
  "retries transaction conflicts during %s",
  async (operation) => {
    const f = fixture([assignment("a", "u1")]);
    const hook = operation === "read" ? f.beforeRead : f.beforeWrite;
    hook.mockImplementationOnce(() => {
      throw canceled(["TransactionConflict", "None"]);
    });
    await migrateAssignmentPointers({ apply: true, client: f.client });
    expect(f.records.has(id(pointer("a", "u1")))).toBe(true);
  },
);

it("stops after bounded retries without an unguarded fallback", async () => {
  const f = fixture([assignment("a", "u1")]);
  f.beforeWrite.mockImplementation(() => {
    throw canceled(["ConditionalCheckFailed", "None"]);
  });
  await expect(
    migrateAssignmentPointers({ apply: true, client: f.client }),
  ).rejects.toThrow("transaction canceled");
  expect(f.beforeWrite).toHaveBeenCalledTimes(5);
  expect(f.written()).toEqual([]);
});

it.each([
  new Error("unexpected service failure"),
  canceled(["ConditionalCheckFailed", "ValidationError"]),
  Object.assign(new Error("missing reasons"), {
    name: "TransactionCanceledException",
  }),
])("propagates non-concurrency errors without retrying (%s)", async (error) => {
  const f = fixture([assignment("a", "u1")]);
  f.beforeWrite.mockImplementation(() => {
    throw error;
  });
  await expect(
    migrateAssignmentPointers({ apply: true, client: f.client }),
  ).rejects.toBe(error);
  expect(f.beforeWrite).toHaveBeenCalledTimes(1);
});

it("resumes historical selections across scan pages and marks the root only after every write succeeds", async () => {
  const pk = providerSelectionPartition("e");
  const root = { pk: "PROVIDER#old", sk: pk, status: "revoked" };
  const bindings = ["moved", "inactive"].map((siteId) => ({
    pk: "SITE#" + siteId,
    sk: "DEVICE_BINDING#" + providerBindingId("e", siteId),
    providerEnrollmentId: "e",
    status: "active",
  }));
  const saved = new Map();
  const mark = vi.fn();
  let interrupt = true;
  const client = {
    async send(command) {
      const { Key, Item, ExclusiveStartKey } = command.input;
      if (command instanceof ScanCommand)
        return ExclusiveStartKey
          ? { Items: [root] }
          : { Items: bindings, LastEvaluatedKey: { pk: "x", sk: "y" } };
      if (command instanceof GetCommand) {
        expect(command.input.ConsistentRead).toBe(true);
        return {
          Item:
            saved.get(id(Key)) ?? bindings.find((row) => id(row) === id(Key)),
        };
      }
      if (command instanceof PutCommand) {
        if (interrupt && Item.siteId === "inactive")
          throw new Error("interrupted");
        expect(saved.has(id(Item))).toBe(false);
        saved.set(id(Item), Item);
        return {};
      }
      if (command instanceof TransactWriteCommand) {
        expect(saved.size).toBe(2);
        mark(command.input.TransactItems[1].Update);
        return {};
      }
      throw new Error("unexpected command");
    },
  };
  await expect(
    migrateAssignmentPointers({ client, apply: true }),
  ).rejects.toThrow("interrupted");
  expect(mark).not.toHaveBeenCalled();
  interrupt = false;
  await expect(
    migrateAssignmentPointers({ client, apply: true }),
  ).resolves.toMatchObject({ missingSelections: 1, unindexedEnrollments: 1 });
  expect([...saved.keys()]).toEqual([
    pk + "|SITE#moved",
    pk + "|SITE#inactive",
  ]);
  expect(mark).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      Key: { pk: root.pk, sk: root.sk },
      UpdateExpression:
        "SET selectionIndexVersion = :version, cleanupPending = :pending",
      ExpressionAttributeValues: {
        ":revoked": "revoked",
        ":id": "e",
        ":version": 1,
        ":pending": true,
      },
    }),
  );
});

it("restores a hidden retry after the last selection was repaired but the indexed root update failed", async () => {
  const root = {
    pk: "PROVIDER#old",
    sk: providerSelectionPartition("e"),
    enrollmentId: "e",
    status: "revoked",
    cleanupPending: false,
    selectionIndexVersion: 1,
  };
  const binding = {
    pk: "SITE#moved",
    sk: "DEVICE_BINDING#" + providerBindingId("e", "moved"),
    providerEnrollmentId: "e",
    status: "active",
  };
  const rows = [root, binding];
  let attempts = 0;
  const client = {
    async send(command) {
      if (command instanceof ScanCommand) return { Items: rows };
      if (command instanceof GetCommand)
        return { Item: rows.find((row) => id(row) === id(command.input.Key)) };
      if (command instanceof PutCommand) {
        rows.push(command.input.Item);
        return {};
      }
      if (
        command instanceof TransactWriteCommand ||
        command instanceof UpdateCommand
      ) {
        if (++attempts === 1) throw new Error("interrupted");
        const [check, write] = command.input.TransactItems;
        expect(check.ConditionCheck.Key).toEqual({
          pk: binding.pk,
          sk: binding.sk,
        });
        expect(write.Update.Key).toEqual({ pk: root.pk, sk: root.sk });
        root.cleanupPending =
          write.Update.ExpressionAttributeValues[":pending"];
        return {};
      }
      throw new Error("unexpected command");
    },
  };
  await expect(
    migrateAssignmentPointers({ client, apply: true }),
  ).rejects.toThrow("interrupted");
  expect(rows).toHaveLength(3);
  await expect(migrateAssignmentPointers({ client })).resolves.toMatchObject({
    missingSelections: 0,
    missingCleanupRetries: 1,
  });
  await migrateAssignmentPointers({ client, apply: true });
  expect(root.cleanupPending).toBe(true);
  await expect(
    migrateAssignmentPointers({ client, apply: true }),
  ).resolves.toMatchObject({ missingCleanupRetries: 0 });
  expect(attempts).toBe(2);
  expect(rows).toHaveLength(3);
});

it.each([
  ["indexed", false, false],
  ["legacy", true, false],
  ["legacy before recheck", true, true],
])(
  "does not reopen %s cleanup if the last binding is retired during repair",
  async (_, legacy, retiredBeforeRead) => {
    const pk = providerSelectionPartition("e");
    const root = {
      pk: "PROVIDER#old",
      sk: pk,
      status: "revoked",
      ...(legacy ? {} : { selectionIndexVersion: 1 }),
      cleanupPending: false,
    };
    const binding = {
      pk: "SITE#moved",
      sk: "DEVICE_BINDING#" + providerBindingId("e", "moved"),
      providerEnrollmentId: "e",
      status: "active",
    };
    const selection = { pk, sk: binding.pk, siteId: "moved" };
    let attempts = 0;
    let markers = 0;
    const client = {
      async send(command) {
        if (command instanceof ScanCommand)
          return { Items: [root, selection, { ...binding }] };
        if (command instanceof GetCommand) {
          expect(command.input.ConsistentRead).toBe(true);
          if (retiredBeforeRead) binding.status = "revoked";
          return { Item: { ...binding } };
        }
        if (command instanceof UpdateCommand) {
          expect(command.input.UpdateExpression).toBe(
            "SET selectionIndexVersion = :version",
          );
          markers++;
          return {};
        }
        if (command instanceof TransactWriteCommand) {
          attempts++;
          binding.status = "revoked";
          throw canceled(["ConditionalCheckFailed", "None"]);
        }
        throw new Error("unexpected command");
      },
    };
    await expect(
      migrateAssignmentPointers({ client, apply: true }),
    ).resolves.toMatchObject({ missingCleanupRetries: 0 });
    expect(attempts).toBe(retiredBeforeRead ? 0 : 1);
    expect(markers).toBe(legacy ? 1 : 0);
  },
);
