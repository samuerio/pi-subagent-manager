import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_SPECS,
  getAgentSpec,
  listAgentSpecs,
  orchestratorTools,
  resetAgentSpecs,
  resolveAgentTools,
  setAgentSpecs,
  specToolPolicy,
  spawnToolName,
  spawnToolNames,
  toolSelection,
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
    const policy = specToolPolicy(spec);
    const declared = [...(policy.listed === true ? [] : policy.listed), ...policy.disallowed];
    assert.equal(new Set(declared).size, declared.length, spec.name);
    for (const tool of declared) {
      // Names are exact policy entries, so a stray pattern would silently allow nothing.
      assert.match(tool, /^[a-z0-9_]+$/, `${spec.name}: ${tool}`);
    }
  }
});

test("toolSurface states the policy: a full allowlist, or inheritance without a read-only claim", () => {
  for (const spec of AGENT_SPECS) {
    const surface = toolSurface(spec);
    const policy = specToolPolicy(spec);
    if (toolSelection(policy) !== "whitelist") {
      assert.ok(surface.startsWith(`${spec.name} inherits the main session's tools`), spec.name);
      // Inheritance receives whatever write tools the host has, so it never claims
      // to be read-only, and it says so when delegation was subtracted away.
      assert.equal(
        surface.includes("It is read-only: it does not modify files."),
        false,
        spec.name,
      );
      assert.equal(surface.includes("has access to the following tools"), false, spec.name);
      continue;
    }
    // `tools: true` cannot be enumerated, so it states the whole set instead.
    assert.equal(policy.listed === true, false, spec.name);
    const listed = surface.match(/has access to the following tools: ([^.]+)/);
    assert.ok(listed, spec.name);
    // Work tools come first; the agent_* orchestration plumbing follows.
    const listedNames = policy.listed === true ? [] : policy.listed;
    const workTools = listedNames.filter((name) => !name.startsWith("agent_"));
    const plumbing = listedNames.filter((name) => name.startsWith("agent_"));
    assert.deepEqual(listed[1].split(", "), [...workTools, ...plumbing], spec.name);
    const writes = listedNames.some((name) => name === "edit" || name === "write");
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
    toolSurface({ ...base, skills: ["alpha"] }),
    "probe has access to the following tools: read, write. " +
      "It also loads the main session's skill `alpha`.",
  );
  assert.equal(
    toolSurface({ ...base, skills: ["alpha", "beta"] }),
    "probe has access to the following tools: read, write. " +
      "It also loads the main session's skills `alpha`, `beta`.",
  );
  assert.equal(
    toolSurface({ ...base, skills: true }),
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
    const policy = specToolPolicy(spec);
    // Executable as the host sees it, assuming every name exists.
    const everyName = [
      ...(policy.listed === true ? [] : policy.listed),
      ...policy.disallowed,
      ...orchestratorTools(),
      // Every child's locals carry the report verbs (`localNames`), so the pool has
      // them whatever the policy says: a blacklist keeps them, a whitelist names them.
      "agent_update",
      "agent_pause",
      "read",
      "bash",
      "grep",
      "find",
      "ls",
    ];
    const executable = resolveAgentTools(policy, { pool: everyName, available: everyName });
    assert.deepEqual(
      spawnVerbs.filter((verb) => executable.includes(verb)),
      [],
      spec.name,
    );
    // Progress reporting is available to every agent; nothing can spawn a descendant.
    for (const tool of ["agent_update", "agent_pause"])
      assert.ok(executable.includes(tool), spec.name);
    for (const control of [
      "agent_wait",
      "agent_steer",
      "agent_status",
      "agent_output",
      "agent_stop",
    ])
      assert.equal(executable.includes(control), false, `${spec.name}: ${control}`);
    if (toolSelection(policy) === "blacklist") {
      // The worker inherits, so every orchestrator verb has to be subtracted
      // explicitly: `agent_stop` is a local verb and would leak otherwise.
      for (const control of [...spawnVerbs, ...orchestratorTools([])])
        assert.ok(policy.disallowed.includes(control), `${spec.name}: ${control}`);
    }
  }
});

test("task's subtraction follows the roster setAgentSpecs installs", () => {
  // `task`'s `disallowedTools` is a getter, not a shipped constant: an embedder
  // that installs its own table gets its own spawn verbs subtracted too, which is
  // the promise docs/default-agents.md makes.
  const custom = {
    name: "custom",
    description: "custom test agent",
    systemPrompt: "child prompt",
    tools: [],
    role: "subagents" as const,
  };
  try {
    setAgentSpecs([...AGENT_SPECS, custom]);
    const subtracted = getAgentSpec("task").disallowedTools ?? [];
    // The shipped six plus the installed one, in the live roster's order.
    assert.deepEqual(subtracted, [
      ...spawnToolNames(),
      "agent_wait",
      "agent_status",
      "agent_output",
      "agent_steer",
      "agent_stop",
    ]);
    assert.ok(subtracted.includes("custom_spawn"));
  } finally {
    resetAgentSpecs();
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

test("nothing ships a skill; the worker and the librarian inherit theirs by name", () => {
  // Both capabilities are ordinary main-session skills, so the package carries no skill
  // assets at all and every child's surface comes from the same whitelist mechanism.
  assert.deepEqual(
    AGENT_SPECS.filter((spec) => spec.skills !== undefined).map((spec) => spec.name),
    ["task", "librarian"],
  );
  assert.deepEqual(getAgentSpec("task").skills, ["playwright-cli"]);
  assert.deepEqual(getAgentSpec("librarian").skills, ["librarian"]);
  const shipped = AGENT_SPECS.filter((spec) => spec.skills === true);
  assert.deepEqual(shipped, []);
});

test("the worker and both review agents opt into the project's context files", () => {
  // The worker writes code; the reviewer and simplifier judge it against the
  // rules, and the caller's checkout is what most reviews concern. The rest
  // read the rule files themselves, at the point where they act on them, which
  // beats a snapshot taken when the parent started.
  const inheriting = AGENT_SPECS.filter((spec) => spec.contextFiles === true);
  assert.deepEqual(
    inheriting.map((spec) => spec.name),
    ["task", "simplifier", "reviewer"],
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
