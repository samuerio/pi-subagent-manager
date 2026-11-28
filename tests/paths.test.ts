import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalPath, isDescendant, parentPath } from "../src/orch/paths.ts";

test("canonical ancestry is structural, not prefix matching or URL normalization", () => {
  assert.equal(
    canonicalPath("coding-researcher", "/root/worker"),
    "/root/worker/coding-researcher",
  );
  assert.equal(parentPath("/a/b/c"), "/a/b");
  assert.equal(parentPath("/k"), null);
  assert.equal(isDescendant("/root/ab", "/root/a"), false);
  for (const path of [
    "",
    "/root/../worker",
    "/root//worker",
    "/root/worker/",
    "/root/%61",
    " /root/a",
    "/root/a?b",
    "/root/a\\b",
  ])
    assert.throws(() => canonicalPath(path));
});
