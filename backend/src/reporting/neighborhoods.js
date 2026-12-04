import { gunzipSync } from "node:zlib";
import { compressedBoundaries } from "./neighborhood-boundaries.js";

/** @typedef {number[][]} Ring */
/** @type {[string, Ring[][]][] | undefined} */
let boundaries;

/** @param {Ring} ring @param {number} x @param {number} y */
function contains(ring, x, y) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [ax, ay] = ring[j];
    const [bx, by] = ring[i];
    if (
      y >= Math.min(ay, by) &&
      y <= Math.max(ay, by) &&
      x >= Math.min(ax, bx) &&
      x <= Math.max(ax, bx) &&
      Math.abs((x - ax) * (by - ay) - (y - ay) * (bx - ax)) < 1e-14
    )
      return true;
    if (ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay))
      inside = !inside;
  }
  return inside;
}

/** @param {{latitude?: number, longitude?: number} | null | undefined} location */
export function analysisNeighborhood(location) {
  const { latitude: y, longitude: x } = location ?? {};
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  )
    return null;
  boundaries ??= /** @type {[string, Ring[][]][]} */ (
    JSON.parse(
      gunzipSync(Buffer.from(compressedBoundaries, "base64")).toString(),
    )
  );
  for (const [name, polygons] of boundaries)
    if (
      polygons.some(
        ([outer, ...holes]) =>
          contains(outer, x, y) && !holes.some((hole) => contains(hole, x, y)),
      )
    )
      return name;
  return null;
}
