import assert from "node:assert/strict";
import { test } from "node:test";
import {
  orchestratorTools,
  policySpawnsChildren,
  policyToolList,
  policyAllows,
  resolveAgentTools,
  specToolPolicy,
  spawnToolName,
  spawnToolNames,
  toolSelection,
} from "../src/agents/specs.ts";

/** Host-free policy for a spec-shaped literal. */
const policy = (fields: { tools?: true | string[]; disallowedTools?: string[] }) =>
  specToolPolicy(fields);

test("an absent tools allows nothing; true allows the whole pool", () => {
  const pool = ["read", "bash", "extension_echo"];
  const available = [...pool, "unlisted_extra"];
  // Absent and `[]` say the same thing: this child was given no whitelist of its own.
  assert.deepEqual(resolveAgentTools(policy({}), { pool, available }), []);
  assert.deepEqual(resolveAgentTools(policy({ tools: [] }), { pool, available }), []);
  assert.equal(toolSelection(policy({})), "whitelist");
  assert.equal(toolSelection(policy({ tools: [] })), "whitelist");
  // `true` is the whitelist that contains everything, which is how a spec opts into
  // the main session's set now that absence means "none".
  assert.deepEqual(resolveAgentTools(policy({ tools: true }), { pool, available }), pool);
  assert.equal(toolSelection(policy({ tools: true })), "whitelist");
});

test("an empty disallowedTools is not a blacklist: it excludes nothing and decides nothing", () => {
  const pool = ["read", "bash", "grep"];
  const available = [...pool];
  // Without `tools` there is no whitelist either, so the child gets nothing. The empty
  // array adds no exclusions and no direction, which is the fail-closed reading.
  assert.equal(toolSelection(policy({ disallowedTools: [] })), "whitelist");
  assert.deepEqual(resolveAgentTools(policy({ disallowedTools: [] }), { pool, available }), []);
  // With a whitelist the empty array changes nothing at all.
  assert.deepEqual(
    resolveAgentTools(policy({ tools: true, disallowedTools: [] }), { pool, available }),
    pool,
  );
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["read"], disallowedTools: [] }), { pool, available }),
    ["read"],
  );
  // Still not enumerable: the whole-set whitelist is what the host knows, not the spec.
  assert.equal(policyToolList(policy({ tools: true, disallowedTools: [] })), undefined);
  assert.equal(policySpawnsChildren(policy({ disallowedTools: [] })), false);
});

test("a whitelist picks members of the main session's set, in its own order", () => {
  const resolved = resolveAgentTools(policy({ tools: ["bash", "read"] }), {
    pool: ["read", "bash", "grep"],
    available: ["read", "bash", "grep", "find"],
  });
  assert.deepEqual(resolved, ["bash", "read"]);
  // A name the main session does not expose is not inherited, even when this
  // process could run it: `tools` and `disallowedTools` only ever describe the
  // main session's set, so there is no channel for anything else.
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["mcp__deferred"] }), {
      pool: ["read"],
      available: ["read", "mcp__deferred"],
    }),
    [],
  );
});

test("a blacklist describes the same set as a whitelist, so writing both keeps only the blacklist", () => {
  assert.equal(toolSelection(policy({ tools: ["read"], disallowedTools: ["bash"] })), "blacklist");
  const resolved = resolveAgentTools(policy({ tools: ["read"], disallowedTools: ["bash"] }), {
    pool: ["read", "bash", "grep"],
    available: ["read", "bash", "grep"],
  });
  // The whitelist is off: this is "everything except bash", not "read".
  assert.deepEqual(resolved, ["read", "grep"]);
  // True is a whitelist too, so the blacklist retires it the same way.
  assert.equal(toolSelection(policy({ tools: true, disallowedTools: ["bash"] })), "blacklist");
  assert.deepEqual(
    resolveAgentTools(policy({ tools: true, disallowedTools: ["bash"] }), {
      pool: ["read", "bash", "grep"],
      available: ["read", "bash", "grep"],
    }),
    ["read", "grep"],
  );
  // The retired list contributes no order either: with the direction settled by the
  // blacklist, candidates come from the pool, which is what decides the sequence.
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["grep", "read"], disallowedTools: ["bash"] }), {
      pool: ["read", "bash", "grep"],
      available: ["read", "bash", "grep"],
    }),
    ["read", "grep"],
  );
});

test("policyAllows is the single membership rule the resolver and fork tail share", () => {
  const permissive = policy({ tools: true });
  assert.equal(policyAllows(permissive, "read"), true);
  assert.equal(policyAllows(permissive, "anything_at_all"), true);
  const listed = policy({ tools: ["read"] });
  assert.equal(policyAllows(listed, "read"), true);
  assert.equal(policyAllows(listed, "bash"), false);
  // An empty whitelist admits nothing, which is what makes an absent `tools` safe.
  const empty = policy({});
  assert.equal(policyAllows(empty, "read"), false);
  const blocked = policy({ disallowedTools: ["bash"] });
  assert.equal(policyAllows(blocked, "read"), true);
  assert.equal(policyAllows(blocked, "bash"), false);
  // The blacklist retires the whitelist, so a listed name it subtracts stays out.
  const both = policy({ tools: ["read", "bash"], disallowedTools: ["bash"] });
  assert.equal(policyAllows(both, "read"), true);
  assert.equal(policyAllows(both, "bash"), false);
});

