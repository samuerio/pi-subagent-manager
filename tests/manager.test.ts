import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { testSpec } from "./helpers/spec.ts";
import {
  createSessionFixture,
  fakeForkSource,
  forkCaptureLine,
  forkEnvironment,
  testCapture,
} from "./helpers/fork.ts";
import { ThreadManager } from "../src/orch/manager.ts";
import { TranscriptChannel } from "../src/orch/transcript.ts";
import type {
  AgentDriver,
  DriverOptions,
  ManagerOptions,
  SavedThread,
  SavedThreadView,
  ThreadEvent,
  TranscriptSnapshot,
} from "../src/types.ts";

const user = (text: string): AgentMessage => ({
  role: "user",
  content: text,
  timestamp: Date.now(),
});
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const workerType = testSpec();

/** A driver whose prompt records the message and blocks until `release()`. */
function gated(overrides: Partial<AgentDriver> = {}) {
  let release = () => {};
  const runs: string[] = [];
  const driver: AgentDriver = {
    prompt: (message) => {
      runs.push(message);
      return new Promise<void>((resolve) => (release = resolve));
    },
    steer: async () => {},
    snapshot: () => [],
    output: () => `answer: ${runs.at(-1)}`,
    abort: async () => release(),
    dispose: () => {},
    sendUpdate: () => {},
    ...overrides,
  };
  return { driver, runs, release: () => release() };
}

function saved(
  path: string,
  view: Partial<SavedThreadView> = {},
  extra: Partial<SavedThread> = {},
): SavedThread {
  const parent = path.slice(0, path.lastIndexOf("/"));
  return {
    view: {
      path,
      parent,
      owner: parent,
      type: "worker",
      state: "paused",
      task: "task",
      status: "Paused",
      createdAt: 0,
      ...view,
    },
    definition: workerType,
    ...extra,
  };
}

function fixture(extra: Partial<ManagerOptions> = {}) {
  const drivers = new Map<
    string,
    {
      options: DriverOptions;
      driver: AgentDriver;
      finish: () => void;
      steering: string[];
      messages: AgentMessage[];
      runs: string[];
      disposed: boolean;
    }
  >();
  const events: ThreadEvent[] = [];
  const env = forkEnvironment(undefined);
  const { createDriver: createOverride, ...rest } = extra;
  const makeDriver =
    createOverride ??
    (async (options: DriverOptions) => {
      let finish = () => {};
      const data = {
        options,
        driver: {} as AgentDriver,
        finish: () => finish(),
        steering: [] as string[],
        messages: [] as AgentMessage[],
        runs: [] as string[],
        disposed: false,
      };
      data.driver = {
        ...fakeForkSource(env.session, env.captured),
        prompt: async (message) => {
          data.runs.push(message);
          data.messages.push(user(message));
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
        steer: async (message) => {
          assert.ok(data.runs.length, "initial task must be prompted before steering");
          data.steering.push(message);
        },
        snapshot: () => data.messages,
        output: () => `answer: ${data.runs.at(-1)}`,
        abort: async () => {
          finish();
        },
        dispose: () => {
          data.disposed = true;
        },
        sendUpdate: (message) => {
          data.messages.push(user(message));
        },
      };
      drivers.set(options.path, data);
      return data.driver;
    });
  const manager = new ThreadManager({
    getType: (name) => ({ ...workerType, name }),
    toolsFor: () => [],
    onEvent: (event) => events.push(event),
    ...env.managerOptions,
    ...rest,
    createDriver: async (options) => {
      const driver = await makeDriver(options);
      // Every fake slot can be a fork source for nested spawns.
      if (driver.sessionFile === undefined) driver.sessionFile = env.session.file;
      if (!driver.getForkCapture) driver.getForkCapture = () => env.captured;
      return driver;
    },
  });
  return { manager, drivers, events, env };
}

test("spawn stamps the role pin on a fresh root so an async spawn reports its model immediately", async () => {
  const { manager } = fixture({
    roleModel: (role) => ({ model: `p/${role}`, thinkingLevel: "high" }),
  });
  const view = await manager.spawn("/root", {
    path: "/worker",
    type: "worker",
    task: "do work",
    description: "Check spawn stamping",
    wait: false,
  });
  assert.equal(view.model, "p/subagents");
  assert.equal(view.thinkingLevel, "high");
  assert.equal(view.state, "starting");
});

test("relative spawns fork only their lexical parent; absolute roots stay fresh", async () => {
  const { manager, drivers, env } = fixture();
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "do work",
    wait: false,
  });
  await tick();
  assert.deepEqual(drivers.get("/root/worker")!.options.fork, {
    captured: env.captured,
    parentSessionFile: env.session.file,
    parentLeafId: env.session.leafId,
  });
  // A single-segment absolute path is a fresh independent root, not a fork.
  await manager.spawn("/root", {
    path: "/k",
    type: "worker",
    task: "separate",
    wait: false,
  });
  await tick();
  assert.equal(drivers.get("/k")!.options.fork, undefined);
  // Nested relative spawns fork their immediate parent's live slot.
  await manager.spawn("/root", {
    path: "/k/l",
    type: "worker",
    task: "nested",
    wait: false,
  });
  await tick();
  assert.equal(
    drivers.get("/k/l")!.options.fork?.parentSessionFile,
    drivers.get("/k")!.driver.sessionFile,
  );
  assert.equal(drivers.get("/k/l")!.options.fork?.captured.sessionId, env.captured.sessionId);
  await assert.rejects(
    manager.spawn("/root/worker", {
      path: "/k/forbidden",
      type: "worker",
      task: "cross-tree",
    }),
    /descendants/,
  );
  await manager.shutdown();
});

