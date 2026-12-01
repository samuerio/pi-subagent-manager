/**
 * Silent prompt probe: forces one COMPLETE request through the provider boundary
 * so the capture recorder sees the exact bytes a fork replays, without letting
 * that request reach the provider.
 *
 * Why it exists: the command path (`/agents fork:<agent>`) can run at idle right
 * after `/resume`, when this process has made no request yet and the in-memory
 * capture is empty. Tool-driven spawns always follow a request, so only the
 * command path ever needs this.
 *
 * The abort happens inside `before_provider_request`, not at `turn_start`: the
 * payload is then fully built (hidden declarations and the forced prompt
 * included), which is what makes the probe's bytes identical to a real
 * request's instead of a near-miss render. Measured: the aborted request never
 * reaches the network, while `turn_end` still fires for the tombstones.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { SettingsManager, shouldCompact } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CaptureRecorder } from "./capture.ts";
import { FORK_SUPPORTED_APIS, type ForkSupportedApi } from "./capture.ts";

const DEFAULT_PROBE_TIMEOUT_MS = 8_000;

export interface RootProbeOptions {
  /** The root recorder the probe payload must land in. */
  capture: CaptureRecorder;
  /** Subagent mode; probing is pointless while subagents are off. */
  subagentMode(): string;
  /** Pending root work (mailbox delivery, recap wake): a probe run would swallow it. */
  hasPendingRootTurn(): boolean;
  /** How long a send may take to start a run; tests shorten it. */
  timeoutMs?: number;
}

export interface RootProbe {
  /**
   * Run one probe. Resolves true when a capture is available afterwards, false
   * when the probe is unsafe, already failed for this branch, or came back empty.
   */
  run(ctx: ExtensionContext): Promise<boolean>;
}

interface ProbeIdentity {
  role: "user" | "assistant";
  timestamp: number;
}

