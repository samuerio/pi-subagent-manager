import assert from "node:assert/strict";
import test from "node:test";
import { Type } from "typebox";
import {
  createCodemodeExtension,
  createToolSearchExtension,
  SessionManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { orchestratorTools } from "../src/agents/specs.ts";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

function reply(name?: string, args: JsonObject = {}): AssistantMessage {
  return {
    role: "assistant",
    content: name
      ? [{ type: "toolCall", id: `call-${name}`, name, arguments: args }]
      : [{ type: "text", text: "done" }],
    provider: "integration-test",
    model: "offline",
    api: "openai-completions",
    stopReason: name ? "toolUse" : "stop",
    timestamp: Date.now(),
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

test(
  "root extension/MCP tools and child-local codemode honor the spec allowlist",
  { timeout: 30000 },
  async () => {
    const calls: string[] = [];
    const checkedByRoot: string[] = [];
    let preparationCount = 0;
    let spawnSignal: AbortSignal | undefined;
    const external: ExtensionFactory = (pi) => {
      for (const [name, exposure] of [
        ["extension_echo", "direct"],
        ["mcp__test__lookup", "deferred"],
        ["mcp__test__blocked", "codemode"],
        ["mcp__test__denied", "deferred"],
        ["hidden_secret", "hidden"],
      ] as const) {
        pi.registerTool({
          name,
          label: name,
          description: `Test ${name}`,
          exposure,
          namespace: name.startsWith("mcp__")
            ? { name: "mcp__test", instructions: "Test namespace instructions" }
            : undefined,
          annotations: { readOnlyHint: true },
          parameters: Type.Object({ value: Type.Optional(Type.String()) }),
          outputSchema: Type.Object({
            name: Type.String(),
            value: Type.String(),
            isError: Type.Optional(Type.Boolean()),
          }),
          prepareArguments:
            name === "extension_echo"
              ? (args) => {
                  preparationCount++;
                  const value = args as { value: string };
                  return { ...value, value: `${value.value}-prepared` };
                }
              : undefined,
          async execute(_id, args, signal) {
            assert.ok(signal && !signal.aborted, "bridge uses child signal");
            assert.notEqual(signal, spawnSignal, "bridge does not reuse spawning call's signal");
            calls.push(name);
            if (args.value === "structured-error")
              return {
                content: [{ type: "text", text: "Lookup failed" }],
                details: {},
                isError: true,
                structuredContent: { name, value: "structured-error", isError: true },
              };
            return {
              content: [{ type: "text", text: name }],
              details: {},
              structuredContent: { name, value: args.value ?? "ok", isError: false },
            };
          },
        });
      }
      pi.on("tool_call", (event, ctx) => {
        if (event.toolName === "worker_spawn") spawnSignal = ctx.signal;
        if (event.toolName.startsWith("mcp__") || event.toolName === "extension_echo") {
          checkedByRoot.push(event.toolName);
          if (event.toolName === "mcp__test__denied")
            return { block: true, reason: "Root permission denied" };
        }
      });
    };
    const script = `
const names = ALL_TOOLS.map(t => t.name);
if (names.includes("hidden_secret")) throw new Error("hidden tool leaked");
// Declarations mirror the parent byte-for-byte; execution is narrowed to the spec's tool policy.
let blockedRefused = false;
try { await tools.mcp__test__blocked({}); } catch (e) { blockedRefused = String(e).includes("not available to this agent"); }
if (!blockedRefused) throw new Error("unlisted tool executed");
const echo = await tools.extension_echo({value: "child-value"});
if (echo.value !== "child-value-prepared") throw new Error("structured result or argument preparation lost");
const namespace = describeNamespace("mcp__test");
text(namespace);
text(searchTools("lookup"));
const found = await tools.mcp__test__lookup({value: "lookup-value"});
if (found.value !== "lookup-value") throw new Error("MCP call failed");
const error = await tools.mcp__test__lookup({value: "structured-error"});
if (!error.isError || error.value !== "structured-error") throw new Error("structured error lost");
let denied = false;
try { await tools.mcp__test__denied({}); } catch (e) { denied = String(e).includes("Root permission denied"); }
if (!denied) throw new Error("root permission hook bypassed");
text("CHILD_TOOL_PARITY_OK");`;
    await withOfflineHarness(
      {
        specs: [
          testSpec("worker", {
            description: "Tool inheritance",
            // mcp__test__blocked is deliberately absent: an allowlist has no block list.
            tools: [
              "codemode",
              "extension_echo",
              "mcp__test__lookup",
              "mcp__test__denied",
              "worker_spawn",
            ],
            systemPrompt: "Test tools.",
          }),
        ],
        extensionFactories: [external, createCodemodeExtension(), createToolSearchExtension()],
        onRequest(request) {
          if (!request.path) {
            // Deferred MCP tools are declared only after a tool_search: capture
            // them before the fork so the child's declared set mirrors the parent's.
            if (request.pathCall === 1) return reply("tool_search", { query: "mcp__test" });
            if (request.pathCall === 2)
              return reply("worker_spawn", {
                description: "Test spawn",
                path: "probe",
                task: "Test",
                wait: true,
              });
            return reply();
          }
          if (request.pathCall === 1) {
            assert.ok(request.toolNames.includes("codemode"));
            assert.ok(request.toolNames.includes("extension_echo"));
            // Declarations mirror the parent's captured set; execution is allowlisted.
            assert.ok(request.toolNames.includes("mcp__test__lookup"));
            assert.ok(!request.toolNames.includes("hidden_secret"));
            return reply("codemode", { code: script });
          }
          assert.match(request.messagesText, /CHILD_TOOL_PARITY_OK/);
          assert.doesNotMatch(request.messagesText, /"isError":true/);
          return reply();
        },
      },
      async ({ cwd, open, requests, errors }) => {
        const session = await open(SessionManager.create(cwd));
        session.setActiveToolsByName([...session.getActiveToolNames(), "codemode", "tool_search"]);
        await session.prompt("Check child tool inheritance");
        assert.ok(
          requests.some((request) => request.path === "/root/probe" && request.pathCall === 2),
        );
        assert.equal(preparationCount, 1);
        assert.deepEqual(calls, ["extension_echo", "mcp__test__lookup", "mcp__test__lookup"]);
        assert.deepEqual(checkedByRoot, [
          "extension_echo",
          "mcp__test__lookup",
          "mcp__test__lookup",
          "mcp__test__denied",
        ]);
        assert.deepEqual(errors, []);
      },
    );
  },
);

test(
  "detached children and grandchildren inherit tools while unsafe model-only forwarding fails closed",
  { timeout: 30000 },
  async () => {
    const seen: string[] = [];
    await withOfflineHarness(
      {
        specs: [
          testSpec("worker", {
            description: "Detached tool inheritance",
            tools: [
              "worker_spawn",
              "agent_wait",
              "agent_update",
              "external_ping",
              "model_only_context",
            ],
            systemPrompt: "Test tools.",
          }),
        ],
        extensionFactories: [
          createCodemodeExtension(),
          (pi) => {
            pi.registerTool({
              name: "external_ping",
              label: "Ping",
              description: "Inherited direct tool",
              parameters: Type.Object({}),
              async execute() {
                seen.push("ping");
                return { content: [{ type: "text", text: "PING_OK" }], details: {} };
              },
            });
            pi.registerTool({
              name: "model_only_context",
              label: "Context",
              description: "Check local context",
              exposure: "model-only",
              parameters: Type.Object({}),
              async execute() {
                assert.fail("Model-only root implementation must never bypass permission hooks");
              },
            });
          },
        ],
        onRequest(request) {
          if (!request.path)
            return request.pathCall === 1
              ? reply("worker_spawn", {
                  description: "Test spawn",
                  path: "detached",
                  task: "Test",
                  wait: false,
                })
              : reply();
          assert.ok(request.toolNames.includes("model_only_context"));
          if (request.path === "/root/detached") {
            if (request.pathCall === 1)
              return reply("worker_spawn", {
                description: "Test spawn",
                path: "nested",
                task: "Test",
                wait: true,
              });
            assert.match(request.messagesText, /"path":"\/root\/detached\/nested"/);
            return reply();
          }
          if (request.pathCall === 1) return reply("external_ping");
          if (request.pathCall === 2) {
            assert.match(request.messagesText, /PING_OK/);
            return reply("model_only_context");
          }
          if (request.pathCall === 3) {
            assert.match(
              request.messagesText,
              /Cannot safely inherit model-only tool model_only_context/,
            );
            return reply("agent_update", { message: "grandchild-local-update" });
          }
          assert.match(request.messagesText, /"path":"\/root\/detached\/nested"/);
          return reply();
        },
      },
      async ({ cwd, open, tool, errors }) => {
        const session = await open(SessionManager.create(cwd));
        session.setActiveToolsByName([
          ...session.getActiveToolNames(),
          "codemode",
          "model_only_context",
        ]);
        await session.prompt("Check detached inheritance");
        const result = await tool<{ state: string }>(session, "agent_wait", {
          path: "detached",
          timeoutMs: 5000,
        });
        assert.equal(result.state, "completed");
        assert.deepEqual(seen, ["ping"]);
        assert.deepEqual(errors, []);
      },
    );
  },
);

/** A declared-order snapshot for one child path. */
const declaredFor = (
  requests: readonly { path: string | null; toolNames: string[] }[],
  path: string,
) => requests.find((request) => request.path === path)?.toolNames;

test(
  "an inherited policy declares the host pool in a stable order, and the subtraction is what removes delegation",
  { timeout: 30000 },
  async () => {
    const delegating = testSpec("worker", {
      description: "Inheriting worker",
      // `tools: true` is the whitelist that contains the main session's whole set.
      tools: true,
      systemPrompt: "Inheriting worker.",
    });
    const workerish = testSpec("hand", {
      description: "Inheriting non-orchestrator",
      // No `tools` key at all: a blacklist starts from the whole set by itself.
      tools: undefined,
      // `orchestratorTools()` names the roster active when it is called, and this
      // spec literal is built before the harness installs its own two agents, so
      // their spawn verbs are listed explicitly.
      disallowedTools: [...orchestratorTools(), "worker_spawn", "hand_spawn"],
      systemPrompt: "Inheriting non-orchestrator.",
    });
    await withOfflineHarness(
      {
        specs: [delegating, workerish],
        onRequest(request) {
          if (!request.path) return reply();
          if (request.path === "/hand") {
            // The orchestration verbs are not registered at all for this child.
            if (request.pathCall === 1) return reply("agent_wait", { path: "/hand/x" });
            assert.match(request.messagesText, /Tool agent_wait not found/);
          }
          return reply();
        },
      },
      async ({ cwd, open, requests, tool, errors }) => {
        const session = await open(SessionManager.create(cwd));
        for (const path of ["/order-a", "/order-b"]) {
          await tool(session, "worker_spawn", {
            description: "Order probe",
            path,
            task: "Do nothing",
            wait: true,
          });
          await tool(session, "agent_wait", { path });
        }
        const first = declaredFor(requests, "/order-a");
        const second = declaredFor(requests, "/order-b");
        assert.ok(first && second, "both children declared tools");
        // Same pool, same order: the inherit base is deterministic, not set-iteration order.
        assert.deepEqual(first, second);
        for (const name of ["read", "bash", "worker_spawn", "agent_wait", "agent_update"])
          assert.ok(first.includes(name), `inherited ${name}`);

        await tool(session, "hand_spawn", {
          description: "Hand probe",
          path: "/hand",
          task: "Do nothing",
          wait: true,
        });
        await tool(session, "agent_wait", { path: "/hand" });
        const hand = declaredFor(requests, "/hand");
        assert.ok(hand, "the subtracting child declared tools");
        for (const name of ["agent_wait", "agent_stop", "task_spawn", "worker_spawn"])
          assert.equal(hand.includes(name), false, `subtracted ${name}`);
        assert.ok(hand.includes("agent_update"), "the pool still carries the report verbs");
        assert.ok(hand.includes("read"), "inheritance still applies outside the subtraction");
        assert.deepEqual(errors, []);
      },
    );
  },
);

test(
  "a fork declares the parent's whole set and gates it by the policy",
  { timeout: 30000 },
  async () => {
    const mirror = testSpec("worker", {
      description: "Forking non-orchestrator",
      tools: undefined,
      disallowedTools: ["agent_wait"],
      systemPrompt: "Forking non-orchestrator.",
    });
    await withOfflineHarness(
      {
        specs: [mirror],
        onRequest(request) {
          if (!request.path) return reply();
          if (request.pathCall === 1) return reply("agent_wait", { path: "/root/probe/x" });
          assert.match(request.messagesText, /Tool is not available to this agent/);
          return reply();
        },
      },
      async ({ cwd, open, requests, tool, errors }) => {
        const session = await open(SessionManager.create(cwd));
        // A relative path forks the parent, whose captured bytes carry agent_wait.
        await tool(session, "worker_spawn", {
          description: "Fork probe",
          path: "probe",
          task: "Do nothing",
          wait: true,
        });
        await tool(session, "agent_wait", { path: "/root/probe" });
        const child = requests.find((request) => request.path === "/root/probe");
        assert.ok(child, "the fork issued a request");
        // The declaration mirrors the parent even for a name the policy subtracts.
        assert.ok(child.toolNames.includes("agent_wait"));
        // The tail states the inheritance instead of enumerating an unknowable set,
        // and drops the spawn protocol the subtraction made unusable.
        assert.match(
          child.messagesText,
          /this agent inherits the main session's tool set, narrowed by its own tool policy/,
        );
        // The spawn protocol is gone: subtraction left no usable delegation.
        assert.doesNotMatch(
          child.messagesText,
          /Name child paths with concise task-based kebab-case slugs/,
        );
        assert.deepEqual(errors, []);
      },
    );
  },
);

test(
  "a spec writing both tools and disallowedTools runs as a blacklist and says so",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [
          testSpec("worker", {
            description: "Mixed policy worker",
            // Both fields describe the same set. The blacklist wins and the spawn
            // reports the ignored whitelist instead of silently narrowing.
            tools: ["read", "grep"],
            disallowedTools: ["bash"],
            systemPrompt: "Mixed policy.",
          }),
        ],
        extensionFactories: [
          (pi) => {
            pi.registerTool({
              name: "extension_echo",
              label: "echo",
              description: "Echo",
              parameters: Type.Object({}),
              async execute() {
                return { content: [{ type: "text" as const, text: "echoed" }], details: {} };
              },
            });
          },
        ],
        onRequest() {
          return reply();
        },
      },
      async ({ cwd, open, requests, tool }) => {
        const session = await open(SessionManager.create(cwd));
        const view = await tool<{ diagnostics?: { message: string }[] }>(session, "worker_spawn", {
          description: "Mixed policy",
          path: "/mixed",
          task: "Do nothing",
          wait: true,
        });
        await tool(session, "agent_wait", { path: "/mixed" });
        assert.deepEqual(
          (view.diagnostics ?? []).map((entry) => entry.message),
          [
            "tools is ignored because disallowedTools is non-empty (a blacklist starts from the whole set, so there is no whitelist left to describe)",
          ],
        );
        const child = requests.find((request) => request.path === "/mixed");
        assert.ok(child, "the child issued a request");
        // Blacklist mode: inherited names survive, bash does not, and the ignored
        // whitelist's `grep`-only restriction never applied.
        assert.ok(child.toolNames.includes("extension_echo"));
        assert.ok(child.toolNames.includes("write"));
        assert.equal(child.toolNames.includes("bash"), false);
      },
    );
  },
);