test("pause stops without handback; completed and paused revive SAME driver", async () => {
  const { manager, drivers, events } = fixture();
  const waiting = manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "first",
  });
  await tick();
  const data = drivers.get("/root/worker")!;
  manager.pause("/root/worker", "need feedback");
  data.finish();
  const paused = await waiting;
  assert.equal(paused.state, "paused");
  assert.equal(paused.output, undefined);
  assert.equal(manager.output(paused.path), "");
  assert.ok(events.some((event) => event.kind === "settled" && event.thread.state === "paused"));
  await manager.steer("/root", paused.path, "second");
  await tick();
  data.finish();
  const completed = await manager.wait("/root", paused.path);
  assert.equal(completed.state, "completed");
  assert.equal(completed.output, "answer: second");
  assert.equal(completed.task, "first"); // Stable task label, independent of steering history.
  await manager.steer("/root", paused.path, "third");
  await tick();
  data.finish();
  await manager.wait("/root", paused.path);
  assert.match(data.runs[0]!, /lexical parent \(\/root\):\nfirst$/);
  assert.deepEqual(data.runs.slice(1), ["second", "third"]);
  assert.equal(drivers.size, 1);
  await manager.shutdown();
});

test("busy steering queues while progress stays nonfinal and goes to parent", async () => {
  const { manager, drivers, events } = fixture();
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "task",
    wait: false,
  });
  await manager.steer("/root", "worker", "more detail");
  assert.deepEqual(drivers.get("/root/worker")!.steering, ["more detail"]);
  manager.update("/root/worker", "halfway");
  assert.ok(events.some((event) => event.kind === "update" && event.recipient === "/root"));
  assert.equal(manager.get("worker").state, "running");
  await manager.shutdown();
});

test("concurrent steer after failed startup reserves one restart and queues the next", async () => {
  let rejectFirst!: (error: Error) => void;
  let attempts = 0;
  const steering: string[] = [];
  const { driver, runs, release } = gated({
    steer: async (message) => {
      assert.ok(runs.length, "restart must prompt before queued steering");
      steering.push(message);
    },
  });
  const { manager } = fixture({
    createDriver: async () =>
      ++attempts === 1
        ? new Promise<AgentDriver>((_resolve, reject) => (rejectFirst = reject))
        : driver,
  });

  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "first",
    wait: false,
  });
  await tick();
  const first = manager.steer("/root", "worker", "retry");
  const second = manager.steer("/root", "worker", "queued");
  rejectFirst(new Error("bad model"));
  await Promise.all([first, second]);
  await tick();
  assert.equal(attempts, 2);
  assert.deepEqual(runs, ["retry"]);
  assert.deepEqual(steering, ["queued"]);
  release();
  assert.equal((await manager.wait("/root", "worker")).output, "answer: retry");
  await manager.shutdown();
});

test("a nested fork reads the restored parent's file without reopening its driver", async () => {
  const parentCapture = testCapture({
    sessionId: "restored-parent",
    systemBytes: "RESTORED PARENT BYTES",
    toolOrder: ["read"],
  });
  const parentSession = createSessionFixture(undefined, {
    id: "restored-parent",
    extraLines: [forkCaptureLine(parentCapture)],
  });
  const created: DriverOptions[] = [];
  const { manager } = fixture({
    createDriver: async (options) => {
      created.push(options);
      return gated().driver;
    },
  });
  manager.restore([
    saved("/root/worker", {
      state: "completed",
      sessionFile: parentSession.file,
    }),
  ]);

  await manager.spawn("/root", {
    path: "worker/child",
    type: "worker",
    task: "nested",
    wait: false,
  });
  await tick();
  // No parent driver open: the fork source is the file's own fork_capture entry.
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.fork, {
    captured: parentCapture,
    parentSessionFile: parentSession.file,
    // The saved view never recorded a leaf, so the copy keeps the file's last
    // entry (an explicit null would mean "before the first entry").
    parentLeafId: undefined,
  });
  await manager.shutdown();
});

test("cancelling a wait or timing out does not stop detached child", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "task",
    wait: false,
  });
  await tick();
  const abort = new AbortController();
  const waiting = manager.wait("/root", "worker", undefined, abort.signal);
  abort.abort();
  await assert.rejects(waiting, /Waiting cancelled/);
  assert.equal((await manager.wait("/root", "worker", 0)).state, "running");
  drivers.get("/root/worker")!.finish();
  assert.equal((await manager.wait("/root", "worker")).state, "completed");
  await manager.shutdown();
});

test("stopping a settled child preserves its final answer", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "task",
    wait: false,
  });
  await tick();
  drivers.get("/root/worker")!.finish();
  const completed = await manager.wait("/root", "worker");
  assert.equal(completed.state, "completed");
  assert.ok(completed.output, "the finished child has an answer to lose");

  const after = await manager.stop("/root", "worker");
  assert.equal(after.state, "completed", "a settled thread is not re-stopped");
  assert.equal(after.output, completed.output, "the final answer survives");
  assert.equal(manager.get("/root/worker").output, completed.output);
  await manager.shutdown();
});

