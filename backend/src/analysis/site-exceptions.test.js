import { it, expect, vi, afterEach } from "vitest";
import {
  candidatesForPhoto,
  eligibleForAutomaticMatch,
  isGraffiti,
  verifiedMatches,
  applicationWrites,
  prepareReference,
  validRegion,
  selectionImage,
} from "./site-exceptions.js";

import sharp from "sharp";
const mural = {
  category: "Graffiti",
  rating: 2,
  conditionId: "a",
  explanation: "Blue bird on brick",
};
const ref = { status: "active", version: 1, exceptionId: "r" };
const yes = {
  conditionId: "a",
  exceptionId: "r",
  confidence: "high",
  materialChange: false,
  verdict: "same_accepted_condition",
  evidence: {
    scope: "whole_photo",
    additionalGraffiti: false,
    artwork: "Blue bird with split tail",
    landmark: "Arched red brick entrance",
  },
};
const response = {
  model: { model_id: "test" },
  comparison_version: "1",
  decisions: [yes],
};
afterEach(() => vi.unstubAllEnvs());
it("uses only the graffiti label for manual flagging", () => {
  expect(isGraffiti("Graffiti")).toBe(true);
  expect(isGraffiti(" graffiti ")).toBe(true);
  expect(isGraffiti("Litter")).toBe(false);
  expect(isGraffiti(undefined)).toBe(false);
});
it("automatically matches only confirmed graffiti and keeps active spraying and hazards", () => {
  expect(eligibleForAutomaticMatch(mural)).toBe(true);
  expect(
    eligibleForAutomaticMatch({
      ...mural,
      ratingLabel: "Moderate coverage, no hate speech",
      explanation: "Blue bird. No hate speech is present.",
    }),
  ).toBe(true);
  for (const patch of [
    { explanation: "No hate speech is visible. Someone is spraying the wall." },
    { explanation: "No hate speech is visible, but a threat is present." },
    { explanation: "No hate speech. Potential hate speech on another wall." },
    { explanation: "Possible hate speech" },
    { explanation: "No hate speech content here, but hate speech nearby." },
    { explanation: "No hate speech can be ruled out." },
    { explanation: "No hate speech? Unclear." },
    { explanation: "Cannot confirm there is no hate speech." },
    { explanation: "Hate-speech content suspected" },
    { explanation: "No hate speech content.", safetyCritical: true },
    { explanation: "No hate speech content.", userFriendlyLabel: "Weapon" },
    { activeSpraying: true },
    { rating: 0 },
    { rating: 4 },
    { rating: undefined },
    { category: "Litter" },
    { safetyCritical: true },
    { explanation: "Person spraying a wall" },
    { emergency: true },
  ])
    expect(eligibleForAutomaticMatch({ ...mural, ...patch })).toBe(false);
});
it.each([
  "A tag in a small area, with no hate speech content.",
  "No hate speech markings on the visible wall.",
  "A painted wall without signs of hate speech.",
  "No evidence of hate speech in the image.",
])(
  "recognizes explicit negation in a severity 2 description: %s",
  (explanation) => {
    const concern = {
      ...mural,
      ratingLabel: "Moderate coverage, no hate speech",
      explanation,
    };
    expect(eligibleForAutomaticMatch(concern)).toBe(true);
    expect(verifiedMatches([concern], [ref], response)).toHaveLength(1);
  },
);
it.each(["visible", "detected", "observed"])(
  "allows a severity 3 label and an explicit negative finding (%s)",
  (word) => {
    expect(
      eligibleForAutomaticMatch({
        ...mural,
        rating: 3,
        ratingLabel: "Extensive coverage, no hate speech",
        explanation: `Multiple tags on a wall. No hate speech is ${word}.`,
      }),
    ).toBe(true);
  },
);
it("rejects incomplete, changed, obscured, generic and ambiguous evidence", () => {
  const run = (/** @type {unknown[]} */ decisions) =>
    verifiedMatches([mural], [ref], { ...response, decisions });
  expect(run([yes])).toHaveLength(1);
  for (const patch of [
    { conditionId: "wrong" },
    { exceptionId: "wrong" },
    { confidence: "low" },
    { materialChange: true },
    { verdict: "uncertain" },
    { verdict: "different_condition" },
    { evidence: ["same", "graffiti"] },
    { evidence: ["bird", "bird"] },
    {
      evidence: {
        artwork: "Blue bird on brick wall",
        landmark: "Blue bird on brick wall.",
      },
    },
    {
      evidence: {
        artwork: "Cyan lettering with cobalt outline",
        landmark: "Jagged blue strokes under the lettering",
      },
    },
    { evidence: { artwork: "Blue bird with split tail" } },
  ])
    expect(run([{ ...yes, ...patch }])).toEqual([]);
  expect(run([yes, yes])).toEqual([]);
  expect(
    verifiedMatches([mural], [{ ...ref, status: "removed" }], response),
  ).toEqual([]);
});
it("guards a shared reference once and counts each independent condition once", () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  const writes = applicationWrites(
    "table",
    "site",
    { checkId: "c", artifactId: "a", analyzedAt: "time" },
    [
      { ...ref, exceptionVersion: 1, conditionId: "1" },
      { ...ref, exceptionVersion: 1, conditionId: "2" },
    ],
  );
  expect(writes).toHaveLength(3);
  expect(writes[2]).toMatchObject({
    Update: {
      ExpressionAttributeValues: { ":v": 1, ":count": 2, ":active": "active" },
    },
  });
  vi.stubEnv("EXCEPTION_MODE", "shadow");
  expect(
    applicationWrites(
      "table",
      "site",
      { checkId: "c", artifactId: "a", analyzedAt: "time" },
      [yes],
    )[1],
  ).toHaveProperty("ConditionCheck");
});
it("bounds the selection and strips metadata from references", async () => {
  expect(validRegion({ x: 0, y: 0, width: 1, height: 1 })).toBe(true);
  for (const x of [-1, 0.8, NaN, "0"])
    expect(validRegion({ x, y: 0, width: 0.5, height: 1 })).toBe(false);
  const jpeg = await prepareReference(
    await sharp({
      create: { width: 1800, height: 900, channels: 3, background: "blue" },
    })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer(),
  );
  const meta = await sharp(jpeg).metadata();
  expect(meta.height).toBe(1280);
  expect(meta.exif).toBeUndefined();
  expect(jpeg.length).toBeLessThanOrEqual(320000);
});

