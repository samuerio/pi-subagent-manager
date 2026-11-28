import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SessionManager, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import {
  ForkIneligibleError,
  assertForkEligible,
  type ForkEligibilityInput,
  type ParentModelInfo,
} from "../src/orch/eligibility.ts";
import type { CapturedRequest, ModelIdentityRef } from "../src/orch/capture.ts";

const parentModel: ModelIdentityRef = {
  provider: "openai",
  model: "gpt-5",
  api: "openai-completions",
};

const captureFor = (
  sessionId: string,
  modelIdentity: ModelIdentityRef = parentModel,
): CapturedRequest => ({
  sessionId,
  systemBytes: "head",
  toolOrder: ["read"],
  modelIdentity,
  thinkingLevel: "medium",
});

const system = (content: string): Message => ({ role: "system", content, timestamp: 1 });
const user = (content: string): Message => ({ role: "user", content, timestamp: 1 });
const assistant = (text: string): Message => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "openai-completions",
  provider: "openai",
  model: "gpt-5",
  stopReason: "stop",
  timestamp: 1,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

function tempDir(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "subagent-eligibility-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** A persisted synthetic parent session holding exactly these messages. */
function parentSession(t: TestContext, messages: Message[]): SessionManager {
  const cwd = tempDir(t);
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  for (const message of messages) manager.appendMessage(message);
  return manager;
}

/** The parent's projected context, built the way the child's replay sees it. */
function projectedMessages(file: string, leafId: string | null): AgentMessage[] {
  const parent = SessionManager.open(file);
  if (leafId !== null) parent.branch(leafId);
  return parent.buildContextEntries().flatMap((entry) => sessionEntryToContextMessages(entry));
}

const systemCount = (messages: AgentMessage[]): number =>
  messages.filter((message) => message.role === "system").length;

function inputFor(
  manager: SessionManager,
  overrides: Partial<ForkEligibilityInput> = {},
): ForkEligibilityInput {
  const sessionId = manager.getSessionId();
  return {
    capture: captureFor(sessionId),
    parentBranchIds: new Set(manager.getBranch().map((entry) => entry.id)),
    parentModelIdentity: parentModel,
    parentFile: manager.getSessionFile(),
    parentLeafId: manager.getLeafId(),
    resolveModel: () => ({ api: "openai-completions" }),
    ...overrides,
  };
}

/** Runs the assertion, requiring a refusal, and returns it. */
function rejection(run: () => void): ForkIneligibleError {
  try {
    run();
  } catch (error) {
    assert.ok(
      error instanceof ForkIneligibleError,
      `expected ForkIneligibleError, got ${String(error)}`,
    );
    return error;
  }
  return assert.fail("expected the fork spawn to be refused");
}

const forkModel = (): ParentModelInfo => ({ api: "openai-completions" });

/** A parent whose projected context carries a system message beyond the head:
 * the shape an anthropic model with supportsMidConvoSystemMessages inlines. */
const midSystemParent = (t: TestContext): SessionManager =>
  parentSession(t, [
    system("head"),
    user("first task"),
    system("mid-transcript instruction"),
    user("second task"),
  ]);

test("a mid-transcript system message does not refuse the fork", (t) => {
  const manager = midSystemParent(t);
  const file = manager.getSessionFile();
  assert.ok(file);
  // Fixture sanity: the projection really carries a second system message.
  assert.equal(systemCount(projectedMessages(file, manager.getLeafId())), 2);
  const before = readFileSync(file, "utf8");

  // No live set: the restored-parent path reads the file and settles staleness.
  assert.doesNotThrow(() =>
    assertForkEligible(
      inputFor(manager, {
        capture: { ...captureFor(manager.getSessionId()), captureLeafId: manager.getLeafId() },
        parentBranchIds: undefined,
        resolveModel: () => ({ api: "anthropic-messages" }),
      }),
    ),
  );
  // Eligibility is a read-only assertion: the fork source must be byte-identical.
  assert.equal(readFileSync(file, "utf8"), before);
});

test("the live branch settles a mid-transcript system parent without reading the file", (t) => {
  const manager = midSystemParent(t);
  const file = manager.getSessionFile();
  assert.ok(file);
  // Unparseable but non-empty: only a read could notice, and the live set must not read.
  writeFileSync(file, "not a pi session\n");
  assert.doesNotThrow(() =>
    assertForkEligible(
      inputFor(manager, {
        capture: { ...captureFor(manager.getSessionId()), captureLeafId: manager.getLeafId() },
        resolveModel: () => ({ api: "anthropic-messages" }),
      }),
    ),
  );
});

test("a compaction does not change eligibility for a mid-transcript system parent", (t) => {
  const cwd = tempDir(t);
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  manager.appendMessage(system("head"));
  manager.appendMessage(user("first task"));
  const keptId = manager.appendMessage(user("kept question"));
  manager.appendMessage(system("mid-transcript instruction"));
  manager.appendMessage(assistant("kept answer"));
  manager.appendCompaction("summary of the compacted prefix", keptId, 1234);

  const file = manager.getSessionFile();
  assert.ok(file);
  // The projection collapses the retained system messages to the head one.
  assert.equal(systemCount(projectedMessages(file, manager.getLeafId())), 1);

  assert.doesNotThrow(() =>
    assertForkEligible(
      inputFor(manager, {
        capture: { ...captureFor(manager.getSessionId()), captureLeafId: manager.getLeafId() },
        parentBranchIds: undefined,
        resolveModel: () => ({ api: "anthropic-messages" }),
      }),
    ),
  );
});

test("a virtual child model is refused before the no-capture rule", () => {
  const virtual: ModelIdentityRef = { provider: "pi", model: "virtual-model", api: "pi-virtual" };
  const error = rejection(() =>
    assertForkEligible({
      capture: undefined,
      parentModelIdentity: virtual,
      parentFile: undefined,
      parentLeafId: null,
      resolveModel: (identity) => ({ api: identity.api }),
    }),
  );
  assert.equal(error.reason, "virtual-model");
  assert.match(error.message, /pi-virtual/);
  assert.match(error.message, /cannot be reproduced in a child session/);
  assert.match(error.message, /Switch the main session to a physical model/);
});

test("a captured virtual model is refused even with a persisted parent file", (t) => {
  const manager = parentSession(t, [system("head"), user("first task")]);
  const virtual: ModelIdentityRef = { provider: "pi", model: "virtual-model", api: "pi-virtual" };
  const error = rejection(() =>
    assertForkEligible(
      inputFor(manager, {
        capture: captureFor(manager.getSessionId(), virtual),
        parentModelIdentity: virtual,
        resolveModel: (identity) => ({ api: identity.api }),
      }),
    ),
  );
  assert.equal(error.reason, "virtual-model");
});

test("no capture is refused with the supported API families", (t) => {
  const manager = parentSession(t, [system("head"), user("first task")]);
  const error = rejection(() =>
    assertForkEligible(inputFor(manager, { capture: undefined, parentFile: undefined })),
  );
  assert.equal(error.reason, "no-capture");
  assert.match(error.message, /not sent a request yet/);
  assert.match(error.message, /openai-completions, openai-responses/);
  assert.match(error.message, /not one of the supported families/);
});

test("an unparsed payload is reported as a shape problem, not an unsupported family", (t) => {
  const manager = parentSession(t, [system("head"), user("first task")]);
  const error = rejection(() =>
    assertForkEligible(
      inputFor(manager, {
        capture: undefined,
        parentFile: undefined,
        unparsedApi: "openai-responses",
      }),
    ),
  );
  assert.equal(error.reason, "no-capture");
  // The family is supported; saying otherwise sends the user after the wrong fix.
  assert.doesNotMatch(error.message, /not one of the supported families/);
  assert.match(error.message, /api "openai-responses"/);
  assert.match(error.message, /could not be read back/);
  assert.match(error.message, /openai-responses/);
});

test("a capture from an abandoned branch is refused; an on-branch leaf passes", (t) => {
  const manager = parentSession(t, [system("head"), user("first task"), assistant("a")]);
  const firstUser = manager
    .getEntries()
    .find(
      (entry) =>
        entry.type === "message" && (entry as { message?: Message }).message?.role === "user",
    );
  assert.ok(firstUser, "the fixture wrote a user entry");
  // Walking back to the first user message abandons everything after it: those
  // entries keep their ids and stay in the file, but leave the active path.
  const abandoned = manager.getLeafId();
  assert.ok(abandoned);
  manager.branch(firstUser.id);
  manager.appendMessage(user("second task"));
  const onBranch = manager.getLeafId();
  const captureWith = (leaf: string) => ({
    ...captureFor(manager.getSessionId()),
    captureLeafId: leaf,
  });

  // /tree does not change the session id, so only the entry-level membership
  // check can reject a capture whose bytes describe the abandoned branch.
  const error = rejection(() =>
    assertForkEligible(inputFor(manager, { capture: captureWith(abandoned) })),
  );
  assert.equal(error.reason, "session-mismatch");
  assert.match(error.message, /no longer active/);

  assert.doesNotThrow(() =>
    assertForkEligible(inputFor(manager, { capture: captureWith(onBranch!) })),
  );
});

test("a capture from another session id still forks when its leaf is on this branch", (t) => {
  const manager = parentSession(t, [system("head"), user("first task")]);
  const leaf = manager.getLeafId();
  assert.ok(leaf);

  // pi's `/fork` copies entries verbatim under a new session id, so the id says
  // nothing about the bytes: membership is what decides, for the live set and
  // for the file-backed read alike.
  const copied = { ...captureFor("session-that-produced-the-bytes"), captureLeafId: leaf };
  assert.doesNotThrow(() => assertForkEligible(inputFor(manager, { capture: copied })));
  assert.doesNotThrow(() =>
    assertForkEligible(inputFor(manager, { capture: copied, parentBranchIds: undefined })),
  );
});

test("/tree back to the first prompt leaves no branch, so every capture is stale", (t) => {
  const manager = parentSession(t, [system("head"), user("first task"), assistant("a")]);
  const abandoned = manager.getLeafId();
  assert.ok(abandoned);
  // What the editor does when the first user message is re-opened: leaf = its
  // parent, which is null. The file still holds every entry, and both reads must
  // notice that nothing is on the branch.
  manager.resetLeaf();
  const capture = { ...captureFor(manager.getSessionId()), captureLeafId: abandoned };

  const live = rejection(() => assertForkEligible(inputFor(manager, { capture })));
  assert.equal(live.reason, "session-mismatch");
  assert.match(live.message, /no longer active/);

  // Without the live set the file read has to reset the pointer itself, or it
  // would treat the last entry written as the branch.
  const fromFile = rejection(() =>
    assertForkEligible(inputFor(manager, { capture, parentBranchIds: undefined })),
  );
  assert.equal(fromFile.reason, "session-mismatch");
});

test("the live branch set decides, not the parent file's last entry", (t) => {
  const manager = parentSession(t, [system("head"), user("first task"), assistant("a")]);
  const leaf = manager.getLeafId();
  assert.ok(leaf);
  const capture = { ...captureFor(manager.getSessionId()), captureLeafId: leaf };
  // A leaf the file does not contain is still eligible when the live set holds
  // it: the set is authoritative, so a stale file cannot revive dead bytes.
  assert.doesNotThrow(() =>
    assertForkEligible(inputFor(manager, { capture, parentBranchIds: new Set([leaf]) })),
  );
  // And the inverse: the file has the entry, the live branch does not.
  const error = rejection(() =>
    assertForkEligible(inputFor(manager, { capture, parentBranchIds: new Set(["other-leaf"]) })),
  );
  assert.equal(error.reason, "session-mismatch");
});

test("a missing, nonexistent or empty parent file is refused as no-parent-file", (t) => {
  const cwd = tempDir(t);
  const missing = rejection(() =>
    assertForkEligible({
      capture: captureFor("session"),
      parentModelIdentity: parentModel,
      parentFile: undefined,
      parentLeafId: null,
      resolveModel: () => ({ api: "openai-completions" }),
    }),
  );
  assert.equal(missing.reason, "no-parent-file");
  assert.match(missing.message, /--no-session/);
  assert.match(missing.message, /persisted parent session/);

  const nonexistent = join(cwd, "sessions", "does-not-exist.jsonl");
  const absent = rejection(() =>
    assertForkEligible({
      capture: captureFor("session"),
      parentModelIdentity: parentModel,
      parentFile: nonexistent,
      parentLeafId: null,
      resolveModel: () => ({ api: "openai-completions" }),
    }),
  );
  assert.equal(absent.reason, "no-parent-file");
  assert.match(absent.message, /does-not-exist\.jsonl/);

  // Empty and corrupt files are refused as no-parent-file, never as a leaked parse error.
  const empty = join(cwd, "empty.jsonl");
  writeFileSync(empty, "");
  const emptyError = rejection(() =>
    assertForkEligible({
      capture: captureFor("session"),
      parentModelIdentity: parentModel,
      parentFile: empty,
      parentLeafId: null,
      resolveModel: forkModel,
    }),
  );
  assert.equal(emptyError.reason, "no-parent-file");
  // The empty file must not be seeded with a header by the read-only scan.
  assert.equal(readFileSync(empty, "utf8"), "");
});

test("an unreadable or corrupt parent file is refused, not leaked", (t) => {
  const cwd = tempDir(t);
  const unreadable = (reason: string): ForkIneligibleError =>
    rejection(() =>
      assertForkEligible({
        capture: captureFor("session"),
        parentModelIdentity: parentModel,
        parentFile: reason,
        parentLeafId: "parent-leaf",
        resolveModel: forkModel,
      }),
    );

  const corrupt = join(cwd, "corrupt.jsonl");
  writeFileSync(corrupt, "not a pi session\n");
  const corruptError = unreadable(corrupt);
  assert.equal(corruptError.reason, "no-parent-file");
  assert.match(corruptError.message, /cannot be read as a persisted pi session/);
  // The underlying failure is named, so the user is not sent to "repair a file"
  // for a leaf that is merely missing from it.
  assert.match(corruptError.message, /\(.+\).*Start pi without --no-session/);
  assert.equal(readFileSync(corrupt, "utf8"), "not a pi session\n");

  // A directory where a session file should be: every read throws.
  const directory = join(cwd, "a-directory.jsonl");
  mkdirSync(directory);
  const directoryError = unreadable(directory);
  assert.equal(directoryError.reason, "no-parent-file");
  assert.ok(directoryError instanceof ForkIneligibleError);
});

test("a leaf id absent from the parent file is refused as no-parent-file", (t) => {
  const manager = parentSession(t, [
    system("head"),
    user("first task"),
    system("mid"),
    user("next"),
  ]);
  const error = rejection(() =>
    assertForkEligible(
      inputFor(manager, {
        parentBranchIds: undefined,
        parentLeafId: "entry-from-another-file",
        resolveModel: forkModel,
      }),
    ),
  );
  assert.equal(error.reason, "no-parent-file");
  assert.match(error.message, /entry-from-another-file/);
});