test("the report verbs are ordinary pool members, not a hidden grant", () => {
  // `localNames` carries them for every child, so a blacklist spec keeps them for
  // free and a whitelist spec has to list them like any other tool.
  const pool = ["read", "agent_update", "agent_pause"];
  const available = [...pool];
  assert.deepEqual(
    resolveAgentTools(policy({ disallowedTools: ["bash"] }), { pool, available }),
    pool,
  );
  assert.deepEqual(resolveAgentTools(policy({ tools: true }), { pool, available }), pool);
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["read", "agent_update", "agent_pause"] }), {
      pool,
      available,
    }),
    pool,
  );
  assert.deepEqual(resolveAgentTools(policy({ tools: ["read"] }), { pool, available }), ["read"]);
  // Nothing is appended behind the policy's back: subtraction is the whole story.
  assert.deepEqual(
    resolveAgentTools(policy({ disallowedTools: ["agent_pause"] }), { pool, available }),
    ["read", "agent_update"],
  );
});

test("names no set provides are silently absent", () => {
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["read", "missing"] }), {
      pool: ["read"],
      available: ["read"],
    }),
    ["read"],
  );
  assert.deepEqual(
    resolveAgentTools(policy({ tools: true }), { pool: ["read", "ghost"], available: ["read"] }),
    ["read"],
  );
});

test("resolution is stable: same inputs, same order; duplicates collapse", () => {
  const p = policy({ tools: ["read", "read"] });
  const sets = { pool: ["read", "agent_update"], available: ["read", "agent_update"] };
  assert.deepEqual(resolveAgentTools(p, sets), ["read"]);
  assert.deepEqual(resolveAgentTools(p, sets), resolveAgentTools(p, sets));
  // The whole-set whitelist keeps the host order, duplicates included in the pool collapse.
  const whole = { pool: ["read", "read", "bash"], available: ["read", "bash"] };
  assert.deepEqual(resolveAgentTools(policy({ tools: true }), whole), ["read", "bash"]);
});

test("policyToolList answers the host-free half, undefined when not enumerable", () => {
  // An empty whitelist is still enumerable: it executes nothing on its own.
  assert.deepEqual(policyToolList(policy({})), []);
  assert.deepEqual(policyToolList(policy({ tools: [] })), []);
  assert.deepEqual(policyToolList(policy({ tools: ["read", "write"] })), ["read", "write"]);
  // `true` and a blacklist both start from a set only the host knows.
  assert.equal(policyToolList(policy({ tools: true })), undefined);
  assert.equal(policyToolList(policy({ disallowedTools: ["bash"] })), undefined);
});

test("policySpawnsChildren needs a spawn verb and agent_wait, both surviving", () => {
  // Whitelist mode: the spec has to name both halves.
  assert.equal(
    policySpawnsChildren(policy({ tools: [spawnToolName("task"), "agent_wait"] })),
    true,
  );
  assert.equal(policySpawnsChildren(policy({ tools: [spawnToolName("task")] })), false);
  assert.equal(policySpawnsChildren(policy({ tools: ["agent_wait", "read"] })), false);
  // Nothing allowed, nothing to delegate with.
  assert.equal(policySpawnsChildren(policy({})), false);
  // The whole-set whitelist delegates through whatever the main session has.
  assert.equal(policySpawnsChildren(policy({ tools: true })), true);
  // Blacklist mode: only the subtraction can take delegation away, which is how the
  // worker ends up with no delegation despite starting from everything.
  assert.equal(policySpawnsChildren(policy({ disallowedTools: [spawnToolName("task")] })), true);
  assert.equal(policySpawnsChildren(policy({ disallowedTools: spawnToolNames() })), false);
  assert.equal(policySpawnsChildren(policy({ disallowedTools: ["agent_wait"] })), false);
  assert.equal(policySpawnsChildren(policy({ disallowedTools: [...orchestratorTools()] })), false);
});

test("orchestratorTools covers every local verb including agent_stop", () => {
  const verbs = orchestratorTools(["alpha_spawn"]);
  assert.deepEqual(verbs, [
    "alpha_spawn",
    "agent_wait",
    "agent_status",
    "agent_output",
    "agent_steer",
    "agent_stop",
  ]);
  // agent_stop is registered by agentTools like the rest, so leaving it out of the
  // subtraction would hand a worker the power to stop its caller's children.
  assert.ok(orchestratorTools().includes("agent_stop"));
});

test("a fork resolves both sides against its captured declaration", () => {
  // A replayed tool block can only call what it declares, so the pool and the
  // availability set are the same captured names.
  const captured = ["read", "agent_update"];
  assert.deepEqual(
    resolveAgentTools(policy({ disallowedTools: ["agent_update"] }), {
      pool: captured,
      available: captured,
    }),
    ["read"],
  );
  assert.deepEqual(
    resolveAgentTools(policy({ tools: ["read", "agent_pause"] }), {
      pool: captured,
      available: captured,
    }),
    ["read"],
  );
});
