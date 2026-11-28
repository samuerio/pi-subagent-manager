import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { testSpec } from "./helpers/spec.ts";
import {
  createSessionFixture,
  fakeForkSource,
  forkCaptureLine,
  forkEnvironment,
  testCapture,
} from "./helpers/fork.ts";
import { ThreadManager } from "../src/orch/manager.ts";
import { ForkIneligibleError } from "../src/orch/eligibility.ts";
import type { AgentDriver, DriverOptions, ManagerOptions, SavedThread } from "../src/types.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const worker = (name = "worker") =>
  testSpec(name, {
    description: "Fork spawn test worker",
    systemPrompt: "WORKER ROLE CONTRACT",
    tools: [],
  });

interface CreatedDriver {
  options: DriverOptions;
  promptCalls: string[];
}

/**
 * Manager fixture with the true-fork stubs installed. `createDriver` is
 * replaceable so tests can gate driver startup or assert on the fork descriptor.
 */
function fixture(t: TestContext, options: Partial<ManagerOptions> = {}, fork = forkEnvironment(t)) {
  const created: CreatedDriver[] = [];
  const baseOptions: ManagerOptions = {
    getType: (name) => worker(name),
    toolsFor: () => [],
    ...fork.managerOptions,
    createDriver: async (input) => {
      const promptCalls: string[] = [];
      created.push({ options: input, promptCalls });
      return {
        sessionFile: fork.session.file,
        prompt: async (message) => {
          promptCalls.push(message);
        },
        steer: async () => {},
        snapshot: () => [],
        output: () => "done",
        abort: async () => {},
        dispose: () => {},
        sendUpdate: () => {},
      };
    },
    ...options,
  };
  const manager = new ThreadManager(baseOptions);
  t.after(() => manager.shutdown());
  return { manager, created, fork };
}

const ineligible = (reason: string) => (error: unknown) => {
  assert.ok(error instanceof ForkIneligibleError, `expected ForkIneligibleError, got ${error}`);
  assert.equal((error as ForkIneligibleError).reason, reason);
  return true;
};

test("a relative-path spawn forks the main conversation and stamps the captured identity", async (t) => {
  let rootInputCalls = 0;
  const env = forkEnvironment(t);
  const { manager, created } = fixture(
    t,
    {
      rootForkInputs: () => {
        rootInputCalls++;
        return env.inputs;
      },
    },
    env,
  );
  const view = await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "do the work",
    wait: false,
  });
  await tick();

  assert.equal(rootInputCalls, 1);
  assert.equal(view.model, "fork-test/offline");
  assert.equal(view.thinkingLevel, "low");
  assert.equal(created.length, 1);
  const { options, promptCalls } = created[0]!;
  assert.deepEqual(options.fork, {
    captured: env.captured,
    parentSessionFile: env.session.file,
    parentLeafId: env.session.leafId,
  });
  // The child starts a new file by forkFrom; it does not resume the parent file.
  assert.equal(options.sessionFile, undefined);
  // The first prompt is the identity tail, not the bare task.
  assert.equal(promptCalls.length, 1);
  assert.match(promptCalls[0]!, /Your thread path is \/root\/worker/);
  assert.match(promptCalls[0]!, /WORKER ROLE CONTRACT/);
  assert.match(promptCalls[0]!, /do the work/);
  assert.notEqual(promptCalls[0], "do the work");
});

test("a single-segment absolute path stays a fresh root and never consults fork inputs", async (t) => {
  let rootInputCalls = 0;
  const env = forkEnvironment(t);
  const { manager, created } = fixture(
    t,
    {
      roleModel: () => ({ model: "pin/main", thinkingLevel: "high" }),
      rootForkInputs: () => {
        rootInputCalls++;
        return env.inputs;
      },
    },
    env,
  );
  const view = await manager.spawn("/root", {
    path: "/solo",
    type: "worker",
    task: "fresh task",
    wait: false,
  });
  await tick();

  assert.equal(rootInputCalls, 0);
  assert.equal(view.model, "pin/main");
  assert.equal(view.thinkingLevel, "high");
  assert.equal(created[0]!.options.fork, undefined);
  assert.deepEqual(created[0]!.promptCalls, ["fresh task"]);
});

