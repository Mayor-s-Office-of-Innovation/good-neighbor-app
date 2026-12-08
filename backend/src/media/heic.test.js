import { expect, it, vi } from "vitest";
import { decodeHeic } from "./heic.js";

/** @param {number} width @param {number} height @param {boolean} [fail] */
function codec(width, height, fail = false) {
  const image = {
    is_primary: () => true,
    get_width: () => width,
    get_height: () => height,
    display: vi.fn((target, callback) => callback(fail ? null : target)),
    free: vi.fn(),
  };
  const lib = {
    HeifDecoder: class {
      decoder = 1;
      decode() {
        return [image];
      }
    },
    heif_context_free: vi.fn(),
  };
  return { image, lib };
}

it.each([
  [12001, 1],
  [1, 12001],
  [8000, 6000],
  [0, 2],
  [-1, 2],
])(
  "rejects %s×%s before pixel allocation and frees the decoder",
  async (width, height) => {
    const { image, lib } = codec(width, height);
    await expect(decodeHeic(Buffer.from("synthetic"), lib)).rejects.toThrow(
      "dimensions",
    );
    expect(image.display).not.toHaveBeenCalled();
    expect(image.free).toHaveBeenCalledOnce();
    expect(lib.heif_context_free).toHaveBeenCalledWith(1);
  },
);

it("frees native handles after a decode failure", async () => {
  const { image, lib } = codec(48, 32, true);
  await expect(decodeHeic(Buffer.from("synthetic"), lib)).rejects.toThrow(
    "Cannot decode",
  );
  expect(image.free).toHaveBeenCalledOnce();
  expect(lib.heif_context_free).toHaveBeenCalledWith(1);
});

it("selects the primary image and frees all auxiliary handles", async () => {
  const { image, lib } = codec(48, 32);
  const auxiliary = {
    ...image,
    is_primary: () => false,
    display: vi.fn(),
    free: vi.fn(),
  };
  vi.spyOn(lib.HeifDecoder.prototype, "decode").mockReturnValue([
    auxiliary,
    image,
  ]);
  const pixels = await decodeHeic(Buffer.from("synthetic"), lib);
  expect(pixels).toMatchObject({ width: 48, height: 32, channels: 4 });
  expect(pixels.data.length).toBe(48 * 32 * 4);
  expect(auxiliary.display).not.toHaveBeenCalled();
  expect(auxiliary.free).toHaveBeenCalledOnce();
  expect(image.free).toHaveBeenCalledOnce();
  expect(lib.heif_context_free).toHaveBeenCalledWith(1);
});
