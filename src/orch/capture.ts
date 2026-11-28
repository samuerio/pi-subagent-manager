import { existsSync, readFileSync } from "node:fs";
import { THINKING_LEVELS, type ThinkingLevel } from "../types.ts";

/**
 * The API families whose payload shapes are parsed. Each parser reads only the
 * head the fork replays verbatim (the leading system text and the declaration
 * order), so a family qualifies when pi rebuilds both from that head alone.
 * Expanding this set further also requires revisiting id sharing: pi-ai's
 * cleanupSessionResources registers stateful cleaners for other families.
 */
export const FORK_SUPPORTED_APIS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
] as const;
export type ForkSupportedApi = (typeof FORK_SUPPORTED_APIS)[number];

/** Full identity of the model that issued the captured request. `api` is
 * denormalized so restore can reproduce the model without a live registry hit. */
export interface ModelIdentityRef {
  provider: string;
  model: string;
  api: string;
}

/** The parent's last outgoing request, captured at the provider boundary.
 * systemBytes and toolOrder are the exact bytes the provider saw: parent
 * extensions mutate the prompt per-run, so base options diverge from the
 * last request. A fork replays these verbatim for a prefix-cache hit. */
export interface CapturedRequest {
  /** Session that recorded the capture. The child claims this id rather than
   * the live one: the provider scopes the prompt-cache bucket by it, and bytes
   * are only ever cached under the id that sent them. */
  sessionId: string;
  /** Branch entry the request was triggered from (the user message tip at
   * capture time). `forkFrom` copies entry ids verbatim, so membership in the
   * live branch is what makes a capture provably current: eligibility rejects a
   * capture whose leaf is not on the active branch path, and a session id would
   * not say that (/tree keeps it, pi's `/fork` changes it). */
  captureLeafId?: string | null;
  /** Fork runs on the captured level; normalized once here so every consumer
   * (driver settings, thread view) reads a valid union without re-coercing. */
  thinkingLevel: ThinkingLevel;
  systemBytes: string;
  toolOrder: string[];
  modelIdentity: ModelIdentityRef;
}

/** The two byte-exact fields a fork replays verbatim. */
interface RequestBytes {
  systemBytes: string;
  toolOrder: string[];
}

/** A persisted level is an untrusted string; anything unknown degrades to off. */
export function asThinkingLevel(raw: string | undefined): ThinkingLevel {
  return THINKING_LEVELS.includes(raw as ThinkingLevel) ? (raw as ThinkingLevel) : "off";
}

/** Persisted form: a zero-projection custom entry in the child's own session
 * file (plain custom entries never reach the model context). The registry
 * carries only a `fork: true` marker; the capture lives with its session. */
export const FORK_CAPTURE_TYPE = "pi-subagent:fork-capture:v1";
export interface ForkCaptureEntry {
  modelIdentity: ModelIdentityRef;
  thinkingLevel: string;
  systemBytes: string;
  toolOrder: string[];
  captureLeafId?: string | null;
}

/** openai-completions: messages[0] is `system` (or `developer` on reasoning
 * models) and tools are wrapped in a `function` envelope. Any malformed
 * declaration aborts the capture: a wrong order is worse than none. */
export function parseCompletionsPayload(payload: unknown): RequestBytes | undefined {
  const record = payload as
    | {
        messages?: Array<{ role?: unknown; content?: unknown }>;
        tools?: Array<{ function?: { name?: unknown } }>;
      }
    | null
    | undefined;
  const first = record?.messages?.[0];
  if (!first) return undefined;
  if (first.role !== "system" && first.role !== "developer") return undefined;
  if (typeof first.content !== "string") return undefined;
  const tools = record?.tools;
  if (tools !== undefined && !Array.isArray(tools)) return undefined;
  const toolOrder: string[] = [];
  for (const tool of tools ?? []) {
    const name = tool?.function?.name;
    if (typeof name !== "string") return undefined;
    toolOrder.push(name);
  }
  return { systemBytes: first.content, toolOrder };
}

/** Declaration carriers pi-ai interleaves with real messages. They hold tools or
 * effort, never conversation, so the head lookup steps over them. */
const RESPONSES_CARRIER_TYPES = new Set(["additional_tools", "configuration_update"]);

/** The head is the first real system/developer MESSAGE, which is not always the
 * first item: a `supportsAdditionalTools` transport declares every tool as an
 * `additional_tools` item at the head of `input`, pushing the system text behind
 * it. A real message (user/assistant/toolResult) before the head means this is
 * not a shape a fork can replay, so the scan gives up rather than searching. */
function findResponsesHead(
  input: ReadonlyArray<{ type?: unknown; role?: unknown; content?: unknown }>,
): string | undefined {
  for (const item of input) {
    // Carriers carry a `role` too (developer), so they must be recognized by
    // their `type` first or they would be mistaken for the head.
    if (typeof item?.type === "string" && RESPONSES_CARRIER_TYPES.has(item.type)) continue;
    if (item?.role === "system" || item?.role === "developer") {
      return typeof item.content === "string" ? item.content : undefined;
    }
    return undefined;
  }
  return undefined;
}

