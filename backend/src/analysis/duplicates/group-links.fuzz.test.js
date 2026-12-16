import assert from "node:assert/strict";
import { it } from "vitest";
import { many, one, whole } from "../../test-support/fuzz.js";
import { resolveGroupLinks } from "./group-links.js";

/**
 * @param {import("../../test-support/fuzz.js").Random} random
 * @returns {{ids: string[], links: {taskId: string, originalTaskId: string}[],
 *   selected: string, cut: string, branch: string[], rest: string[]}}
 */
function tree(random) {
  const size = 2 + whole(random, 10);
  const ids = Array.from({ length: size }, (_, i) => `task-${i}`);
  const cut = one(random, ids.slice(1));
  // Parents are always older. Label each new task as it joins a branch,
  // before changing the order in which the database returns the links.
  const detached = new Set([cut]);
  const links = ids.slice(1).map((taskId, i) => {
    const originalTaskId = ids[whole(random, i + 1)];
    if (detached.has(originalTaskId)) detached.add(taskId);
    return { taskId, originalTaskId };
  });
  return {
    ids,
    links,
    selected: one(random, ids),
    cut,
    branch: [...detached],
    rest: ids.filter((id) => !detached.has(id)),
  };
}

it("keeps the root and members in any read order and separates the entire overridden branch", () => {
  many(tree, ({ ids, links, selected, cut, branch, rest }) => {
    for (const rows of [links, [...links].reverse()]) {
      const wholeTree = resolveGroupLinks(selected, rows, []);
      assert.equal(wholeTree.rootTaskId, ids[0]);
      assert.deepEqual(new Set(wholeTree.taskIds), new Set(ids));
      assert.deepEqual(new Set(wholeTree.memberLinks), new Set(links));
      for (const group of [branch, rest]) {
        const root = group[0];
        const clicked = group.includes(selected) ? selected : root;
        const split = resolveGroupLinks(clicked, rows, [{ taskId: cut }]);
        assert.equal(split.rootTaskId, root);
        assert.deepEqual(new Set(split.taskIds), new Set(group));
        assert.deepEqual(
          new Set(split.memberLinks),
          new Set(
            links.filter(
              ({ taskId }) => taskId !== cut && group.includes(taskId),
            ),
          ),
        );
      }
    }
  });
});

it("rejects a cycle only when the selected task leads into it", () => {
  many(
    (random) => {
      const size = 1 + whole(random, 6);
      const cycle = Array.from({ length: size }, (_, i) => ({
        taskId: `cycle-${i}`,
        originalTaskId: `cycle-${(i + 1) % size}`,
      }));
      return { ...tree(random), cycle, entry: one(random, cycle).taskId };
    },
    ({ ids, links, selected, cycle, entry }) => {
      const rows = [
        ...cycle,
        ...links,
        { taskId: "tail", originalTaskId: entry },
      ];
      for (const id of [entry, "tail"])
        assert.throws(() => resolveGroupLinks(id, rows, []), {
          statusCode: 409,
        });
      const unaffected = resolveGroupLinks(selected, rows, []);
      assert.equal(unaffected.rootTaskId, ids[0]);
      assert.deepEqual(new Set(unaffected.taskIds), new Set(ids));
      const opened = resolveGroupLinks("tail", rows, [{ taskId: entry }]);
      assert.equal(opened.rootTaskId, entry);
      assert.equal(opened.taskIds.length, cycle.length + 1);
    },
  );
});
