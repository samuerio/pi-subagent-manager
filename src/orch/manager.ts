import { randomUUID } from "node:crypto";
import type {
  AgentDriver,
  AgentSpec,
  DriverOptions,
  ForkDescriptor,
  ManagerOptions,
  SavedThread,
  SavedThreadView,
  ThreadService,
  ThreadEvent,
  ThreadView,
  TranscriptListener,
  TranscriptObservation,
  TranscriptSnapshot,
} from "../types.ts";
import { immutableTranscriptValue } from "./transcript.ts";
import { canonicalPath, isDescendant, parentPath } from "./paths.ts";
import {
  entryToCaptured,
  readForkCaptureFromFile,
  type CapturedRequest,
  type ModelIdentityRef,
} from "./capture.ts";
import { assertForkEligible } from "./eligibility.ts";
import { buildForkTail } from "./fork-prompt.ts";
import { policySpawnsChildren, policyToolList, specToolPolicy } from "../agents/specs.ts";
import { modelIdentity } from "../prefs/models.ts";
import { DEFAULT_MANAGER_SETTINGS, type ManagerSettings } from "../prefs/settings.ts";

interface Record {
  view: ThreadView;
  definition: AgentSpec;
  /** True-fork descriptor; present on every relative-path (fork) spawn. */
  fork?: ForkDescriptor;
  /** Restored fork whose capture entry is gone; no driver may ever be built. */
  unresumable?: boolean;
  startup: AbortController;
  driver?: AgentDriver;
  initializing?: Promise<AgentDriver>;
  run?: Promise<void>;
  started?: Promise<void>;
  sessionLeafId?: string | null;
  /** Last authoritative cumulative usage applied from the current driver. */
  usageCursor?: { input: number; output: number; costUsd?: number };
  /** In-progress message usage. Shown live, never persisted. */
  liveInputTokens?: number;
  liveOutputTokens?: number;
  liveCostUsd?: number;
  /** Detached (spawned with wait:false or resumed): completion is reported as an event. */
  async?: boolean;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  pauseRequested: boolean;
  stopRequested: boolean;
  observationRevision?: number;
  driverGeneration?: number;
  transcriptSource?: TranscriptSnapshot;
  transcriptListeners?: Set<TranscriptListener>;
  detachTranscript?: () => void;
  observationError?: string;
  /** Increments on every start/resume; guards summaries against stale runs. */
  runId?: number;
  /** Bounded recent activity lines for the optional housekeeping summarizer. */
  recentActivity?: string[];
}
const RECENT_ACTIVITY_LIMIT = 12;
/**
 * A saved registry may predate a schema change (older versions stored a richer,
 * file-based definition). Fill the fields the driver requires so a restored
 * thread resumes instead of crashing on `undefined` tools; when the same agent
 * still exists, its current allowlist and role apply.
 */
function normalizeSavedSpec(
  stored: Partial<AgentSpec> | undefined,
  fallback: (name: string) => AgentSpec | undefined,
): AgentSpec {
  const name = typeof stored?.name === "string" && stored.name ? stored.name : "unknown";
  const live = fallback(name);
  const skillSelection = stored?.skills ?? live?.skills;
  // `tools` is fail-closed by construction: an absent value allows nothing, so a
  // record written before the field existed (or by a different build) restores with
  // no tools instead of with every tool the main session happens to have.
  const tools =
    stored?.tools === true ? true : Array.isArray(stored?.tools) ? [...stored.tools] : [];
  const disallowedTools = Array.isArray(stored?.disallowedTools)
    ? [...stored.disallowedTools]
    : live?.disallowedTools;
  return {
    name,
    description: stored?.description ?? live?.description ?? name,
    systemPrompt: stored?.systemPrompt ?? live?.systemPrompt ?? "",
    tools,
    ...(disallowedTools === undefined ? {} : { disallowedTools }),
    ...(skillSelection ? { skills: skillSelection } : {}),
    role: stored?.role ?? live?.role ?? "subagents",
    ...((stored?.color ?? live?.color) ? { color: stored?.color ?? live?.color } : {}),
    ...((stored?.icon ?? live?.icon) ? { icon: stored?.icon ?? live?.icon } : {}),
    ...((stored?.contextFiles ?? live?.contextFiles) ? { contextFiles: true } : {}),
  };
}

/**
 * Rebuild a captured request from the `fork_capture` entry a session file
 * carries for itself. The session id comes from the file header, so a rebuilt
 * capture is bound to the session that owns the file. Missing files, missing
 * entries and unreadable headers all yield `undefined`: the caller turns that
 * into a no-capture refusal with a message, never into a partial fork.
 */
function captureFromSessionFile(file: string | undefined): CapturedRequest | undefined {
  if (!file) return undefined;
  // One scan yields both the entry and the header id the rebuilt capture
  // binds to; re-opening the file through SessionManager would parse it again.
  const read = readForkCaptureFromFile(file);
  if (!read?.sessionId) return undefined;
  return entryToCaptured(read.entry, read.sessionId);
}

const active = (view: Pick<ThreadView, "state">) =>
  view.state === "starting" || view.state === "running";
/** A thread whose run is over and whose final answer (if any) must be kept. */
const settled = (view: Pick<ThreadView, "state">) =>
  view.state === "completed" || view.state === "failed" || view.state === "stopped";
export const MIN_SPAWN_TIMEOUT_MS = 30_000;
export const MAX_SPAWN_TIMEOUT_MS = 300_000;
function assertSpawnTimeout(timeoutMs: number): void {
  if (
    !Number.isInteger(timeoutMs) ||
    timeoutMs < MIN_SPAWN_TIMEOUT_MS ||
    timeoutMs > MAX_SPAWN_TIMEOUT_MS
  )
    throw new Error(
      `timeoutMs must be an integer between ${MIN_SPAWN_TIMEOUT_MS} (30s) and ${MAX_SPAWN_TIMEOUT_MS} (5min)`,
    );
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason ?? new Error("Startup cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
  });
}