test("stop cascades but retains sessions, and children cannot wait on ancestors", async () => {
  const { manager, drivers } = fixture({ maxLevels: 4 });
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "parent",
    wait: false,
  });
  await tick();
  await manager.spawn("/root/worker", {
    path: "child",
    type: "worker",
    task: "child",
    wait: false,
  });
  await tick();
  await manager.spawn("/root/worker", {
    path: "finished",
    type: "worker",
    task: "finished",
    wait: false,
  });
  await tick();
  drivers.get("/root/worker/finished")!.finish();
  await manager.wait("/root", "/root/worker/finished");
  await assert.rejects(manager.wait("/root/worker/child", "/root/worker"), /descendants/);
  await assert.rejects(manager.stop("/root/worker", "/root/worker"), /descendants/);
  assert.equal((await manager.stop("/root", "worker")).state, "stopped");
  assert.equal(manager.get("/root/worker/child").state, "stopped");
  assert.equal(manager.get("/root/worker/finished").state, "completed");
  await assert.rejects(
    manager.steer("/root", "worker/finished", "continue finished"),
    /stopped ancestor/,
  );
  await assert.rejects(
    manager.spawn("/root", {
      path: "worker/finished/new",
      type: "worker",
      task: "work",
      wait: false,
    }),
    /stopped ancestor/,
  );
  assert.equal(drivers.get("/root/worker")!.disposed, false);
  await manager.steer("/root", "worker", "continue");
  await tick();
  drivers.get("/root/worker")!.finish();
  assert.equal((await manager.wait("/root", "worker")).state, "completed");
  await manager.shutdown();
  assert.equal(drivers.get("/root/worker")!.disposed, true);
});

test("a user stop never records the abort rejection as an error", async () => {
  let rejectPrompt: ((error: Error) => void) | undefined;
  const env = forkEnvironment(undefined);
  const manager = new ThreadManager({
    getType: (name) => ({ ...workerType, name }),
    toolsFor: () => [],
    ...env.managerOptions,
    createDriver: async () => ({
      ...fakeForkSource(env.session, env.captured),
      // The real runtime rejects prompt() after abort; the gated fixture resolves,
      // which is why this needs its own driver.
      prompt: () =>
        new Promise<void>((_resolve, reject) => {
          rejectPrompt = reject;
        }),
      steer: async () => {},
      snapshot: () => [],
      output: () => "",
      abort: async () => rejectPrompt?.(new Error("Subagent run aborted")),
      dispose: () => {},
      sendUpdate: () => {},
    }),
  });
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  for (let step = 0; step < 50 && manager.get("/root/worker").state !== "running"; step++)
    await tick();
  assert.equal(manager.get("/root/worker").state, "running");
  const stopped = await manager.stop("/root", "worker");
  assert.equal(stopped.state, "stopped");
  assert.equal(stopped.error, undefined, "the abort rejection is not a failure report");
  assert.equal(stopped.output, undefined);
  await manager.shutdown();
});

