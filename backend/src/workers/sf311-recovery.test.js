import { beforeEach, expect, it, vi } from "vitest";
import { executeRecovery } from "./sf311-recovery.js";
import { sourceRequestId } from "../integrations/sf311-client.js";
import { recoveryVersion } from "../domain/sf311-recovery.js";
const { execute, attach } = vi.hoisted(() => ({
  execute: vi.fn(),
  attach: vi.fn(),
}));
vi.mock("../analysis/guidance/app-actions.js", async (original) => ({
  ...(await original()),
  executeAppActions: execute,
  attachImagesToServiceRequest: attach,
}));
vi.mock("../config.js", () => ({ getConfig: () => ({ dynamoTable: "test" }) }));
const serviceCode = "1.2.3";
const ref = sourceRequestId({ taskId: "sample", serviceCode });
function fixture(action = "retry", status = "open") {
  const attachment = {
    artifactId: "photo",
    s3Key: "example",
    status: "pending",
  };
  const ticket = {
    serviceCode,
    sourceRequestId: ref,
    responsibleAgency: "76",
    ...(action === "retry"
      ? { creationState: "rejected" }
      : { srNum: "1234567890", attachments: [attachment] }),
  };
  const payload = {
    serviceCodeOrAction: "run graffiti analysis",
    executionTrigger: "task_created",
    tickets: [ticket],
  };
  const results = [
    {
      code: "create_311_ticket",
      status: "failed",
      recordedAt: "2026-01-01T00:00:00Z",
      payload,
    },
  ];
  const job = {
    expectedSource: ref,
    expectedState: status,
    recoveryId: "decision",
    taskId: "sample",
    siteId: "site",
    pk: "SITE#site",
    expectedService: serviceCode,
    expectedSr: "srNum" in ticket ? ticket.srNum : undefined,
    expectedArtifact: "photo",
    recoveryAction: action,
    expectedResults: recoveryVersion(results),
  };
  const task = {
    taskId: "sample",
    status,
    checkId: "check",
    sourceArtifactIds: ["photo"],
    recoveryId: "decision",
    appActions: results,
    appActionResults: results,
    supersessionReason: status === "superseded" ? "issue_deleted" : "",
  };
  return {
    task,
    job: { ...job, expectedTask: recoveryVersion(task) },
    results,
    read: vi.fn().mockResolvedValue(undefined),
    checkpoint: vi.fn(),
  };
}
beforeEach(() => {
  execute.mockReset().mockResolvedValue([{ status: "submitted", payload: {} }]);
  attach
    .mockReset()
    .mockResolvedValue([{ status: "submitted", artifactId: "photo" }]);
});
it.each([
  ["cancel", "superseded", "3"],
  ["resolve", "completed", "1"],
])(
  "sends only the approved %s even with unfinished photos",
  async (action, state, reason) => {
    const ctx = fixture(action, state);
    await executeRecovery(ctx);
    expect(execute.mock.calls[0][0]).toEqual([
      { code: "close_311_ticket", payload: { closedReasonCode: reason } },
    ]);
    expect(ctx.results[0].status).toBe("failed");
    expect(attach).not.toHaveBeenCalled();
  },
);
it("refuses a multi-code retry even with matching task and result snapshots", async () => {
  const ctx = fixture();
  Object.assign(ctx.results[0].payload, {
    resolvedServiceCodes: [serviceCode, "2.3.4"],
  });
  ctx.job.expectedTask = recoveryVersion(ctx.task);
  ctx.job.expectedResults = recoveryVersion(ctx.results);
  await expect(executeRecovery(ctx)).rejects.toThrow("recovery_changed");
  expect(execute).not.toHaveBeenCalled();
  expect(ctx.checkpoint).not.toHaveBeenCalled();
});

it("pins a retry to the saved code and restores classifier identity", async () => {
  const result = await executeRecovery(fixture());
  expect(execute.mock.calls[0][0][0].payload.serviceCodeOrAction).toBe(
    serviceCode,
  );
  expect(result.payload?.serviceCodeOrAction).toBe("run graffiti analysis");
});
it.each(["failed", "pending"])(
  "retains the %s photo checkpoint and never creates an SR",
  async (status) => {
    const ctx = fixture("photo");
    const attachment = {
      artifactId: "photo",
      s3Key: "example",
      status,
      ...(status === "pending" ? { urlHash: "sample" } : {}),
    };
    const ticket = ctx.results[0].payload.tickets[0];
    if (!("attachments" in ticket)) throw new Error("Missing photo fixture");
    Object.assign(ticket.attachments[0], attachment);
    ctx.job.expectedResults = recoveryVersion(ctx.results);
    ctx.job.expectedTask = recoveryVersion(ctx.task);
    ctx.read
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ s3Key: "example", contentType: "image/jpeg" });
    expect((await executeRecovery(ctx)).status).toBe("submitted");
    expect(attach.mock.calls[0][0]).toMatchObject({
      srNum: "1234567890",
      artifacts: [{ artifactId: "photo", s3Key: "example" }],
      priorAttachments: [attachment],
    });
    expect(execute).not.toHaveBeenCalled();
  },
);
it("stops stale, deleted or changed work before a City call", async () => {
  const stale = fixture();
  stale.task.status = "completed";
  await expect(executeRecovery(stale)).rejects.toThrow("recovery_changed");
  const edited = fixture();
  edited.task.checkId = "different";
  await expect(executeRecovery(edited)).rejects.toThrow("recovery_changed");
  const deleted = fixture();
  deleted.read.mockResolvedValue({ deleted: true });
  await expect(executeRecovery(deleted)).rejects.toThrow("recovery_changed");
  const changed = fixture("photo");
  changed.job.expectedSr = "1234567891";
  await expect(executeRecovery(changed)).rejects.toThrow("recovery_changed");
  expect(attach).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