/** Runtime-neutral thread ownership, true-fork wiring, lifecycle and durable registry. */
export class ThreadManager {
  private records = new Map<string, Record>();
  private disposed = false;
  private epoch = 0;
  constructor(private options: ManagerOptions) {}

  /** New limits affect future launches/resumes, never cancel existing work. */
  setLimits(limits: ManagerSettings): void {
    this.options = { ...this.options, ...limits };
  }

  list(): ThreadView[] {
    return [...this.records.values()].map((record) => this.view(record));
  }

  /** Preview eligible completed sessions without changing retained records. */
  reapCandidates(only?: readonly string[]): string[] {
    this.assertLive();
    const records = [...this.records.values()];
    const eligible = new Set(
      records
        .filter((record) => !only || only.includes(record.view.path))
        .filter(
          (record) => record.view.state === "completed" && (!record.initializing || record.driver),
        )
        .filter(
          (record) =>
            !records.some(
              (other) => active(other.view) && isDescendant(record.view.path, other.view.path),
            ),
        )
        .map((record) => record.view.path),
    );
    // Any retained descendant still needs its lexical ancestors.
    for (const record of records) {
      if (eligible.has(record.view.path)) continue;
      let parent = record.view.parent;
      while (parent && parent !== "/root") {
        eligible.delete(parent);
        parent = this.records.get(parent)?.view.parent ?? null;
      }
    }
    return records
      .filter((record) => eligible.has(record.view.path))
      .sort((a, b) => a.view.createdAt - b.view.createdAt)
      .map((record) => record.view.path);
  }

  /** Revalidate an optional confirmed snapshot before forgetting sessions. */
  reap(only?: readonly string[]): string[] {
    const reaped: string[] = [];
    for (const path of this.reapCandidates(only)) {
      const record = this.records.get(path)!;
      this.clearTimeout(record);
      record.detachTranscript?.();
      record.transcriptListeners?.clear();
      record.driver?.dispose();
      this.records.delete(record.view.path);
      reaped.push(record.view.path);
    }
    return reaped;
  }

