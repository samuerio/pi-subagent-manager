import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composeSimplifierTask,
  SIMPLIFIER_FOCUS,
  SIMPLIFIER_TARGETS,
  simplifierFocus,
  simplifierSpawnParameters,
  targetRefError,
} from "../src/agents/simplifier/target.ts";

test("the simplifier vocabulary matches the reviewer's", () => {
  assert.deepEqual(SIMPLIFIER_TARGETS, ["working-tree", "branch", "commit", "paths"]);
});

test("targetRef grammar is per target kind", () => {
  // working-tree accepts an absolute worktree path (shape check only).
  assert.equal(targetRefError("working-tree", "/tmp/wt"), undefined);
  assert.ok(targetRefError("working-tree", "tmp/wt"));
  // Read-only scope: unknown vocabulary is rejected, never defaulted to working-tree.
  assert.ok(targetRefError("pr", "123"));
  assert.ok(targetRefError("working-tree", "main"));
  assert.equal(targetRefError("branch", "main"), undefined);
  assert.ok(targetRefError("branch", "two words"));
  assert.equal(targetRefError("commit", "abc1234"), undefined);
  assert.ok(targetRefError("commit", "two words"));
  assert.equal(targetRefError("paths", "src/orch,docs/"), undefined);
  assert.ok(targetRefError("paths", "src/orch, docs/"));
});

test("compose renders the TARGET descriptor plus self-sufficiency instructions", () => {
  const workingTree = composeSimplifierTask({ target: "working-tree" });
  assert.match(workingTree, /^TARGET: working-tree\n/);
  assert.match(
    workingTree,
    /Report simplification findings for the current code changes \(staged, unstaged and untracked files\)\./,
  );
  const worktree = composeSimplifierTask({
    target: "working-tree",
    targetRef: "/tmp/wt",
  });
  assert.match(worktree, /^TARGET: working-tree:\/tmp\/wt\n/);
  assert.match(worktree, /in the worktree at \/tmp\/wt \(a worktree of the current repository\)\./);
  const branch = composeSimplifierTask({ target: "branch", targetRef: "main" });
  assert.match(branch, /^TARGET: branch:main\n/);
  assert.match(
    branch,
    /Report simplification findings for the files this branch touched against 'main', in the current checkout\./,
  );
  const commit = composeSimplifierTask({ target: "commit", targetRef: "abc1234" });
  assert.match(commit, /^TARGET: commit:abc1234\n/);
  assert.match(
    commit,
    /Report simplification findings for the change introduced by commit 'abc1234'\./,
  );
  const paths = composeSimplifierTask({
    target: "paths",
    targetRef: "src/orch",
  });
  assert.match(
    paths,
    /Report simplification findings for these files or directories as they stand: src\/orch; there is no diff to compare against\./,
  );
  // The self-sufficiency rule rides on every message, whatever the kind.
  for (const message of [workingTree, worktree, branch, commit, paths]) {
    assert.match(message, /resolve the scope from git/);
    assert.match(message, /AGENTS\.md/);
  }
});

test("compose rejects malformed input in the tool's voice", () => {
  assert.throws(() => composeSimplifierTask({ target: "pr" }), /target must be one of/);
  assert.throws(() => composeSimplifierTask({ target: "snap" }), /target must be one of/);
  // A valued kind without its ref fails clearly.
  assert.throws(
    () => composeSimplifierTask({ target: "branch" }),
    /targetRef is required for target branch/,
  );
  assert.throws(
    () => composeSimplifierTask({ target: "commit" }),
    /targetRef is required for target commit/,
  );
});

test("parameters carry target/targetRef and never task", () => {
  const properties = (simplifierSpawnParameters as any).properties;
  assert.equal("task" in properties, false);
  for (const key of ["path", "description", "wait", "timeoutMs", "target", "targetRef"])
    assert.ok(key in properties, key);
  // commit joined the vocabulary when the agent stopped writing; pr never existed here.
  assert.match(JSON.stringify(properties.target), /commit/);
  assert.doesNotMatch(JSON.stringify(properties.target), /pr/);
});

test("the simplifier focus sentences carry scope only, no mechanism", () => {
  for (const key of SIMPLIFIER_TARGETS) {
    const sentence = SIMPLIFIER_FOCUS[key]();
    assert.doesNotMatch(sentence, /git |rev-parse|merge-base|status --porcelain/);
    assert.doesNotMatch(sentence, /\{[a-z]+\}/);
  }
});

