import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

const worker = testSpec("worker", {
  description: "Anthropic fork worker",
  tools: ["agent_update"],
  systemPrompt: "Perform the assigned work.",
});

const answer = (text = "ok"): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "integration-test",
  model: "offline",
  api: "anthropic-messages",
  stopReason: "stop",
  timestamp: Date.now(),
  usage: {
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const toolUse = (name: string, args: JsonObject): AssistantMessage => ({
  ...answer(""),
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: "spawn", name, arguments: args }],
});

test(
  "an anthropic parent forks on wire-identical system blocks and tool order",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [worker],
        api: "anthropic-messages",
        oauth: true,
        // Builtins are what an OAuth token re-cases (`read` ships as `Read`), so the
        // fork must resolve wire names back to this process's spelling.
        builtinTools: true,
        managerSettings: { subagentMode: "opportunistic" },
        onRequest(request) {
          if (request.path === "/root/worker") return answer("worker result");
          if (request.pathCall === 1)
            return toolUse("worker_spawn", {
              description: "Fork under anthropic",
              path: "worker",
              task: "Report the marker",
              wait: true,
            });
          return answer();
        },
      },
      async ({ cwd, open, requests, errors }) => {
        const session = await open(SessionManager.create(cwd, path.join(cwd, "sessions")));
        await session.prompt("FORK-MARKER anthropic turn");
        assert.deepEqual(errors, []);

        const parent = requests.find((request) => request.path === null)!;
        const child = requests.find((request) => request.path === "/root/worker")!;
        assert.ok(parent && child, "both requests reached the provider");

        // The transport rebuilds the system blocks from the forced string, so the
        // child sends the same blocks (identity block included) in the same order.
        assert.match(parent.wireSystem, /You are Claude Code/);
        assert.equal(child.wireSystem, parent.wireSystem);

        // OAuth casing is really on the wire, and the fork reproduced it: without
        // the case-insensitive resolution every captured name would drop out and
        // `declareToolChanges` would rewrite the tools block.
        assert.ok(
          parent.wireToolNames.some((name) => /^[A-Z]/.test(name)),
          `expected Claude Code casing in ${parent.wireToolNames.join(",")}`,
        );
        assert.deepEqual(child.wireToolNames, parent.wireToolNames);
        assert.match(child.messagesText, /FORK-MARKER anthropic turn/);

        assert.deepEqual(child.toolNames, parent.toolNames);
      },
    );
  },
);
