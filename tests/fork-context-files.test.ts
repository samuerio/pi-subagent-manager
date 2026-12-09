import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

/**
 * `inheritContextFiles` turns the child loader's `noContextFiles` off, so a
 * FRESH root of that spec carries the workspace AGENTS.md in its system
 * prompt. A fork of the same spec must not care: it replays the parent's
 * captured system bytes through `forceSystemPrompt`, and the loader-composed
 * prompt never reaches the wire. This test spawns one child of each kind from
 * the same spec against the same workspace AGENTS.md, so the flag is proven
 * active on fresh roots and inert on forks in a single run.
 */
const inheriting = testSpec("inheriting", {
  inheritContextFiles: true,
  tools: ["agent_update"],
  systemPrompt: "ONLY INHERITING CHILD PROMPT",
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
  "context files reach a fresh root of an opted-in spec but never a fork's wire",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [inheriting],
        api: "anthropic-messages",
        managerSettings: { subagentMode: "opportunistic" },
        onRequest(request) {
          if (request.path === "/root/inheriting") return answer("fork child done");
          if (request.path === "/fresh-inheriting") return answer("fresh child done");
          if (request.pathCall === 1)
            return toolUse("inheriting_spawn", {
              description: "Fork with context inheritance",
              path: "inheriting",
              task: "Report the marker",
              wait: true,
            });
          if (request.pathCall === 2)
            return toolUse("inheriting_spawn", {
              description: "Fresh root with context inheritance",
              path: "/fresh-inheriting",
              task: "Report the marker",
              wait: true,
            });
          return answer();
        },
      },
      async ({ cwd, open, requests, errors }) => {
        // The opted-in child loader discovers this at driver creation, so a
        // fresh root carries it on the wire; the harness root itself runs
        // noContextFiles, which keeps the parent bytes free of the marker.
        writeFileSync(path.join(cwd, "AGENTS.md"), "CTX MARKER: fork prefix inertness");

        const session = await open(SessionManager.create(cwd, path.join(cwd, "sessions")));
        await session.prompt("FORK-CTX turn");
        assert.deepEqual(errors, []);

        const parent = requests.find((request) => request.path === null)!;
        const forkChild = requests.find((request) => request.path === "/root/inheriting")!;
        const freshChild = requests.find((request) => request.path === "/fresh-inheriting")!;
        assert.ok(parent && forkChild && freshChild, "all three requests reached the provider");

        // The flag is active: the fresh root's wire system carries both the
        // workspace AGENTS.md and the spec prompt it leads.
        assert.match(freshChild.wireSystem, /CTX MARKER: fork prefix inertness/);
        assert.match(freshChild.wireSystem, /ONLY INHERITING CHILD PROMPT/);

        // The flag is inert on the fork path: the fork child's wire system is
        // the parent's captured bytes byte for byte, so the loader's
        // context-injected prompt never reaches the wire and the change
        // cannot disturb the fork's prompt-cache prefix.
        assert.equal(forkChild.wireSystem, parent.wireSystem);
        assert.doesNotMatch(forkChild.wireSystem, /CTX MARKER: fork prefix inertness/);
        assert.doesNotMatch(forkChild.wireSystem, /ONLY INHERITING CHILD PROMPT/);

        // The fork conversation itself still replays the parent history.
        assert.match(forkChild.messagesText, /FORK-CTX turn/);
      },
    );
  },
);