it("extracts only the selected pixels and never expands an invalid box", async () => {
  const jpeg = await sharp({
    create: { width: 100, height: 80, channels: 3, background: "red" },
  })
    .composite([
      {
        input: {
          create: { width: 50, height: 80, channels: 3, background: "blue" },
        },
        left: 50,
        top: 0,
      },
    ])
    .jpeg()
    .toBuffer();
  const region = { x: 0.505, y: 0, width: 0.495, height: 1 };
  const crop = await selectionImage(jpeg, region);
  const { data, info } = await sharp(Buffer.from(crop.base64, "base64"))
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([49, 80]);
  expect(data[62]).toBeGreaterThan(230);
  await expect(
    selectionImage(jpeg, { ...region, width: 0.001 }),
  ).rejects.toThrow();
  await expect(selectionImage(jpeg, { ...region, width: 1 })).rejects.toThrow();
});
it("only suppresses the selected marking, retaining new and combined graffiti", () => {
  const boxed = { ...ref, region: { x: 0, y: 0, width: 0.5, height: 1 } };
  const selected = {
    ...yes,
    evidence: { ...yes.evidence, scope: "selection" },
  };
  const run = (/** @type {unknown} */ row) =>
    verifiedMatches([mural], [boxed], { ...response, decisions: [row] });
  expect(run(yes)).toEqual([]);
  expect(run(selected)).toHaveLength(1);
  expect(
    run({
      ...selected,
      evidence: { ...selected.evidence, additionalGraffiti: true },
    }),
  ).toEqual([]);
  expect(run({ ...selected, materialChange: true })).toEqual([]);
  const newTag = { ...mural, conditionId: "new" };
  const decisions = [
    selected,
    {
      ...yes,
      conditionId: "new",
      verdict: "different_condition",
      evidence: {},
    },
  ];
  expect(
    verifiedMatches([mural, newTag], [boxed], { ...response, decisions }).map(
      (m) => m.conditionId,
    ),
  ).toEqual(["a"]);
});

it("skips reference lookup entirely outside the rollout", () => {
  vi.stubEnv("EXCEPTION_MODE", "active");
  vi.stubEnv("EXCEPTION_SITE_IDS", "site-1,site-2");
  expect(candidatesForPhoto("table", "site-10")).toBeNull();
});