interface ProbeAttempt {
  token: string;
  phase: "waiting" | "running";
  /**
   * Set at this run's `turn_start`, cleared by the payload hook. The session
   * runs one agent run at a time, so a flag on the attempt identifies our
   * request without depending on async-context propagation reaching the
   * provider boundary.
   */
  abortNextRequest: boolean;
  /** Messages this run created: only these get blanked and tombstoned. */
  identities: ProbeIdentity[];
  /** Set once the run's first user message was claimed. */
  promptSeen: boolean;
  settled: boolean;
  resolve: (captured: boolean) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** A persisted thinking level is untrusted; only the parsed families are probed. */
function isProbeableApi(api: string): api is ForkSupportedApi {
  return (FORK_SUPPORTED_APIS as readonly string[]).includes(api);
}

function isBlankUserContent(content: string | readonly { type: string; text?: string }[]): boolean {
  if (typeof content === "string") return content === "";
  return content.every((part) => part.type === "text" && (part.text ?? "") === "");
}

export function registerRootProbe(pi: ExtensionAPI, options: RootProbeOptions): RootProbe {
  /** Correlation token, visible only inside our own sendUserMessage() call. */
  const probeToken = new AsyncLocalStorage<string>();
  let attempt: ProbeAttempt | null = null;
  /** Whether the probe hid the working row, so only it restores it. */
  let workingHidden = false;
  /** Branches whose probe already came back empty: never retry the same one. */
  const failedBranches = new Set<string>();
  /**
   * Orphaned probe artifacts found at session_start. The parent's session
   * manager is read-only here, so they earn their tombstones at the next
   * turn_end — the probe's own run always provides one before the fork copies
   * the file.
   */
  let pendingOrphans: string[] = [];

  const isProbeRun = (): boolean => attempt !== null && probeToken.getStore() === attempt.token;

  function hideWorkingRow(ctx: ExtensionContext): void {
    if (workingHidden) return;
    workingHidden = true;
    ctx.ui.setWorkingVisible(false);
  }

  function restoreWorkingRow(ctx: ExtensionContext): void {
    if (!workingHidden) return;
    workingHidden = false;
    ctx.ui.setWorkingVisible(true);
  }

  function settle(target: ProbeAttempt, captured: boolean): void {
    if (target.settled) return;
    target.settled = true;
    // A turn that died before its payload must not abort the next real request.
    target.abortNextRequest = false;
    if (target.timer !== undefined) clearTimeout(target.timer);
    target.timer = undefined;
    target.resolve(captured);
  }

  /** Branch-scoped memo key: a probe result describes one point of one session. */
  function branchKey(ctx: ExtensionContext): string {
    return `${ctx.sessionManager.getSessionId()}:${ctx.sessionManager.getLeafId() ?? ""}`;
  }

  /** A session at the compaction threshold would compact mid-probe and rewrite the prefix. */
  function compactionDue(ctx: ExtensionContext): boolean {
    const model = ctx.model;
    const usage = ctx.getContextUsage();
    if (!model || usage?.tokens === null || usage?.tokens === undefined) return false;
    try {
      const settings = SettingsManager.inMemory(pi.getSettings(), {
        projectTrusted: ctx.isProjectTrusted(),
      });
      return shouldCompact(
        usage.tokens,
        usage.contextWindow,
        settings.getCompactionSettings(model),
      );
    } catch {
      // An unreadable threshold must not block the fork path.
      return false;
    }
  }

  function start(ctx: ExtensionContext): Promise<boolean> {
    return new Promise((resolve) => {
      const pending: ProbeAttempt = {
        token: randomUUID(),
        phase: "waiting",
        abortNextRequest: false,
        identities: [],
        promptSeen: false,
        settled: false,
        resolve,
        timer: undefined,
      };
      // Ownership outlives the timeout: a run that starts late must still be
      // claimed, aborted and cleaned, or an empty prompt would reach the
      // provider. A send that never starts a run leaves the probe unusable for
      // this process; the next real request re-arms the capture tier anyway.
      pending.timer = setTimeout(() => {
        settle(pending, false);
        // No run started, so nothing else would restore the row.
        if (pending.phase === "waiting") restoreWorkingRow(ctx);
      }, options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS);
      attempt = pending;
      // The probe is not the user's request; its run must not paint a working row.
      hideWorkingRow(ctx);
      // Fire and forget: pi reports a failed send through the extension error
      // channel, never by throwing here.
      probeToken.run(pending.token, () => pi.sendUserMessage(""));
    });
  }

  /**
   * Tombstone probe artifacts a previous process persisted without their
   * omission edits (it died between `message_end` and `turn_end`). They would
   * otherwise sit in the parent's projection and in every `forkFrom` copy,
   * truncating the prefix the fork exists to replay.
   */
  function reconcileOrphans(ctx: ExtensionContext): void {
    let entries: ReturnType<ExtensionContext["sessionManager"]["getEntries"]>;
    try {
      entries = ctx.sessionManager.getEntries();
    } catch {
      return;
    }
    const omitted = new Set<string>();
    for (const entry of entries) {
      if (entry.type === "context_edit") omitted.add(entry.targetId);
    }
    let branch: Set<string>;
    try {
      branch = new Set(ctx.sessionManager.getBranch().map((entry) => entry.id));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.type !== "message" || omitted.has(entry.id) || !branch.has(entry.id)) continue;
      const message = entry.message;
      const artifact =
        message.role === "user"
          ? isBlankUserContent(message.content)
          : message.role === "assistant" &&
            message.content.length === 0 &&
            message.stopReason === "stop" &&
            message.usage.totalTokens === 0;
      if (!artifact) continue;
      pendingOrphans.push(entry.id);
    }
  }

  pi.on("input", (event) => {
    // Another extension's input transform may have rewritten the empty prompt;
    // it carries no instructions, so keep it empty.
    if (!isProbeRun() || event.text === "") return undefined;
    return { action: "transform", text: "" };
  });

  pi.on("before_agent_start", (event) => {
    if (attempt === null || attempt.phase !== "waiting") return;
    // A foreign run keeps running untouched: only a user run we started may be
    // claimed. A pre-1.0 runtime omits `messageType`, so absence falls through
    // to the empty prompt, which only our own send carries.
    const messageType: string | undefined = event.messageType;
    if (messageType !== undefined && messageType !== "user") return;
    const mine = isProbeRun() || ("prompt" in event && event.prompt === "");
    if (!mine) return;
    attempt.phase = "running";
  });

