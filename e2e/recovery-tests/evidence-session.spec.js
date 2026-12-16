import { test, expect } from "../helpers/recovery-test.js";

test("a late deletion cannot overwrite new evidence in a reopened draft", async ({
  page,
}) => {
  await page.route("**/__draft", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Draft</title>",
    }),
  );
  await page.goto("/__draft");
  const path = "**/v1/checks/*/artifacts/registered";
  let requests = 0;
  await page.route(path, async (route) => {
    requests++;
    if (requests > 1)
      return route.fulfill({ status: 404, json: { error: "absent" } });
    // Pausing and restoring use the same IDs but create a new in-memory draft.
    await page.evaluate(async () => {
      const sessionPath = "/src/state/check-session.js";
      const dbPath = "/src/db.js";
      const state = await import(sessionPath);
      const db = await import(dbPath);
      await state.pauseCheck();
      await state.loadDraft("perimeter");
      state.addItem({ kind: "text", text: "New evidence after returning" });
      await db.saveDraft(state.getCurrentCheck());
    });
    await route.fulfill({ json: { status: "deleted" } });
  });
  const result = await page.evaluate(async () => {
    const sessionPath = "/src/state/check-session.js";
    const dbPath = "/src/db.js";
    const servicePath = "/src/services/photo-analysis.js";
    const state = await import(sessionPath);
    const db = await import(dbPath);
    const { removeEvidenceItem } = await import(servicePath);
    await db.setSite("Example", { siteId: "example", deviceId: "synthetic" });
    state.startCheck("example");
    const item = state.addItem({
      kind: "text",
      text: "Original evidence",
      upload: { status: "uploaded", artifactId: "registered" },
      analysis: { status: "failed", artifactId: "registered" },
    });
    try {
      await removeEvidenceItem(item.id);
    } catch (error) {
      if (
        !(
          error instanceof globalThis.DOMException &&
          error.name === "AbortError"
        )
      )
        throw error;
    }
    const saved = await db.getDraft("perimeter");
    // A deletion interrupted after it reached the server is safe to replay.
    if (state.findItem(item.id)?.deletionPending)
      await removeEvidenceItem(item.id);
    const final = await db.getDraft("perimeter");
    return { saved: saved.items, final: final.items };
  });
  const added = expect.objectContaining({
    text: "New evidence after returning",
  });
  expect(result.saved).toContainEqual(added);
  expect(result.final).toEqual([added]);
});