test("a spawn without rootForkInputs is refused before any thread state exists", async (t) => {
  const env = forkEnvironment(t);
  const { manager, created } = fixture(
    t,
    {
      rootForkInputs: undefined,
    },
    env,
  );
  await assert.rejects(
    manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false }),
    ineligible("no-capture"),
  );
  assert.deepEqual(manager.list(), []);
  assert.equal(created.length, 0);
});

test("an uncaptured main conversation and a session-less parent fail with distinct reasons", async (t) => {
  // No capture: the parent never sent a parsable request.
  const env = forkEnvironment(t);
  {
    const { manager, created } = fixture(
      t,
      {
        rootForkInputs: () => ({ ...env.inputs, captured: undefined }),
      },
      env,
    );
    await assert.rejects(
      manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false }),
      ineligible("no-capture"),
    );
    assert.equal(created.length, 0);
    await manager.shutdown();
  }
  // Capture present but --no-session leaves no fork source.
  {
    const { manager, created } = fixture(
      t,
      {
        rootForkInputs: () => ({ ...env.inputs, sessionFile: undefined }),
      },
      env,
    );
    await assert.rejects(
      manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false }),
      ineligible("no-parent-file"),
    );
    assert.equal(created.length, 0);
    await manager.shutdown();
  }
});

test("a capture leaf off the live branch is refused as session-mismatch", async (t) => {
  const env = forkEnvironment(t);
  const { manager, created } = fixture(
    t,
    {
      rootForkInputs: () => ({
        ...env.inputs,
        captured: testCapture({ captureLeafId: "ghost-leaf" }),
      }),
    },
    env,
  );
  await assert.rejects(
    manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false }),
    ineligible("session-mismatch"),
  );
  assert.equal(created.length, 0);
});

test("a capture from another session id forks when its leaf is on this branch", async (t) => {
  const env = forkEnvironment(t);
  const stale = testCapture({
    sessionId: "session-that-produced-the-bytes",
    captureLeafId: env.session.leafId,
  });
  const { manager, created } = fixture(
    t,
    { rootForkInputs: () => ({ ...env.inputs, captured: stale }) },
    env,
  );
  await manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false });
  await tick();
  assert.equal(created.length, 1);
  // The child claims the id the bytes were cached under, not the live one: the
  // provider scopes the prompt-cache bucket by that id.
  assert.equal(created[0]!.options.fork?.captured.sessionId, "session-that-produced-the-bytes");
  await manager.shutdown();
});

test("a virtual parent model is refused before capture replay", async (t) => {
  const env = forkEnvironment(t, { model: { api: "pi-virtual" } });
  const { manager, created } = fixture(t, {}, env);
  await assert.rejects(
    manager.spawn("/root", { path: "worker", type: "worker", task: "task", wait: false }),
    ineligible("virtual-model"),
  );
  assert.equal(created.length, 0);
});

test("a nested spawn forks the parent driver's live capture", async (t) => {
  const env = forkEnvironment(t);
  const parentSession = createSessionFixture(t, { id: "parent-child" });
  const parentCapture = testCapture({
    sessionId: "parent-child",
    systemBytes: "PARENT DRIVER BYTES",
    toolOrder: ["read"],
  });
  let releaseParent!: () => void;
  const parentRunning = new Promise<void>((resolve) => {
    releaseParent = resolve;
  });
  const { manager, created } = fixture(
    t,
    {
      createDriver: async (input) => {
        const promptCalls: string[] = [];
        created.push({ options: input, promptCalls });
        return {
          ...fakeForkSource(parentSession, parentCapture),
          prompt: async (message) => {
            promptCalls.push(message);
            if (input.path === "/root/a") await parentRunning;
          },
          steer: async () => {},
          snapshot: () => [],
          output: () => "done",
          abort: async () => {},
          dispose: () => {},
          sendUpdate: () => {},
        };
      },
    },
    env,
  );
  await manager.spawn("/root", { path: "a", type: "worker", task: "parent", wait: false });
  await tick();
  await manager.spawn("/root/a", { path: "b", type: "worker", task: "child", wait: false });
  await tick();

  try {
    const child = created.find((entry) => entry.options.path === "/root/a/b");
    assert.ok(child, "nested driver created");
    assert.deepEqual(child.options.fork, {
      captured: parentCapture,
      parentSessionFile: parentSession.file,
      parentLeafId: parentSession.leafId,
    });
    // Fork children carry their source in the descriptor, not in the
    // fresh-root-only parentSessionFile field.
    assert.equal(child.options.parentSessionFile, undefined);
  } finally {
    releaseParent();
  }
});