test("duplicate concurrent spawn is rejected and concurrency/depth limits apply", async () => {
  const { manager } = fixture({ maxConcurrent: 1, maxDepth: 1 });
  const results = await Promise.allSettled([
    manager.spawn("/root", {
      path: "worker",
      type: "worker",
      task: "task",
      wait: false,
    }),
    manager.spawn("/root", {
      path: "worker",
      type: "worker",
      task: "task",
      wait: false,
    }),
  ]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  await assert.rejects(
    manager.spawn("/root", {
      path: "other",
      type: "worker",
      task: "task",
      wait: false,
    }),
    /Concurrent/,
  );
  await assert.rejects(
    manager.spawn("/root", {
      path: "worker/child",
      type: "worker",
      task: "task",
      wait: false,
    }),
    /depth/,
  );
  await manager.shutdown();
});

test("restoring a registry written by the file-based schema resumes with a usable spec", async () => {
  const first = fixture();
  await first.manager.spawn("/root", {
    path: "legacy",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const saved = first.manager.saved();
  await first.manager.shutdown();

  // Older versions stored a Markdown-derived definition: no tools/skills/role.
  const legacy = {
    ...saved[0]!,
    view: { ...saved[0]!.view, type: "architect" },
    definition: {
      name: "architect",
      description: "Legacy planner",
      systemPrompt: "Plan things.",
      modelSuggestions: ["something"],
    } as unknown as ReturnType<typeof testSpec>,
  };
  const second = fixture({
    getType: () => {
      throw new Error("architect was removed");
    },
  });
  second.manager.restore([legacy]);
  const restored = second.manager.saved()[0]!;
  assert.equal(restored.definition.name, "architect");
  assert.deepEqual(restored.definition.tools, []);
  assert.equal(restored.definition.role, "subagents");
  assert.equal(restored.definition.systemPrompt, "Plan things.");
  // Resuming re-creates the driver from the normalized spec instead of failing on undefined.
  await second.manager.steer("/root", "legacy", "resume");
  await tick();
  assert.deepEqual(second.drivers.get("/root/legacy")!.options.type.tools, []);
  second.drivers.get("/root/legacy")!.finish();
  await second.manager.wait("/root", "legacy");
  await second.manager.shutdown();
});

test("restore keeps a spec's contextFiles so the resumed driver still loads rule files", async () => {
  const inheriting = testSpec("worker", { contextFiles: true });
  const first = fixture({ getType: () => inheriting });
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const saved = first.manager.saved();
  // The stored side is complete: saved() clones the definition verbatim.
  assert.equal(saved[0]!.definition.contextFiles, true);
  await first.manager.shutdown();

  const second = fixture({ getType: () => inheriting });
  second.manager.restore(saved);
  const restored = second.manager.saved()[0]!;
  assert.equal(restored.definition.contextFiles, true);
  await second.manager.steer("/root", "worker", "resume");
  await tick();
  // ensureDriver hands the normalized definition to the driver; a dropped
  // field would resume with noContextFiles: true instead.
  assert.equal(second.drivers.get("/root/worker")!.options.type.contextFiles, true);
  second.drivers.get("/root/worker")!.finish();
  await second.manager.wait("/root", "worker");
  await second.manager.shutdown();
});

test("restore keeps a spec's skills whitelist so the resumed driver can inherit them", async () => {
  const inheriting = testSpec("worker", { skills: ["probe-skill"] });
  const first = fixture({ getType: () => inheriting });
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const saved = first.manager.saved();
  assert.deepEqual(saved[0]!.definition.skills, ["probe-skill"]);
  await first.manager.shutdown();

  const second = fixture({ getType: () => inheriting });
  second.manager.restore(saved);
  assert.deepEqual(second.manager.saved()[0]!.definition.skills, ["probe-skill"]);
  await second.manager.steer("/root", "worker", "resume");
  await tick();
  // The registry is JSON, so a normalization that dropped the key would resume
  // with no skills at all.
  assert.deepEqual(second.drivers.get("/root/worker")!.options.type.skills, ["probe-skill"]);
  second.drivers.get("/root/worker")!.finish();
  await second.manager.wait("/root", "worker");
  await second.manager.shutdown();
});

test("save/restore retains definition snapshot and reopens JSONL on resume", async () => {
  const first = fixture();
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const saved = first.manager.saved();
  await first.manager.shutdown();

  const second = fixture();
  assert.throws(
    () => second.manager.restore([{ ...saved[0], view: { ...saved[0].view, parent: "/wrong" } }]),
    /Invalid saved parent/,
  );
  assert.deepEqual(second.manager.list(), []); // Restore is atomic on corrupt registries.
  second.manager.restore(saved);
  assert.equal(second.manager.get("worker").state, "paused");
  assert.match(second.manager.get("worker").status, /Interrupted/);
  await second.manager.spawn("/root", {
    path: "worker/child",
    type: "worker",
    task: "nested",
    wait: false,
  });
  // A fork without a session file is not restorable and is omitted; once the
  // driver reports one, the marker persists.
  const premature = second.manager.saved();
  assert.equal(
    premature.some((thread) => thread.view.path === "/root/worker/child"),
    false,
  );
  await tick();
  const pending = second.manager.saved();
  const pendingChild = pending.find((thread) => thread.view.path === "/root/worker/child");
  assert.ok(pendingChild);
  assert.equal(pendingChild.fork, true);
  await second.manager.shutdown();

  const third = fixture();
  third.manager.restore(pending);
  await third.manager.deliver("/root/worker", "child progress while parent is unopened");
  assert.equal(third.drivers.get("/root/worker")!.messages.at(-1)?.role, "user");
  assert.match(JSON.stringify(third.drivers.get("/root/worker")!.messages), /child progress/);
  await third.manager.transcript("/root", "worker/child");
  const restoredChild = third.drivers.get("/root/worker/child")!;
  assert.equal(restoredChild.options.sessionFile, pendingChild.view.sessionFile);
  assert.ok(restoredChild.options.fork, "restored fork replays its capture");
  assert.equal(restoredChild.options.fork.parentSessionFile, pendingChild.view.sessionFile);
  await third.manager.steer("/root", "worker", "resume");
  await tick();
  assert.equal(third.drivers.get("/root/worker")!.options.sessionFile, saved[0].view.sessionFile);
  await third.manager.steer("/root", "worker/child", "resume child");
  await tick();
  assert.ok(third.drivers.get("/root/worker/child")!.options.fork);
  third.drivers.get("/root/worker/child")!.finish();
  await third.manager.wait("/root", "worker/child");
  third.drivers.get("/root/worker")!.finish();
  await third.manager.wait("/root", "worker");
  await third.manager.shutdown();
});

test("retained thread resumes its saved definition even after the type is removed", async () => {
  const original = testSpec("worker", {
    description: "Legacy worker",
    tools: ["read", "agent_update", "agent_pause"],
  });
  const first = fixture({ getType: () => original });
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const snapshot = first.manager.saved();
  await first.manager.shutdown();

  const second = fixture({
    getType: () => {
      throw new Error("worker is no longer bundled");
    },
  });
  second.manager.restore(snapshot);
  await second.manager.steer("/root", "worker", "continue");
  await tick();
  const driver = second.drivers.get("/root/worker")!;
  assert.deepEqual(driver.options.type, original);
  assert.deepEqual(second.manager.saved()[0].definition, original);
  assert.equal(driver.options.sessionFile, snapshot[0].view.sessionFile);
  driver.finish();
  assert.equal((await second.manager.wait("/root", "worker")).state, "completed");
  await second.manager.shutdown();
});

test("a saved definition keeps `tools: true` distinct from an empty allowlist", async () => {
  const whole = testSpec("worker", { description: "Whole-set worker", tools: true });
  const first = fixture({ getType: () => whole });
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const snapshot = first.manager.saved();
  await first.manager.shutdown();
  // The registry serializer is JSON, and `true` survives it as itself: the whole-set
  // whitelist must not come back as "no tools".
  const serialized = JSON.parse(JSON.stringify(snapshot)) as typeof snapshot;
  assert.equal(serialized[0]!.definition.tools, true);

  const live = fixture({ getType: () => whole });
  live.manager.restore(serialized);
  assert.equal(live.manager.saved()[0]!.definition.tools, true);
  await live.manager.shutdown();

  // A record that never carried the field allows nothing. No live spec is consulted,
  // so the fail-closed outcome does not depend on the roster still existing.
  const { tools: _dropped, ...withoutTools } = serialized[0]!.definition;
  const orphaned = fixture({
    getType: () => {
      throw new Error("worker was removed");
    },
  });
  orphaned.manager.restore([{ ...serialized[0]!, definition: withoutTools }]);
  assert.deepEqual(orphaned.manager.saved()[0]!.definition.tools, []);
  await orphaned.manager.shutdown();

  // An explicitly empty allowlist survives as itself.
  const explicit = fixture({ getType: () => whole });
  explicit.manager.restore([
    { ...serialized[0]!, definition: { ...serialized[0]!.definition, tools: [] } },
  ]);
  assert.deepEqual(explicit.manager.saved()[0]!.definition.tools, []);
  await explicit.manager.shutdown();
});

test("startup failure returns a failed thread and does not reject spawn", async () => {
  const { manager } = fixture({
    createDriver: async () => {
      throw new Error("bad model");
    },
  });
  const result = await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "task",
  });
  assert.equal(result.state, "failed");
  assert.equal(result.error, "bad model");
  await manager.shutdown();
});

test("partial usage is live-only; final usage persists and elapsed freezes across runs", async () => {
  let run = 0;
  let releaseFinal = () => {};
  let emitPartialDone = () => {};
  const { manager, events } = fixture({
    createDriver: async (options) =>
      gated({
        prompt: async () => {
          if (++run === 1) {
            options.onEvent({
              kind: "usage",
              inputTokens: 11,
              outputTokens: 2,
              costUsd: 0.01,
              partial: true,
            });
            await new Promise<void>((resolve) => (emitPartialDone = resolve));
            options.onEvent({
              kind: "usage",
              inputTokens: 15,
              outputTokens: 4,
              costUsd: 0.02,
            });
            await new Promise<void>((resolve) => (releaseFinal = resolve));
            return;
          }
          options.onEvent({
            kind: "usage",
            inputTokens: 21,
            outputTokens: 7,
            costUsd: 0.03,
          });
        },
        abort: async () => {
          emitPartialDone();
          releaseFinal();
        },
      }).driver,
  });

  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  const live = manager.get("worker");
  assert.equal(live.inputTokens, 11);
  assert.equal(live.costUsd, 0.01);
  assert.equal(typeof live.startedAt, "number");
  assert.ok(events.some((event) => event.kind === "metrics" && event.thread.inputTokens === 11));
  const persisted = manager.saved()[0].view;
  assert.equal(persisted.inputTokens, 0);
  assert.equal(persisted.costUsd, undefined);
  assert.equal(Object.hasOwn(persisted, "startedAt"), false);

  emitPartialDone();
  await tick();
  assert.equal(manager.saved()[0].view.inputTokens, 15);
  assert.equal(manager.saved()[0].view.costUsd, 0.02);
  await delay(20);
  releaseFinal();
  const completed = await manager.wait("/root", "worker");
  assert.equal(completed.startedAt, undefined);
  assert.equal(completed.outputTokens, 4);
  assert.ok((completed.elapsedMs ?? 0) >= 20);
  const frozen = completed.elapsedMs!;
  await delay(20);
  assert.equal(manager.get("worker").elapsedMs, frozen);

  await manager.steer("/root", "worker", "continue");
  await tick();
  const resumed = await manager.wait("/root", "worker");
  assert.equal(resumed.inputTokens, 21);
  assert.equal(resumed.costUsd, 0.03);
  assert.ok((resumed.elapsedMs ?? 0) >= frozen);
  const snapshot = manager.saved();
  await manager.shutdown();

  const restored = fixture();
  restored.manager.restore(snapshot);
  await delay(20);
  assert.equal(restored.manager.get("worker").elapsedMs, snapshot[0].view.elapsedMs);
  assert.equal(restored.manager.get("worker").inputTokens, 21);
  assert.equal(restored.manager.get("worker").costUsd, 0.03);
  assert.equal(restored.manager.get("worker").startedAt, undefined);
  await restored.manager.shutdown();
});

test("restore defaults missing metrics to zero and resumed usage adds to saved totals", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const [view, expected] of [
    [{}, { elapsedMs: 0, inputTokens: 4, outputTokens: 2 }],
    [
      { elapsedMs: 80, inputTokens: 10, outputTokens: 3, costUsd: 0.05 },
      { elapsedMs: 80, inputTokens: 14, outputTokens: 5 },
    ],
  ] as const) {
    let emit = () => {};
    const { manager } = fixture({
      createDriver: async (options) =>
        gated({
          prompt: async () => {
            emit = () =>
              options.onEvent({
                kind: "usage",
                inputTokens: 4,
                outputTokens: 2,
                costUsd: 0.01,
              });
          },
        }).driver,
    });
    manager.restore([saved("/root/worker", { sessionFile: "/tmp/legacy.jsonl", ...view })]);
    assert.equal(manager.get("worker").inputTokens, view.inputTokens ?? 0);
    assert.equal(manager.get("worker").elapsedMs, view.elapsedMs ?? 0);
    await manager.steer("/root", "worker", "resume");
    await tick();
    emit();
    const thread = manager.get("worker");
    assert.equal(thread.inputTokens, expected.inputTokens);
    assert.equal(thread.outputTokens, expected.outputTokens);
    assert.ok(Math.abs(thread.costUsd! - (("costUsd" in view ? view.costUsd : 0) + 0.01)) < 1e-10);
    assert.equal(manager.saved()[0].view.costUsd, thread.costUsd);
    assert.equal(manager.saved()[0].view.inputTokens, expected.inputTokens);
    assert.equal(thread.elapsedMs, expected.elapsedMs);
    await manager.shutdown();
  }
});

