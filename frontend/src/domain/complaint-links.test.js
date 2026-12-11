// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import {
  getLinkedTaskId,
  setLinkedTaskId,
  rankRelatedTasks,
} from "./complaint-links.js";

const complaint = {
  complaintId: "c1",
  label: "Mattress complaint",
  detail: "A mattress was left on the sidewalk again",
  createdAt: "2026-11-07T15:09:00Z",
};

const mattress = {
  taskId: "t-mattress",
  title: "Mattress dumped on Grove St",
  createdAt: "2026-11-05T10:00:00Z",
};
const tags = {
  taskId: "t-tags",
  title: "Graffiti tags on the fence",
  createdAt: "2026-11-06T10:00:00Z",
};
const stale = {
  taskId: "t-stale",
  title: "Broken sprinkler head",
  createdAt: "2026-02-01T10:00:00Z",
};

beforeEach(() => localStorage.clear());

it("stores and clears a link per complaint", () => {
  expect(getLinkedTaskId("c1")).toBe("");
  setLinkedTaskId("c1", "t-mattress");
  expect(getLinkedTaskId("c1")).toBe("t-mattress");
  setLinkedTaskId("c1", "");
  expect(getLinkedTaskId("c1")).toBe("");
});

it("ranks theme matches ahead of date-only matches", () => {
  const ranked = rankRelatedTasks(complaint, [tags, mattress]);
  expect(ranked.map((task) => task.taskId)).toEqual(["t-mattress", "t-tags"]);
});

it("drops tasks outside the date window without a theme match", () => {
  const ranked = rankRelatedTasks(complaint, [stale, mattress]);
  expect(ranked.map((task) => task.taskId)).toEqual(["t-mattress"]);
});

it("keeps an old task that still matches the theme", () => {
  const oldMattress = { ...stale, title: "Old mattress pile" };
  const ranked = rankRelatedTasks(complaint, [oldMattress]);
  expect(ranked.map((task) => task.taskId)).toEqual(["t-stale"]);
});

it("falls back to date alone when analysis produced no text", () => {
  const bare = { complaintId: "c2", createdAt: "2026-11-07T15:09:00Z" };
  const ranked = rankRelatedTasks(bare, [tags, stale]);
  expect(ranked.map((task) => task.taskId)).toEqual(["t-tags"]);
});
