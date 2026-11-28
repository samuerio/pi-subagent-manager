import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureToEntry, FORK_CAPTURE_TYPE } from "../../src/orch/capture.ts";
import type { TestContext } from "node:test";
import type { CapturedRequest, ModelIdentityRef } from "../../src/orch/capture.ts";
import type { AgentDriver, ManagerOptions, RootForkInputs } from "../../src/types.ts";

/** Loose JSONL entry shape: fixtures only need ids and serializability. */
export type ForkSessionEntry = { id: string } & Record<string, unknown>;

/** A persisted parent transcript: the forkFrom source and its leaf. */
export interface SessionFixture {
  dir: string;
  file: string;
  id: string;
  leafId: string | null;
  entries: ForkSessionEntry[];
}

export interface ParentModelStub {
  api: string;
}

export const FORK_TEST_SESSION_ID = "fork-test-session";

/** A synthetic capture of the parent's last provider request. Everything a
 * fork driver needs is present, so tests never depend on a live provider. */
export function testCapture(overrides: Partial<CapturedRequest> = {}): CapturedRequest {
  return {
    sessionId: FORK_TEST_SESSION_ID,
    captureLeafId: null,
    systemBytes: "PARENT SYSTEM BYTES (byte-identical replay)",
    toolOrder: ["read", "bash"],
    modelIdentity: {
      provider: "fork-test",
      model: "offline",
      api: "openai-completions",
    },
    thinkingLevel: "low",
    ...overrides,
  };
}

/** Initialize a lazy module-level temp root so fixtures that are not created
 * from a test context still get cleaned up when the test process exits. */
let sharedRoot: string | undefined;
function sharedTempRoot(): string {
  if (!sharedRoot) {
    sharedRoot = mkdtempSync(path.join(tmpdir(), "pi-subagent-fork-"));
    process.once("exit", () => {
      if (sharedRoot) rmSync(sharedRoot, { recursive: true, force: true });
    });
  }
  return sharedRoot;
}

const sessionHeader = (id: string, cwd: string) => ({
  type: "session",
  version: 3,
  id,
  timestamp: new Date(0).toISOString(),
  cwd,
});

const userEntry = (id: string, text: string, parentId: string | null) => ({
  type: "message",
  id,
  parentId,
  timestamp: new Date(0).toISOString(),
  message: { role: "user", content: text, timestamp: 1 },
});

const assistantEntry = (id: string, text: string, parentId: string | null) => ({
  type: "message",
  id,
  parentId,
  timestamp: new Date(0).toISOString(),
  message: {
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
  },
});

/**
 * Hand-write a minimal, valid pi session JSONL: header + one user and one
 * assistant message. `forkFrom` copies non-header lines verbatim, so this is
 * enough to stand in for a real parent file in manager-level tests.
 */
export function createSessionFixture(
  t: TestContext | undefined,
  options: {
    id?: string;
    cwd?: string;
    entries?: ForkSessionEntry[];
    /** Append raw JSONL lines after the header (used to plant fork_capture). */
    extraLines?: string[];
  } = {},
): SessionFixture {
  const id = options.id ?? FORK_TEST_SESSION_ID;
  const cwd = options.cwd ?? sharedTempRoot();
  const parent = mkdtempSync(path.join(t ? tmpdir() : sharedTempRoot(), "session-"));
  const file = path.join(parent, "session.jsonl");
  const entries: ForkSessionEntry[] =
    options.entries ??
    ([
      userEntry("entry-user", "parent question", null),
      assistantEntry("entry-assistant", "parent answer", "entry-user"),
    ] as ForkSessionEntry[]);
  const lines = [
    JSON.stringify(sessionHeader(id, cwd)),
    ...entries.map((entry) => JSON.stringify(entry)),
    ...(options.extraLines ?? []),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`);
  const last = entries.at(-1);
  const fixture: SessionFixture = {
    dir: parent,
    file,
    id,
    leafId: last?.id ?? null,
    entries,
  };
  t?.after(() => rmSync(parent, { recursive: true, force: true }));
  return fixture;
}

/** A `fork_capture` custom entry, zero-projection by construction. Built from
 * captureToEntry so the persisted shape has exactly one definition. */
export function forkCaptureLine(
  capture: CapturedRequest = testCapture(),
  entryId = "fork-capture-entry",
): string {
  return JSON.stringify({
    type: "custom",
    customType: FORK_CAPTURE_TYPE,
    id: entryId,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    data: captureToEntry(capture),
  });
}

/**
 * A complete root-fork fixture: capture, persisted parent session, leaf and
 * the matching ManagerOptions stubs. Tests that spawn /root/<name> can spread
 * `managerOptions` into their ManagerOptions and assert against `inputs`.
 */
export function forkEnvironment(
  t: TestContext | undefined,
  options: {
    capture?: Partial<CapturedRequest>;
    inputs?: Partial<RootForkInputs>;
    model?: ParentModelStub;
  } = {},
): {
  captured: CapturedRequest;
  session: SessionFixture;
  inputs: RootForkInputs;
  managerOptions: Pick<ManagerOptions, "rootForkInputs" | "resolveForkModel">;
} {
  const captured = testCapture(options.capture);
  // The file carries the capture a restore reads back from the child itself.
  const session = createSessionFixture(t, {
    id: captured.sessionId,
    extraLines: [forkCaptureLine(captured)],
  });
  const inputs: RootForkInputs = {
    captured,
    branchIds: branchIdsOf(session),
    sessionFile: session.file,
    leafId: session.leafId,
    modelIdentity: captured.modelIdentity,
    ...options.inputs,
  };
  return {
    captured,
    session,
    inputs,
    managerOptions: {
      rootForkInputs: () => inputs,
      resolveForkModel: () => ({
        api: "openai-completions",
        ...options.model,
      }),
    },
  };
}

/** The entry ids on the fixture leaf's path, the way the live adapter reads them. */
export function branchIdsOf(session: SessionFixture): ReadonlySet<string> {
  const byId = new Map(session.entries.map((entry) => [entry.id, entry]));
  const ids = new Set<string>();
  let current = session.leafId ? byId.get(session.leafId) : undefined;
  while (current) {
    ids.add(current.id);
    const parentId = (current as { parentId?: string | null }).parentId;
    current = parentId ? byId.get(parentId) : undefined;
  }
  return ids;
}

/** Fields a fake parent driver needs so a nested spawn can fork from it. */
export function fakeForkSource(
  session: SessionFixture,
  captured: CapturedRequest = testCapture({ sessionId: session.id }),
): Pick<AgentDriver, "sessionFile" | "sessionLeafId" | "getForkCapture"> {
  return {
    sessionFile: session.file,
    sessionLeafId: session.leafId,
    getForkCapture: () => captured,
  };
}

/** Model identity stub for resolveForkModel assertions. */
export const testModelIdentity: ModelIdentityRef = {
  provider: "fork-test",
  model: "offline",
  api: "openai-completions",
};
