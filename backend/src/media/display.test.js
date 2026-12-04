import { expect, it, vi } from "vitest";
import sharp from "sharp";
const { putObject } = vi.hoisted(() => ({ putObject: vi.fn() }));
vi.mock("../s3.js", () => ({ putObject }));
import { storeDisplayImage } from "./display.js";

it("writes only a compatible sibling and leaves the original unchanged", async () => {
  const bytes = await sharp({
    create: { width: 100, height: 60, channels: 3, background: "#4477aa" },
  })
    .jpeg()
    .toBuffer();
  const original = Buffer.from(bytes);
  const key = "checks/synthetic-site/check/photo";
  expect(
    await storeDisplayImage({ bucket: "uploads", s3Key: key, bytes }),
  ).toBe(`${key}.display.webp`);
  expect(putObject).toHaveBeenCalledOnce();
  const output = putObject.mock.calls[0][0];
  expect(output).toMatchObject({
    key: `${key}.display.webp`,
    contentType: "image/webp",
    tagging: "state=active",
  });
  expect(await sharp(output.body).metadata()).toMatchObject({
    format: "webp",
    width: 100,
    height: 60,
  });
  expect(bytes).toEqual(original);
});
