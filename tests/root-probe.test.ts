import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCaptureRecorder } from "../src/orch/capture.ts";
import { registerRootProbe, type RootProbeOptions } from "../src/orch/root-probe.ts";
import { createHookRegistry } from "./helpers/hooks.ts";

type FakeEntry = Record<string, unknown>;
type Hooks = Map<string, Function>;

const payload = {
  messages: [
    { role: "system", content: "PARENT SYSTEM BYTES" },
    { role: "user", content: "hi" },
    { role: "user", content: "" },
  ],
  tools: [{ function: { name: "read" } }, { function: { name: "bash" } }],
};

/** What pi does with the probe's empty prompt, run inside the probe's own async context. */
type Script = (hooks: Hooks, ctx: ExtensionContext) => Promise<void>;

const claimAndSend: Script = async (hooks, ctx) => {
  await hooks.get("before_agent_start")?.(
    { type: "before_agent_start", messageType: "user", prompt: "" },
    ctx,
  );
  await hooks.get("turn_start")?.({ type: "turn_start" }, ctx);
  // Another extension's input transform may rewrite the empty prompt; the probe
  // forces it back to empty so the run carries no instructions.
  assert.deepEqual(
    await hooks.get("input")?.({ type: "input", text: "rewritten by another extension" }, ctx),
    { action: "transform", text: "" },
  );
  await hooks.get("before_provider_request")?.({ type: "before_provider_request", payload }, ctx);
};

interface HarnessOptions extends Partial<RootProbeOptions> {
  entries?: FakeEntry[];
  modelApi?: string;
  idle?: boolean;
  /** Simulate a message already queued for the root session. */
  pendingMessages?: boolean;
  /** Context usage `ctx.getContextUsage()` reports; omitted means unknown. */
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
  /** Settings `pi.getSettings()` returns; the compaction guard reads `compaction`. */
  settings?: Record<string, unknown>;
  /** Omit to simulate a send that never starts a run. */
  script?: Script;
}

function harness(options: HarnessOptions = {}) {
  const { hooks, on } = createHookRegistry();
  const sent: string[] = [];
  const workingVisible: boolean[] = [];
  let aborted = 0;
  let simulation: Promise<void> = Promise.resolve();
  const entries: FakeEntry[] = options.entries ?? [];
  const capture = createCaptureRecorder({
    getSessionId: () => "sess-1",
    getLeafId: () => "leaf-1",
    getModel: () => ({ provider: "openai", id: "gpt-5", api: "openai-completions" }),
    getThinkingLevel: () => "medium",
  });
  const pi = {
    on,
    getSettings: () => options.settings ?? {},
    sendUserMessage: (content: string) => {
      sent.push(content);
      // pi invokes every handler of the run inside the send's async context,
      // which is how the probe's AsyncLocalStorage token becomes visible.
      if (options.script) {
        const script = options.script;
        simulation = (async () => {
          await script(hooks, ctx);
          await hooks.get("agent_settled")?.({ type: "agent_settled" }, ctx);
        })();
      }
    },
  } as unknown as ExtensionAPI;

  const ctx = {
    sessionManager: {
      getSessionId: () => "sess-1",
      getLeafId: () => "leaf-1",
      getEntries: () => entries,
      getBranch: () => entries,
    },
    model: {
      provider: "openai",
      id: "gpt-5",
      api: options.modelApi ?? "openai-completions",
    },
    isIdle: () => options.idle ?? true,
    hasPendingMessages: () => options.pendingMessages ?? false,
    abort: () => {
      aborted += 1;
    },
    getContextUsage: () => options.contextUsage,
    isProjectTrusted: () => false,
    ui: { setWorkingVisible: (visible: boolean) => workingVisible.push(visible) },
  } as unknown as ExtensionContext;

  const {
    script,
    entries: _entries,
    modelApi,
    idle,
    contextUsage,
    settings,
    ...probeOptions
  } = options;
  const probe = registerRootProbe(pi, {
    capture,
    subagentMode: () => "opportunistic",
    hasPendingRootTurn: () => false,
    timeoutMs: 40,
    ...probeOptions,
  });

  return {
    hooks,
    ctx,
    probe,
    capture,
    sent,
    workingVisible,
    get aborted() {
      return aborted;
    },
    /** Let the simulated run finish. */
    async done() {
      await simulation;
    },
  };
}

