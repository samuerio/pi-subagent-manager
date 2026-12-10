import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type TSchema, Type } from "typebox";
import type { CapturedRequest, ModelIdentityRef } from "./orch/capture.ts";
import type { ParentModelInfo } from "./orch/eligibility.ts";

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
/**
 * Inline-output and pagination caps, shared by the payload side (orch/tools.ts),
 * the renderers (ui/spawn-render.ts) and the completion message (index.ts).
 * Leaf-module constants: tools.ts imports ui/spawn-render.ts, so a ui→orch
 * import would be a cycle.
 */
/** Cap on the inline output carried by spawn/wait completion payloads. */
export const OUTPUT_PREVIEW_CHARS = 16000;
/** Default character page size for agent_output. */
export const OUTPUT_PAGE_CHARS = 8000;
/**
 * The one truncation fact, shared by the settled-report renderer (wrapped in
 * parentheses) and the async completion message (wrapped in brackets). Design
 * rule: pagination says "more" as a data-side directive in the agent_output
 * page body; truncation says "truncated" here, with the structured
 * outputTruncated/outputCharacters fields as the model-facing channel.
 */
export function truncationNote(outputCharacters: number | undefined, path: string): string {
  return `output truncated at ${outputCharacters ?? OUTPUT_PREVIEW_CHARS} characters · agent_output ${path} for the rest`;
}
/**
 * The four parameter fields every spawn verb shares (path, description, wait,
 * timeoutMs), defined once so the per-spec parameter sets under src/agents/
 * reuse the generic spawn wording verbatim instead of drifting.
 */
export const SPAWN_BASE_FIELDS = {
  path: Type.String({
    description:
      "Task-based kebab-case path. An absolute single-segment /<name> (e.g. /review-auth) from the main thread starts a fresh independent root with no inherited context; a relative name or /root/<name> forks the lexical parent's conversation (from /root, a nested path forks the intermediate thread's snapshot).",
  }),
  description: Type.String({
    description: "A very short description of the task that can be displayed to the user.",
  }),
  wait: Type.Optional(Type.Boolean()),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 30000,
      maximum: 300000,
      description:
        "Optional report-only timeout, 30000–300000 ms (30s–5min). If the child is still running after this many ms, a status event is sent to you; the child keeps running.",
    }),
  ),
};
/** Typed spawn params as a spec's compose hooks see them: the shared target
 * pair plus whatever extra fields the spec's `parameters` schema accepts. */
export type ComposeParams = { target: string; targetRef?: string } & Record<string, unknown>;