test("parameters carry the optional angle selector", () => {
  const properties = (simplifierSpawnParameters as any).properties;
  for (const angle of [
    "reuse",
    "simplification",
    "efficiency",
    "altitude",
    "conventions",
    "comments",
  ])
    assert.match(JSON.stringify(properties.angle), new RegExp(`"${angle}"`), angle);
  // Out-of-vocabulary values never reach compose: the schema is the first gate.
  assert.doesNotMatch(JSON.stringify(properties.angle), /style/);
});

test("compose narrows the focus sentence to the selected angle", () => {
  for (const [angle, tag] of [
    ["reuse", "Reuse"],
    ["simplification", "Simplification"],
    ["efficiency", "Efficiency"],
    ["altitude", "Altitude"],
    ["conventions", "Conventions"],
  ] as const) {
    const workingTree = composeSimplifierTask({ target: "working-tree", angle });
    assert.match(
      workingTree,
      new RegExp(`Report ${tag} findings for the current code changes \\(staged`),
    );
    const branch = composeSimplifierTask({ target: "branch", targetRef: "main", angle });
    assert.match(branch, new RegExp(`Report ${tag} findings for the files this branch touched`));
  }
  // No angle keeps the shipped taste focus, byte-identical.
  const combined = composeSimplifierTask({ target: "working-tree" });
  assert.match(combined, /Report simplification findings for the current code changes/);
  assert.doesNotMatch(
    combined,
    /Reuse findings|Efficiency findings|Altitude findings|Conventions findings/,
  );
});

test("compose rejects an unknown angle in the tool's voice", () => {
  assert.throws(
    () => composeSimplifierTask({ target: "working-tree", angle: "style" }),
    /angle must be one of reuse, simplification, efficiency, altitude, conventions, comments/,
  );
  // The vocabulary is lowercase; the title-case tag is a rendering concern.
  assert.throws(
    () => composeSimplifierTask({ target: "working-tree", angle: "Reuse" }),
    /angle must be one of/,
  );
});

test("compose without angle renders the shipped combined focus record", () => {
  // The old angle ternary collapsed: the no-angle compose must render exactly
  // SIMPLIFIER_FOCUS (itself simplifierFocus("simplification findings")).
  const cases = [
    { target: "working-tree", ref: undefined },
    { target: "working-tree", ref: "/tmp/wt" },
    { target: "branch", ref: "main" },
    { target: "commit", ref: "abc1234" },
    { target: "paths", ref: "src/orch" },
  ] as const;
  for (const { target, ref } of cases) {
    const params = ref === undefined ? { target } : { target, targetRef: ref };
    const message = composeSimplifierTask(params);
    assert.ok(message.includes(SIMPLIFIER_FOCUS[target](ref)), target);
    assert.ok(message.includes(simplifierFocus("simplification findings")[target](ref)), target);
  }
});

test("compose rejects unknown parameter keys, accepts the spawn base fields", () => {
  // A typo'd selector key would otherwise silently drop the angle and run the
  // combined pass; the compose gate fails fast in the tool's voice.
  assert.throws(
    () => composeSimplifierTask({ target: "working-tree", angl: "reuse" }),
    /unknown parameter "angl"/,
  );
  assert.throws(
    () => composeSimplifierTask({ target: "working-tree", task: "prose" }),
    /unknown parameter "task"/,
  );
  // The base spawn fields are legitimate compose input; nothing throws.
  composeSimplifierTask({
    path: "/review-cleanup",
    description: "Cleanup pass",
    wait: false,
    timeoutMs: 30000,
    target: "working-tree",
  });
});

test("the compose gate's accepted keys derive from the schema, in schema order", () => {
  // The gate derives from simplifierSpawnParameters itself, so a schema field
  // added later can never make every spawn throw; the exact error message
  // pins both the key set and its order.
  assert.throws(
    () => composeSimplifierTask({ target: "working-tree", angl: "reuse" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(
        error.message,
        'unknown parameter "angl"; simplifier_spawn accepts path, description, wait, timeoutMs, target, targetRef, angle',
      );
      return true;
    },
  );
  assert.equal(
    Object.keys(
      (simplifierSpawnParameters as { properties: Record<string, unknown> }).properties,
    ).join(", "),
    "path, description, wait, timeoutMs, target, targetRef, angle",
  );
});
