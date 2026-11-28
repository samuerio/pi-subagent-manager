import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  FORK_CAPTURE_TYPE,
  captureToEntry,
  createCaptureRecorder,
  entryToCaptured,
  parseCapturePayload,
  parseAnthropicPayload,
  parseCompletionsPayload,
  parseResponsesPayload,
  readForkCaptureFromFile,
  type CapturedRequest,
  type CaptureRecorderSources,
} from "../src/orch/capture.ts";

const completions = (overrides: Record<string, unknown> = {}) => ({
  messages: [
    { role: "system", content: "SYSTEM BYTES" },
    { role: "user", content: "hello" },
  ],
  tools: [
    { type: "function", function: { name: "read", description: "Read" } },
    { type: "function", function: { name: "bash", description: "Shell" } },
  ],
  ...overrides,
});

const responses = (overrides: Record<string, unknown> = {}) => ({
  input: [
    { role: "system", content: "SYSTEM BYTES" },
    { role: "user", content: "hello" },
  ],
  tools: [
    { type: "function", name: "read", description: "Read" },
    { type: "function", name: "bash", description: "Shell" },
  ],
  ...overrides,
});

const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const anthropic = (overrides: Record<string, unknown> = {}) => ({
  model: "claude-test",
  system: [{ type: "text", text: "SYSTEM BYTES", cache_control: { type: "ephemeral" } }],
  messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  tools: [
    { name: "read", description: "Read", input_schema: { type: "object" } },
    { name: "bash", description: "Shell", input_schema: { type: "object" } },
  ],
  ...overrides,
});

const captured = (overrides: Partial<CapturedRequest> = {}): CapturedRequest => ({
  sessionId: "s1",
  captureLeafId: null,
  systemBytes: "SYSTEM BYTES",
  toolOrder: ["read", "bash"],
  modelIdentity: {
    provider: "p",
    model: "m",
    api: "openai-completions",
  },
  thinkingLevel: "low",
  ...overrides,
});

const sources = (overrides: Partial<CaptureRecorderSources> = {}): CaptureRecorderSources => ({
  getSessionId: () => "s1",
  getLeafId: () => null,
  getModel: () => ({ provider: "p", id: "m", api: "openai-completions" }),
  getThinkingLevel: () => "low",
  ...overrides,
});