/** openai-responses: flat `input` items, with tools either in the top-level
 * `tools` array or — when the transport supports inline declarations — in
 * accumulating `additional_tools` items. Block-array system content is not
 * captured: only a clean string head guarantees byte-identical replay. */
export function parseResponsesPayload(payload: unknown): RequestBytes | undefined {
  const record = payload as
    | {
        input?: Array<{ type?: unknown; role?: unknown; content?: unknown; tools?: unknown }>;
        tools?: unknown;
      }
    | null
    | undefined;
  const input = record?.input;
  if (!Array.isArray(input) || input.length === 0) return undefined;
  const head = findResponsesHead(input);
  if (head === undefined) return undefined;
  const toolOrder: string[] = [];
  const declared = new Set<string>();
  const collect = (tools: unknown): boolean => {
    if (tools === undefined) return true;
    if (!Array.isArray(tools)) return false;
    for (const tool of tools as Array<{ type?: unknown; name?: unknown }>) {
      if (tool?.type !== undefined && tool?.type !== "function") return false;
      if (typeof tool?.name !== "string") return false;
      // Inline declarations accumulate and a re-declaration replaces the earlier
      // definition in place, so the first appearance fixes the order.
      if (declared.has(tool.name)) continue;
      declared.add(tool.name);
      toolOrder.push(tool.name);
    }
    return true;
  };
  if (!collect(record?.tools)) return undefined;
  for (const item of input) {
    if (item?.type !== "additional_tools") continue;
    if (!collect(item.tools)) return undefined;
  }
  return { systemBytes: head, toolOrder };
}

/** Injected by pi-ai on OAuth tokens and regenerated by every request, so a
 * captured system array carries it and a replayed string must not. */
const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/** pi-ai's anchor for native tool changes; it is added to the wire tool list by
 * the transport, not by the transcript, so capturing it would ask the child for
 * a declaration it can never resolve. */
const DEFERRED_TOOL_PLACEHOLDER = "__pi_deferred_placeholder__";

/** anthropic-messages: `system` is either the head string or a block list that
 * pi rebuilds as exactly one text block. The OAuth identity block is stripped
 * because the transport prepends it again, and any other multi-block system is
 * refused: one string cannot reproduce N block boundaries or their cache
 * breakpoints. */
export function parseAnthropicPayload(payload: unknown): RequestBytes | undefined {
  const record = payload as
    | {
        messages?: unknown;
        system?: unknown;
        tools?: Array<{ name?: unknown; function?: unknown }>;
      }
    | null
    | undefined;
  if (!Array.isArray(record?.messages)) return undefined;
  const system = record?.system;
  let systemBytes: string | undefined;
  if (typeof system === "string") {
    systemBytes = system;
  } else if (Array.isArray(system) && system.length > 0) {
    const blocks = system as Array<{ type?: unknown; text?: unknown }>;
    const head = blocks[0];
    const rest =
      head?.type === "text" && head.text === CLAUDE_CODE_IDENTITY ? blocks.slice(1) : blocks;
    if (rest.length !== 1) return undefined;
    const only = rest[0];
    if (only?.type !== "text" || typeof only.text !== "string") return undefined;
    systemBytes = only.text;
  }
  if (systemBytes === undefined || systemBytes === "") return undefined;
  const tools = record?.tools;
  if (tools !== undefined && !Array.isArray(tools)) return undefined;
  const toolOrder: string[] = [];
  for (const tool of tools ?? []) {
    if (typeof tool?.name !== "string" || tool.function !== undefined) return undefined;
    if (tool.name === DEFERRED_TOOL_PLACEHOLDER) continue;
    toolOrder.push(tool.name);
  }
  return { systemBytes, toolOrder };
}

/** Try the supported payload shapes in order; unknown shapes stay uncaptured
 * so eligibility fails fast with a supported-APIs message. */
export function parseCapturePayload(payload: unknown): RequestBytes | undefined {
  const completions = parseCompletionsPayload(payload);
  if (completions) return completions;
  const responses = parseResponsesPayload(payload);
  if (responses) return responses;
  return parseAnthropicPayload(payload);
}

export interface CaptureRecorderSources {
  getSessionId(): string;
  /** Branch tip at capture time; null when the session has no leaf yet. */
  getLeafId(): string | null;
  getModel(): { provider: string; id: string; api: string } | undefined;
  getThinkingLevel(): string;
}

export interface CaptureRecorder {
  /** before_provider_request handler. MUST return undefined: the runner
   * replaces the payload with any non-undefined handler result, and capture
   * is a passive observer of the wire bytes, never a rewriter. */
  handler(event: { payload: unknown }): undefined;
  get(): CapturedRequest | undefined;
  /** Api of the last request whose payload arrived but did not parse into
   * replayable bytes. That is the only way `get()` stays empty after the parent
   * has already sent something, so eligibility can name the real cause instead
   * of claiming the api family is unsupported. Cleared by the next capture. */
  unparsedApi(): string | undefined;
}

