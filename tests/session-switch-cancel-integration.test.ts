import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage, JsonObject } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { registry, withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

const worker = testSpec("worker", {
  description: "Switch cancellation worker",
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
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 20,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const toolUse = (name: string, args: JsonObject): AssistantMessage => ({
  ...answer(""),
  stopReason: "toolUse",
  content: [{ type: "toolCall", id: `call-${name}`, name, arguments: args }],
});

async function until(predicate: () => boolean) {
  for (let index = 0; index < 400 && !predicate(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "timed out waiting for the running child");
}

test(
  "a branch switch stops running subagents while the old branch is still current",
  { timeout: 30000 },
  async () => {
    // The offline provider awaits whatever `onRequest` returns, so a held promise
    // parks the child inside a request: exactly the `running` state that the
    // `session_before_tree` / `session_before_switch` / `session_before_fork` hooks
    // have to cancel before pi moves the branch pointer.
    let releaseChild = () => {};
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    let childCalls = 0;

    await withOfflineHarness(
      {
        specs: [worker],
        managerSettings: { subagentMode: "opportunistic" },
        onRequest(request) {
          if (request.path === "/root/worker") {
            childCalls += 1;
            if (childCalls === 1)
              return childGate.then(() => toolUse("agent_update", { message: "step 1" }));
            return answer("finished");
          }
          if (request.pathCall === 1)
            return toolUse("worker_spawn", {
              description: "Background fork",
              path: "worker",
              task: "Keep working",
              wait: false,
            });
          return answer();
        },
      },
      async ({ cwd, open, requests }) => {
        const root = SessionManager.create(cwd);
        const session = await open(root);
        try {
          await session.prompt("Delegate in the background");
          const childRequests = () => requests.filter((request) => request.path === "/root/worker");
          await until(() => childRequests().length === 1);
          assert.equal(childCalls, 1, "the child is parked inside its first request");

          const before = requests.length;
          // Same hook pi emits from navigateTree/switchSession before the branch moves.
          const stopping = session.extensionRunner.emit({
            type: "session_before_tree",
          } as unknown as Parameters<typeof session.extensionRunner.emit>[0]);
          // The offline provider ignores abort, so release the parked request while
          // the stop is already in flight: the run then sees its aborted signal
          // instead of parking forever.
          setTimeout(releaseChild, 100);
          await stopping;

          // The registry write happened while the spawn's branch was still current.
          const file = root.getSessionFile()!;
          const saved = registry(SessionManager.open(file), session.sessionManager.getLeafId()!);
          assert.equal(saved.threads[0]!.view.state, "stopped");

          releaseChild();
          await new Promise((resolve) => setTimeout(resolve, 200));
          assert.equal(childCalls, 1, "a cancelled child makes no further requests");
          assert.equal(requests.length, before, "no provider traffic after the stop");
        } finally {
          releaseChild();
        }
      },
    );
  },
);