test("scoped observation attaches while starting, persists no deltas, and disposes independently", async () => {
  let open!: (driver: AgentDriver) => void;
  let created = 0;
  let detached = 0;
  let aborts = 0;
  const events: ThreadEvent[] = [];
  const messages: AgentMessage[] = [user("parent")];
  const channel = new TranscriptChannel(() => messages, 1);
  const worker = gated({
    snapshot: () => structuredClone(messages),
    observeTranscript: (listener) => {
      const observation = channel.observe(listener);
      return {
        snapshot: observation.snapshot,
        unsubscribe: () => {
          detached++;
          observation.unsubscribe();
        },
      };
    },
    abort: async () => {
      aborts++;
      worker.release();
    },
    dispose: () => channel.dispose(),
  });
  const env = forkEnvironment(undefined);
  const manager = new ThreadManager({
    getType: () => workerType,
    toolsFor: () => [],
    onEvent: (event) => events.push(event),
    ...env.managerOptions,
    createDriver: async () => {
      created++;
      return {
        ...fakeForkSource(env.session, env.captured),
        ...(await new Promise<AgentDriver>((resolve) => (open = resolve))),
      };
    },
  });
  await manager.spawn("/root", {
    path: "child",
    type: "worker",
    task: "work",
    wait: false,
  });
  const updates: TranscriptSnapshot[] = [];
  const first = await manager.scope("/root").observeTranscript!("child", (snapshot) =>
    updates.push(snapshot),
  );
  const second = await manager.scope("/root").observeTranscript!("child", () => {});
  assert.equal(first.snapshot.thread?.state, "starting");
  assert.equal(first.snapshot.generation, 0);
  assert.equal(first.snapshot.assistant, null);
  await tick();
  assert.equal(created, 1, "inspection reuses startup initialization");
  open(worker.driver);
  await tick();
  assert.equal(updates.at(-1)?.thread?.state, "running");
  assert.equal(updates.at(-1)?.generation, 1);
  const persistedEvents = events.length;
  const beforeRevision = updates.at(-1)!.revision;
  channel.accept({
    type: "tool_execution_start",
    toolCallId: "tool",
    toolName: "read",
    args: {},
  });
  channel.accept({
    type: "tool_execution_update",
    toolCallId: "tool",
    toolName: "read",
    args: {},
    partialResult: { content: [{ type: "text", text: "streaming" }] },
  });
  assert.equal(
    events.length,
    persistedEvents,
    "stream events never enter persisted manager events",
  );
  assert.equal(updates.at(-1)?.tools[0]?.state, "running");
  assert.ok(updates.at(-1)!.revision > beforeRevision);
  first.unsubscribe();
  assert.equal(detached, 0, "other observer keeps shared subscription alive");
  const firstCount = updates.length;
  channel.accept({
    type: "tool_execution_end",
    toolCallId: "tool",
    toolName: "read",
    result: {},
    isError: false,
  });
  assert.equal(updates.length, firstCount);
  second.unsubscribe();
  second.unsubscribe();
  assert.equal(detached, 1, "unsubscribe is idempotent");
  assert.equal(aborts, 0, "closing observers never aborts the worker");
  const reopened = await manager.scope("/root").observeTranscript!("child", (snapshot) =>
    updates.push(snapshot),
  );
  assert.equal(
    reopened.snapshot.tools[0]?.state,
    "completed",
    "reopening uses retained midstream driver state",
  );
  await manager.shutdown();
  assert.equal(detached, 2, "shutdown detaches before disposing the driver");
  const count = updates.length;
  channel.accept({ type: "agent_settled", aborted: false });
  assert.equal(updates.length, count);
  await assert.rejects(
    manager.scope("/root").observeTranscript!("child", () => {}),
    /shut down/,
  );
});