  /** Bind authority once; models and the user UI share this small composable service. */
  scope(caller: string): ThreadService {
    caller = canonicalPath(caller);
    return {
      list: () =>
        this.list().filter(
          (thread) =>
            caller === "/root" || thread.path === caller || isDescendant(thread.path, caller),
        ),
      get: (path) => this.get(path, caller),
      output: (path) => this.output(path, caller),
      transcript: (path) => this.transcript(caller, path),
      observeTranscript: (path, listener) => this.observeTranscript(caller, path, listener),
      spawn: (args, signal) => this.spawn(caller, args, signal),
      steer: (path, message, timeoutMs) => this.steer(caller, path, message, timeoutMs),
      wait: (path, timeoutMs, signal) => this.wait(caller, path, timeoutMs, signal),
      update: (message) => this.update(caller, message),
      pause: (reason) => this.pause(caller, reason),
      stop: (path) => this.stop(caller, path),
    };
  }
  get(path: string, caller = "/root"): ThreadView {
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path, true);
    if (path === "/root")
      return {
        path,
        parent: null,
        owner: path,
        type: "main",
        state: "running",
        task: "Main Pi session",
        status: "main",
        createdAt: 0,
        updatedAt: Date.now(),
      };
    return this.view(this.record(path));
  }
  output(path: string, caller = "/root"): string {
    const view = this.get(path, caller);
    if (view.state === "paused") return ""; // No answer handback from a paused turn.
    return view.output ?? "";
  }
  saved(): SavedThread[] {
    return [...this.records.values()].flatMap((record) => {
      const current = this.view(record);
      // A fork whose driver has not written its session file yet (spawned but
      // not started) has nothing restorable: saving it would persist a record
      // that cannot be rebuilt on reload.
      if (record.fork && !current.sessionFile) return [];
      // Explicit durable schema: adding UI fields must not silently change session storage.
      const view: SavedThreadView = {
        path: current.path,
        parent: current.parent,
        owner: current.owner,
        type: current.type,
        color: current.color,
        icon: current.icon,
        model: current.model,
        thinkingLevel: current.thinkingLevel,
        state: current.state,
        task: current.task,
        status: current.status,
        description: current.description,
        output: current.output,
        error: current.error,
        createdAt: current.createdAt,
        ...(current.lastStartedAt !== undefined ? { lastStartedAt: current.lastStartedAt } : {}),
        sessionFile: current.sessionFile,
        // Settled totals only. startedAt and partial usage must not churn persistence.
        elapsedMs: record.view.elapsedMs ?? 0,
        inputTokens: record.view.inputTokens ?? 0,
        outputTokens: record.view.outputTokens ?? 0,
        costUsd: record.view.costUsd,
        costId: record.view.costId,
      };
      const sessionLeafId = this.sessionLeafId(record);
      if (sessionLeafId !== undefined) view.sessionLeafId = sessionLeafId;
      if (active(view)) view.status = view.state === "running" ? "Working" : "Starting";
      return [
        {
          view,
          definition: structuredClone(record.definition),
          // unresumable threads keep the marker so the next reload re-runs the
          // capture rebuild and re-marks them failed instead of silently
          // restoring as a legacy pin thread.
          ...(record.fork || record.unresumable ? { fork: true as const } : {}),
        },
      ];
    });
  }
  restore(saved: SavedThread[]): void {
    if (this.records.size) throw new Error("Restore requires an empty thread registry");
    const restored = new Map<string, Record>();
    for (const item of saved) {
      const savedView = structuredClone(item.view);
      const path = canonicalPath(savedView.path);
      if (
        path === "/root" ||
        restored.has(path) ||
        !["starting", "running", "paused", "completed", "failed", "stopped"].includes(
          savedView.state,
        )
      )
        throw new Error("Invalid saved thread registry");
      const { sessionLeafId, ...storedView } = savedView;
      const view: ThreadView = {
        ...storedView,
        costId:
          storedView.costId ??
          `legacy:${storedView.sessionFile ?? `${storedView.path}:${storedView.createdAt}`}`,
        icon: storedView.icon ?? item.definition.icon,
        updatedAt: Date.now(),
        elapsedMs: storedView.elapsedMs ?? 0,
        inputTokens: storedView.inputTokens ?? 0,
        outputTokens: storedView.outputTokens ?? 0,
      };
      delete view.startedAt;
      if (view.parent !== parentPath(path)) throw new Error(`Invalid saved parent for ${path}`);
      // A `fork: true` marker means the capture lives in the child's own
      // session file. A thread whose capture is gone cannot resume, but one
      // unbuildable record must not fail the whole restore batch.
      let fork: ForkDescriptor | undefined;
      if (item.fork === true) {
        const sessionFile = view.sessionFile;
        const captured = captureFromSessionFile(sessionFile);
        if (captured && sessionFile) {
          fork = {
            captured,
            parentSessionFile: sessionFile,
            // No parent forkFrom happens for a restored thread: the driver opens
            // this file at sessionLeafId, so neither field steers construction.
            // Only `captured` matters (identity, system bytes, tool order).
            parentLeafId: null,
          };
        } else {
          view.state = "failed";
          view.error = "fork capture missing from session file; thread cannot be resumed";
          view.status = view.error;
        }
      }
      if (active(view)) {
        view.state = "paused";
        view.status = "Interrupted by reload; send input to resume";
        delete view.output;
      }
      restored.set(path, {
        view,
        definition: normalizeSavedSpec(item.definition, (name) => {
          try {
            return this.options.getType(name);
          } catch {
            return undefined;
          }
        }),
        ...(fork ? { fork } : {}),
        // A failed-capture fork restore must not silently become a legacy
        // pin thread through steer/ensureDriver; there is no fallback.
        ...(!fork && item.fork === true ? { unresumable: true } : {}),
        startup: new AbortController(),
        ...(Object.prototype.hasOwnProperty.call(savedView, "sessionLeafId")
          ? { sessionLeafId }
          : {}),
        pauseRequested: false,
        stopRequested: false,
      });
    }
    for (const record of restored.values()) {
      if (record.view.parent && record.view.parent !== "/root" && !restored.has(record.view.parent))
        throw new Error(`Missing saved parent ${record.view.parent}`);
    }
    this.records = restored;
  }

  async spawn(
    caller: string,
    args: {
      path: string;
      type: string;
      task: string;
      /** Short label for call lines, widget and tree rows; defaults to the task text in UI. */
      description?: string;
      wait?: boolean;
      timeoutMs?: number;
      /** Per-spawn prompt variant, from a spec's `composeSystemPrompt`;
       * stamped onto the thread's definition. Absent = the static prompt. */
      systemPrompt?: string;
      /** Called synchronously with the canonical view before a blocking wait starts. */
      onStart?: (view: ThreadView) => void;
    },
    signal?: AbortSignal,
  ): Promise<ThreadView> {
    this.assertLive();
    if (args.timeoutMs !== undefined) assertSpawnTimeout(args.timeoutMs);
    caller = canonicalPath(caller);
    if (
      caller !== "/root" &&
      (!active(this.record(caller).view) || this.record(caller).stopRequested)
    )
      throw new Error("Only a working agent may spawn children");
    signal?.throwIfAborted();
    const path = canonicalPath(args.path, caller);
    this.assertAccess(caller, path);
    if (path === "/root" || this.records.has(path))
      throw new Error(`Thread ${path} already exists; resume it with agent_steer`);
    const parent = parentPath(path);
    if (parent && parent !== "/root") this.record(parent);
    if (caller !== "/root" && parent !== caller)
      throw new Error("An agent may spawn only its immediate children");
    if (!args.task.trim()) throw new Error("Task must not be empty");
    const segments = path.slice(1).split("/");
    // Independent roots still represent agents launched by the main L1 conversation.
    const level = segments.length + (segments[0] === "root" ? 0 : 1);
    const maxLevels = this.options.maxLevels ?? DEFAULT_MANAGER_SETTINGS.maxLevels;
    if (
      this.options.maxLevels === undefined && this.options.maxDepth !== undefined
        ? segments.length - 1 > this.options.maxDepth
        : level > maxLevels
    )
      throw new Error("Agent depth limit reached");
    if (this.records.size >= (this.options.maxThreads ?? DEFAULT_MANAGER_SETTINGS.maxThreads))
      throw new Error("Total thread limit reached");
    this.assertCapacity();
    // Spawn-tool-only hooks (`parameters`, `composeTask`,
    // `composeSystemPrompt`) cannot cross a structuredClone, and tools.ts
    // already ran both compose hooks, so detach the type record without them.
    const { parameters, composeTask, composeSystemPrompt, ...spawnable } = this.options.getType(
      args.type,
    );
    const type = structuredClone(spawnable);
    // A typed spec may select a prompt variant at spawn time. Stamped onto the
    // definition so the driver, the fork tail and saved/restored threads all
    // agree on which prompt this child runs under.
    if (args.systemPrompt !== undefined) type.systemPrompt = args.systemPrompt;
    const parentRecord = parent && parent !== "/root" ? this.record(parent) : undefined;
    this.assertStartableAncestors(path);
    // Every relative-path spawn is a true fork of its lexical parent. An
    // ineligible fork throws here, before any thread state exists, so a
    // refused spawn leaves no partial reservation behind.
    const fork = parent === null ? undefined : this.forkDescriptor(parentRecord);
    // Fresh roots keep the role pin at spawn so an async spawn reports its real
    // model immediately (later usage events stay authoritative). Forks run on
    // the captured parent identity instead, so the view must report that.
    const routing = fork ? undefined : this.options.roleModel?.(type.role);
    const selection: Pick<ThreadView, "model" | "thinkingLevel"> = fork
      ? {
          model: modelIdentity({
            provider: fork.captured.modelIdentity.provider,
            id: fork.captured.modelIdentity.model,
          }),
          thinkingLevel: fork.captured.thinkingLevel,
        }
      : routing
        ? { model: routing.model, thinkingLevel: routing.thinkingLevel }
        : {};
    // A fork's first prompt is the identity tail: system/tools already replay
    // the captured parent bytes, so identity, role contract and task travel as
    // one user message. Fresh roots keep the plain task text. Built before the
    // reservation so a tail failure cannot strand a half-started record.
    const forkPolicy = specToolPolicy(type);
    const forkTail =
      fork === undefined || parent === null
        ? undefined
        : buildForkTail({
            path,
            parentPath: parent,
            spec: type,
            // Declared tools mirror the parent byte-for-byte, so the tail can only
            // speak for the policy: the host-free half (undefined = inherits) and
            // whether the orchestration verbs survive it. The driver's gate decides
            // what actually runs.
            allowedTools: policyToolList(forkPolicy),
            hasSpawnProtocol: policySpawnsChildren(forkPolicy),
            task: args.task,
          });
    const now = Date.now();
    const record: Record = {
      view: {
        path,
        parent,
        owner: parent ?? caller,
        type: type.name,
        color: type.color,
        icon: type.icon,
        state: "starting",
        task: args.task,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...selection,
        status: "Starting",
        createdAt: now,
        costId: randomUUID(),
        updatedAt: now,
        elapsedMs: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
      definition: type,
      ...(fork ? { fork } : {}),
      startup: new AbortController(),
      pauseRequested: false,
      stopRequested: false,
    };
    this.records.set(path, record);
    record.async = args.wait === false;
    this.start(record, forkTail ?? args.task);
    if (args.timeoutMs !== undefined) this.armTimeout(record, args.timeoutMs);
    // Fired before a blocking wait so callers can subscribe to the transcript
    // while their spawn call is still in flight.
    args.onStart?.(this.view(record));
    return args.wait === false ? this.view(record) : this.wait(caller, path, undefined, signal);
  }

  /**
   * Steer/resume a thread and/or re-arm its report-only timeout.
   * timeoutMs without message only re-arms (the child must be running); both does steer then re-arm.
   */
  async steer(
    caller: string,
    path: string,
    message?: string,
    timeoutMs?: number,
  ): Promise<ThreadView> {
    this.assertLive();
    caller = canonicalPath(caller);
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path);
    if (message === undefined && timeoutMs === undefined)
      throw new Error("Provide message, timeoutMs, or both");
    if (timeoutMs !== undefined) assertSpawnTimeout(timeoutMs);
    if (message === undefined) return this.extendTimeout(caller, path, timeoutMs!);
    if (!message.trim()) throw new Error("Steering message must not be empty");
    const record = this.record(path);
    const rearm = (): ThreadView => {
      if (timeoutMs !== undefined && active(record.view) && !record.stopRequested)
        this.armTimeout(record, timeoutMs);
      return this.view(record);
    };
    for (;;) {
      this.assertLive();
      this.assertCallerMaySteer(caller);
      if (!active(record.view)) this.assertStartableAncestors(path);
      // A detached spawn reserves immediately, but its original task must reach prompt() before steering.
      if (record.view.state === "starting") {
        if (!record.started) throw new Error("Thread start invariant violated");
        await record.started;
        continue;
      }
      if (record.stopRequested && active(record.view))
        throw new Error("Thread is stopping; wait for stopped state before resuming");
      if (record.view.state === "running") {
        await record.driver!.steer(message);
        this.touch(record);
        return rearm();
      }
      this.assertCapacity();
      // Resumes return immediately, regardless of the original spawn mode or restored metadata.
      record.async = true;
      this.start(record, message);
      return rearm();
    }
  }
  async wait(
    caller: string,
    path: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<ThreadView> {
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path);
    const record = this.record(path);
    if (
      timeoutMs !== undefined &&
      (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000)
    )
      throw new Error("timeoutMs must be between 0 and 3600000");
    if (!active(record.view)) return this.view(record);
    if (signal?.aborted) throw new Error("Waiting cancelled; thread remains running");
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error) => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        error ? reject(error) : resolve();
      };
      const cancel = () => finish(new Error("Waiting cancelled; thread remains running"));
      signal?.addEventListener("abort", cancel, { once: true });
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(), timeoutMs);
      record.run!.then(
        () => finish(),
        (error) => finish(new Error(errorText(error))),
      );
    });
    return this.view(record);
  }
  update(caller: string, message: string): ThreadView {
    const record = this.record(caller);
    if (!active(record.view)) throw new Error("Only a working child may report progress");
    if (!message.trim() || message.length > 8000)
      throw new Error("Progress message must contain 1–8000 characters");
    record.view.status = message;
    // An explicit progress report outranks a generated summary until fresh activity.
    delete record.view.summary;
    this.touch(record);
    this.emit({
      kind: "update",
      thread: this.view(record),
      message,
      recipient: record.view.parent ?? record.view.owner,
    });
    return this.view(record);
  }
  pause(caller: string, reason: string): ThreadView {
    const record = this.record(caller);
    if (!active(record.view)) throw new Error("Only a working child may pause itself");
    record.pauseRequested = true;
    record.view.status = reason.trim() || "Awaiting further input";
    delete record.view.summary;
    this.touch(record);
    // Remains running until the SDK settles. No interim final answer leaks through wait().
    return this.view(record);
  }
  async stop(caller: string, path: string): Promise<ThreadView> {
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path);
    const record = this.record(path);
    // A settled target already has its final answer. Including it here would
    // overwrite its state and delete view.output, so agent_output could never
    // hand the result back. Paused/starting/running threads stay stoppable;
    // stopping a fully settled target is a no-op returning the unchanged view.
    const targets = [...this.records.values()].filter(
      (item) =>
        (item === record && !settled(item.view)) ||
        (isDescendant(item.view.path, path) && active(item.view)),
    );
    for (const item of targets) {
      item.stopRequested = true;
      item.startup.abort();
      this.clearTimeout(item);
    }
    await Promise.all(
      targets.map(async (item) => {
        if (item.driver) await item.driver.abort();
        await item.run;
        item.view.state = "stopped";
        item.view.status = "Stopped; session retained";
        delete item.view.output;
        this.touch(item);
      }),
    );
    return this.view(record);
  }
  async transcript(caller: string, path: string): Promise<string> {
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path, true);
    const driver = await this.ensureDriver(this.record(path), true);
    return JSON.stringify(driver.snapshot(), null, 2);
  }
  async observeTranscript(
    caller: string,
    path: string,
    listener: TranscriptListener,
  ): Promise<TranscriptObservation> {
    this.assertLive();
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path, true);
    if (path === "/root") throw new Error("Main is not a child transcript observation target");
    const record = this.record(path);
    // Idle/restored history may be lazily loaded, but attachment never prompts/resumes a turn.
    if (!active(record.view)) await this.ensureDriver(record, true);
    this.assertLive();
    const listeners = (record.transcriptListeners ??= new Set());
    const registered: TranscriptListener = (snapshot) => listener(snapshot);
    listeners.add(registered);
    if (record.driver) this.attachTranscript(record, record.driver);
    else {
      // A starting child gets a placeholder immediately; existing startup supplies the live source.
      void this.ensureDriver(record, true).catch((error) => {
        if (this.disposed || !listeners.has(registered)) return;
        record.observationError = errorText(error);
        this.publishTranscript(record);
      });
    }
    return {
      snapshot: this.transcriptSnapshot(record),
      unsubscribe: () => {
        listeners.delete(registered);
        if (!listeners.size) {
          record.detachTranscript?.();
          record.detachTranscript = undefined;
          record.transcriptSource = undefined;
        }
      },
    };
  }
  /** Re-arm a running child's report-only timeout from now (replaces any pending timer). */
  extendTimeout(caller: string, path: string, timeoutMs: number): ThreadView {
    this.assertLive();
    path = canonicalPath(path, caller);
    this.assertAccess(caller, path);
    assertSpawnTimeout(timeoutMs);
    const record = this.record(path);
    if (!active(record.view) || record.stopRequested)
      throw new Error("Only a working agent has a timeout to extend");
    this.armTimeout(record, timeoutMs);
    return this.view(record);
  }
  /** Number of detached agents still working; recap waits for this to reach zero. */
  outstandingAsync(): number {
    return [...this.records.values()].filter((r) => r.async && active(r.view)).length;
  }
  private clearTimeout(record: Record): void {
    if (record.timeoutTimer !== undefined) clearTimeout(record.timeoutTimer);
    record.timeoutTimer = undefined;
  }
  private armTimeout(record: Record, timeoutMs: number): void {
    this.clearTimeout(record);
    record.timeoutTimer = setTimeout(() => {
      record.timeoutTimer = undefined;
      if (this.disposed || !active(record.view) || record.stopRequested) return;
      this.emit({
        kind: "timeout",
        thread: this.view(record),
        recipient: record.view.parent ?? record.view.owner,
        timeoutMs,
        recentOutput: this.recentOutput(record),
      });
    }, timeoutMs);
    record.timeoutTimer.unref?.();
  }
  private recentOutput(record: Record): string {
    const parts: string[] = [];
    try {
      const messages = record.driver?.snapshot() ?? [];
      for (const message of messages.slice(-6)) {
        if (message.role !== "assistant") continue;
        const content = message.content as unknown;
        const text = Array.isArray(content)
          ? content
              .filter((c: any) => c?.type === "text" && typeof c.text === "string")
              .map((c: any) => c.text)
              .join("\n")
          : typeof content === "string"
            ? content
            : "";
        if (text.trim()) parts.push(text.trim());
      }
    } catch {
      /* best effort */
    }
    return parts.slice(-2).join("\n---\n").slice(-2000);
  }
  async deliver(path: string, content: string): Promise<void> {
    // Restored parents may be idle and unopened; reports still belong in their retained transcript.
    const driver = await this.ensureDriver(this.record(path), true);
    await driver.sendUpdate(content);
  }
  async shutdown(): Promise<void> {
    this.disposed = true;
    this.epoch++;
    const records = [...this.records.values()];
    for (const record of records) {
      record.detachTranscript?.();
      record.detachTranscript = undefined;
      record.transcriptSource = undefined;
      record.transcriptListeners?.clear();
      record.stopRequested = true;
      record.startup.abort();
      this.clearTimeout(record);
    }
    await Promise.all(
      records.map(async (record) => {
        await record.driver?.abort();
        await record.initializing?.catch(() => {});
        await record.run;
        await record.driver?.dispose();
      }),
    );
  }

  private start(record: Record, message: string): void {
    this.freezeElapsed(record);
    record.pauseRequested = false;
    record.stopRequested = false;
    record.startup = new AbortController();
    record.view.state = "starting";
    record.view.status = "Starting";
    record.view.startedAt = Date.now();
    record.view.lastStartedAt = record.view.startedAt;
    delete record.view.output;
    delete record.view.error;
    delete record.view.summary;
    record.runId = (record.runId ?? 0) + 1;
    record.recentActivity = [];
    const epoch = this.epoch;
    let markStarted!: () => void;
    record.started = new Promise((resolve) => {
      markStarted = resolve;
    });
    record.run = Promise.resolve().then(async () => {
      try {
        record.startup.signal.throwIfAborted();
        const driver = await this.ensureDriver(record);
        if (record.stopRequested || this.disposed) {
          record.view.state = "stopped";
          return;
        }
        const task = driver.prompt(message);
        record.view.state = "running";
        record.view.status = "Working";
        this.touch(record);
        markStarted();
        await task;
        record.view.state = record.stopRequested
          ? "stopped"
          : record.pauseRequested
            ? "paused"
            : "completed";
        if (record.view.state === "completed") {
          record.view.output = driver.output();
          record.view.status = "Completed; session retained";
        } else if (record.view.state === "stopped")
          record.view.status = "Stopped; session retained";
      } catch (error) {
        record.view.state = record.stopRequested ? "stopped" : "failed";
        // A user stop aborts the run, and the resulting abort error is not a
        // failure report: keep `error` empty so a stopped agent has no body.
        if (!record.stopRequested) record.view.error = errorText(error);
        record.view.status = record.stopRequested
          ? "Stopped; session retained"
          : record.view.error!;
      } finally {
        this.clearTimeout(record);
        this.freezeElapsed(record);
        // A settled agent shows its real status; summaries describe active work only.
        delete record.view.summary;
        record.liveInputTokens = 0;
        record.liveOutputTokens = 0;
        record.liveCostUsd = undefined;
        markStarted(); // Failed/cancelled initialization must also release callers waiting to steer.
        this.touch(record);
        if (!this.disposed && epoch === this.epoch)
          this.emit({
            kind: "settled",
            thread: this.view(record),
            recipient: record.view.parent ?? record.view.owner,
            async: record.async === true,
          });
      }
    });
    this.touch(record);
  }
  private ensureDriver(record: Record, readOnly = false): Promise<AgentDriver> {
    this.assertLive();
    if (record.unresumable)
      throw new Error(
        `Thread ${record.view.path} cannot be resumed: its fork capture is missing from the session file`,
      );
    if (record.driver) return Promise.resolve(record.driver);
    if (!record.initializing) {
      const signal =
        readOnly && !active(record.view) ? new AbortController().signal : record.startup.signal;
      let diagnosticDriver: AgentDriver | undefined;
      const creation = Promise.resolve()
        .then(async () => {
          // Inspection and delivery can initialize a reserved child before
          // start(). A fork reads the parent FILE, so no parent driver is ever
          // needed here; a restored fork thread already has its sessionFile.
          const parentSessionFile = record.fork ? undefined : this.lexicalParentSessionFile(record);
          const options: DriverOptions = {
            path: record.view.path,
            type: record.definition,
            ...(record.fork ? { fork: record.fork } : {}),
            tools: this.options.toolsFor(record.view.path),
            parentPath: record.view.parent,
            sessionFile: record.view.sessionFile,
            signal,
            shouldPause: () => record.pauseRequested,
            onEvent: (event) => {
              if (event.kind === "diagnostic") {
                if (
                  this.disposed ||
                  this.records.get(record.view.path) !== record ||
                  (diagnosticDriver ? record.driver !== diagnosticDriver : signal.aborted)
                )
                  return;
                record.view.diagnostics = [
                  ...(record.view.diagnostics ?? []),
                  event.diagnostic,
                ].slice(-20);
                this.emit({
                  kind: "diagnostic",
                  thread: this.view(record),
                  diagnostic: event.diagnostic,
                  recipient: record.view.parent ?? record.view.owner,
                });
                return;
              }
              if (event.kind === "settings") {
                if (
                  record.view.model !== event.model ||
                  record.view.thinkingLevel !== event.thinkingLevel
                ) {
                  record.view.model = event.model;
                  record.view.thinkingLevel = event.thinkingLevel;
                  this.touch(record);
                }
                return;
              }
              if (event.kind === "usage") {
                this.applyUsage(record, event);
                return;
              }
              if (event.kind === "checkpoint") {
                this.touch(record);
                return;
              }
              if (active(record.view) && !record.pauseRequested) {
                record.view.status = event.text;
                this.touch(record);
                this.recordActivity(
                  record,
                  event.detail ? `${event.text} ${event.detail}` : event.text,
                );
              }
            },
            ...(parentSessionFile ? { parentSessionFile } : {}),
            ...(record.sessionLeafId !== undefined ? { sessionLeafId: record.sessionLeafId } : {}),
          };
          return this.options.createDriver(options);
        })
        .then(async (driver) => {
          if (this.disposed || signal.aborted) {
            await driver.abort();
            await driver.dispose();
            throw new Error("Driver startup cancelled");
          }
          record.driver = driver;
          diagnosticDriver = driver;
          record.driverGeneration = (record.driverGeneration ?? 0) + 1;
          record.observationError = undefined;
          if (record.transcriptListeners?.size) this.attachTranscript(record, driver);
          record.usageCursor = { input: 0, output: 0 };
          record.liveInputTokens = 0;
          record.liveOutputTokens = 0;
          record.liveCostUsd = undefined;
          record.view.sessionFile = driver.sessionFile;
          if (driver.sessionLeafId !== undefined) record.sessionLeafId = driver.sessionLeafId;
          this.touch(record);
          return driver;
        });
      let initializing!: Promise<AgentDriver>;
      initializing = abortable(creation, signal).catch((error) => {
        if (record.initializing === initializing) record.initializing = undefined;
        throw error;
      });
      record.initializing = initializing;
    }
    return record.initializing;
  }
  private attachTranscript(record: Record, driver: AgentDriver): void {
    if (record.detachTranscript || !record.transcriptListeners?.size) return;
    const observation = driver.observeTranscript?.((snapshot) => {
      if (this.disposed || record.driver !== driver || !record.transcriptListeners?.size) return;
      record.transcriptSource = snapshot;
      this.publishTranscript(record);
    });
    if (observation) {
      record.transcriptSource = observation.snapshot;
      record.detachTranscript = observation.unsubscribe;
    }
  }
  private transcriptSnapshot(record: Record): TranscriptSnapshot {
    const source = record.transcriptSource;
    return Object.freeze({
      revision: record.observationRevision ?? 0,
      generation: record.driverGeneration ?? 0,
      messages: source?.messages ?? immutableTranscriptValue(record.driver?.snapshot() ?? []),
      assistant: source?.assistant ?? null,
      tools: source?.tools ?? Object.freeze([]),
      inheritedCount: source?.inheritedCount ?? 0,
      thread: immutableTranscriptValue(this.view(record)),
      ...(record.observationError || source?.error
        ? { error: record.observationError ?? source?.error }
        : {}),
    });
  }
  private publishTranscript(record: Record): void {
    if (this.disposed || !record.transcriptListeners?.size) return;
    record.observationRevision = (record.observationRevision ?? 0) + 1;
    let snapshot: TranscriptSnapshot;
    try {
      snapshot = this.transcriptSnapshot(record);
    } catch (error) {
      // Custom tool details can be non-cloneable. Observation must never fail
      // the run: `touch()` is called from the run's finally, where a throw would
      // skip the settled event (and therefore the completion delivery).
      record.observationError = `Transcript snapshot unavailable: ${errorText(error)}`;
      return;
    }
    // The snapshot above carries any pending observation error for one render;
    // clear it afterwards so a recovered stream resumes instead of pinning the
    // live view in its error state (which also stops the progress timer).
    record.observationError = undefined;
    for (const listener of record.transcriptListeners) {
      try {
        listener(snapshot);
      } catch {
        /* UI failure must not affect execution. */
      }
    }
  }
  /** Bounded activity context for the housekeeping summarizer; never affects lifecycle. */
  private recordActivity(record: Record, line: string): void {
    const recent = (record.recentActivity ??= []);
    recent.push(line.slice(0, 600));
    if (recent.length > RECENT_ACTIVITY_LIMIT)
      recent.splice(0, recent.length - RECENT_ACTIVITY_LIMIT);
    if (!this.options.onActivity || this.disposed) return;
    try {
      this.options.onActivity({
        path: record.view.path,
        type: record.view.type,
        task: record.view.task,
        run: record.runId ?? 0,
        recent: [...recent],
      });
    } catch {
      /* Optional labs feature: never interrupt a runner. */
    }
  }
  /** [labs] Apply a generated one-line summary; false when stale (run changed, settled, paused or gone). */
  setSummary(path: string, run: number, summary: string): boolean {
    const record = this.records.get(path);
    const text = summary.replace(/\s+/g, " ").trim();
    if (
      this.disposed ||
      !record ||
      !text ||
      record.runId !== run ||
      !active(record.view) ||
      record.pauseRequested ||
      record.stopRequested
    )
      return false;
    if (record.view.summary === text) return true;
    record.view.summary = text;
    // Display-only: a metrics event refreshes UI without rewriting persisted registry/cost state.
    if (!this.disposed) this.emit({ kind: "metrics", thread: this.view(record) });
    return true;
  }
  /** [labs] Remove one run's summary (stale refresh failed/unavailable); no-op for other runs or none. */
  clearSummary(path: string, run: number): boolean {
    const record = this.records.get(path);
    if (this.disposed || !record || record.runId !== run || record.view.summary === undefined)
      return false;
    delete record.view.summary;
    this.emit({ kind: "metrics", thread: this.view(record) });
    return true;
  }
  /** Drop every generated summary (feature disabled or model changed). */
  clearSummaries(): void {
    for (const record of this.records.values()) {
      if (record.view.summary === undefined) continue;
      delete record.view.summary;
      if (!this.disposed) this.emit({ kind: "metrics", thread: this.view(record) });
    }
  }
  private emit(event: ThreadEvent): void {
    try {
      this.options.onEvent?.(event);
    } catch (error) {
      // Widgets/persistence/delivery run on the runner's event path. An exception
      // here must not orphan a prompt promise or reject detached settlement.
      try {
        if (this.options.onEventError) this.options.onEventError(error, event);
        else console.warn(`Subagent ${event.kind} notification failed: ${errorText(error)}`);
      } catch {
        /* A failing diagnostic sink must not turn a notification into a crash. */
      }
    }
  }
  private touch(record: Record): void {
    record.view.updatedAt = Date.now();
    this.publishTranscript(record);
    if (!this.disposed) this.emit({ kind: "change", thread: this.view(record) });
  }
  /** Fold driver-cumulative usage into persisted totals. Partials only refresh the live view. */
  private applyUsage(
    record: Record,
    event: {
      inputTokens: number;
      outputTokens: number;
      costUsd?: number;
      partial?: boolean;
    },
  ): void {
    const cursor = record.usageCursor ?? { input: 0, output: 0 };
    const costUsd =
      event.costUsd !== undefined && Number.isFinite(event.costUsd) && event.costUsd >= 0
        ? Math.max(0, event.costUsd - (cursor.costUsd ?? 0))
        : undefined;
    if (event.partial) {
      const input = Math.max(0, event.inputTokens - cursor.input);
      const output = Math.max(0, event.outputTokens - cursor.output);
      if (
        input === record.liveInputTokens &&
        output === record.liveOutputTokens &&
        costUsd === record.liveCostUsd
      )
        return;
      record.liveInputTokens = input;
      record.liveOutputTokens = output;
      record.liveCostUsd = costUsd;
      if (!this.disposed) this.emit({ kind: "metrics", thread: this.view(record) });
      return;
    }
    record.view.inputTokens =
      (record.view.inputTokens ?? 0) + Math.max(0, event.inputTokens - cursor.input);
    record.view.outputTokens =
      (record.view.outputTokens ?? 0) + Math.max(0, event.outputTokens - cursor.output);
    if (costUsd !== undefined) record.view.costUsd = (record.view.costUsd ?? 0) + costUsd;
    record.usageCursor = {
      input: event.inputTokens,
      output: event.outputTokens,
      costUsd: event.costUsd ?? cursor.costUsd,
    };
    record.liveInputTokens = 0;
    record.liveOutputTokens = 0;
    record.liveCostUsd = undefined;
    this.touch(record);
  }
  private freezeElapsed(record: Record): void {
    const startedAt = record.view.startedAt;
    if (startedAt === undefined) return;
    record.view.elapsedMs = (record.view.elapsedMs ?? 0) + Math.max(0, Date.now() - startedAt);
    delete record.view.startedAt;
  }
  /**
   * Resolve the true-fork inputs of a relative-path spawn and fail fast when
   * the fork cannot reproduce the parent's request bytes. There is no
   * non-fork fallback: an ineligible fork throws `ForkIneligibleError` out of
   * `spawn()` so the refusing tool call reports the reason and the way out.
   */
  private forkDescriptor(parentRecord: Record | undefined): ForkDescriptor {
    const resolveModel = (identity: ModelIdentityRef) => this.options.resolveForkModel?.(identity);
    let captured: CapturedRequest | undefined;
    let parentFile: string | undefined;
    let parentLeafId: string | null | undefined;
    let parentModelIdentity: ModelIdentityRef | undefined;
    let unparsedApi: string | undefined;
    // Only the main conversation is cross-checked against a live branch: its
    // capture outlives `/tree`, while a child slot is per-driver.
    let parentBranchIds: ReadonlySet<string> | undefined;
    if (!parentRecord) {
      // The main conversation cannot hand over a driver: its capture and file
      // come from the root adapter, which alone can vouch for the live session.
      const inputs = this.options.rootForkInputs?.();
      captured = inputs?.captured;
      parentFile = inputs?.sessionFile;
      parentLeafId = inputs?.leafId;
      parentModelIdentity = inputs?.modelIdentity;
      parentBranchIds = inputs?.branchIds;
      unparsedApi = inputs?.unparsedApi;
    } else {
      const driver = parentRecord.driver;
      if (driver) {
        // A live slot is the capture of the last request this driver sent.
        parentFile = driver.sessionFile;
        parentLeafId = driver.sessionLeafId;
        captured = driver.getForkCapture?.() ?? captureFromSessionFile(parentFile);
      } else {
        // A restored parent has no live capture: the `fork_capture` entry in
        // its own session file is the boundary of record, and the child still
        // forks from that FILE (no parent driver is required).
        parentFile = parentRecord.view.sessionFile;
        parentLeafId = parentRecord.sessionLeafId;
        captured = captureFromSessionFile(parentFile);
      }
      parentModelIdentity = captured?.modelIdentity;
    }
    assertForkEligible({
      capture: captured,
      ...(parentBranchIds !== undefined ? { parentBranchIds } : {}),
      ...(unparsedApi !== undefined ? { unparsedApi } : {}),
      parentModelIdentity,
      parentFile,
      parentLeafId,
      resolveModel,
    });
    // Eligibility guarantees both; keep the narrowing explicit rather than
    // asserting, so a future rule change fails loudly instead of forking.
    if (!captured) throw new Error("Fork eligibility passed without a captured request");
    if (!parentFile) throw new Error("Fork eligibility passed without a parent session file");
    return { captured, parentSessionFile: parentFile, parentLeafId };
  }
  private sessionLeafId(record: Record): string | null | undefined {
    const leaf = record.driver?.sessionLeafId;
    return leaf !== undefined ? leaf : record.sessionLeafId;
  }
  /** Live persisted file, else the saved file of a restored parent that has not been opened. */
  private lexicalParentSessionFile(record: Record): string | undefined {
    const parent = record.view.parent;
    if (!parent || parent === "/root") return undefined;
    const parentRecord = this.records.get(parent);
    if (!parentRecord) return undefined;
    return parentRecord.driver?.sessionFile ?? parentRecord.view.sessionFile;
  }
  private view(record: Record): ThreadView {
    const view = structuredClone({
      ...record.view,
      sessionFile: record.driver ? record.driver.sessionFile : record.view.sessionFile,
    });
    if (record.liveInputTokens) view.inputTokens = (view.inputTokens ?? 0) + record.liveInputTokens;
    if (record.liveOutputTokens)
      view.outputTokens = (view.outputTokens ?? 0) + record.liveOutputTokens;
    if (record.liveCostUsd !== undefined) view.costUsd = (view.costUsd ?? 0) + record.liveCostUsd;
    return view;
  }
  private record(path: string): Record {
    const record = this.records.get(path);
    if (!record) throw new Error(`Unknown thread ${path}`);
    return record;
  }
  private assertLive(): void {
    if (this.disposed) throw new Error("Thread manager has shut down");
  }
  private assertCallerMaySteer(caller: string): void {
    if (caller !== "/root" && this.record(caller).stopRequested)
      throw new Error("Stopping agents may not steer descendants");
  }
  private assertStartableAncestors(path: string): void {
    for (
      let ancestor = parentPath(path);
      ancestor && ancestor !== "/root";
      ancestor = parentPath(ancestor)
    ) {
      const record = this.record(ancestor);
      if (record.stopRequested || record.view.state === "stopped") {
        throw new Error(`Cannot continue under stopped ancestor ${ancestor}; resume it first`);
      }
    }
  }
  private assertCapacity(): void {
    if (
      [...this.records.values()].filter((record) => active(record.view)).length >=
      (this.options.maxConcurrent ?? DEFAULT_MANAGER_SETTINGS.maxConcurrent)
    )
      throw new Error("Concurrent thread limit reached; wait for a thread to settle");
  }
  private assertAccess(caller: string, path: string, self = false): void {
    caller = canonicalPath(caller);
    if (caller === "/root" && path !== "/root") return;
    if (self && path === caller) return;
    if (!isDescendant(path, caller))
      throw new Error(
        `${caller} may address only its descendants (not siblings, unrelated trees or ancestors)`,
      );
  }
}
