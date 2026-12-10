import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildForkTail,
  HANDBACK_PROTOCOL,
  SPAWN_PROTOCOL,
  type ForkTailInput,
} from "../src/orch/fork-prompt.ts";
import type { AgentSpec } from "../src/types.ts";

const SPEC: AgentSpec = {
  name: "task",
  description: "Perform a task using a sub-agent.",
  systemPrompt: `You are pi, a powerful AI coding agent.

Do the work yourself.`,
  tools: ["read", "bash", "find", "agent_update", "agent_pause"],
  role: "subagents",
};

const TASK = "Find every place the retry budget is read, then report the file paths.";

function input(overrides: Partial<ForkTailInput> = {}): ForkTailInput {
  return {
    path: "/root/a/b",
    parentPath: "/root/a",
    spec: SPEC,
    allowedTools: ["read", "bash", "find", "agent_update", "agent_pause"],
    hasSpawnProtocol: true,
    task: TASK,
    ...overrides,
  };
}

const DECLARATION = `You are now a newly spawned child agent. Your thread path is /root/a/b, type task; your lexical parent is /root/a. The preceding conversation is inherited parent context; inherited tool calls are historical records. Declared tools mirror the parent for cache compatibility; only the following are executable: read, bash, find, agent_update, agent_pause.`;

const HANDBACK = HANDBACK_PROTOCOL;
const SPAWN = SPAWN_PROTOCOL.join("\n\n");

test("full snapshot for a nested fork with the spawn protocol", () => {
  assert.equal(
    buildForkTail(input()),
    `${DECLARATION}

${SPEC.systemPrompt}

${HANDBACK}

${SPAWN}

Task from your lexical parent (/root/a):
${TASK}`,
  );
});

test("hasSpawnProtocol false omits the spawn paragraph entirely", () => {
  const tail = buildForkTail(input({ hasSpawnProtocol: false }));
  assert.equal(tail.includes(SPAWN), false);
  assert.equal(tail.includes("kebab-case"), false);
  assert.equal(
    tail,
    `${DECLARATION}

${SPEC.systemPrompt}

${HANDBACK}

Task from your lexical parent (/root/a):
${TASK}`,
  );
});

test("the spec systemPrompt appears verbatim between declaration and handback", () => {
  const tail = buildForkTail(input());
  const declarationEnd = tail.indexOf(DECLARATION) + DECLARATION.length;
  const promptAt = tail.indexOf(SPEC.systemPrompt);
  const handbackAt = tail.indexOf(HANDBACK);
  assert.ok(tail.startsWith(DECLARATION));
  assert.ok(promptAt > declarationEnd);
  assert.ok(handbackAt > promptAt);
  assert.equal(tail.indexOf(SPEC.systemPrompt), promptAt, "verbatim, not reflowed");
  // The interleaving is exactly one blank line on each side.
  assert.equal(
    tail.slice(declarationEnd, promptAt),
    "\n\n",
    "one blank line before the systemPrompt",
  );
  assert.equal(
    tail.slice(promptAt + SPEC.systemPrompt.length, handbackAt),
    "\n\n",
    "one blank line after the systemPrompt",
  );
});

test("the task boundary is exact and uses the full actual path", () => {
  const lines = buildForkTail(input()).split("\n");
  assert.deepEqual(lines.slice(-2), ["Task from your lexical parent (/root/a):", TASK]);
  // Nested paths are taken from the input, never hardcoded to /root/<name>.
  const deeper = buildForkTail(input({ path: "/root/x/y/z", parentPath: "/root/x/y" }));
  assert.ok(deeper.includes("Your thread path is /root/x/y/z,"));
  assert.ok(deeper.endsWith("Task from your lexical parent (/root/x/y):\n" + TASK));
});

test("single message: no stray leading or trailing blank lines", () => {
  const tail = buildForkTail(input());
  assert.equal(tail, tail.trim());
  assert.equal(tail.startsWith(DECLARATION), true);
  assert.equal(tail.endsWith(TASK), true);
  assert.equal(
    tail.includes("\n\n\n"),
    false,
    "paragraphs are separated by exactly one blank line",
  );
  assert.equal(tail.includes("<system-reminder>"), false);
  assert.equal(/^#/m.test(tail), false, "no markdown headers");
});

test("blocks are ordered declaration, systemPrompt, handback, spawn, task", () => {
  const flat: AgentSpec = { ...SPEC, systemPrompt: "Role contract, one paragraph." };
  const tail = buildForkTail(input({ spec: flat }));
  assert.deepEqual(tail.split("\n\n"), [
    DECLARATION,
    flat.systemPrompt,
    HANDBACK,
    ...SPAWN_PROTOCOL,
    `Task from your lexical parent (/root/a):\n${TASK}`,
  ]);
});

test("an inheriting spec states the tool set instead of enumerating it", () => {
  const tail = buildForkTail(
    input({
      allowedTools: undefined,
      hasSpawnProtocol: false,
    }),
  );
  // The tail is built before any driver exists, so the main session's set is not
  // knowable here: it states the inheritance and leaves the gate authoritative.
  assert.ok(
    tail.includes(
      "Declared tools mirror the parent for cache compatibility; this agent inherits the main session's tool set, narrowed by its own tool policy.",
    ),
  );
  assert.equal(tail.includes("only the following are executable"), false);
  assert.equal(tail.includes(SPAWN), false);
});

test("an empty executable list reads as none rather than an empty gap", () => {
  const tail = buildForkTail(input({ allowedTools: [], hasSpawnProtocol: false }));
  assert.ok(tail.includes("only the following are executable: none."));
});

test("allowing spawn verbs while dropping agent_wait keeps the protocol out", () => {
  // hasSpawnProtocol is decided by the caller (policySpawnsChildren), which refuses a
  // half protocol: spawn without wait would put an unusable instruction in the prompt.
  const tail = buildForkTail(input({ hasSpawnProtocol: false }));
  assert.equal(tail.includes(SPAWN_PROTOCOL[1]), false);
  assert.equal(tail.includes("before calling agent_wait"), false);
  const withProtocol = buildForkTail(input({ hasSpawnProtocol: true }));
  assert.equal(withProtocol.includes(SPAWN_PROTOCOL[1]), true);
});