test("restored transcript observation is read-only and enforces scope", async () => {
  const { manager, drivers } = fixture();
  manager.restore([
    saved("/root/a", { state: "completed", sessionFile: "/tmp/a.jsonl" }),
    saved("/root/b", { state: "paused", sessionFile: "/tmp/b.jsonl" }),
  ]);
  const observation = await manager.scope("/root").observeTranscript!("a", () => {});
  assert.equal(observation.snapshot.thread?.state, "completed");
  assert.equal(observation.snapshot.generation, 1);
  assert.deepEqual(drivers.get("/root/a")?.runs, [], "read-only loading never prompts");
  assert.deepEqual(drivers.get("/root/a")?.steering, []);
  await assert.rejects(
    manager.scope("/root/a").observeTranscript!("/root/b", () => {}),
    /descendants/,
  );
  await assert.rejects(
    manager.scope("/root").observeTranscript!("/root", () => {}),
    /not a child/,
  );
  await assert.rejects(
    manager.scope("/root").observeTranscript!("missing", () => {}),
    /Unknown thread/,
  );
  observation.unsubscribe();
  await manager.shutdown();
});

test("reap frees retained slots, disposes drivers, and removes durable records", async () => {
  const { manager, drivers } = fixture({ maxThreads: 1 });
  await manager.spawn("/root", {
    path: "old",
    type: "worker",
    task: "old",
    wait: false,
  });
  await tick();
  drivers.get("/root/old")!.finish();
  await manager.wait("/root", "old");
  await assert.rejects(
    manager.spawn("/root", {
      path: "new",
      type: "worker",
      task: "new",
      wait: false,
    }),
    /Total thread limit/,
  );
  assert.deepEqual(manager.reap(), ["/root/old"]);
  assert.equal(drivers.get("/root/old")!.disposed, true);
  assert.deepEqual(manager.saved(), []);
  assert.throws(() => manager.get("/root/old"), /Unknown thread/);
  assert.deepEqual(manager.reap(), []);
  await manager.spawn("/root", {
    path: "new",
    type: "worker",
    task: "new",
    wait: false,
  });
  assert.deepEqual(manager.reap(), [], "running agents survive");
  await manager.shutdown();
});

