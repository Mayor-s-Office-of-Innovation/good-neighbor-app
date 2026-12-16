import { beforeEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({
  finished: [],
  inProgress: null,
  notify: undefined,
}));

vi.mock("../db.js", () => ({
  getSite: vi.fn(async () => ({ siteId: "site-1" })),
}));
vi.mock("../state/check-session.js", () => ({
  onCheckSessionChange: (notify) => {
    held.notify = notify;
  },
  getCheck: (id) =>
    held.inProgress?.id === id
      ? held.inProgress
      : held.finished.find((entry) => entry.id === id),
  getCurrentCheck: () => held.inProgress,
  loadFinishedChecks: vi.fn(async () => [...held.finished]),
  updateCheckRecovery: vi.fn(async (id, recovery) => {
    const check = held.finished.find((entry) => entry.id === id);
    if (!check) return;
    check.finalizationRecovery = recovery;
    held.notify?.(check);
  }),
  clearSubmittedSession: vi.fn(),
  markScorecardDone: vi.fn((id) => {
    const check = held.finished.find((entry) => entry.id === id);
    if (check) check.scorecardDone = true;
  }),
}));
vi.mock("./photo-analysis.js", async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    analyzeEvidenceItem: vi.fn(),
    removeEvidenceItem: vi.fn(async () => {}),
    reconcileFailedEvidence: vi.fn(async () => {}),
    EVIDENCE_SETTLED_EVENT: actual.EVIDENCE_SETTLED_EVENT,
    evidenceInFlight: actual.evidenceInFlight,
    resendItemLocation: vi.fn(async () => true),
  };
});
vi.mock("./api.js", () => ({
  waitForAnalyses: vi.fn(async () => ({ analyses: [{}], artifacts: [{}] })),
  completeCheck: vi.fn(async () => ({})),
}));

import {
  analyzeEvidenceItem,
  reconcileFailedEvidence,
  removeEvidenceItem,
  resendItemLocation,
} from "./photo-analysis.js";
import { getSite } from "../db.js";
import { waitForAnalyses, completeCheck } from "./api.js";
import { markScorecardDone } from "../state/check-session.js";
import {
  readyForScorecard,
  resumeCheckSubmissions,
} from "./check-submissions.js";

const waiting = (id) => ({
  id,
  kind: "text",
  text: "Litter by the gate",
  analysis: { status: "waiting" },
});
const uploaded = (id) => ({
  id,
  kind: "text",
  text: "Litter by the gate",
  upload: { status: "uploaded", artifactId: `artifact-${id}` },
  analysis: { status: "analyzed", artifactId: `artifact-${id}` },
});
const finishedCheck = (id, items, extra = {}) => ({
  id,
  siteId: "site-1",
  status: "capture-complete",
  expectedArtifacts: items.length,
  items,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getSite).mockResolvedValue({ siteId: "site-1" });
  held.finished = [];
  held.inProgress = null;
  held.notify = undefined;
  vi.stubGlobal("navigator", { onLine: true });
});

describe("readyForScorecard", () => {
  it("waits until every live item has reached the server", () => {
    expect(readyForScorecard(finishedCheck("a", [uploaded("1")]))).toBe(true);
    expect(
      readyForScorecard(finishedCheck("a", [uploaded("1"), waiting("2")])),
    ).toBe(false);
  });

  it("ignores items that can never upload", () => {
    const dead = {
      id: "3",
      kind: "photo",
      analysis: { status: "failed" },
    };
    expect(readyForScorecard(finishedCheck("a", [uploaded("1"), dead]))).toBe(
      true,
    );
  });
});

