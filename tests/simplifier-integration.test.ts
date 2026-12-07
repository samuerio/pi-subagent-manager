import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { AGENT_SPECS } from "../src/agents/specs.ts";
import type { ThreadView } from "../src/types.ts";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";

const answer = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "integration-test",
  model: "offline",
  api: "openai-completions",
  stopReason: "stop",
  timestamp: Date.now(),
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

test(
  "simplifier_spawn with angle runs the single-angle contract end to end",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [...AGENT_SPECS],
        onRequest: (request) =>
          request.path === "/reuse" ? answer("No actionable findings.") : answer("parent answer"),
      },
      // The harness already pins both roles to the offline provider through
      // the modes.json it writes; this child needs no model override.
      async ({ cwd, open, close, errors, requests, tool }) => {
        const session = await open(SessionManager.create(cwd));
        const thread = await tool<ThreadView>(session, "simplifier_spawn", {
          description: "Test spawn",
          path: "/reuse",
          target: "working-tree",
          angle: "reuse",
          wait: true,
        });

        assert.equal(thread.type, "simplifier");
        assert.equal(thread.state, "completed");
        assert.equal(thread.output, "No actionable findings.");
        assert.deepEqual(errors, []);

        const child = requests.find((request) => request.path === "/reuse");
        assert.ok(child, "the angle session ran");
        // The angle contract, not the taste rubric: single-angle procedure
        // header, the reuse definition, the angle fallback line.
        assert.match(child.system, /# Simplifier Procedure/);
        assert.match(child.system, /# Cleanup Guidelines \(single angle\)/);
        assert.match(
          child.system,
          /> ANGLE: new code re-implements something the codebase already has/,
        );
        assert.match(child.system, /### \[Reuse\] Concise actionable title/);
        assert.match(child.system, /No actionable findings\./);
        assert.doesNotMatch(child.system, /# Simplification Guidelines/);
        assert.doesNotMatch(child.system, /No actionable simplification findings\./);
        // The other three lenses never enter the child's prompt.
        assert.doesNotMatch(child.system, /Name the simpler form that does the same job/);
        assert.doesNotMatch(child.system, /Name the cheaper alternative/);
        assert.doesNotMatch(child.system, /Name the deeper, more general change/);
        // The composed first message narrows with the lens.
        assert.match(child.messagesText, /TARGET: working-tree/);
        assert.match(child.messagesText, /Report Reuse findings for the current code changes/);
        await close(session);
      },
    );
  },
);

test(
  "simplifier_spawn without angle keeps the combined taste prompt byte-identical",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [...AGENT_SPECS],
        onRequest: (request) =>
          request.path === "/combined"
            ? answer("No actionable simplification findings.")
            : answer("parent answer"),
      },
      async ({ cwd, open, close, errors, requests, tool }) => {
        const session = await open(SessionManager.create(cwd));
        const thread = await tool<ThreadView>(session, "simplifier_spawn", {
          description: "Test spawn",
          path: "/combined",
          target: "working-tree",
          wait: true,
        });

        assert.equal(thread.state, "completed");
        assert.equal(thread.output, "No actionable simplification findings.");
        assert.deepEqual(errors, []);

        const child = requests.find((request) => request.path === "/combined");
        assert.ok(child, "the combined session ran");
        // No angle: the shipped taste prompt, unchanged.
        assert.match(child.system, /# Simplification Guidelines/);
        assert.match(child.system, /No actionable simplification findings\./);
        assert.doesNotMatch(child.system, /# Cleanup Guidelines \(single angle\)/);
        assert.match(
          child.messagesText,
          /Report simplification findings for the current code changes/,
        );
        await close(session);
      },
    );
  },
);

test(
  "simplifier_spawn rejects an unknown angle before any child session runs",
  { timeout: 30000 },
  async () => {
    await withOfflineHarness(
      {
        specs: [...AGENT_SPECS],
        onRequest: () => answer("parent answer"),
      },
      async ({ cwd, open, close, tool, errors, requests }) => {
        const session = await open(SessionManager.create(cwd));
        await assert.rejects(
          tool(session, "simplifier_spawn", {
            description: "Test spawn",
            path: "bad-angle",
            target: "working-tree",
            angle: "style",
            wait: false,
          }),
          /angle must be one of reuse, simplification, efficiency, altitude/,
        );
        assert.deepEqual(errors, []);
        // Rejection happens in compose, before any thread state exists.
        assert.equal(requests.filter((request) => request.path === "/root/bad-angle").length, 0);
        await close(session);
      },
    );
  },
);