test("reap preserves non-completed threads and their completed ancestors", async () => {
  const { manager } = fixture();
  manager.restore([
    saved("/root/parent", { state: "completed", createdAt: 1 }),
    saved("/root/parent/done", { state: "completed", createdAt: 2 }),
    saved("/root/parent/paused", { state: "paused" }),
    saved("/root/stopped", { state: "stopped" }),
    saved("/root/failed", { state: "failed" }),
    saved("/root/newer", { state: "completed", createdAt: 10 }),
    saved("/root/older", { state: "completed", createdAt: 0 }),
    saved("/root/tree", { state: "completed", createdAt: 3 }),
    saved("/root/tree/child", { state: "completed", createdAt: 4 }),
  ]);
  assert.deepEqual(manager.reap(), [
    "/root/older",
    "/root/parent/done",
    "/root/tree",
    "/root/tree/child",
    "/root/newer",
  ]);
  assert.deepEqual(
    manager.list().map((thread) => thread.path),
    ["/root/parent", "/root/parent/paused", "/root/stopped", "/root/failed"],
  );
  await manager.shutdown();
});

test("reap keeps completed children available to an active parent", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "parent",
    type: "worker",
    task: "parent",
    wait: false,
  });
  await tick();
  await manager.spawn("/root/parent", {
    path: "child",
    type: "worker",
    task: "child",
    wait: false,
  });
  await tick();
  drivers.get("/root/parent/child")!.finish();
  await manager.wait("/root", "/root/parent/child");
  assert.deepEqual(manager.reap(), []);
  drivers.get("/root/parent")!.finish();
  await manager.wait("/root", "parent");
  assert.deepEqual(manager.reap(), ["/root/parent", "/root/parent/child"]);
  await manager.shutdown();
});

test("reap preview is read-only and excludes agents completed after confirmation started", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "old",
    type: "worker",
    task: "old",
    wait: false,
  });
  await manager.spawn("/root", {
    path: "new",
    type: "worker",
    task: "new",
    wait: false,
  });
  await tick();
  drivers.get("/root/old")!.finish();
  await manager.wait("/root", "old");
  const candidates = manager.reapCandidates();
  assert.deepEqual(candidates, ["/root/old"]);
  assert.equal(drivers.get("/root/old")!.disposed, false);
  assert.equal(manager.saved().length, 2);
  drivers.get("/root/new")!.finish();
  await manager.wait("/root", "new");
  assert.deepEqual(manager.reap(candidates), ["/root/old"]);
  assert.equal(manager.get("/root/new").state, "completed");
  await manager.shutdown();
});

test("confirmed reap revalidates resumed descendants and preserves their ancestors", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "parent",
    type: "worker",
    task: "parent",
    wait: false,
  });
  await tick();
  await manager.spawn("/root/parent", {
    path: "child",
    type: "worker",
    task: "child",
    wait: false,
  });
  await tick();
  drivers.get("/root/parent/child")!.finish();
  await manager.wait("/root", "/root/parent/child");
  drivers.get("/root/parent")!.finish();
  await manager.wait("/root", "parent");
  const candidates = manager.reapCandidates();
  assert.equal(candidates.length, 2);
  await manager.steer("/root", "/root/parent/child", "Continue");
  assert.deepEqual(manager.reap(candidates), []);
  assert.equal(manager.list().length, 2);
  await manager.shutdown();
});

