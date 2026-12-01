import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { SessionManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { withOfflineHarness, type LoggedRequest } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

const worker = testSpec("worker", {
  description: "Reload fork worker",
  tools: ["agent_update"],
  systemPrompt: "Perform the assigned work.",
});

const answer = (text = "ok"): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "integration-test",
  model: "offline",
  api: "openai-completions",
  stopReason: "stop",
  timestamp: Date.now(),
  usage: {
    input: 10,
    output: 5,
    cacheRead: 3,
    cacheWrite: 2,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const toolUse = (name: string, args: JsonObject): AssistantMessage => ({
  ...answer(""),
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: "spawn", name, arguments: args }],
});

/** Wait for an async child run to reach the offline provider. */
async function until(predicate: () => boolean) {
  for (let index = 0; index < 400 && !predicate(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "timed out waiting for the child request");
}

const childRequest = (requests: LoggedRequest[], threadPath: string) =>
  requests.find((request) => request.path === threadPath);

/** The `/agents` handler as the runner exposes it for this session's extension set. */
function agentsCommand(session: AgentSession) {
  for (const extension of session.resourceLoader.getExtensions().extensions) {
    const command = extension.commands.get("agents");
    if (command) return command;
  }
  throw new Error("/agents command not registered");
}

/**
 * A reload rebuilds the extension, so every in-memory fork capture is gone while
 * the session file keeps its messages. The command path must rebuild the bytes by
 * probing; the tool path must rebuild them from the turn it is already serving.
 */
async function reopened(open: (manager: SessionManager) => Promise<AgentSession>, file: string) {
  return open(SessionManager.open(file));
}

test(
  "a fork command after a reload probes once and replays real bytes",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [worker],
        managerSettings: { subagentMode: "opportunistic" },
        onRequest: () => answer(),
      },
      async ({ cwd, open, close, requests, errors }) => {
        const root = SessionManager.create(cwd);
        let session = await open(root);
        await session.prompt("Ordinary request");
        assert.equal(requests.length, 1);
        const parentFile = root.getSessionFile()!;
        const firstRequest = requests[0]!;
        await close(session);

        session = await reopened(open, parentFile);
        assert.equal(requests.length, 1, "reopening does not call the model");
        await agentsCommand(session).handler(
          "fork:worker Replay after reload",
          session.extensionRunner.createCommandContext(),
        );
        assert.deepEqual(errors, []);
        await until(() => childRequest(requests, "/root/worker-1") !== undefined);

        // One probe parent request after the reload, then the child.
        assert.equal(requests.length, 3);
        const probe = requests[1]!;
        assert.equal(probe.path, null, "the probe ran as the parent session");
        const child = childRequest(requests, "/root/worker-1")!;
        assert.equal(child.system, probe.system, "the child replays the probed system bytes");
        assert.deepEqual(child.toolNames, probe.toolNames, "tool declarations mirror the probe");
        // The capture describes the reloaded transcript, not a blank session.
        assert.match(child.messagesText, /Ordinary request/);
        assert.doesNotMatch(child.messagesText, /"role":"user","content":\[\]/);

        // The probe's artifacts stay in the parent file but never project.
        const raw = readFileSync(parentFile, "utf8");
        assert.match(raw, /"type":"context_edit"/);
        const projected = SessionManager.open(parentFile).buildSessionProjection().messages;
        const userTurns = projected.filter((message) => message.role === "user");
        assert.equal(userTurns.length, 1, "only the real user turn projects");
        assert.match(JSON.stringify(userTurns[0]!.content), /Ordinary request/);
        // The replayed system of the reloaded session is the prefix the live parent
        // sent before the reload, so the pre-reload cache entry still applies.
        assert.equal(probe.system, firstRequest.system);
        assert.deepEqual(probe.toolNames, firstRequest.toolNames);
      },
    );
  },
);

test(
  "after a reload the tool path forks from the turn it is serving",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [worker],
        managerSettings: { subagentMode: "opportunistic" },
        onRequest(request) {
          if (request.path) return answer("worker result");
          // After the reload the root serves its next prompt: declare the spawn in
          // this very turn, so the fork consumes a capture this process never
          // observed at spawn time.
          if (request.pathCall === 2)
            return toolUse("worker_spawn", {
              description: "Fork from the serving turn",
              path: "worker",
              task: "Report the marker",
              wait: true,
            });
          return answer();
        },
      },
      async ({ cwd, open, close, requests, errors }) => {
        const root = SessionManager.create(cwd);
        let session = await open(root);
        await session.prompt("FORK-MARKER before reload");
        assert.equal(requests.length, 1);
        const firstRequest = requests[0]!;
        const parentFile = root.getSessionFile()!;
        await close(session);

        session = await reopened(open, parentFile);
        await session.prompt("Delegate a task");
        assert.deepEqual(errors, []);
        await until(() => childRequest(requests, "/root/worker") !== undefined);

        // No probe on the tool path: the root's own turn filled the capture.
        const child = childRequest(requests, "/root/worker")!;
        const serving = requests.find(
          (request) => request.path === null && request.pathCall === 2,
        )!;
        assert.equal(child.system, serving.system);
        assert.deepEqual(child.toolNames, serving.toolNames);
        // The capture carries the reloaded transcript, not just this turn.
        assert.match(child.messagesText, /FORK-MARKER before reload/);
        assert.doesNotMatch(child.messagesText, /"role":"user","content":\[\]/);
        // A probe would have added a fourth parent-shaped request.
        assert.equal(requests.filter((request) => request.path === null).length, 3);
        // Across the reload the replayed prefix is byte-identical to the pre-reload
        // system, which is what keeps the provider cache entry alive.
        assert.equal(serving.system, firstRequest.system);
        assert.deepEqual(serving.toolNames, firstRequest.toolNames);
      },
    );
  },
);
