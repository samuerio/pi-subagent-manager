import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { withOfflineHarness, type LoggedRequest } from "./helpers/integrationHarness.ts";

const answer = (request: unknown) => {
  const model = (request as { model?: { provider: string; id: string; api: string } }).model ?? {
    provider: "integration-test",
    id: "offline",
    api: "openai-completions",
  };
  return {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "ok" }],
    provider: model.provider,
    model: model.id,
    api: model.api,
    stopReason: "stop" as const,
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
};

/** Wait for an async child run to reach the offline provider. */
async function until(predicate: () => boolean) {
  for (let index = 0; index < 400 && !predicate(); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "timed out waiting for the child request");
}

const childRequest = (requests: LoggedRequest[]) =>
  requests.find((request) => request.path === "/root/worker-1");

/** The `/agents` handler as the runner exposes it for this session's extension set. */
function agentsCommand(session: AgentSession) {
  for (const extension of session.resourceLoader.getExtensions().extensions) {
    const command = extension.commands.get("agents");
    if (command) return command;
  }
  throw new Error("/agents command not registered");
}

test("a command fork without a captured request probes once, then forks on real bytes", async () => {
  await withOfflineHarness(
    { managerSettings: { subagentMode: "opportunistic" }, onRequest: answer },
    async ({ cwd, open, requests, errors }) => {
      const session = await open(SessionManager.create(cwd));
      // This process sent nothing: the in-memory capture is empty, so the fork
      // has no bytes to replay until the probe builds one.
      assert.equal(requests.length, 0);

      await agentsCommand(session).handler(
        "fork:worker Summarize the release notes",
        session.extensionRunner.createCommandContext(),
      );

      assert.deepEqual(errors, []);
      await until(() => childRequest(requests) !== undefined);
      const child = childRequest(requests)!;
      // The probe captured the parent request the provider would have seen, and
      // the child replays exactly those bytes as its system prompt.
      const probe = requests.find((request) => request.path === null);
      assert.ok(probe, "the probe produced one parent-shaped request");
      assert.equal(child.system, probe.system);
      // The identity tail is the child's only new user message.
      assert.match(child.messagesText, /Your thread path is \/root\/worker-1/);

      // The probe leaves a blank user turn and an aborted assistant turn in the
      // parent file. They must be tombstoned, not replayed into any child.
      const parentFile = session.sessionManager.getSessionFile();
      assert.ok(parentFile, "the parent session is persisted");
      const raw = readFileSync(parentFile, "utf8");
      assert.match(raw, /"type":"context_edit"/, "the artifacts are tombstoned on disk");
      // `context_edit` omissions are applied by the projection, not by the raw
      // entry list: only the projection is what the next request would replay.
      const opened = SessionManager.open(parentFile);
      const projected = opened.buildSessionProjection().messages;
      const blank = projected.filter(
        (message) =>
          message.role === "user" &&
          (Array.isArray(message.content) ? message.content.length === 0 : message.content === ""),
      );
      assert.deepEqual(blank, [], "the blank probe turn never projects");
      // The probe turn is the only turn in this fixture, so the parent's whole
      // projection must be free of chat turns: both tombstones apply.
      assert.deepEqual(
        projected.filter((message) => message.role === "user" || message.role === "assistant"),
        [],
        "no probe turn reaches the parent projection",
      );
      // The child replays the parent's projection, so the artifacts are gone here too.
      assert.doesNotMatch(child.messagesText, /"role":"user","content":\[\]/);
    },
  );
});

test("a command fork with an existing capture never probes", async () => {
  await withOfflineHarness(
    { managerSettings: { subagentMode: "opportunistic" }, onRequest: answer },
    async ({ cwd, open, requests, errors }) => {
      const session = await open(SessionManager.create(cwd));
      await session.prompt("Ordinary request");
      assert.equal(requests.length, 1);

      await agentsCommand(session).handler(
        "fork:worker Summarize the release notes",
        session.extensionRunner.createCommandContext(),
      );
      assert.deepEqual(errors, []);
      await until(() => childRequest(requests) !== undefined);
      // One parent request plus the child's first: no probe turn in between.
      assert.equal(requests.length, 2);
      // The cached prefix is only byte-identical when the declared tools match by
      // name AND order; a reordered or dropped declaration rewrites the tools
      // block and silently truncates the provider cache there.
      const parent = requests[0]!;
      const child = childRequest(requests)!;
      assert.equal(child.system, parent.system);
      assert.deepEqual(child.toolNames, parent.toolNames);
      assert.ok(parent.toolNames.length > 1, "the fixture declares several tools");
      assert.notDeepEqual(
        parent.toolNames,
        [...parent.toolNames].sort(),
        "declaration order must not be alphabetical, or this assertion cannot catch reordering",
      );
    },
  );
});