test("shutdown awaits asynchronous driver disposal", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let entered!: () => void;
  const disposing = new Promise<void>((resolve) => (entered = resolve));
  const { driver } = gated({
    async dispose() {
      entered();
      await gate;
    },
  });
  const { manager } = fixture({ createDriver: async () => driver });
  await manager.spawn("/root", {
    path: "cleanup",
    type: "worker",
    task: "work",
    wait: false,
  });
  await tick();
  let finished = false;
  const shutdown = manager.shutdown().then(() => {
    finished = true;
  });
  await disposing;
  await tick();
  assert.equal(finished, false, "cleanup runs before shutdown resolves");
  release();
  await shutdown;
  assert.equal(finished, true);
});

test("child diagnostics are attributed to lexical parents and exposed in agent_status", async () => {
  const { manager, drivers, events } = fixture();
  try {
    await manager.spawn("/root", {
      path: "worker",
      type: "worker",
      task: "work",
      wait: false,
    });
    await tick();
    const diagnostic = {
      level: "error" as const,
      message: "Classifier unavailable",
      source: "decisions",
    };
    drivers.get("/root/worker")!.options.onEvent({ kind: "diagnostic", diagnostic });
    assert.deepEqual(manager.scope("/root").get("worker").diagnostics, [diagnostic]);
    const report = events.find((e) => e.kind === "diagnostic");
    assert.ok(report && report.kind === "diagnostic");
    assert.equal(report.recipient, "/root");
    assert.equal(report.thread.path, "/root/worker");
    // Reports do not replace status or leak into durable registry snapshots.
    assert.notEqual(manager.get("worker").status, diagnostic.message);
    assert.equal("diagnostics" in manager.saved()[0]!.view, false);
    await manager.spawn("/root", {
      path: "/root/worker/nested",
      type: "worker",
      task: "nested",
      wait: false,
    });
    await tick();
    drivers.get("/root/worker/nested")!.options.onEvent({ kind: "diagnostic", diagnostic });
    const nested = events.filter((e) => e.kind === "diagnostic").at(-1)!;
    assert.ok(nested.kind === "diagnostic");
    assert.equal(nested.recipient, "/root/worker");
  } finally {
    await manager.shutdown();
  }
});

test("a spawn description is stored, persisted and survives restore", async () => {
  const first = fixture();
  await first.manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "Investigate the flaky test",
    description: "Probe flaky test",
    wait: false,
  });
  await tick();
  assert.equal(first.manager.get("worker", "/root").description, "Probe flaky test");
  const saved = first.manager.saved();
  assert.equal(saved[0]!.view.description, "Probe flaky test");
  await first.manager.shutdown();

  const second = fixture();
  second.manager.restore(saved);
  assert.equal(second.manager.get("worker", "/root").description, "Probe flaky test");
  await second.manager.shutdown();
});

test("registries saved before descriptions restore without one", async () => {
  const { manager } = fixture();
  manager.restore([saved("/root/worker")]);
  assert.equal(manager.get("worker", "/root").description, undefined);
  await manager.shutdown();
});

test("onStart fires synchronously with the canonical view before a blocking wait resolves", async () => {
  const { manager, drivers } = fixture();
  const seen: string[] = [];
  const pending = manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "do work",
    onStart: (view) => seen.push(view.path),
  });
  assert.deepEqual(seen, ["/root/worker"], "onStart runs before the blocking wait resolves");
  await tick();
  const data = drivers.get("/root/worker");
  assert.ok(data, "driver exists once startup registers it");
  data.finish();
  const view = await pending;
  assert.equal(view.state, "completed");
  assert.equal(view.path, "/root/worker");
  await manager.shutdown();
});

test("non-root callers may spawn only their immediate children", async () => {
  const { manager } = fixture();
  await manager.spawn("/root", { path: "/a", type: "worker", task: "parent", wait: false });
  await tick();
  await manager.spawn("/a", { path: "b", type: "worker", task: "immediate child", wait: false });
  await tick();
  await assert.rejects(
    manager.spawn("/a", {
      path: "b/c",
      type: "worker",
      task: "nested beyond immediate children",
    }),
    /immediate children/,
  );
  // /root may nest under an existing thread when a non-root caller cannot.
  await manager.spawn("/root", { path: "k", type: "worker", task: "intermediate", wait: false });
  await tick();
  await manager.spawn("/root", {
    path: "/root/k/leaf",
    type: "worker",
    task: "root nests",
    wait: false,
  });
  await tick();
  await manager.shutdown();
});

test("spawn stamps a per-spec prompt variant onto the child's definition", async () => {
  const { manager, drivers } = fixture();
  await manager.spawn("/root", {
    path: "/angle",
    type: "worker",
    task: "single-angle pass",
    wait: false,
    systemPrompt: "ANGLE PROMPT",
  });
  await tick();
  assert.equal(drivers.get("/angle")!.options.type.systemPrompt, "ANGLE PROMPT");
  // Without an override the child keeps the spec's static prompt, and the
  // stamped variant never leaks into the next child of the same spec.
  await manager.spawn("/root", {
    path: "/combined",
    type: "worker",
    task: "combined pass",
    wait: false,
  });
  await tick();
  assert.equal(drivers.get("/combined")!.options.type.systemPrompt, workerType.systemPrompt);
});