export function createCaptureRecorder(sources: CaptureRecorderSources): CaptureRecorder {
  let captured: CapturedRequest | undefined;
  let unparsedApi: string | undefined;
  return {
    handler(event) {
      const parsed = parseCapturePayload(event.payload);
      const model = sources.getModel();
      if (parsed && model) {
        captured = {
          sessionId: sources.getSessionId(),
          captureLeafId: sources.getLeafId(),
          systemBytes: parsed.systemBytes,
          toolOrder: parsed.toolOrder,
          modelIdentity: { provider: model.provider, model: model.id, api: model.api },
          thinkingLevel: asThinkingLevel(sources.getThinkingLevel()),
        };
        unparsedApi = undefined;
      } else if (model) {
        // Seen but unparseable: remember which api so the refusal can say so.
        unparsedApi = model.api;
      }
      return undefined;
    },
    get() {
      return captured;
    },
    unparsedApi() {
      return unparsedApi;
    },
  };
}

export function captureToEntry(captured: CapturedRequest): ForkCaptureEntry {
  return {
    modelIdentity: captured.modelIdentity,
    thinkingLevel: captured.thinkingLevel,
    systemBytes: captured.systemBytes,
    toolOrder: [...captured.toolOrder],
    // Always written, even null, so persisted and rebuilt captures share one
    // "absent" spelling instead of undefined/null drifting by entry age.
    captureLeafId: captured.captureLeafId ?? null,
  };
}

/** Rebuild a captured request from a session file's fork_capture entry. The
 * sessionId comes from the file header (SessionManager.open restores it), so
 * the rebuilt capture is bound to the session that owns the file. */
export function entryToCaptured(entry: ForkCaptureEntry, sessionId: string): CapturedRequest {
  return {
    sessionId,
    thinkingLevel: asThinkingLevel(entry.thinkingLevel),
    systemBytes: entry.systemBytes,
    toolOrder: [...entry.toolOrder],
    modelIdentity: entry.modelIdentity,
    captureLeafId: entry.captureLeafId ?? null,
  };
}

/** Single-pass scan of a session JSONL for the newest custom entry of one
 * type, plus the header session id. Forked files copy their ancestor's
 * entries verbatim, so a FIRST match would read the ancestor's data: the
 * newest match is the one this session wrote for itself. The substring
 * prefilter keeps the pass cheap on multi-megabyte transcripts (only
 * candidate lines are JSON.parsed). A corrupt or non-`session` head leaves
 * the id null; the caller decides whether that is usable. */
export function scanSessionCustomEntry<T>(
  content: string,
  customType: string,
  isValidEntry: (data: unknown) => data is T,
): { sessionId: string | null; entry: T | undefined } {
  let sessionId: string | null = null;
  let entry: T | undefined;
  for (const line of content.split("\n")) {
    if (line.includes(customType)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const record = parsed as
        { type?: unknown; customType?: unknown; data?: unknown } | null | undefined;
      if (record?.type !== "custom" || record.customType !== customType) continue;
      if (isValidEntry(record.data)) entry = record.data;
      continue;
    }
    if (sessionId !== null) continue;
    try {
      const header = JSON.parse(line) as { type?: unknown; id?: unknown } | null;
      if (header?.type === "session" && typeof header.id === "string") sessionId = header.id;
    } catch {
      /* A corrupt non-candidate line never blocks the scan. */
    }
  }
  return { sessionId, entry };
}

/** Scan a session file for its fork_capture custom entry: the newest VALID
 * candidate wins, so an ancestor's copied entry never shadows the session's
 * own. Returns undefined for missing/unreadable files or when no candidate
 * parses to a valid entry: a partial capture must never reach construction. */
export function readForkCaptureFromFile(
  file: string,
): { entry: ForkCaptureEntry; sessionId: string | null } | undefined {
  if (!existsSync(file)) return undefined;
  let content: string;
  try {
    content = readFileSync(file, { encoding: "utf8" });
  } catch {
    return undefined;
  }
  const { sessionId, entry } = scanSessionCustomEntry(
    content,
    FORK_CAPTURE_TYPE,
    isForkCaptureEntry,
  );
  return entry === undefined ? undefined : { entry, sessionId };
}

function isForkCaptureEntry(data: unknown): data is ForkCaptureEntry {
  if (!data || typeof data !== "object") return false;
  const entry = data as Partial<ForkCaptureEntry>;
  const identity = entry.modelIdentity as ModelIdentityRef | undefined;
  return (
    typeof entry.systemBytes === "string" &&
    typeof entry.thinkingLevel === "string" &&
    (entry.captureLeafId === undefined ||
      entry.captureLeafId === null ||
      typeof entry.captureLeafId === "string") &&
    Array.isArray(entry.toolOrder) &&
    entry.toolOrder.every((name) => typeof name === "string") &&
    !!identity &&
    typeof identity === "object" &&
    typeof identity.provider === "string" &&
    typeof identity.model === "string" &&
    // A foreign family smuggled through a hand-edited entry must not reach
    // fork construction: only the parsed families ever produced a capture.
    FORK_SUPPORTED_APIS.includes(identity.api as ForkSupportedApi)
  );
}
