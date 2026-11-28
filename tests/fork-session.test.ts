import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  SessionManager,
  buildSessionProjection,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { applyParentLeaf } from "../src/orch/eligibility.ts";
import type { Message } from "@earendil-works/pi-ai";

const user = (text: string): Message => ({
  role: "user",
  content: text,
  timestamp: 1,
});

const assistant = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: "fork-test",
  model: "offline",
  api: "openai-completions",
  stopReason: "stop",
  timestamp: 2,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

const workspace = (t: TestContext) => {
  const root = mkdtempSync(path.join(tmpdir(), "pi-fork-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "workspace");
  mkdirSync(cwd);
  return { root, cwd, parents: path.join(root, "parents"), forks: path.join(root, "forks") };
};

test("forkFrom copies every parent entry verbatim and rewrites only the header", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("parent question"));
  parent.appendMessage(assistant("parent answer"));
  parent.appendSessionInfo("Parent thread");
  parent.appendCustomEntry("pi-subagent:test-state", { note: "zero projection" });
  const parentFile = parent.getSessionFile();
  assert.ok(parentFile);

  const forked = SessionManager.forkFrom(parentFile, cwd, forks, { id: "shared-id" });

  // Same provider session id as the parent: the cache-affinity key must not change.
  assert.equal(forked.getSessionId(), "shared-id");
  const header = forked.getHeader();
  assert.ok(header);
  assert.equal(header.id, "shared-id");
  assert.equal(header.cwd, cwd);
  assert.equal(header.parentSession, path.resolve(parentFile));

  // Verbatim: ids, parents, timestamps and payloads all match the parent.
  assert.deepEqual(forked.getEntries(), parent.getEntries());
  assert.notEqual(forked.getSessionFile(), parentFile);
});

test("branch(parentLeafId) aligns the fork's leaf, and later appends extend from it", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("first"));
  const branchAt = parent.appendMessage(assistant("second"));
  parent.appendMessage(user("third"));
  const parentFile = parent.getSessionFile()!;

  const forked = SessionManager.forkFrom(parentFile, cwd, forks, { id: "shared-id" });
  assert.equal(forked.getLeafId(), parent.getLeafId());

  forked.branch(branchAt);
  assert.equal(forked.getLeafId(), branchAt);
  const appended = forked.appendMessage(user("child continuation"));
  const appendedEntry = forked.getEntry(appended);
  assert.equal(appendedEntry?.parentId, branchAt);
});

test("session_info and plain custom entries project zero messages; custom_message and compaction project", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("parent question"));
  const assistantEntry = parent.appendMessage(assistant("parent answer"));
  const infoId = parent.appendSessionInfo("Parent thread");
  const customId = parent.appendCustomEntry("pi-subagent:root-state", { any: "payload" });
  const customMessageId = parent.appendCustomMessageEntry(
    "pi-subagent:update",
    "visible custom message",
    false,
  );
  const compactionId = parent.appendCompaction("compacted summary", assistantEntry, 100);
  const parentFile = parent.getSessionFile()!;

  // Fork, then append exactly the zero-projection entries a fork driver adds.
  const forked = SessionManager.forkFrom(parentFile, cwd, forks, { id: "shared-id" });
  const before = forked.buildSessionProjection().messages.length;
  const forkInfoId = forked.appendSessionInfo("Forked thread");
  const ownershipId = forked.appendCustomEntry("pi-subagent:thread-ownership", {
    inheritedCount: 2,
  });
  const after = forked.buildSessionProjection().messages.length;
  assert.equal(after, before, "fork bookkeeping appends must not add model-visible messages");

  const projection = forked.buildSessionProjection();
  // The exported builder agrees with the manager method on the same entries.
  assert.deepEqual(buildSessionProjection(forked.getEntries(), forked.getLeafId()), projection);
  const messagesFor = (id: string) =>
    projection.entries.find((entry) => entry.sourceEntry.id === id)?.messages ?? [];
  assert.deepEqual(messagesFor(infoId), []);
  assert.deepEqual(messagesFor(customId), []);
  assert.deepEqual(messagesFor(forkInfoId), []);
  assert.deepEqual(messagesFor(ownershipId), []);
  assert.ok(messagesFor(customMessageId).length > 0, "custom_message reaches the model");
  assert.ok(messagesFor(compactionId).length > 0, "compaction summary reaches the model");

  // Same statement at the single-entry level, independent of the branch walk.
  for (const id of [infoId, customId, forkInfoId, ownershipId]) {
    assert.deepEqual(sessionEntryToContextMessages(forked.getEntry(id)!), []);
  }
  assert.equal(sessionEntryToContextMessages(forked.getEntry(customMessageId)!).length, 1);
  assert.equal(sessionEntryToContextMessages(forked.getEntry(compactionId)!).length, 1);
});

test("a forked child's own custom_message is model-visible while plain state stays inert", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("parent question"));
  parent.appendMessage(assistant("parent answer"));
  const forked = SessionManager.forkFrom(parent.getSessionFile()!, cwd, forks, {
    id: "shared-id",
  });
  const before = forked.buildSessionProjection().messages.length;
  forked.appendCustomEntry("pi-subagent:fork-capture:v1", { systemBytes: "x" });
  assert.equal(forked.buildSessionProjection().messages.length, before);
  forked.appendCustomMessageEntry("pi-subagent:update", "child update", true);
  const projection = forked.buildSessionProjection();
  assert.equal(projection.messages.length, before + 1);
  assert.equal(projection.messages.at(-1)?.role, "custom");
});

test("assertValidSessionId rejects a malformed shared id before any copy happens", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("parent question"));
  assert.throws(
    () => SessionManager.forkFrom(parent.getSessionFile()!, cwd, forks, { id: "-bad-" }),
    /Session id must be non-empty/,
  );
});

test("a fork copy lands on the parent's leaf, including the empty branch", (t) => {
  const { cwd, parents, forks } = workspace(t);
  const parent = SessionManager.create(cwd, parents);
  parent.appendMessage(user("parent question"));
  parent.appendMessage(assistant("parent answer"));
  const parentLeaf = parent.getLeafId();
  assert.ok(parentLeaf);
  // Distinct ids: forkFrom names the file <millisecond>_<id> and refuses to clobber.
  let copy = 0;
  const fork = () =>
    SessionManager.forkFrom(parent.getSessionFile()!, cwd, forks, { id: `leaf-id-${copy++}` });

  // forkFrom copies every entry, so a fresh copy points at the last one written.
  const lastEntryLeaf = fork().getLeafId();
  assert.ok(lastEntryLeaf, "the copy starts on the file's last entry");

  const rewound = fork();
  applyParentLeaf(rewound, parentLeaf);
  assert.equal(rewound.getLeafId(), parentLeaf);

  // /tree back to the first prompt leaves the parent before every entry: the
  // copy must not inherit the file's last entry as if it were the branch.
  const empty = fork();
  applyParentLeaf(empty, null);
  assert.equal(empty.getLeafId(), null);
  assert.deepEqual(empty.getBranch(), []);
  assert.deepEqual(empty.buildSessionProjection().messages, []);
});