describe("resumeCheckSubmissions", () => {
  it("leaves interrupted uploads, repair and deletion to a full pass", async () => {
    const checkpoint = {
      status: "uploading",
      artifactId: "reserved",
      bytesUploaded: true,
      s3Key: "synthetic/photo",
    };
    const interrupted = {
      id: "photo",
      kind: "photo",
      upload: { ...checkpoint },
      analysis: { status: "queued" },
    };
    const repair = {
      ...interrupted,
      id: "repair",
      upload: { status: "uploading", artifactId: "reservation" },
      analysis: { status: "analyzed" },
    };
    const deleting = { ...uploaded("delete"), deletionPending: true };
    const located = {
      ...uploaded("located"),
      locationUnsent: true,
      location: { latitude: 1, longitude: 2 },
    };
    held.finished = [
      finishedCheck("a", [interrupted, repair, deleting, located]),
    ];

    await resumeCheckSubmissions({ uploads: false });
    expect(reconcileFailedEvidence).not.toHaveBeenCalled();
    expect(analyzeEvidenceItem).not.toHaveBeenCalled();
    expect(removeEvidenceItem).not.toHaveBeenCalled();
    expect(resendItemLocation).not.toHaveBeenCalled();
    await resumeCheckSubmissions();
    expect(vi.mocked(analyzeEvidenceItem).mock.calls).toEqual([
      ["photo", { resume: true }],
      ["repair", { resume: true }],
    ]);
    expect(interrupted.upload).toEqual(checkpoint);
    expect(removeEvidenceItem).toHaveBeenCalledExactlyOnceWith("delete");
    expect(resendItemLocation).toHaveBeenCalledExactlyOnceWith("a", located);
    expect(waitForAnalyses).not.toHaveBeenCalled();
  });

  it("restarts waiting items in every held check, finished or in progress", async () => {
    held.finished = [
      finishedCheck("a", [waiting("1")]),
      finishedCheck("b", [waiting("2")]),
    ];
    held.inProgress = {
      id: "c",
      siteId: "site-1",
      status: "in-progress",
      items: [waiting("3")],
    };
    await resumeCheckSubmissions();
    expect(vi.mocked(analyzeEvidenceItem).mock.calls).toEqual([
      ["1", { resume: true }],
      ["2", { resume: true }],
      ["3", { resume: true }],
    ]);
    expect(waitForAnalyses).not.toHaveBeenCalled();
  });

  it.each(["removed", "rebound", "offline"])(
    "drops stale work if the check is %s during reconciliation",
    async (change) => {
      held.finished = [finishedCheck("a", [waiting("1")])];
      vi.mocked(reconcileFailedEvidence).mockImplementationOnce(async () => {
        if (change === "removed") held.finished = [];
        if (change === "rebound")
          vi.mocked(getSite).mockResolvedValue({ siteId: "site-2" });
        if (change === "offline") vi.stubGlobal("navigator", { onLine: false });
      });
      await resumeCheckSubmissions();
      expect(analyzeEvidenceItem).not.toHaveBeenCalled();
      expect(waitForAnalyses).not.toHaveBeenCalled();
    },
  );

  it("does not restart uploads while the browser reports offline", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    held.finished = [finishedCheck("a", [waiting("1")])];
    await resumeCheckSubmissions();
    expect(analyzeEvidenceItem).not.toHaveBeenCalled();
  });

  it("only builds scorecards after an item run settles", async () => {
    held.finished = [
      finishedCheck("a", [waiting("1")]),
      finishedCheck("b", [uploaded("2")]),
    ];
    await resumeCheckSubmissions({ uploads: false });
    expect(analyzeEvidenceItem).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(markScorecardDone).toHaveBeenCalledExactlyOnceWith("b"),
    );
    expect(waitForAnalyses).toHaveBeenCalledExactlyOnceWith("b", {
      expected: 1,
      originSiteId: "site-1",
    });
    expect(completeCheck).toHaveBeenCalledExactlyOnceWith("b", {
      originSiteId: "site-1",
    });
  });

  it("skips checks whose scorecard already landed or belong to another site", async () => {
    held.finished = [
      finishedCheck("a", [uploaded("1")], { scorecardDone: true }),
      finishedCheck("b", [uploaded("2")], { siteId: "site-2" }),
    ];
    await resumeCheckSubmissions();
    expect(waitForAnalyses).not.toHaveBeenCalled();
  });
});