test("probe records the payload and aborts before the request leaves", async () => {
  const h = harness({ script: claimAndSend });
  const result = h.probe.run(h.ctx);
  assert.deepEqual(h.sent, [""]);
  assert.deepEqual(h.workingVisible, [false]);
  await h.done();
  assert.equal(await result, true);

  assert.equal(h.aborted, 1);
  assert.deepEqual(h.capture.get(), {
    sessionId: "sess-1",
    captureLeafId: "leaf-1",
    thinkingLevel: "medium",
    systemBytes: "PARENT SYSTEM BYTES",
    toolOrder: ["read", "bash"],
    modelIdentity: { provider: "openai", model: "gpt-5", api: "openai-completions" },
  });
  assert.deepEqual(h.workingVisible, [false, true]);
});

test("probe blanks only its own messages and tombstones them at turn_end", async () => {
  const mine = { role: "user", content: "probe", timestamp: 10 };
  const foreign = { role: "user", content: "loop job", timestamp: 11 };
  let blanked: unknown;
  let foreignBlanked: unknown;
  let answered: unknown;
  let tombstones: unknown;

  const h = harness({
    script: async (hooks, ctx) => {
      await hooks.get("before_agent_start")?.(
        { type: "before_agent_start", messageType: "user", prompt: "" },
        ctx,
      );
      await hooks.get("turn_start")?.({ type: "turn_start" }, ctx);
      for (const message of [mine, foreign, { role: "assistant", content: [], timestamp: 12 }]) {
        await hooks.get("message_start")?.({ type: "message_start", message }, ctx);
      }
      await hooks.get("before_provider_request")?.(
        { type: "before_provider_request", payload },
        ctx,
      );
      blanked = await hooks.get("message_end")?.({ type: "message_end", message: mine }, ctx);
      // A message delivered into the run's startup window is not the probe's.
      foreignBlanked = await hooks.get("message_end")?.(
        { type: "message_end", message: foreign },
        ctx,
      );
      // The abort row is blanked by shape, never by error wording.
      await hooks.get("message_end")?.(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "aborted",
            errorMessage: "Request aborted",
            timestamp: 12,
          },
        },
        ctx,
      );
      // A real answer is never hidden.
      answered = await hooks.get("message_end")?.(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            stopReason: "stop",
          },
        },
        ctx,
      );
      tombstones = await hooks.get("turn_end")?.(
        {
          type: "turn_end",
          entries: [],
          context: {
            contextEntries: [
              { sourceEntry: { type: "message", id: "e-own", message: mine }, messages: [{}] },
              {
                sourceEntry: { type: "message", id: "e-foreign", message: foreign },
                messages: [{}],
              },
            ],
          },
        },
        ctx,
      );
    },
  });

  const result = h.probe.run(h.ctx);
  await h.done();
  assert.equal(await result, true);

  assert.deepEqual(blanked, { message: { ...mine, content: [] } });
  assert.equal(foreignBlanked, undefined);
  assert.equal(answered, undefined);
  assert.deepEqual(tombstones, {
    entries: [{ type: "context_edit", targetId: "e-own", replacement: null }],
  });
});

test("probe is single-flight", async () => {
  const h = harness({ script: claimAndSend });
  const first = h.probe.run(h.ctx);
  assert.equal(await h.probe.run(h.ctx), false);
  await h.done();
  assert.equal(await first, true);
  // One send only: the second call joined nothing and started nothing.
  assert.deepEqual(h.sent, [""]);
});

test("probe refuses unsafe conditions without sending", async () => {
  const cases: Array<[string, HarnessOptions]> = [
    ["subagents off", { subagentMode: () => "off" }],
    ["unsupported api family", { modelApi: "google-generative-ai" }],
    ["pending root turn", { hasPendingRootTurn: () => true }],
    ["queued root message", { pendingMessages: true }],
    // 95_000 = contextWindow - reserveTokens; the real trigger is strict `>`.
    [
      "context at the compaction threshold",
      {
        contextUsage: { tokens: 95_001, contextWindow: 100_000, percent: 95 },
        settings: { compaction: { enabled: true, reserveTokens: 5000 } },
      },
    ],

    ["not idle", { idle: false }],
  ];
  for (const [label, options] of cases) {
    const h = harness({ ...options, script: claimAndSend });
    assert.equal(await h.probe.run(h.ctx), false, label);
    assert.deepEqual(h.sent, [], label);
    assert.deepEqual(h.workingVisible, [], label);
  }
});