  pi.on("turn_start", () => {
    if (attempt === null || attempt.phase !== "running") return;
    attempt.abortNextRequest = true;
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (attempt === null || !attempt.abortNextRequest) return undefined;
    attempt.abortNextRequest = false;
    // Record before aborting: the payload is complete, so the same recorder
    // that serves real requests stores the fork's replay bytes.
    options.capture.handler(event);
    ctx.abort();
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (attempt === null || attempt.phase !== "running") return;
    if (event.message.role === "user") {
      // Only the run's first user message is the probe prompt: a message
      // delivered while the run starts (a loop job, a queued send) is not ours.
      if (attempt.promptSeen) return;
      attempt.promptSeen = true;
    } else if (event.message.role !== "assistant") {
      return;
    }
    attempt.identities.push({
      role: event.message.role,
      timestamp: event.message.timestamp,
    });
  });

  pi.on("message_end", (event) => {
    if (attempt === null || attempt.phase !== "running") return undefined;
    const message = event.message;
    if (message.role === "user") {
      const mine = attempt.identities.some(
        (identity) => identity.role === "user" && identity.timestamp === message.timestamp,
      );
      return mine ? { message: { ...message, content: [] } } : undefined;
    }
    // The abort surfaces as an empty error row. Its wording differs per runtime
    // and API, so key on the shape and never hide a real answer.
    if (
      message.role === "assistant" &&
      message.content.length === 0 &&
      (message.stopReason === "error" || message.stopReason === "aborted")
    ) {
      return { message: { ...message, content: [], stopReason: "stop", errorMessage: undefined } };
    }
    return undefined;
  });

  pi.on("turn_end", (event) => {
    const edits: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
    // Aborted runs skip the before-settle boundary, so this turn is the only
    // place the probe's own entries can be omitted from later projections.
    const mine = attempt !== null && attempt.phase === "running" ? attempt : null;
    if (mine !== null) {
      for (const { sourceEntry, messages } of event.context.contextEntries) {
        if (sourceEntry.type !== "message" || messages.length === 0) continue;
        const message = sourceEntry.message;
        if (
          mine.identities.some(
            (identity) =>
              identity.role === message.role && identity.timestamp === message.timestamp,
          )
        ) {
          edits.push({ type: "context_edit", targetId: sourceEntry.id, replacement: null });
        }
      }
    }
    // Orphans of a previous process ride the same boundary, whether or not this
    // turn belongs to a probe.
    if (pendingOrphans.length > 0) {
      const onPath = new Set(event.context.contextEntries.map(({ sourceEntry }) => sourceEntry.id));
      for (const targetId of pendingOrphans) {
        if (onPath.has(targetId)) {
          edits.push({ type: "context_edit", targetId, replacement: null });
        }
      }
      pendingOrphans = [];
    }
    if (edits.length === 0) return undefined;
    return { entries: [...event.entries, ...edits] };
  });

  pi.on("agent_settled", (_event, ctx) => {
    const target = attempt;
    if (target === null || target.phase !== "running") return;
    attempt = null;
    restoreWorkingRow(ctx);
    settle(target, options.capture.get() !== undefined);
  });

  pi.on("session_start", (_event, ctx) => {
    failedBranches.clear();
    reconcileOrphans(ctx);
  });

  pi.on("session_tree", () => {
    failedBranches.clear();
  });

  pi.on("model_select", () => {
    failedBranches.clear();
  });

  pi.on("session_shutdown", (_event, ctx) => {
    restoreWorkingRow(ctx);
    if (attempt !== null) {
      const target = attempt;
      attempt = null;
      settle(target, false);
    }
    failedBranches.clear();
  });

  return {
    async run(ctx) {
      // Single flight: a second command while one probe is in the air waits for
      // nothing and simply reports the tier it has.
      if (attempt !== null) return false;
      if (options.subagentMode() === "off") return false;
      const model = ctx.model;
      if (!model) return false;
      // No parser for this family means no capture, so a probe cannot help.
      if (!isProbeableApi(model.api)) return false;
      // A queued root turn would be delivered into the probe run.
      if (options.hasPendingRootTurn()) return false;
      if (!ctx.isIdle() || ctx.hasPendingMessages()) return false;
      if (compactionDue(ctx)) return false;
      const key = branchKey(ctx);
      if (failedBranches.has(key)) return false;
      const captured = await start(ctx);
      if (!captured) failedBranches.add(key);
      return captured;
    },
  };
}