describe("retry while items wait", () => {
  // A fresh module per test: the pending retry timer is module state.
  async function freshQueue() {
    vi.resetModules();
    const queue = await import("./check-submissions.js");
    const analysis = await import("./photo-analysis.js");
    return { queue, analyze: vi.mocked(analysis.analyzeEvidenceItem) };
  }

  it("wakes a reopened draft after an earlier upload releases its claim", async () => {
    vi.useFakeTimers();
    try {
      const { queue, analyze } = await freshQueue();
      held.inProgress = {
        id: "draft",
        siteId: "site-1",
        status: "in-progress",
        items: [{ ...waiting("photo"), analysis: { status: "queued" } }],
      };
      // A prior session's upload held the item lock during the full pass.
      // Its settled event must not immediately restart an upload.
      await queue.resumeCheckSubmissions({ uploads: false });
      expect(analyze).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS);
      expect(analyze).toHaveBeenCalledExactlyOnceWith("photo", {
        resume: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not postpone a waiting upload each time another item settles", async () => {
    vi.useFakeTimers();
    try {
      const { queue, analyze } = await freshQueue();
      held.finished = [finishedCheck("a", [waiting("photo")])];
      await queue.resumeCheckSubmissions({ uploads: false });
      await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS - 1);
      await queue.resumeCheckSubmissions({ uploads: false });
      expect(analyze).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(analyze).toHaveBeenCalledExactlyOnceWith("photo", {
        resume: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows newly saved deadlines without delaying another check", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", new EventTarget());
    try {
      const { queue } = await freshQueue();
      const api = await import("./api.js");
      const save = vi.mocked(api.completeCheck);
      save.mockRejectedValueOnce({ status: 429, retryAfterMs: 4_000 });
      const scheduled = finishedCheck("scheduled", [uploaded("1")], {
        finalizationRecovery: {
          state: "scheduled",
          nextAttemptAt: Date.now() + 10_000,
        },
      });
      held.finished = [scheduled, finishedCheck("busy", [uploaded("2")])];
      queue.startCheckSubmissionRecovery();
      await vi.advanceTimersByTimeAsync(3_999);
      expect(save.mock.calls.map(([id]) => id)).toEqual(["busy"]);
      save.mockRejectedValueOnce({ status: 429, retryAfterMs: 8_000 });
      await vi.advanceTimersByTimeAsync(1);
      expect(save.mock.calls.map(([id]) => id)).toEqual(["busy", "busy"]);
      // The second failure is due at 12s. The other check is still due at 10s.
      await vi.advanceTimersByTimeAsync(5_999);
      expect(save).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(save.mock.calls.at(-1)[0]).toBe("scheduled");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(save).toHaveBeenCalledTimes(4);
      expect(held.finished.every((check) => check.scorecardDone)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("resumes an interrupted upload at its saved deadline, never before", async () => {
    vi.useFakeTimers();
    try {
      const { queue, analyze } = await freshQueue();
      const item = {
        ...waiting("due"),
        analysis: {
          status: "queued",
          recovery: { state: "scheduled", nextAttemptAt: Date.now() + 2300 },
        },
      };
      held.finished = [finishedCheck("a", [item])];
      await queue.resumeCheckSubmissions();
      await vi.advanceTimersByTimeAsync(2299);
      expect(analyze).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(analyze).toHaveBeenCalledExactlyOnceWith("due", { resume: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries waiting items again after a minute, once per minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // Let wall time tick between reads without advancing the timeout clock.
    // A fallback delay must not shrink when consecutive Date.now() calls differ.
    let now = 1_000_000;
    const wallClock = vi.spyOn(Date, "now").mockImplementation(() => now++);
    try {
      const { queue, analyze } = await freshQueue();
      held.finished = [finishedCheck("a", [waiting("1")])];
      await queue.resumeCheckSubmissions();
      await queue.resumeCheckSubmissions({ uploads: false });
      expect(analyze).toHaveBeenCalledTimes(1);

      for (let attempts = 1; attempts <= 3; attempts++) {
        await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS - 1);
        expect(analyze).toHaveBeenCalledTimes(attempts);
        await vi.advanceTimersByTimeAsync(1);
        expect(analyze).toHaveBeenCalledTimes(attempts + 1);
      }
    } finally {
      wallClock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("re-sends an analyzed photo's unsent late location until it lands", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { queue } = await freshQueue();
      const analysis = await import("./photo-analysis.js");
      const resend = vi.mocked(analysis.resendItemLocation);
      const item = {
        ...uploaded("1"),
        location: { latitude: 37.7793, longitude: -122.4192 },
        locationUnsent: true,
      };
      held.finished = [finishedCheck("a", [item])];
      await queue.resumeCheckSubmissions();
      expect(resend).toHaveBeenCalledWith("a", item);

      await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS);
      expect(resend).toHaveBeenCalledTimes(2);
      item.locationUnsent = false;
      await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS * 3);
      expect(resend).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [5_000, 5_000],
    [-5_000, 1_000],
    [120_000, 60_000],
  ])(
    "retries a finalization deadline %i ms away after %i ms",
    async (untilDeadline, retryDelay) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const { queue, analyze } = await freshQueue();
        held.finished = [
          finishedCheck("a", [waiting("1")], {
            finalizationRecovery: {
              state: "scheduled",
              nextAttemptAt: Date.now() + untilDeadline,
            },
          }),
        ];
        await queue.resumeCheckSubmissions();
        expect(analyze).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(retryDelay - 1);
        expect(analyze).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(analyze).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("stops retrying once nothing is waiting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { queue, analyze } = await freshQueue();
      held.finished = [finishedCheck("a", [uploaded("1")])];
      await queue.resumeCheckSubmissions();
      await vi.advanceTimersByTimeAsync(queue.WAITING_RETRY_MS * 3);
      expect(analyze).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("does not finalize a check with an unresolved deletion", () => {
  expect(
    readyForScorecard(
      finishedCheck("pending-delete", [
        { ...uploaded("1"), deletionPending: true },
      ]),
    ),
  ).toBe(false);
});

it("replays a durable deletion on recovery without uploading or finalizing it", async () => {
  held.finished = [
    finishedCheck("pending-delete", [
      { ...uploaded("1"), deletionPending: true },
    ]),
  ];
  await resumeCheckSubmissions();
  expect(removeEvidenceItem).toHaveBeenCalledWith("1");
  expect(analyzeEvidenceItem).not.toHaveBeenCalled();
  expect(waitForAnalyses).not.toHaveBeenCalled();
});

it("allows finalization again after a rejected deletion is durably cleared", () => {
  const check = finishedCheck("rejected-delete", [
    { ...uploaded("1"), deletionPending: false },
  ]);
  expect(readyForScorecard(check)).toBe(true);
});

it("does not use overdue item or finalization deadlines for an offline timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    vi.resetModules();
    const queue = await import("./check-submissions.js");
    const db = await import("../db.js");
    const item = waiting("offline");
    item.analysis = {
      status: "analyzing",
      recovery: { state: "scheduled", nextAttemptAt: 1 },
    };
    held.finished = [
      finishedCheck("offline", [item], {
        finalizationRecovery: { state: "scheduled", nextAttemptAt: 1 },
      }),
    ];
    vi.stubGlobal("navigator", { onLine: false });
    await queue.resumeCheckSubmissions();
    vi.mocked(db.getSite).mockClear();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(db.getSite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(db.getSite).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("holds finalization for restored analyzed evidence without registration", async () => {
  const item = {
    id: "restored",
    kind: "photo",
    dataUrl: "data:image/jpeg;base64,AA",
    analysis: { status: "analyzed" },
  };
  const check = finishedCheck("restored", [item]);
  expect(readyForScorecard(check)).toBe(false);
  held.finished = [check];
  await resumeCheckSubmissions();
  expect(analyzeEvidenceItem).toHaveBeenCalledWith("restored", {
    resume: true,
  });
  expect(waitForAnalyses).not.toHaveBeenCalled();
  item.analysis.artifactId = "registered";
  expect(readyForScorecard(check)).toBe(true);
});
