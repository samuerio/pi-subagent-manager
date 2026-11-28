import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import { parseCapturePayload } from "../src/orch/capture.ts";

/**
 * These cases pin pi-ai's responses transport, not this extension: the write
 * side decides where the system head and the tool declarations land, and the
 * capture parser has to find both without guessing. A transport change that
 * moves the head behind another item shows up here instead of as a spawn that
 * refuses with `no-capture` on a supported API family.
 */

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parameters: { type: "object", properties: { x: { type: "string" } }, required: [] } as any,
});

const model = (compat: Record<string, boolean>): Model<"openai-responses"> =>
  ({
    id: "responses-test",
    name: "Responses Test",
    api: "openai-responses",
    provider: "openai",
    baseUrl: "http://invalid.local",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 1024,
    compat,
  }) as unknown as Model<"openai-responses">;

type Wire = {
  tools?: Array<{ name?: string }>;
  input: Array<{
    type?: string;
    role?: string;
    content?: unknown;
    tools?: Array<{ type?: string; name?: string }>;
  }>;
};

/** Build the payload the way a real request would, but stop before the network. */
async function build(target: Model<"openai-responses">, messages: unknown[]): Promise<Wire> {
  let params: Wire | undefined;
  const events = stream(
    target,
    { messages, tools: [tool("read"), tool("bash")] } as never,
    {
      apiKey: "test-api-key",
      maxTokens: 1024,
      onPayload: (payload: unknown) => {
        params = payload as Wire;
        return undefined;
      },
      // Reaching this stub would mean the assertions ran too late to stay offline.
      fetch: async () => {
        throw new Error("offline test: no network");
      },
    } as never,
  );
  await events.result();
  assert.ok(params, "the transport handed the payload over before sending");
  return params;
}

const prompt = (tools: string[]) => ({
  role: "system",
  content: "",
  sections: { preamble: "PREAMBLE", tools: "TOOLS" },
  toolsAdded: tools.map(tool),
  timestamp: 1,
});
const user = (text: string) => ({ role: "user", content: text, timestamp: 2 });
const assistant = (text: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  stopReason: "stop",
  api: "openai-responses",
  provider: "openai",
  model: "responses-test",
  timestamp: 3,
});

const headIndex = (wire: Wire): number =>
  wire.input.findIndex((item) => typeof item.content === "string");

test("responses builder: inline tool declarations push the head off index zero", async () => {
  const wire = await build(
    model({ supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }),
    [prompt(["read", "bash"]), user("parent turn")],
  );
  // The shape that made `input[0]` the wrong place to look, pinned on purpose.
  assert.equal(wire.tools, undefined, "inline transports declare tools as items");
  assert.equal(wire.input[0]?.type, "additional_tools");
  assert.ok(headIndex(wire) > 0, "the system text is behind the declaration item");

  assert.deepEqual(parseCapturePayload(wire), {
    systemBytes: wire.input[headIndex(wire)]!.content,
    toolOrder: ["read", "bash"],
  });
});

test("responses builder: a mid-conversation load joins the declared order", async () => {
  const wire = await build(
    model({ supportsMidConvoSystemMessages: true, supportsAdditionalTools: true }),
    [
      prompt(["read", "bash"]),
      user("first turn"),
      assistant("ok"),
      // A later load declares one more tool: the union is what the model saw.
      prompt(["bash", "edit"]),
      user("second turn"),
    ],
  );
  const declared = wire.input.filter((item) => item.type === "additional_tools");
  assert.ok(declared.length >= 2, "each load adds its own declaration item");

  assert.deepEqual(parseCapturePayload(wire)?.toolOrder, ["read", "bash", "edit"]);
});

test("responses builder: top-level declarations keep working", async () => {
  const wire = await build(model({}), [prompt(["read", "bash"]), user("parent turn")]);
  assert.equal(headIndex(wire), 0, "without inline declarations the head stays first");
  assert.deepEqual(parseCapturePayload(wire), {
    systemBytes: wire.input[0]!.content,
    toolOrder: (wire.tools ?? []).map((declaration) => declaration.name),
  });
});