test("the compaction guard blocks only when the session really would compact", async () => {
  const due = { tokens: 99_999, contextWindow: 100_000, percent: 99.9 };
  // Switched off: the session will not compact, so the probe must proceed.
  const off = harness({
    script: claimAndSend,
    contextUsage: due,
    settings: { compaction: { enabled: false } },
  });
  const offResult = off.probe.run(off.ctx);
  await off.done();
  assert.equal(await offResult, true);
  assert.deepEqual(off.sent, [""]);

  // Unreadable threshold (a negative reserve throws inside the SDK): fail open,
  // because refusing every command fork over bad settings is the worse outcome.
  const broken = harness({
    script: claimAndSend,
    contextUsage: due,
    settings: { compaction: { enabled: true, reserveTokens: -1 } },
  });
  const brokenResult = broken.probe.run(broken.ctx);
  await broken.done();
  assert.equal(await brokenResult, true);

  // Well below the threshold: not due, capture produced.
  const calm = harness({
    script: claimAndSend,
    contextUsage: { tokens: 10_000, contextWindow: 100_000, percent: 10 },
    settings: { compaction: { enabled: true, reserveTokens: 5000 } },
  });
  const calmResult = calm.probe.run(calm.ctx);
  await calm.done();
  assert.equal(await calmResult, true);
});

test("a send that never starts a run settles false and is not retried on that branch", async () => {
  const h = harness(); // no script: the send never produces a run
  assert.equal(await h.probe.run(h.ctx), false);
  // The working row is restored by the timeout, since nothing else would.
  assert.deepEqual(h.workingVisible, [false, true]);
  assert.equal(await h.probe.run(h.ctx), false);
  assert.deepEqual(h.sent, [""]);
});

test("session_start tombstones orphaned probe artifacts at the next turn_end", async () => {
  const entries: FakeEntry[] = [
    { id: "keep", type: "message", message: { role: "user", content: "real", timestamp: 1 } },
    {
      id: "edit-keep",
      type: "context_edit",
      targetId: "keep",
    },
    { id: "orphan-user", type: "message", message: { role: "user", content: [], timestamp: 2 } },
    {
      id: "orphan-assistant",
      type: "message",
      message: {
        role: "assistant",
        content: [],
        stopReason: "stop",
        usage: { totalTokens: 0 },
        timestamp: 3,
      },
    },
    {
      id: "answered",
      type: "message",
      message: {
        role: "assistant",
        content: [],
        stopReason: "stop",
        usage: { totalTokens: 7 },
        timestamp: 4,
      },
    },
    { id: "omitted-blank", type: "message", message: { role: "user", content: [], timestamp: 5 } },
    { id: "edit-blank", type: "context_edit", targetId: "omitted-blank" },
  ];
  const h = harness({ entries });
  await h.hooks.get("session_start")?.({ type: "session_start" }, h.ctx);
  const result = await h.hooks.get("turn_end")?.(
    {
      type: "turn_end",
      entries: [],
      context: {
        contextEntries: entries
          .filter((entry) => entry.type === "message")
          .map((entry) => ({ sourceEntry: entry, messages: [{}] })),
      },
    },
    h.ctx,
  );
  assert.deepEqual(result, {
    entries: [
      { type: "context_edit", targetId: "orphan-user", replacement: null },
      { type: "context_edit", targetId: "orphan-assistant", replacement: null },
    ],
  });
});

test("only a user run is claimed: a custom-message turn never becomes the probe", async () => {
  let claimed: string | undefined;
  const h = harness({
    script: async (hooks, ctx) => {
      // A custom message starting a run must not be claimed, even with an empty
      // prompt; the typed `messageType` decides, not the text.
      await hooks.get("before_agent_start")?.(
        { type: "before_agent_start", messageType: "custom", message: { customType: "x" } },
        ctx,
      );
      claimed = await hooks.get("before_provider_request")?.(
        { type: "before_provider_request", payload },
        ctx,
      );
    },
  });
  const result = h.probe.run(h.ctx);
  await h.done();
  // Nothing was claimed, so the probe timed out and no request was aborted.
  assert.equal(await result, false);
  assert.equal(claimed, undefined);
  assert.equal(h.aborted, 0);
  assert.equal(h.capture.get(), undefined);
});
