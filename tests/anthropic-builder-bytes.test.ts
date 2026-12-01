import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/anthropic-messages";
import { parseCapturePayload } from "../src/orch/capture.ts";

/**
 * These cases pin the transport, not this extension: they call pi-ai's real
 * anthropic builder with no network and compare the payload a fork parent sends
 * against the payload its child would send (same prefix plus the identity tail).
 * The recorder only stores `systemBytes` + `toolOrder` and the child re-derives
 * both through this builder, so any behavioral change there — an extra system
 * block, a different cache breakpoint, renamed tools — shows up here instead of
 * as a silent cache miss in production.
 */

const IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

const model = {
  id: "claude-test",
  name: "Claude Test",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://invalid.local",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200000,
  maxTokens: 1024,
} as unknown as Model<"anthropic-messages">;

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parameters: { type: "object", properties: { x: { type: "string" } }, required: [] } as any,
});

type Wire = {
  system?: Array<{ type?: string; text?: string }>;
  tools?: Array<{ name?: string }>;
  messages: Array<{ role?: string; content?: unknown }>;
};

/** Build the payload the way a real request would, but stop before the network. */
async function build(messages: unknown[], apiKey: string): Promise<Wire> {
  let params: Wire | undefined;
  const events = stream(
    model,
    { messages } as never,
    {
      apiKey,
      maxTokens: 1024,
      onPayload: (payload: unknown) => {
        params = payload as Wire;
        return undefined;
      },
      // The request is never sent: reaching this stub would mean the assertions
      // below ran too late to keep the test offline.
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
  sections: { preamble: "PREAMBLE", tools: "TOOLS", rules: "RULES" },
  toolsAdded: tools.map(tool),
  timestamp: 1,
});
const user = (text: string) => ({ role: "user", content: text, timestamp: 2 });

const prefix = [prompt(["read", "bash"]), user("FORK-MARKER parent turn")];
const tail = user("You are now a newly spawned child agent. Your thread path is /root/worker.");

const textBlocks = (wire: Wire) => (wire.system ?? []).filter((block) => block.type === "text");

/** Message content without the cache marker, which rides the newest message. */
const textOf = (message: Wire["messages"][number]): string => {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block: { type?: string; text?: string }) =>
      block?.type === "text" ? (block.text ?? "") : "",
    )
    .join("\n");
};
const carriesBreakpoint = (message: Wire["messages"][number]): boolean =>
  Array.isArray(message.content) &&
  message.content.some((block: { cache_control?: unknown }) => block?.cache_control !== undefined);

test("anthropic builder: the head is one text block, so a replayed string rebuilds it", async () => {
  const parent = await build(prefix, "test-api-key");
  assert.equal(textBlocks(parent).length, 1);
  // The capture stores exactly this string; the child feeds it back through
  // `forceSystemPrompt`, so the round trip has to be lossless.
  assert.deepEqual(parseCapturePayload(parent), {
    systemBytes: textBlocks(parent)[0]!.text,
    toolOrder: (parent.tools ?? []).map((declaration) => declaration.name),
  });
});

test("anthropic builder: a fork child sends the parent's system and tools byte-for-byte", async () => {
  const parent = await build(prefix, "test-api-key");
  const child = await build([...prefix, tail], "test-api-key");
  assert.deepEqual(child.system, parent.system);
  assert.deepEqual(child.tools, parent.tools);
  // The cache breakpoint is metadata and always rides the newest message, so the
  // parent's last turn is delivered as a marked block while the child renders the
  // same turn as a plain string and marks its own tail instead. That is exactly
  // what the parent's next turn does, and the shared text is untouched.
  assert.deepEqual(
    child.messages.map((message) => [message.role, textOf(message)]),
    [...parent.messages.map((message) => [message.role, textOf(message)]), ["user", tail.content]],
  );
  assert.ok(carriesBreakpoint(parent.messages.at(-1)!));
  assert.ok(carriesBreakpoint(child.messages.at(-1)!));
  assert.equal(child.messages.length, parent.messages.length + 1);
  // Both payloads parse to the same capture, which is what eligibility requires.
  assert.deepEqual(parseCapturePayload(child), parseCapturePayload(parent));
});

test("anthropic builder: the OAuth identity block is regenerated, never duplicated", async () => {
  const parent = await build(prefix, "sk-ant-oat-test");
  const child = await build([...prefix, tail], "sk-ant-oat-test");
  const identities = textBlocks(parent).filter((block) => block.text === IDENTITY);
  assert.equal(identities.length, 1, "the transport prepends the identity block once");
  assert.equal(textBlocks(parent).length, 2);
  // Stripping it in the capture and letting the child regenerate it is a no-op.
  assert.deepEqual(child.system, parent.system);
  assert.deepEqual(child.tools, parent.tools);
  // Captured bytes exclude the identity block: the replay would duplicate it.
  assert.notEqual(parseCapturePayload(parent)!.systemBytes, IDENTITY);
  assert.deepEqual(
    child.tools?.map((declaration) => declaration.name),
    parseCapturePayload(parent)!.toolOrder,
  );
});

test("anthropic builder: OAuth renames builtins, so the capture carries wire names", async () => {
  const plain = await build(prefix, "test-api-key");
  const oauth = await build(prefix, "sk-ant-oat-test");
  assert.deepEqual(
    plain.tools?.map((declaration) => declaration.name),
    ["read", "bash"],
  );
  assert.deepEqual(
    oauth.tools?.map((declaration) => declaration.name),
    ["Read", "Bash"],
  );
});