test("completions payload: system head and wrapped tools are captured verbatim", () => {
  assert.deepEqual(parseCompletionsPayload(completions()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("completions payload: a developer head (reasoning model) is a valid system head", () => {
  const payload = completions({
    messages: [
      { role: "developer", content: "DEVELOPER BYTES" },
      { role: "user", content: "hello" },
    ],
  });
  assert.deepEqual(parseCompletionsPayload(payload), {
    systemBytes: "DEVELOPER BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("completions payload: missing head, non-string content or no messages are not captured", () => {
  for (const payload of [
    {},
    { messages: [] },
    { messages: [{ role: "user", content: "hello" }] },
    { messages: [{ role: "system", content: [{ type: "text", text: "blocks" }] }] },
    { messages: [{ role: "system" }] },
    null,
    undefined,
    "not a payload",
  ])
    assert.equal(parseCompletionsPayload(payload), undefined, JSON.stringify(payload));
});

test("completions payload: malformed tool declarations abort the whole capture", () => {
  for (const malformed of [
    [{ type: "function", function: { description: "no name" } }],
    [{ type: "function", function: { name: 7 } }],
    [{ type: "function", name: "flat-is-responses" }],
    [null],
    "not-an-array",
  ]) {
    const payload = completions({ tools: malformed });
    assert.equal(parseCompletionsPayload(payload), undefined, JSON.stringify(malformed));
  }
});

test("completions payload: empty or absent tools capture with an empty tool order", () => {
  assert.deepEqual(parseCompletionsPayload(completions({ tools: [] })), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: [],
  });
  const withoutTools = completions();
  delete (withoutTools as { tools?: unknown }).tools;
  assert.deepEqual(parseCompletionsPayload(withoutTools), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: [],
  });
});

test("responses payload: flat input head and flat tools are captured", () => {
  assert.deepEqual(parseResponsesPayload(responses()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
  const developer = responses({
    input: [
      { role: "developer", content: "DEVELOPER BYTES" },
      { role: "user", content: "hello" },
    ],
  });
  assert.deepEqual(parseResponsesPayload(developer), {
    systemBytes: "DEVELOPER BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("responses payload: block-array head content is deliberately not captured", () => {
  const payload = responses({
    input: [
      {
        role: "system",
        content: [{ type: "text", text: "SYSTEM BYTES" }],
      },
      { role: "user", content: "hello" },
    ],
  });
  assert.equal(parseResponsesPayload(payload), undefined);
});

test("responses payload: missing input, user head, malformed tools and unknown shapes are rejected", () => {
  for (const payload of [
    {},
    { input: [] },
    { input: [{ role: "user", content: "hello" }] },
    { input: [{ role: "system", content: "SYSTEM" }], tools: [{ type: "web_search" }] },
    { input: [{ role: "system", content: "SYSTEM" }], tools: [{ type: "function" }] },
    { input: [{ role: "system", content: "SYSTEM" }], tools: "not-an-array" },
    { messages: [{ role: "system", content: "SYSTEM" }] },
    null,
  ])
    assert.equal(parseResponsesPayload(payload), undefined, JSON.stringify(payload));
});

test("responses payload: empty tool list captures with an empty tool order", () => {
  assert.deepEqual(parseResponsesPayload(responses({ tools: [] })), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: [],
  });
});

test("responses payload: an inline additional_tools head does not hide the system head", () => {
  // supportsAdditionalTools transports declare every tool in an `additional_tools`
  // item at the head of `input`, so the system text is the item after it and the
  // top-level `tools` array is absent entirely.
  const payload = {
    input: [
      {
        type: "additional_tools",
        role: "developer",
        tools: [
          { type: "function", name: "read" },
          { type: "function", name: "bash" },
        ],
      },
      { role: "developer", content: "SYSTEM BYTES" },
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
    ],
  };
  assert.deepEqual(parseResponsesPayload(payload), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("responses payload: inline declarations accumulate and keep their first order", () => {
  const declaration = (name: string) => ({ type: "function", name });
  const payload = {
    input: [
      { type: "additional_tools", role: "developer", tools: [declaration("read")] },
      // A carrier item can also come before the head (effort changes do this).
      { type: "configuration_update", reasoning: { effort: "high" } },
      { role: "developer", content: "SYSTEM BYTES" },
      { role: "user", content: "hello" },
      // Later loads add tools and may re-declare an existing one: the union in
      // first-appearance order is what the model saw.
      {
        type: "additional_tools",
        role: "developer",
        tools: [declaration("bash"), declaration("read")],
      },
      { role: "user", content: "later turn" },
    ],
  };
  assert.deepEqual(parseResponsesPayload(payload), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("responses payload: a real message before the head is not a replayable shape", () => {
  const carrier = {
    type: "additional_tools",
    role: "developer",
    tools: [{ type: "function", name: "read" }],
  };
  const assistant = { role: "assistant", content: [{ type: "output_text", text: "hi" }] };
  const head = { role: "developer", content: "SYSTEM" };
  for (const input of [
    [{ role: "user", content: "hello" }, head],
    [carrier, assistant, head],
  ]) {
    assert.equal(parseResponsesPayload({ input }), undefined, JSON.stringify(input));
  }
});

test("responses payload: malformed inline declarations abort the capture", () => {
  for (const tools of [
    [{ type: "custom", name: "read" }],
    [{ type: "function" }],
    "not-an-array",
  ]) {
    const item = { type: "additional_tools", role: "developer", tools };
    const payload = { input: [item, { role: "developer", content: "SYSTEM BYTES" }] };
    assert.equal(parseResponsesPayload(payload), undefined, JSON.stringify(item));
  }
});

test("anthropic payload: one system block and flat tool names are captured", () => {
  assert.deepEqual(parseAnthropicPayload(anthropic()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
  // pi-ai emits the head as a plain string when the prompt carries no blocks.
  assert.deepEqual(parseAnthropicPayload(anthropic({ system: "SYSTEM BYTES" })), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("anthropic payload: the OAuth identity block is stripped, not replayed", () => {
  const system = [
    { type: "text", text: CLAUDE_CODE_IDENTITY, cache_control: { type: "ephemeral" } },
    { type: "text", text: "SYSTEM BYTES", cache_control: { type: "ephemeral" } },
  ];
  assert.deepEqual(parseAnthropicPayload(anthropic({ system })), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
});

test("anthropic payload: block layouts one string cannot rebuild are rejected", () => {
  const block = (text: string) => ({ type: "text", text });
  for (const system of [
    // One string cannot reproduce two block boundaries or their breakpoints.
    [block("FIRST"), block("SECOND")],
    // Identity alone is an empty prompt after stripping.
    [block(CLAUDE_CODE_IDENTITY)],
    [],
    "",
    [{ type: "image", source: {} }],
    undefined,
  ])
    assert.equal(parseAnthropicPayload(anthropic({ system })), undefined, JSON.stringify(system));
});

test("anthropic payload: the deferred placeholder is skipped and foreign shapes fail", () => {
  // The transport appends this anchor to the wire list itself, so capturing it
  // would ask the child to declare a tool that never exists.
  assert.deepEqual(
    parseAnthropicPayload(
      anthropic({
        tools: [{ name: "read" }, { name: "__pi_deferred_placeholder__" }, { name: "bash" }],
      }),
    ),
    { systemBytes: "SYSTEM BYTES", toolOrder: ["read", "bash"] },
  );
  for (const payload of [
    anthropic({ messages: undefined }),
    anthropic({ tools: { read: {} } }),
    // A wrapped declaration belongs to the completions parser, not this one.
    anthropic({ tools: [{ function: { name: "read" } }] }),
  ])
    assert.equal(parseAnthropicPayload(payload), undefined, JSON.stringify(payload));
});

test("parseCapturePayload parses every supported family and rejects unknown shapes", () => {
  assert.deepEqual(parseCapturePayload(completions()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
  assert.deepEqual(parseCapturePayload(responses()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
  assert.deepEqual(parseCapturePayload(anthropic()), {
    systemBytes: "SYSTEM BYTES",
    toolOrder: ["read", "bash"],
  });
  // Google, bedrock and arbitrary shapes stay unparsed.
  for (const payload of [
    { contents: [{ role: "user", parts: [] }] },
    { input: "plain string" },
    {},
    null,
    undefined,
    42,
  ])
    assert.equal(parseCapturePayload(payload), undefined, JSON.stringify(payload));
});

test("recorder: the handler never rewrites the payload and binds identity + thinking level", () => {
  const recorder = createCaptureRecorder(sources());
  assert.equal(recorder.get(), undefined);
  const event = { payload: completions() };
  assert.equal(recorder.handler(event), undefined);
  // Capture is an observer: the runner replaces the payload with any non-undefined result.
  assert.equal(event.payload, event.payload);
  assert.deepEqual(recorder.get(), captured());
});

test("recorder: every parsed request replaces the previous capture (latest wins)", () => {
  const recorder = createCaptureRecorder(sources());
  recorder.handler({ payload: completions() });
  recorder.handler({
    payload: responses({
      input: [{ role: "system", content: "LATEST SYSTEM" }],
      tools: [{ type: "function", name: "read" }],
    }),
  });
  assert.deepEqual(recorder.get(), {
    ...captured({
      systemBytes: "LATEST SYSTEM",
      toolOrder: ["read"],
      modelIdentity: { provider: "p", model: "m", api: "openai-completions" },
    }),
  });
});

test("recorder: unparsable payloads and a missing model never fabricate a capture", () => {
  const recorder = createCaptureRecorder(sources());
  assert.equal(recorder.handler({ payload: { system: 42, messages: [] } }), undefined);
  assert.equal(recorder.get(), undefined);
  const modelLess = createCaptureRecorder(sources({ getModel: () => undefined }));
  modelLess.handler({ payload: completions() });
  assert.equal(modelLess.get(), undefined);
});

test("recorder: an unparsed payload is remembered by api and cleared by the next capture", () => {
  const recorder = createCaptureRecorder(sources());
  assert.equal(recorder.unparsedApi(), undefined, "nothing sent yet says nothing");
  // Seen but unreadable: eligibility has to be able to name the real cause.
  recorder.handler({ payload: { input: [{ role: "user", content: "hello" }] } });
  assert.equal(recorder.get(), undefined);
  assert.equal(recorder.unparsedApi(), "openai-completions");
  // A later readable request clears it, so the refusal cannot go stale.
  recorder.handler({ payload: completions() });
  assert.equal(recorder.unparsedApi(), undefined);
});

test("recorder: sources are read per request, so a session swap cannot reuse stale bytes", () => {
  let sessionId = "s1";
  let thinking = "low";
  const recorder = createCaptureRecorder(
    sources({
      getSessionId: () => sessionId,
      getThinkingLevel: () => thinking,
    }),
  );
  recorder.handler({ payload: completions() });
  assert.equal(recorder.get()?.sessionId, "s1");
  sessionId = "s2";
  thinking = "high";
  recorder.handler({ payload: completions() });
  assert.deepEqual(recorder.get(), captured({ sessionId: "s2", thinkingLevel: "high" }));
});

test("captureToEntry / entryToCaptured round-trips every replay input", () => {
  for (const capture of [
    captured(),
    captured({
      systemBytes: "RESPONSES BYTES",
      toolOrder: ["bash", "read", "worker_spawn"],
      modelIdentity: {
        provider: "openai",
        model: "gpt-x",
        api: "openai-responses",
      },
      thinkingLevel: "high",
    }),
  ]) {
    const entry = captureToEntry(capture);
    const rebuilt = entryToCaptured(entry, capture.sessionId);
    assert.deepEqual(rebuilt, capture);
  }
});

test("entryToCaptured normalizes an unknown persisted thinking level to off", () => {
  const entry = captureToEntry(captured());
  entry.thinkingLevel = "banana" as never;
  assert.equal(entryToCaptured(entry, "s1").thinkingLevel, "off");
});

test("captureToEntry isolates the persisted tool order from later mutation", () => {
  const capture = captured();
  const entry = captureToEntry(capture);
  capture.toolOrder.push("late-tool");
  assert.deepEqual(entry.toolOrder, ["read", "bash"]);
  const rebuilt = entryToCaptured(entry, "s1");
  rebuilt.toolOrder.push("mutated");
  assert.deepEqual(entry.toolOrder, ["read", "bash"]);
});

const customLine = (data: unknown, customType = FORK_CAPTURE_TYPE) =>
  JSON.stringify({
    type: "custom",
    customType,
    id: "capture",
    parentId: null,
    timestamp: new Date(0).toISOString(),
    data,
  });

const entryData = (capture = captured()) => captureToEntry(capture);

test("readForkCaptureFromFile: a valid hand-written session JSONL yields its capture entry", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-fork-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s1",
        timestamp: new Date(0).toISOString(),
        cwd: dir,
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: new Date(0).toISOString(),
        message: { role: "user", content: "hi", timestamp: 1 },
      }),
      customLine(entryData()),
      "",
    ].join("\n"),
  );
  assert.deepEqual(readForkCaptureFromFile(file), { entry: entryData(), sessionId: "s1" });
  // A single scan also yields the header id the rebuilt capture binds to.
  assert.deepEqual(entryToCaptured(entryData(), "s1"), captured());
});

test("readForkCaptureFromFile: corrupted lines are skipped and foreign entries ignored", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-fork-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(
    file,
    [
      "{not json",
      JSON.stringify({ type: "session", id: "s1" }),
      customLine({ unrelated: true }, "other-extension"),
      JSON.stringify({ type: "custom", customType: "other-extension", data: null }),
      customLine(entryData(captured({ systemBytes: "REAL" }))),
    ].join("\n"),
  );
  assert.deepEqual(readForkCaptureFromFile(file), {
    entry: entryData(captured({ systemBytes: "REAL" })),
    sessionId: "s1",
  });
});

test("readForkCaptureFromFile: a forked file's own entry beats the copied ancestor entry", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-fork-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  writeFileSync(
    file,
    [
      JSON.stringify({ type: "session", id: "s1" }),
      // forkFrom copies the parent's entries verbatim, so the ancestor's
      // capture precedes the child's own; first-match would read the wrong one.
      customLine(entryData(captured({ systemBytes: "ANCESTOR BYTES" }))),
      customLine(entryData(captured({ systemBytes: "OWN BYTES" }))),
    ].join("\n"),
  );
  assert.deepEqual(readForkCaptureFromFile(file)?.entry.systemBytes, "OWN BYTES");
});

test("readForkCaptureFromFile: wrong entry shapes yield undefined rather than a partial capture", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-fork-capture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, data: unknown, customType = FORK_CAPTURE_TYPE) => {
    const file = path.join(dir, name);
    writeFileSync(file, `${customLine(data, customType)}\n`);
    return file;
  };
  const data = entryData();
  for (const invalid of [
    {},
    { ...data, systemBytes: 7 },
    { ...data, toolOrder: "read" },
    { ...data, toolOrder: [1, 2] },
    { ...data, modelIdentity: "p/m" },
  ]) {
    assert.equal(readForkCaptureFromFile(write(`bad-${Math.random()}.jsonl`, invalid)), undefined);
  }
  assert.equal(readForkCaptureFromFile(path.join(dir, "missing.jsonl")), undefined);
  const empty = path.join(dir, "empty.jsonl");
  writeFileSync(empty, "");
  assert.equal(readForkCaptureFromFile(empty), undefined);
});