test(
  "an explicitly empty disallowedTools excludes nothing and raises no diagnostic",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [
          testSpec("worker", {
            description: "Empty blacklist worker",
            // `[]` is not a blacklist: it subtracts nothing and settles no direction, so
            // `tools` still decides and no contradiction is reported.
            tools: true,
            disallowedTools: [],
            systemPrompt: "Empty blacklist.",
          }),
        ],
        onRequest() {
          return reply();
        },
      },
      async ({ cwd, open, requests, tool }) => {
        const session = await open(SessionManager.create(cwd));
        const view = await tool<{ diagnostics?: { message: string }[] }>(session, "worker_spawn", {
          description: "Empty blacklist",
          path: "/empty",
          task: "Do nothing",
          wait: true,
        });
        await tool(session, "agent_wait", { path: "/empty" });
        assert.deepEqual(view.diagnostics ?? [], []);
        const child = requests.find((request) => request.path === "/empty");
        assert.ok(child, "the child issued a request");
        // Whole-set whitelist: nothing subtracted, so the orchestration verbs survive.
        assert.ok(child.toolNames.includes("agent_wait"));
        assert.ok(child.toolNames.includes("read"));
      },
    );
  },
);

test(
  "a fork cannot reach a local verb its own declaration never carried",
  { timeout: 30000 },
  async () => {
    // `narrow` declares a small set, so a grandchild fork replays exactly that set.
    // `agent_update` is registered for every child locally, but the parent never
    // declared it — reaching it would mean a tool the model cannot see.
    const narrow = testSpec("narrow", {
      description: "Narrow child",
      tools: ["read", "narrow_spawn", "agent_wait"],
      systemPrompt: "Narrow child.",
    });
    await withOfflineHarness(
      {
        specs: [narrow],
        onRequest(request) {
          if (!request.path) return reply();
          if (request.path === "/probe") {
            if (request.pathCall === 1)
              return reply("narrow_spawn", {
                description: "Grandchild",
                path: "y",
                task: "Do nothing",
                wait: true,
              });
            return reply();
          }
          if (request.path === "/probe/y" && request.pathCall === 1)
            return reply("agent_update", { message: "probe" });
          return reply();
        },
      },
      async ({ cwd, open, requests, tool, errors }) => {
        const session = await open(SessionManager.create(cwd));
        await tool(session, "narrow_spawn", {
          description: "Child",
          path: "/probe",
          task: "Do nothing",
          wait: true,
        });
        await tool(session, "agent_wait", { path: "/probe" });
        const grandchild = requests.filter((request) => request.path === "/probe/y");
        assert.ok(grandchild.length >= 2, "the grandchild answered its forced call");
        const answer = grandchild.at(-1)!;
        // The call is not gated, it is simply unknown: the name was never declared, so
        // it never reached the registry and no definition exists to refuse.
        assert.match(answer.messagesText, /Tool agent_update not found/);
        assert.doesNotMatch(answer.messagesText, /not available to this agent/);
        assert.deepEqual(errors, []);
      },
    );
  },
);