/** Model routing role pinned in modes.json: the advisor or the general worker pool. */
export const AGENT_ROLES = ["oracle", "subagents"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const AGENT_SPEC_NAMES = [
  "task",
  "finder",
  "oracle",
  "librarian",
  "simplifier",
  "reviewer",
] as const;
export type AgentSpecName = (typeof AGENT_SPEC_NAMES)[number];
/**
 * A built-in agent. Specs are code constants (see src/agents/specs.ts): there is
 * no file-based agent configuration and no per-agent model preference, because
 * the model comes from the modes.json role pin at spawn time.
 */
export interface AgentSpec {
  /**
   * Spawn tool name is `<name>_spawn`; also the widget label and thread `type`.
   * The built-in table uses AGENT_SPEC_NAMES; the manager accepts any name its
   * `getType` callback resolves, which keeps adapters and tests independent of
   * the shipped roster.
   */
  name: string;
  /** Tool description shown to the parent model. */
  description: string;
  systemPrompt: string;
  /**
   * The allowed tool set, described by inclusion: `true` allows everything the main
   * session exposes (this build's builtins are always part of that pool, whatever the
   * root's mode hides), a list allows only those names in this order, and an absent
   * or empty value allows nothing.
   *
   * Ignored entirely when `disallowedTools` is non-empty: a blacklist starts from the
   * whole set, so there is no whitelist left for it to describe. Writing both is a
   * contradiction resolved in favour of the blacklist, and the spawn says so. An
   * explicitly empty `disallowedTools: []` is not a blacklist, so it changes nothing.
   */
  tools?: true | string[];
  /**
   * The same set, described by exclusion: the child gets the whole main session set
   * minus these names. A non-empty list also settles the direction, so `tools` is not
   * read: `{ disallowedTools: [...] }` alone is the only spelling that starts from the
   * whole set. An empty array excludes nothing and settles nothing, which makes it
   * exactly equivalent to omitting the field.
   *
   * A fork may still DECLARE a name it cannot execute: its tool block mirrors the
   * parent's captured bytes for the prompt cache, so this narrows the `tool_call`
   * gate only.
   */
  disallowedTools?: string[];
  /**
   * The child's whole skill surface, inherited by name from the main session:
   * `true` loads every discovered skill, an array selects by skill name (the
   * SKILL.md frontmatter `name`, not the directory name). Discovery is
   * filesystem/configuration discovery, so CLI-only skill flags and the main
   * session's own additional paths are not covered.
   *
   * Applies to fresh-root children only. A fork child replays the parent's captured
   * system bytes for the provider's prompt-cache prefix, and that prompt already
   * carries the parent's skill section, so this flag cannot change it.
   */
  skills?: boolean | string[];
  /**
   * Load the project's context files (AGENTS.md and friends) into this child's
   * system prompt. Not a copy of the parent's prompt: the child's own loader
   * resolves them from the project directory, so a main session started with
   * `-nc` still leaves an opted-in child holding the rules files.
   *
   * Off by default: a spec that needs the rules reads them itself, at the point
   * where it acts on them, which beats a snapshot taken when the parent started.
   *
   * Applies to fresh-root children only. A fork child replays the parent's
   * captured system bytes verbatim for the provider's prompt-cache prefix, so
   * it carries whatever the parent was given and this flag cannot narrow it.
   */
  contextFiles?: boolean;
  role: AgentRole;
  /**
   * Per-spec spawn parameter schema; when present it replaces the shared
   * SpawnParams for this spec's spawn tool. Specs that own typed input pair it
   * with `composeTask`.
   */
  parameters?: TSchema;
  /**
   * Renders the child's first task message from typed params (pairs with
   * `parameters`), instead of passing the caller's prose through unchanged.
   * Params carry the shared target pair plus whatever extra fields the
   * spec's `parameters` schema accepts.
   */
  composeTask?: (params: ComposeParams) => string;
  /**
   * Optional per-spawn system-prompt selection: returns the prompt this child
   * runs under. Absent = the static `systemPrompt`. Pairs with `parameters`
   * carrying a selector field (e.g. the simplifier's `angle`); the spawn tool
   * stamps the result onto the thread's definition, so drivers, fork tails and
   * saved/restored threads all agree on which prompt the child runs under.
   */
  composeSystemPrompt?: (params: ComposeParams) => string;
  /** Pi semantic token for the type pill background and task path foreground. */
  color?: string;
  /** Optional literal Nerd Font glyph; displayed only when the labs setting is enabled. */
  icon?: string;
}
export type ThreadState = "starting" | "running" | "paused" | "completed" | "failed" | "stopped";
export interface ChildDiagnostic {
  level: "info" | "warning" | "error";
  message: string;
  source?: string;
}
export interface ThreadView {
  /** Bounded explicit extension reports; live only, not transcript content. */
  diagnostics?: ChildDiagnostic[];
  path: string;
  parent: string | null;
  owner: string;
  type: string;
  color?: string;
  icon?: string;
  /** Actual runtime selection, not the type's model preferences. */
  model?: string;
  thinkingLevel?: ThinkingLevel;
  state: ThreadState;
  task: string;
  /** Short model-provided label for call lines, widget and tree rows. */
  description?: string;
  status: string;
  /**
   * [labs] One-line summary of current work written by the housekeeping model.
   * Live only: never persisted, cleared when the run settles or restarts.
   * Renderers prefer it over raw `status` while the agent is active.
   */
  summary?: string;
  output?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
  sessionFile?: string;
  /** Frozen active time. Renderer adds `Date.now() - startedAt` while a run is active. */
  elapsedMs?: number;
  /** Current run start. Live only; omitted from saved views so reloads do not count offline time. */
  startedAt?: number;
  /** Most recent run start (spawn or resume). Persisted; orders the agent tree newest-first. */
  lastStartedAt?: number;
  /** Cumulative input tokens, including cache read/write. Live views include the in-progress message. */
  inputTokens?: number;
  /** Cumulative output tokens. Live views include the in-progress message. */
  outputTokens?: number;
  /** Cumulative estimated USD cost for this agent's own messages. */
  costUsd?: number;
  /** Stable lifetime identity for cost accounting, retained across resumes/reloads. */
  costId?: string;
}
export type DriverEvent =
  | { kind: "diagnostic"; diagnostic: ChildDiagnostic }
  | { kind: "settings"; model: string; thinkingLevel: ThinkingLevel }
  | {
      kind: "activity" | "error";
      text: string;
      /** Short sanitized argument snippet (e.g. a command or path) used only as summary context. */
      detail?: string;
    }
  | {
      kind: "checkpoint";
      text: string;
      sessionFile?: string;
      sessionLeafId?: string | null;
    }
  | {
      kind: "usage";
      /** Cumulative own-assistant tokens for this driver instance, excluding inherited history. */
      inputTokens: number;
      outputTokens: number;
      /** Cumulative estimated USD cost, when reported by the runtime. */
      costUsd?: number;
      /** Streaming message_update snapshot. Omit for authoritative message_end. */
      partial?: boolean;
    };
/** One bounded child tool call in a live spawn update; never persisted. */
export interface LiveToolCall {
  name: string;
  /** Data-side pre-formatted single-line summary (bounded); the renderer only truncates width. */
  summary: string;
  state: "running" | "completed";
  isError?: boolean;
  /** True when this call ran inside another child tool call. */
  nested: boolean;
}
/** Live-only details shape for in-flight spawn updates; the settled result strips these fields. */
export type SpawnLiveDetails = ThreadView & {
  outputTruncated?: boolean;
  /** Untruncated output length, set by compact() when outputTruncated is set. */
  outputCharacters?: number;
  recentCalls?: LiveToolCall[];
  /** Tail of the latest assistant text, data-side bounded. */
  assistantPreview?: string;
};
/** Ephemeral read-only transcript state; never part of registry/delivery events. */
export interface TranscriptToolState {
  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
  args: unknown;
  result?: unknown;
  isError?: boolean;
  state: "running" | "completed";
}
export interface TranscriptSnapshot {
  revision: number;
  /** Changes when a driver is replaced; revisions remain monotonic within the manager. */
  generation: number;
  messages: readonly AgentMessage[];
  assistant: AgentMessage | null;
  tools: readonly TranscriptToolState[];
  inheritedCount: number;
  thread?: ThreadView;
  error?: string;
}
export interface TranscriptObservation {
  snapshot: TranscriptSnapshot;
  unsubscribe(): void;
}
export type TranscriptListener = (snapshot: TranscriptSnapshot) => void;

export interface AgentDriver {
  prompt(message: string): Promise<void>;
  steer(message: string): Promise<void>;
  snapshot(): AgentMessage[];
  observeTranscript?(listener: TranscriptListener): TranscriptObservation;
  output(): string;
  abort(): Promise<void>;
  dispose(): void | Promise<void>;
  sendUpdate(content: string): Promise<void> | void;
  sessionFile?: string;
  sessionLeafId?: string | null;
  /**
   * The driver's last captured provider request, for grandchildren forks.
   * Absent on drivers that do not record captures.
   */
  getForkCapture?(): CapturedRequest | undefined;
}
/**
 * True-fork descriptor: the child is a `SessionManager.forkFrom` verbatim copy
 * of the parent file, sharing the parent's provider session id, replaying the
 * captured system bytes and tool order so its first request hits the parent's
 * prompt-cache prefix. Present only on relative-path (fork) spawns.
 */
export interface ForkDescriptor {
  captured: CapturedRequest;
  parentSessionFile: string;
  /** Where to leave the copy's leaf. `undefined` means "not recorded" (a restored
   * thread saved before leaf tracking, or a driver that never reported one): the
   * copy keeps the file's last entry, which is what the old skip did. `null` is
   * explicit and means the parent sat before its first entry (/tree). */
  parentLeafId: string | null | undefined;
}
export interface DriverOptions {
  path: string;
  type: AgentSpec;
  fork?: ForkDescriptor;
  tools: ToolDefinition[];
  onEvent(event: DriverEvent): void;
  shouldPause(): boolean;
  parentPath: string | null;
  sessionFile?: string;
  /** Retained transcript of a nested lexical parent. Absent for /root and independent roots. */
  parentSessionFile?: string;
  sessionLeafId?: string | null;
  signal: AbortSignal;
}
export interface SavedThreadView {
  path: string;
  parent: string | null;
  owner: string;
  type: string;
  color?: string;
  icon?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  state: ThreadState;
  task: string;
  status: string;
  output?: string;
  error?: string;
  createdAt: number;
  /** Short model-provided label for call lines, widget and tree rows. */
  description?: string;
  sessionFile?: string;
  sessionLeafId?: string | null;
  /** Frozen cumulative active time. `startedAt` is intentionally not persisted. */
  elapsedMs?: number;
  lastStartedAt?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  costId?: string;
}
export interface SavedThread {
  view: SavedThreadView;
  definition: AgentSpec;
  /** Marks a true-fork thread; restore reads its fork_capture entry from the session file. */
  fork?: true;
}
export interface RootForkInputs {
  captured: CapturedRequest | undefined;
  /** Api of the parent's last request when its payload shape could not be
   * parsed: separates "has not sent anything yet" from "sent something this
   * parser does not understand" in the refusal message. */
  unparsedApi?: string;
  /** Ids on the main session's live branch, read fresh on every spawn. The
   * capture leaf must be one of them; a session id would not say that (pi's
   * `/fork` copies entries verbatim under a new id, while `/tree` keeps the id). */
  branchIds: ReadonlySet<string>;
  sessionFile: string | undefined;
  leafId: string | null;
  modelIdentity: ModelIdentityRef | undefined;
}
export interface ThreadService {
  list(): ThreadView[];
  get(path: string): ThreadView;
  output(path: string): string;
  transcript(path: string): Promise<string>;
  /** Optional for portable adapters; the runtime manager always implements this. */
  observeTranscript?(path: string, listener: TranscriptListener): Promise<TranscriptObservation>;
  spawn(
    args: {
      path: string;
      type: string;
      task: string;
      description?: string;
      wait?: boolean;
      timeoutMs?: number;
      /** Per-spawn prompt variant, from a spec's `composeSystemPrompt`; the
       * manager stamps it onto the thread's definition. Absent = the spec's
       * static `systemPrompt`. */
      systemPrompt?: string;
      /** Called synchronously with the canonical view before a blocking wait starts. */
      onStart?: (view: ThreadView) => void;
    },
    signal?: AbortSignal,
  ): Promise<ThreadView>;
  /** message and/or timeoutMs (30s–5min). timeoutMs alone only re-arms a running child's report-only timeout. */
  steer(path: string, message?: string, timeoutMs?: number): Promise<ThreadView>;
  wait(path: string, timeoutMs?: number, signal?: AbortSignal): Promise<ThreadView>;
  update(message: string): ThreadView;
  pause(reason: string): ThreadView;
  stop(path: string): Promise<ThreadView>;
}
export type DriverFactory = (options: DriverOptions) => Promise<AgentDriver>;
export type ThreadEvent =
  | {
      kind: "diagnostic";
      thread: ThreadView;
      diagnostic: ChildDiagnostic;
      recipient: string;
    }
  | { kind: "change"; thread: ThreadView }
  | { kind: "metrics"; thread: ThreadView }
  | { kind: "update"; thread: ThreadView; message: string; recipient: string }
  | { kind: "settled"; thread: ThreadView; recipient: string; async: boolean }
  /** A spawn timeout elapsed while the child is still running. The child is NOT stopped. */
  | {
      kind: "timeout";
      thread: ThreadView;
      recipient: string;
      timeoutMs: number;
      recentOutput: string;
    };
/** Recent live activity of one running agent, offered to the optional housekeeping summarizer. */
export interface ThreadActivity {
  path: string;
  type: string;
  task: string;
  /** Identifies one start/resume run; summaries for an older run are stale. */
  run: number;
  /** Oldest to newest, bounded. */
  recent: readonly string[];
}
export interface ManagerOptions {
  createDriver: DriverFactory;
  /** Optional spawn-time stamp: the role pin resolved once, before the driver starts. */
  roleModel?(role: AgentRole): { model: string; thinkingLevel: ThinkingLevel };
  /**
   * Fork inputs of the main conversation for /root spawns: its last captured
   * provider request plus the session file/leaf the child will forkFrom.
   * Absent adapters cannot fork; the spawn fails fast instead of degrading.
   */
  rootForkInputs?(): RootForkInputs;
  /** Resolves a model identity for eligibility checks (virtual models). */
  resolveForkModel?(identity: ModelIdentityRef): ParentModelInfo | undefined;
  getType(name: string): AgentSpec;
  toolsFor(path: string): ToolDefinition[];
  onEvent?(event: ThreadEvent): void;
  /** Called after each live activity of an active agent. Failures are ignored. */
  onActivity?(activity: ThreadActivity): void;
  /** Notification failures are diagnostic only; they must never interrupt a runner. */
  onEventError?(error: unknown, event: ThreadEvent): void;
  /** Maximum levels including the main conversation as L1; defaults to 3. */
  maxLevels?: number;
  /** @deprecated Internal legacy path-depth override; prefer maxLevels. */
  maxDepth?: number;
  maxThreads?: number;
  maxConcurrent?: number;
}
