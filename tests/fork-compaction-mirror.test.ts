import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ThreadView } from "../src/types.ts";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

const worker = testSpec("worker", {
  description: "Compaction mirror worker",
  tools: ["agent_update"],
  systemPrompt: "Perform the assigned work.",
});

/** A stop message whose usage is what the next pre-run compaction check reads. */
const reply = (totalTokens: number): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "Done" }],
  provider: "integration-test",
  model: "offline",
  api: "openai-completions",
  stopReason: "stop",
  timestamp: Date.now(),
  usage: {
    input: totalTokens,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

test(
  "a fork inherits the root's compaction settings, so its first request replays the prefix",
  { timeout: 60000 },
  async () => {
    // The harness root runs with compaction disabled, exactly the configuration
    // the fork eligibility guard lets through: the guard only refuses spawns that
    // would compact under *root* settings. A fork that fell back to pi's defaults
    // (enabled, reserveTokens 16384) would compact the replayed prefix before its
    // first request.
    let rootCalls = 0;
    await withOfflineHarness(
      {
        specs: [worker],
        onRequest(request) {
          if (request.path) return reply(200);
          rootCalls++;
          // Turn 2 reports usage above contextWindow - reserveTokens (100000 -
          // 16384), so a child without the mirror decides to compact.
          return rootCalls === 1 ? reply(200) : reply(90_000);
        },
      },
      async ({ cwd, directory, open, tool, requests }) => {
        const root = SessionManager.create(cwd, path.join(directory, "parents"));
        const session = await open(root);
        await session.prompt("FORK-MARKER early turn");
        // Big enough that a compaction cut point keeps only this turn: the marker
        // turn falls outside keepRecentTokens (20000 by default).
        await session.prompt("filler ".repeat(16_000));

        const view = await tool<ThreadView>(session, "worker_spawn", {
          description: "Fork under the root's settings",
          path: "worker",
          task: "Report the marker",
          wait: true,
        });
        assert.equal(view.state, "completed");

        const child = requests.find(
          (request) => request.path === "/root/worker" && request.pathCall === 1,
        );
        assert.ok(child, "the fork's first request reached the provider");
        assert.match(
          child.messagesText,
          /FORK-MARKER early turn/,
          "the replayed prefix is still there",
        );
        assert.ok(
          !requests.some((request) => request.messagesText.includes("<conversation>")),
          "no compaction summarization request was made",
        );
      },
    );
  },
);
