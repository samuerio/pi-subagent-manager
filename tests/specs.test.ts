import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_SPECS,
  getAgentSpec,
  listAgentSpecs,
  spawnToolName,
  toolSurface,
} from "../src/agents/specs.ts";
import { AGENT_SPEC_NAMES, AGENT_ROLES } from "../src/types.ts";
import { agentTools } from "../src/orch/tools.ts";

test("the built-in roster is exactly the six documented agents", () => {
  assert.deepEqual(
    AGENT_SPECS.map((spec) => spec.name),
    [...AGENT_SPEC_NAMES],
  );
  for (const spec of AGENT_SPECS) {
    assert.ok(AGENT_ROLES.includes(spec.role), spec.name);
    assert.ok(spec.description.length > 40, spec.name);
    assert.ok(spec.systemPrompt.length > 100, spec.name);
    assert.equal(new Set(spec.tools).size, spec.tools.length, spec.name);
    for (const tool of spec.tools) {
      // Names are exact allowlist entries, so a stray pattern would silently allow nothing.
      assert.match(tool, /^[a-z0-9_]+$/, `${spec.name}: ${tool}`);
    }
  }
});

test("toolSurface lists the full allowlist, working tools first, and flags read-only specs", () => {
  for (const spec of AGENT_SPECS) {
    const surface = toolSurface(spec);
    const listed = surface.match(/has access to the following tools: ([^.]+)/);
    assert.ok(listed, spec.name);
    // Work tools come first; the agent_* orchestration plumbing follows.
    const workTools = spec.tools.filter((name) => !name.startsWith("agent_"));
    const plumbing = spec.tools.filter((name) => name.startsWith("agent_"));
    assert.deepEqual(listed[1].split(", "), [...workTools, ...plumbing], spec.name);
    const writes = spec.tools.includes("edit") || spec.tools.includes("write");
    assert.equal(
      surface.includes("It is read-only: it does not modify files."),
      !writes,
      spec.name,
    );
  }
});

test("spawn tool descriptions carry the generated tool surface", () => {
  const tools = agentTools(() => ({}) as any, "/root");
  for (const spec of AGENT_SPECS) {
    const tool = tools.find((entry) => entry.name === spawnToolName(spec.name));
    assert.ok(tool, spec.name);
    assert.ok(tool.description.includes(toolSurface(spec)), spec.name);
  }
});

test("toolSurface states inherited skills without inventing a count", () => {
  const base = { name: "probe", tools: ["read", "write"] };
  assert.equal(
    toolSurface({ ...base, inheritSkills: ["alpha"] }),
    "probe has access to the following tools: read, write. " +
      "It also loads the main session's skill `alpha`.",
  );
  assert.equal(
    toolSurface({ ...base, inheritSkills: ["alpha", "beta"] }),
    "probe has access to the following tools: read, write. " +
      "It also loads the main session's skills `alpha`, `beta`.",
  );
  assert.equal(
    toolSurface({ ...base, inheritSkills: true }),
    "probe has access to the following tools: read, write. " +
      "It also loads every skill discovered for the main session.",
  );
  // The read-only note still closes the sentence when nothing is inherited.
  assert.equal(
    toolSurface({ name: "probe", tools: ["read"] }),
    "probe has access to the following tools: read. It is read-only: it does not modify files.",
  );
});

test("no agent delegates; every agent reports progress and pauses", () => {
  const spawnVerbs = AGENT_SPECS.map((spec) => spawnToolName(spec.name));
  for (const spec of AGENT_SPECS) {
    const spawns = spawnVerbs.filter((verb) => spec.tools.includes(verb));
    assert.deepEqual(spawns, [], spec.name);
    // Progress reporting is available to every agent; nothing can spawn a descendant.
    for (const tool of ["agent_update", "agent_pause"])
      assert.ok(spec.tools.includes(tool), spec.name);
    for (const control of [
      "agent_wait",
      "agent_steer",
      "agent_status",
      "agent_output",
      "agent_stop",
    ])
      assert.equal(spec.tools.includes(control), false, `${spec.name}: ${control}`);
  }
});

test("no agent carries a model; routing is a role name", () => {
  for (const spec of AGENT_SPECS) {
    for (const field of ["model", "models", "thinkingLevel", "modelSuggestions"]) {
      assert.equal(Object.hasOwn(spec, field), false, `${spec.name}: ${field}`);
    }
  }
  const roles = new Set(AGENT_SPECS.map((spec) => spec.role));
  assert.deepEqual([...roles].sort(), ["oracle", "subagents"]);
  assert.equal(getAgentSpec("oracle").role, "oracle");
});

test("only the librarian ships a skill; the worker inherits its one skill by name", () => {
  const withSkills = AGENT_SPECS.filter((spec) => spec.additionalSkillPaths.length > 0);
  assert.deepEqual(
    withSkills.map((spec) => spec.name),
    ["librarian"],
  );
  assert.match(getAgentSpec("librarian").additionalSkillPaths[0]!, /skills\/librarian$/);
  // Browser automation travels with the main session instead of the package.
  assert.deepEqual(getAgentSpec("task").additionalSkillPaths, []);
  assert.deepEqual(getAgentSpec("task").inheritSkills, ["playwright-cli"]);
  assert.deepEqual(
    AGENT_SPECS.filter((spec) => spec.inheritSkills !== undefined).map((spec) => spec.name),
    ["task"],
  );
});

test("only the worker opts into the project's context files", () => {
  // The rest read the rule files themselves, at the point where they act on
  // them, which beats a snapshot taken when the parent started.
  const inheriting = AGENT_SPECS.filter((spec) => spec.inheritContextFiles === true);
  assert.deepEqual(
    inheriting.map((spec) => spec.name),
    ["task"],
  );
});

test("each agent registers one spawn tool with no type parameter", () => {
  const tools = agentTools(() => ({}) as any, "/root");
  const spawnTools = tools.filter((tool) => tool.name.endsWith("_spawn"));
  assert.deepEqual(
    spawnTools.map((tool) => tool.name),
    listAgentSpecs().map((spec) => spawnToolName(spec.name)),
  );
  for (const tool of spawnTools) {
    const properties = (tool.parameters as any).properties;
    if (tool.name === "reviewer_spawn")
      assert.deepEqual(Object.keys(properties).sort(), [
        "description",
        "path",
        "target",
        "targetRef",
        "timeoutMs",
        "wait",
      ]);
    else if (tool.name === "simplifier_spawn")
      // Only the simplifier carries the angle selector.
      assert.deepEqual(Object.keys(properties).sort(), [
        "angle",
        "description",
        "path",
        "target",
        "targetRef",
        "timeoutMs",
        "wait",
      ]);
    else
      assert.deepEqual(Object.keys(properties).sort(), [
        "description",
        "path",
        "task",
        "timeoutMs",
        "wait",
      ]);
    assert.equal("type" in properties, false, tool.name);
    assert.ok(tool.description.length > 100, tool.name);
    assert.equal(tool.name.startsWith("agent_"), false);
  }
  // Agent discovery is gone: the roster is baked into the tool descriptions and prompt guidance.
  assert.equal(
    tools.some((tool) => tool.name === "agent_types"),
    false,
  );
});

test("unknown agents cannot be resolved", () => {
  assert.throws(() => getAgentSpec("coder"), /Unknown agent: coder/);
  assert.throws(() => getAgentSpec("architect"), /Unknown agent/);
});
