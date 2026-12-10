import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ThreadView } from "../src/types.ts";
import { withOfflineHarness } from "./helpers/integrationHarness.ts";
import { testSpec } from "./helpers/spec.ts";

const answer = (text = "done"): AssistantMessage => ({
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

const worker = testSpec("worker", {
  description: "Skill inheritance worker",
  tools: ["read"],
  skills: ["probe-skill", "absent-skill"],
});

const diagnosticsFor = (view: ThreadView) => (view.diagnostics ?? []).map((entry) => entry.message);

/**
 * An inherited skill becomes visible only in the child's system prompt: the
 * `<available_skills>` section is rendered from the loader's skill set, and a fork
 * replays the parent's captured bytes instead of rebuilding it.
 */
test("fresh roots load inherited skills, forks skip them, both report the outcome", async () => {
  await withOfflineHarness(
    {
      specs: [worker],
      onRequest() {
        return answer();
      },
    },
    async ({ cwd, open, requests, tool }) => {
      // The harness points PI_CODING_AGENT_DIR at its scratch directory, which is
      // exactly where discovery looks for user skills.
      const skillDir = path.join(process.env.PI_CODING_AGENT_DIR!, "skills", "probe-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: probe-skill\ndescription: Inherited fixture skill.\n---\n\n# probe-skill\n",
      );

      const session = await open(SessionManager.create(cwd));
      // An absolute single-segment path starts an independent root, not a fork.
      const fresh = await tool<ThreadView>(session, "worker_spawn", {
        description: "Skill probe",
        path: "/probe",
        task: "Do nothing",
        wait: true,
      });
      await tool(session, "agent_wait", { path: "/probe" });

      const inheriting = [...requests].reverse().find((request) => request.path === "/probe");
      assert.ok(inheriting, "the fresh root never issued a request");
      assert.match(inheriting.system, /<available_skills>/);
      assert.match(inheriting.system, /probe-skill/);
      assert.deepEqual(diagnosticsFor(fresh), [
        'skills: "absent-skill" is not provided by the main session',
      ]);

      // A relative path forks the parent, whose system bytes carry no skill section.
      const forked = await tool<ThreadView>(session, "worker_spawn", {
        description: "Skill probe fork",
        path: "probe-fork",
        task: "Do nothing",
        wait: true,
      });
      await tool(session, "agent_wait", { path: "/root/probe-fork" });

      const replay = [...requests].reverse().find((request) => request.path === "/root/probe-fork");
      assert.ok(replay, "the fork never issued a request");
      assert.doesNotMatch(replay.system, /probe-skill/);
      assert.doesNotMatch(replay.system, /<available_skills>/);
      assert.deepEqual(diagnosticsFor(forked), [
        "skills is ignored on fork threads (a fork replays the parent's system prompt, which carries no skill section)",
      ]);
    },
  );
});

test("a missing whitelisted skill is a warning, not an info note", async () => {
  await withOfflineHarness(
    {
      specs: [worker],
      onRequest() {
        return answer();
      },
    },
    async ({ cwd, open, tool }) => {
      const session = await open(SessionManager.create(cwd));
      const view = await tool<ThreadView>(session, "worker_spawn", {
        description: "Missing skill probe",
        path: "/missing",
        task: "Do nothing",
        wait: true,
      });
      await tool(session, "agent_wait", { path: "/missing" });
      const entries = view.diagnostics ?? [];
      const missing = entries.filter((entry) => entry.message.includes('"absent-skill"'));
      assert.equal(missing.length, 1);
      // The child loses a capability the spec asked for; that cannot read like a nicety.
      assert.equal(missing[0]!.level, "warning");
    },
  );
});
