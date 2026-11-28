import { existsSync, statSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { modelIdentity } from "../prefs/models.ts";
import { FORK_SUPPORTED_APIS } from "./capture.ts";
import type { CapturedRequest, ModelIdentityRef } from "./capture.ts";

/** Why a fork spawn was refused. One class per eligibility rule; the message
 * always names the constraint and the way out. No fallback path exists. */
export type ForkRejection = "virtual-model" | "no-capture" | "session-mismatch" | "no-parent-file";

export class ForkIneligibleError extends Error {
  constructor(
    public readonly reason: ForkRejection,
    message: string,
  ) {
    super(message);
    this.name = "ForkIneligibleError";
  }
}

export interface ParentModelInfo {
  api: string;
}

export interface ForkEligibilityInput {
  /** The parent's last captured provider request, if any. */
  capture: CapturedRequest | undefined;
  /** Api of the parent's last request when the payload shape did not parse, so
   * "nothing sent yet" and "sent a shape this parser cannot read" stay apart. */
  unparsedApi?: string;
  /** Ids on the spawning session's live branch, read fresh at spawn time. Entry
   * ids are copied verbatim by `forkFrom`, so membership is what proves the
   * capture still describes the transcript a fork would replay: a session id
   * that differs can be a verbatim copy of the same entries (pi's `/fork`), and
   * a matching id says nothing about `/tree`. Live child-driver slots and
   * file-rebuilt captures are bound to their branch by construction and omit
   * this; they fall back to reading the parent file. */
  parentBranchIds?: ReadonlySet<string>;
  /** The live parent model, for the virtual-model refusal even without a capture. */
  parentModelIdentity: ModelIdentityRef | undefined;
  /** Parent session file; forkFrom copies it verbatim. */
  parentFile: string | undefined;
  /** `undefined` means the parent's leaf was never recorded; the file decides. */
  parentLeafId: string | null | undefined;
  /** Resolves a model identity through the root registry (virtual detection, compat). */
  resolveModel(identity: ModelIdentityRef): ParentModelInfo | undefined;
}

const SUPPORTED_APIS = FORK_SUPPORTED_APIS.join(", ");

const modelLabel = (identity: ModelIdentityRef | undefined): string =>
  identity
    ? modelIdentity({ provider: identity.provider, id: identity.model })
    : "the main session's model";

const fileLabel = (file: string | undefined): string =>
  file ? `"${file}"` : "the parent session file";

function reject(reason: ForkRejection, message: string): never {
  throw new ForkIneligibleError(reason, message);
}

/** A forkFrom source must exist and hold at least a header: an empty file gives
 * the copy nothing to replay (and SessionManager.open would seed one). */
function isUsableSessionFile(file: string | undefined): file is string {
  if (!file) return false;
  try {
    return existsSync(file) && statSync(file).size > 0;
  } catch {
    return false;
  }
}

/**
 * Fail-fast fork eligibility (plan §"fork 资格检查"). Throws ForkIneligibleError
 * when any rule fails; returns silently when the fork may proceed.
 *
 * Rules, in order:
 * 1. virtual-model: the model that will run in the child (capture.modelIdentity,
 *    falling back to parentModelIdentity) resolves to api "pi-virtual".
 * 2. no-capture: no parsed capture (parent never sent a request, or its API
 *    family is not one of FORK_SUPPORTED_APIS).
 * 3. session-mismatch: the capture's leaf id is not on the parent's active
 *    branch (/tree to an abandoned branch or to an ancestor), so its bytes
 *    describe a transcript this fork would not replay.
 * 4. no-parent-file: the parent has no session file to forkFrom (--no-session).
 *
 * There is deliberately no mid-transcript-system rule. Models whose API family
 * inlines system messages mid-request (anthropic with
 * supportsMidConvoSystemMessages) keep a pending one at the very end of the
 * wire request, so the child's identity tail can displace it; openai families
 * append only and are provably unaffected. The cost of allowing the anthropic
 * case is bounded and documented in docs/threads.md ("Anthropic tail"),
 * whereas refusing it removes the fork on exactly the models that need it.
 *
 * Error messages must name the constraint and the way out (switch model /
 * supported API families / persisted parent session).
 */
export function assertForkEligible(input: ForkEligibilityInput): void {
  const { capture } = input;

  // 1. The child runs the parent's model, so a virtual parent has no bytes to reproduce.
  const childIdentity = capture?.modelIdentity ?? input.parentModelIdentity;
  const childModel = childIdentity ? input.resolveModel(childIdentity) : undefined;
  if (childModel?.api === "pi-virtual") {
    reject(
      "virtual-model",
      `Fork spawn refused: ${modelLabel(childIdentity)} is a virtual model (api "pi-virtual"), so the main session's model cannot be reproduced in a child session and its request bytes cannot be replayed. Switch the main session to a physical model, then retry the spawn.`,
    );
  }

  // 2. One refusal covers both causes (nothing sent yet / unparsed API family).
  if (!capture) {
    const api = input.parentModelIdentity?.api;
    // A payload was seen but not parsed: the family may well be supported, so
    // naming it as unsupported would send the user after the wrong problem.
    const seen = input.unparsedApi;
    reject(
      "no-capture",
      seen
        ? `Fork spawn refused: the parent sent a request on api "${seen}", but its payload shape could not be read back (the head system text or the tool declaration order was not where the parser looks), so its bytes cannot be replayed. A fork requires a request shaped by one of ${SUPPORTED_APIS}; send one, or report this shape so the parser can learn it, then retry the spawn.`
        : `Fork spawn refused: there is no captured request to replay. Either the parent has not sent a request yet in this session, or its model's API family (${api ?? "unknown"}) is not one of the supported families (${SUPPORTED_APIS}). Send a request from a supported model, then retry the spawn.`,
    );
  }

  // 4. forkFrom copies the parent file verbatim; an in-memory-only parent has no source.
  if (!isUsableSessionFile(input.parentFile)) {
    reject(
      "no-parent-file",
      `Fork spawn refused: a fork copies the parent session file verbatim, but ${fileLabel(input.parentFile)} is missing or empty, so there is nothing to replay. Fork requires a persisted parent session: start pi without --no-session, then retry the spawn.`,
    );
  }
  const parentFile = input.parentFile;

  // 3. The capture leaf must still sit on the branch the fork will copy.
  const captureLeafId = capture.captureLeafId ?? null;
  const liveBranch = input.parentBranchIds;
  const refuseOffBranch = (): never =>
    reject(
      "session-mismatch",
      `Fork spawn refused: the captured request was made on a branch that is no longer active (e.g. after /tree), so its bytes do not describe the transcript a fork would replay. Send a new request on the active branch, then retry the spawn.`,
    );
  // The live set settles staleness in memory; only a restored parent (no live
  // manager) has to open the file.
  if (liveBranch) {
    if (captureLeafId != null && !liveBranch.has(captureLeafId)) refuseOffBranch();
    return;
  }
  const parentLeafId = input.parentLeafId;
  // Nothing to position and nothing to verify: the copy keeps the file's leaf.
  if (captureLeafId == null && parentLeafId === undefined) return;

  try {
    const parent = SessionManager.open(parentFile);
    if (parentLeafId !== undefined) applyParentLeaf(parent, parentLeafId);
    // Entry-level membership on the active path: /tree to an abandoned
    // branch or to an ancestor drops the capture leaf off the path entirely.
    if (captureLeafId != null && !parent.getBranch().some((entry) => entry.id === captureLeafId)) {
      refuseOffBranch();
    }
  } catch (error) {
    if (error instanceof ForkIneligibleError) throw error;
    // The same reason covers an unreadable file, a leaf that is not in the file
    // (e.g. --no-session) and an unexpected entry shape; name the actual cause.
    const cause = error instanceof Error ? error.message : String(error);
    reject(
      "no-parent-file",
      `Fork spawn refused: the fork source ${fileLabel(parentFile)} cannot be read as a persisted pi session, so the parent transcript cannot be replayed (${cause}). Start pi without --no-session (or repair that file), then retry the spawn.`,
    );
  }
}

/** Point a session manager at the parent's branch. A null leaf means the parent
 * sat before its first entry (/tree back to the first prompt), and loading the
 * file leaves the pointer on the last entry written instead, so the read has to
 * say so explicitly. Both the eligibility read and the fork copy use this. */
export function applyParentLeaf(parent: SessionManager, leafId: string | null): void {
  if (leafId !== null) parent.branch(leafId);
  else parent.resetLeaf();
}