test("saved() omits a fork with no session file yet and marks it once the driver reports one", async (t) => {
  const env = forkEnvironment(t);
  let release!: (driver: AgentDriver) => void;
  const childSession = createSessionFixture(t, { id: "child-session" });
  const { manager } = fixture(
    t,
    {
      createDriver: () =>
        new Promise<AgentDriver>((resolve) => {
          release = resolve;
        }),
    },
    env,
  );
  await manager.spawn("/root", {
    path: "worker",
    type: "worker",
    task: "task",
    wait: false,
  });
  await tick();

  assert.deepEqual(
    manager.saved().filter((item) => item.view.path === "/root/worker"),
    [],
    "a fork that has not written its file is not restorable",
  );
  release({
    sessionFile: childSession.file,
    prompt: async () => {},
    steer: async () => {},
    snapshot: () => [],
    output: () => "done",
    abort: async () => {},
    dispose: () => {},
    sendUpdate: () => {},
  });
  await tick();

  const saved = manager.saved().find((item) => item.view.path === "/root/worker");
  assert.ok(saved);
  assert.equal(saved.fork, true);
  assert.equal(saved.view.sessionFile, childSession.file);
  assert.equal(saved.view.model, "fork-test/offline");
});

test("restore rebuilds a fork descriptor from the thread's own fork_capture entry", async (t) => {
  const capture = testCapture({
    sessionId: "shared-id",
    captureLeafId: null,
    systemBytes: "RESTORED CAPTURE BYTES",
    toolOrder: ["read", "bash"],
    thinkingLevel: "high",
    modelIdentity: {
      provider: "restore-provider",
      model: "restore-model",
      api: "openai-completions",
    },
  });
  const childSession = createSessionFixture(t, {
    id: "shared-id",
    extraLines: [forkCaptureLine(capture)],
  });
  const saved: SavedThread = {
    view: {
      path: "/root/worker",
      parent: "/root",
      owner: "/root",
      type: "worker",
      state: "completed",
      task: "task",
      status: "Completed; session retained",
      createdAt: 0,
      sessionFile: childSession.file,
      sessionLeafId: childSession.leafId,
      model: "restore-provider/restore-model",
      thinkingLevel: "high",
    },
    definition: worker(),
    fork: true,
  };
  let created: CreatedDriver | undefined;
  const manager = new ThreadManager({
    getType: () => worker(),
    toolsFor: () => [],
    createDriver: async (options) => {
      created = { options, promptCalls: [] };
      return {
        sessionFile: options.sessionFile,
        prompt: async (message) => {
          created?.promptCalls.push(message);
        },
        steer: async () => {},
        snapshot: () => [],
        output: () => "done",
        abort: async () => {},
        dispose: () => {},
        sendUpdate: () => {},
      };
    },
  });
  t.after(() => manager.shutdown());
  manager.restore([saved]);
  await manager.steer("/root", "worker", "continue");
  await tick();

  assert.ok(created);
  assert.equal(created.options.sessionFile, childSession.file);
  assert.ok(created.options.fork, "restored fork keeps a replay descriptor");
  assert.deepEqual(created.options.fork.captured, capture);
  assert.equal(created.options.fork.parentSessionFile, childSession.file);
  assert.equal(created.options.fork.parentLeafId, null);
  assert.equal(manager.saved()[0]!.fork, true);
  assert.equal(manager.saved()[0]!.view.sessionFile, childSession.file);
});

test("restore marks a fork thread failed when its session file lost the capture", async (t) => {
  const childSession = createSessionFixture(t, { id: "shared-id" });
  const manager = new ThreadManager({
    getType: () => worker(),
    toolsFor: () => [],
    createDriver: async () => {
      throw new Error("must not create a driver for a fork without a capture");
    },
  });
  t.after(() => manager.shutdown());
  manager.restore([
    {
      view: {
        path: "/root/worker",
        parent: "/root",
        owner: "/root",
        type: "worker",
        state: "completed",
        task: "task",
        status: "Completed; session retained",
        createdAt: 0,
        sessionFile: childSession.file,
      },
      definition: worker(),
      fork: true,
    },
  ]);
  const view = manager.get("/root/worker");
  assert.equal(view.state, "failed");
  assert.match(view.error ?? "", /fork capture missing/);
});
