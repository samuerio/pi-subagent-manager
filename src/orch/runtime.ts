import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath } from "node:fs/promises";
import {
  createAgentSession,
  createEventBus,
  createExtensionRuntime,
  ExtensionRunner,
  ModelRegistry,
  createSyntheticSourceInfo,
  createCodemodeExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  sessionEntryToContextMessages,
  SessionManager,
  SettingsManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  BOOTSTRAP_MESSAGE,
  buildBootstrapMessage,
  buildQueuedUserMessage,
  buildUpdateDetails,
  DurableMailbox,
} from "./mailbox.ts";
import { TranscriptChannel } from "./transcript.ts";
import { discoverSubagentResources, selectSubagentExtensions } from "./extensions.ts";
import { EMPTY_INHERITED_SKILLS, pickInheritedSkills } from "./skills.ts";
import type { InheritedToolSource } from "./inherited-tools.ts";
import {
  captureToEntry,
  createCaptureRecorder,
  FORK_CAPTURE_TYPE,
  scanSessionCustomEntry,
} from "./capture.ts";
import { applyParentLeaf } from "./eligibility.ts";
import type { SubagentExtensionSelection } from "../prefs/settings.ts";
import { modelIdentity } from "../prefs/models.ts";
import { type AgentSpec, type DriverFactory, type DriverOptions } from "../types.ts";
import { resolveRoleRouting } from "./routing.ts";
import { canSpawnAndWait, resolveAgentTools, specToolPolicy } from "../agents/specs.ts";
import { HANDBACK_PROTOCOL, SPAWN_PROTOCOL } from "./fork-prompt.ts";

import {
  DIAGNOSTIC_CHANNEL,
  DIAGNOSTIC_PROBE_CHANNEL,
  respondDiagnosticCapability,
  diagnosticSink,
  diagnosticText,
} from "./diagnostics.ts";

const BUILTINS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
/** Persisted before transcript messages so older-leaf restores still carry ownership. */
const THREAD_OWNERSHIP_TYPE = "pi-subagent:thread:v1";
/** Local orchestrators recreated per driver instead of inherited from the root loadout. */
const LOCAL_ORCHESTRATORS = ["codemode", "tool_search"] as const;
const SESSION_FILE_ERROR =
  "Subagent sessionFile must be a JSONL file inside this root's session directory";
type ScopedModel = ExtensionContext["scopedModels"][number];
interface ThreadOwnership {
  rootId: string;
  threadPath: string;
}
/**
 * The request-affecting subset of pi's Settings that a fork must mirror.
 * Structural on purpose: pi re-exports `Settings` from no public entry point,
 * and the caller hands over `pi.getSettings()` unchanged. When a build adds a
 * request-affecting setting (temperature, maxTokens), mirror it here too.
 */
export interface ForkSettingsSource {
  compaction?: {
    enabled?: boolean;
    reserveTokens?: number;
    keepRecentTokens?: number;
    modelOverrides?: Record<string, { reserveTokens?: number; keepRecentTokens?: number }>;
  };
}

function parseModelIdentity(identity: string): { provider: string; id: string } {
  const slash = identity.indexOf("/");
  return { provider: identity.slice(0, slash), id: identity.slice(slash + 1) };
}

function scopedModelsKey(scopedModels: readonly ScopedModel[]): string {
  return scopedModels
    .map(({ model, thinkingLevel }) => `${modelIdentity(model)}\0${thinkingLevel ?? ""}`)
    .join("\n");
}

function isJsonlWithin(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return (
    !!relative &&
    !relative.startsWith(`..${path.sep}`) &&
    relative !== ".." &&
    !path.isAbsolute(relative) &&
    file.endsWith(".jsonl")
  );
}

async function tryRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

function isOwnershipEntry(data: unknown): data is ThreadOwnership {
  if (!data || typeof data !== "object") return false;
  const { rootId, threadPath } = data as Partial<ThreadOwnership>;
  return typeof rootId === "string" && typeof threadPath === "string";
}

/**
 * The latest ownership entry wins: a forked thread's file carries its parent's
 * earlier entry on the same branch, so a first-match scan would validate the
 * child's session file against the parent's thread path. Shared with the
 * fork-capture reader so both custom-entry scans follow one rule.
 */
function ownershipFromTranscript(content: string): ThreadOwnership | undefined {
  return scanSessionCustomEntry(content, THREAD_OWNERSHIP_TYPE, isOwnershipEntry).entry;
}

/** Orchestrator file for /root and independent roots; nested parents supply their own file. */
function resolveParentSession(
  options: DriverOptions,
  rootSessionFile: string | undefined,
): string | undefined {
  if (options.parentSessionFile) return options.parentSessionFile;
  if (!options.parentPath || options.parentPath === "/root") return rootSessionFile;
  return undefined;
}

async function assertAcceptedSessionFile(
  sessionFile: string,
  sessionDir: string,
  legacyDir: string,
  rootId: string,
  threadPath: string,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const sharedDir = await realpath(sessionDir);
  signal.throwIfAborted();
  const file = await tryRealpath(sessionFile);
  signal.throwIfAborted();
  const legacyDirReal = await tryRealpath(legacyDir);
  signal.throwIfAborted();
  // Legacy root-scoped transcripts stay valid, including files nested under that directory.
  if (file && legacyDirReal && isJsonlWithin(legacyDirReal, file)) return;
  if (!file || path.dirname(file) !== sharedDir || !file.endsWith(".jsonl")) {
    throw new Error(SESSION_FILE_ERROR);
  }
  const ownership = ownershipFromTranscript(await readFile(file, { encoding: "utf8", signal }));
  signal.throwIfAborted();
  if (!ownership || ownership.rootId !== rootId || ownership.threadPath !== threadPath) {
    throw new Error(
      "Subagent sessionFile ownership metadata does not match this rootId and thread path",
    );
  }
}

const SNIPPET_KEYS = [
  "command",
  "path",
  "file_path",
  "filePath",
  "pattern",
  "query",
  "url",
  "description",
];
/** Short single-line argument hint for housekeeping summaries; never shown verbatim as status. */
export function toolArgumentSnippet(args: unknown): string | undefined {
  if (args === null || args === undefined) return undefined;
  let text: string | undefined;
  if (typeof args === "string") text = args;
  else if (typeof args === "object") {
    const record = args as Record<string, unknown>;
    const key = SNIPPET_KEYS.find((name) => typeof record[name] === "string");
    if (key) text = String(record[key]);
    else {
      try {
        text = JSON.stringify(args);
      } catch {
        return undefined;
      }
    }
  }
  const clean = text
    ?.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean ? clean.slice(0, 160) : undefined;
}

/** Isolated SDK sessions; configured extension reload is experimental and opt-in. */
export function createDriverFactory(
  getRootContext: () => ExtensionContext,
  getInheritedTools: () => InheritedToolSource = () => ({ tools: [], activeNames: [] }),
  getSubagentExtensions: () => SubagentExtensionSelection = () => false,
  /** Root settings, mirrored into fork drivers so the replayed prefix is not compacted away. */
  getRootSettings?: () => ForkSettingsSource | undefined,
): DriverFactory {
  const normalizeScopedModels = (
    scopedModels: ExtensionContext["scopedModels"] | null | undefined,
  ): readonly ScopedModel[] => scopedModels ?? [];
  /**
   * Routing comes only from the modes.json role pin (fail fast). A spec never
   * carries a model and a restored session never overrides the pin, so the same
   * agent always runs on the model the active mode assigns to its role.
   * True forks skip this: their identity is the captured parent identity.
   */
  const resolveInitialSettings = (spec: AgentSpec) => {
    const routing = resolveRoleRouting(getRootContext().cwd, spec.role);
    const { provider, id } = parseModelIdentity(routing.model);
    return { provider, id, thinkingLevel: routing.thinking };
  };
  const createDriver: DriverFactory = async (options) => {
    options.signal.throwIfAborted();
    const ctx = getRootContext();
    // Every diagnostic in this factory carries the same shape; only text and level differ.
    const note = (message: string, level: "info" | "warning" = "info") =>
      options.onEvent({
        kind: "diagnostic",
        diagnostic: { level, source: options.path, message },
      });
    /**
     * Per-spec resources cannot reach a fork: it replays the parent's captured request
     * bytes, so the tool declaration block is the parent's and the system prompt is the
     * parent's. Resolving one of these settings anyway would either contradict the
     * replayed prefix or describe a section that never reaches the wire, so a fork
     * resolves them off and reports the request it dropped. One entry point for the
     * rule: all three fields share an off value of `false`, so only the diagnostic
     * text differs.
     */
    const forkIgnored = <T>(value: T, off: T, message: string): T => {
      if (!options.fork) return value;
      if (value !== off) note(message);
      return off;
    };
    // Tool policy is a startup snapshot; retained live sessions keep their selected set.
    // Forks force it off: extension tools would break the byte-identical declaration set.
    const rawExtensionSelection = getSubagentExtensions();
    const extensionSelection = forkIgnored(
      rawExtensionSelection,
      false,
      "subagent extension selection is ignored on fork threads (declared tools must mirror the parent byte-for-byte)",
    );
    const rootId = ctx.sessionManager.getSessionId();
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(rootId))
      throw new Error("Unsafe root session id for subagent storage");
    const agentDir = getAgentDir();
    const sessionDir = ctx.sessionManager.getSessionDir();
    // A `--no-session` parent has no session directory; every child write would
    // fail with a bare mkdir ENOENT instead of telling the user why.
    if (!sessionDir)
      throw new Error(
        "Subagent threads need a persisted parent session; start pi without --no-session.",
      );
    const legacyDir = path.join(agentDir, "subagents", rootId);
    options.signal.throwIfAborted();
    await mkdir(sessionDir, { recursive: true });
    options.signal.throwIfAborted();
    let sessionManager: SessionManager;
    if (options.sessionFile) {
      // Restored thread (fork or fresh root): the file already carries every setup
      // entry, so nothing is appended here.
      await assertAcceptedSessionFile(
        options.sessionFile,
        sessionDir,
        legacyDir,
        rootId,
        options.path,
        options.signal,
      );
      // Open the caller path, not its realpath, so retained sessionFile identity is stable.
      sessionManager = SessionManager.open(path.resolve(options.sessionFile), sessionDir, ctx.cwd);
      if (options.sessionLeafId !== undefined) {
        if (options.sessionLeafId === null) sessionManager.resetLeaf();
        else sessionManager.branch(options.sessionLeafId);
      }
    } else if (options.fork) {
      // True fork: verbatim copy of the parent file sharing the session id the
      // captured bytes were sent under, then re-point at the parent's leaf. That
      // id is the provider-side cache bucket (`prompt_cache_key`, session-affinity
      // headers), so the child must claim it rather than the live id, which by
      // definition has cached nothing when the two differ. The child's first
      // request is the parent's request N plus the in-flight remainder plus the
      // identity tail.
      // forkFrom names the file <millisecond>_<id>: parallel wait:false siblings share
      // the id, so two forks in the same millisecond collide on the exclusive create.
      // Each retry re-derives the timestamp; the header id is unaffected.
      for (let attempt = 0; ; attempt++) {
        try {
          sessionManager = SessionManager.forkFrom(
            options.fork.parentSessionFile,
            ctx.cwd,
            sessionDir,
            { id: options.fork.captured.sessionId },
          );
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 50) throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, 2 + attempt));
          options.signal.throwIfAborted();
        }
      }
      if (options.fork.parentLeafId !== undefined) {
        applyParentLeaf(sessionManager, options.fork.parentLeafId);
      }
      // Everything below is a zero-projection entry (custom/session_info project no
      // messages via sessionEntryToContextMessages), so the replayed prefix stays
      // byte-identical. The ownership count is the replayed prefix's message count.
      const replayedCount = sessionManager
        .getBranch()
        .reduce((count, entry) => count + sessionEntryToContextMessages(entry).length, 0);
      sessionManager.appendSessionInfo(`${options.type.name} ${options.path}`);
      sessionManager.appendCustomEntry(THREAD_OWNERSHIP_TYPE, {
        rootId,
        threadPath: options.path,
        inheritedCount: replayedCount,
      });
      // Persist the capture with the session that owns it: grandchildren fork this
      // file directly, and the registry carries only a `fork: true` marker.
      sessionManager.appendCustomEntry(FORK_CAPTURE_TYPE, captureToEntry(options.fork.captured));
    } else {
      const parentSession = resolveParentSession(options, ctx.sessionManager.getSessionFile());
      sessionManager = SessionManager.create(
        ctx.cwd,
        sessionDir,
        parentSession ? { parentSession } : undefined,
      );
      // Before transcript messages so an older restored leaf still has name and ownership as ancestors.
      sessionManager.appendSessionInfo(`${options.type.name} ${options.path}`);
      sessionManager.appendCustomEntry(THREAD_OWNERSHIP_TYPE, {
        rootId,
        threadPath: options.path,
        inheritedCount: 0,
      });
    }
    const initialScopedModels = normalizeScopedModels(ctx.scopedModels);
    // A fork runs on the captured parent identity for its whole life (the role pin
    // is bypassed); a fresh root and a restored fresh root run on the role pin.
    const fork = options.fork;
    const { provider, id, thinkingLevel } = fork
      ? {
          provider: fork.captured.modelIdentity.provider,
          id: fork.captured.modelIdentity.model,
          thinkingLevel: fork.captured.thinkingLevel,
        }
      : resolveInitialSettings(options.type);
    options.signal.throwIfAborted();
    const runtime = await ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
      modelsStorePath: path.join(agentDir, "models-store.json"),
      allowModelNetwork: false,
      signal: options.signal,
    });
    options.signal.throwIfAborted();
    for (const providerId of ctx.modelRegistry.getRegisteredProviderIds()) {
      const native = ctx.modelRegistry.getRegisteredNativeProvider(providerId);
      const config = ctx.modelRegistry.getRegisteredProviderConfig(providerId);
      if (native) runtime.registerNativeProvider(native);
      if (config) runtime.registerProvider(providerId, config);
    }
    const mirrorRuntimeAuth = async (providerId: string) => {
      options.signal.throwIfAborted();
      if (ctx.modelRegistry.getProviderAuthStatus(providerId).source !== "runtime") return;
      const apiKey = await ctx.modelRegistry.getApiKeyForProvider(providerId);
      options.signal.throwIfAborted();
      if (apiKey !== undefined)
        await runtime.setRuntimeApiKey(providerId, apiKey, { signal: options.signal });
      options.signal.throwIfAborted();
    };
    const resolveRuntimeModel = async (
      providerId: string | undefined,
      modelId: string | undefined,
      scopedModels: readonly ScopedModel[],
    ) => {
      if (!providerId || !modelId)
        throw new Error(
          `Subagent model ${providerId ?? "(unset)"}/${modelId ?? "(unset)"} is unavailable; check modes.json roles.oracle/roles.subagents and provider credentials`,
        );
      await mirrorRuntimeAuth(providerId);
      const sourceModel =
        scopedModels.find(({ model }) => model.provider === providerId && model.id === modelId)
          ?.model ?? ctx.modelRegistry.find(providerId, modelId);
      if (sourceModel?.api === "pi-virtual") {
        throw new Error(
          `Virtual model ${providerId}/${modelId} cannot be reproduced through the public registry API. Pin a physical provider/model-id in modes.json.`,
        );
      }
      const runtimeModel = runtime.getModel(providerId, modelId);
      if (!runtimeModel)
        throw new Error(
          `Subagent model ${providerId}/${modelId} is unavailable; check modes.json roles.oracle/roles.subagents and provider credentials`,
        );
      return runtimeModel;
    };
    const model = await resolveRuntimeModel(provider, id, initialScopedModels);
    const inherited = getInheritedTools();
    const localToolNames = new Set(options.tools.map((tool) => tool.name));
    const localNames = new Set([...BUILTINS, ...localToolNames]);
    const externalTools = inherited.tools.filter((tool) => !localNames.has(tool.name));
    // The root's live declaration source, keyed by name. A fork mirrors any captured
    // name from here unless the child reproduces the declaration itself.
    const snapshotTools = new Map(inherited.tools.map((tool) => [tool.name, tool]));
    const builtinFactoryNames = new Set(inherited.builtinNames ?? []);
    // A policy name that is unavailable here is simply absent; unknown names are not
    // an error, so a spec can list a builtin the running Pi build does not expose.
    const available = [...localNames, ...externalTools.map((tool) => tool.name)];
    const policy = specToolPolicy(options.type);
    // `tools` and `disallowedTools` describe the same set from two sides, so a
    // blacklist retires the whitelist. Say so rather than silently ignoring it;
    // an absent or empty whitelist was never describing anything.
    if (policy.disallowed.length > 0 && (policy.listed === true || policy.listed.length > 0)) {
      note(
        "tools is ignored because disallowedTools is non-empty (a blacklist starts from the whole set, so there is no whitelist left to describe)",
      );
    }
    const rootActive = new Set(inherited.activeNames);
    // The inherit pool: the main session's exposed names in its own order, then this
    // child's locals. Builtins are always in `localNames`, so inherit mode never
    // depends on which tools the root's current mode happens to hide.
    const inheritPool = [...new Set([...rootActive, ...localNames])];
    const isLocalOrchestrator = (name: string) =>
      (LOCAL_ORCHESTRATORS as readonly string[]).includes(name);
    /**
     * A captured name is the wire name, and the wire name is not always this
     * process's spelling: pi-ai renames builtins to Claude Code casing on OAuth
     * tokens (`read` reaches the provider as `Read`). Resolve the same way the
     * transport does, by lowercase name, and keep the local spelling so mirrored
     * definitions and the `tool_call` gate match; the transport re-applies the
     * casing on the wire, so the replayed declaration bytes stay identical.
     */
    const resolveDeclaredTool = (name: string): string | undefined => {
      if (localNames.has(name) || snapshotTools.has(name) || isLocalOrchestrator(name)) return name;
      const lowered = name.toLowerCase();
      for (const candidate of [...localNames, ...snapshotTools.keys()]) {
        if (candidate.toLowerCase() === lowered) return candidate;
      }
      return undefined;
    };
    /**
     * A fork declares exactly the parent's captured tool set, in captured order:
     * the request's tools block is derived from the replayed transcript's
     * declarations, so any per-name difference (`declareToolChanges`) rewrites the
     * tools block and truncates the cached prefix at the tools segment. Names this
     * driver cannot resolve drop out (a byte divergence worth surfacing) but never
     * fail the spawn. Everything outside the executable set is declared-yet-blocked
     * in the `tool_call` handler below.
     */
    const capturedToolNames = fork
      ? (() => {
          const resolved: string[] = [];
          for (const declared of new Set(fork.captured.toolOrder)) {
            const local = resolveDeclaredTool(declared);
            if (!local) {
              options.onEvent({
                kind: "error",
                text: `Declared tool ${declared} is unavailable in this fork; its tool list now diverges from the parent's cached prefix`,
              });
              continue;
            }
            if (!resolved.includes(local)) resolved.push(local);
          }
          return resolved;
        })()
      : [];
    /**
     * The executable set, and the non-fork declaration list with it.
     *
     * A fork resolves against the CAPTURED names on both sides, never the live pool:
     * the parent's later activation changes must not move this child's gate, and a
     * replayed tool block can only ever call what it declares, so a name the parent
     * never declared is not executable here even when this child registers it.
     *
     * Non-fork declaration follows the executable set exactly: every resolved name
     * comes from `localNames`, the root's active set, or the policy itself.
     */
    const executable = options.fork
      ? resolveAgentTools(policy, { pool: capturedToolNames, available: capturedToolNames })
      : resolveAgentTools(policy, { pool: inheritPool, available });
    const allowed = new Set(executable);
    /**
     * Definitions the child must take from the parent's live root loadout.
     * Non-fork: inherited extension tools inside the spec allowlist (unchanged).
     * Fork: every captured name the child cannot reproduce locally — extension/
     * custom tools AND extension-overridden builtins (unified-edit's edit), whose
     * root declaration is the snapshot's live definition. Non-overridden builtins
     * keep the child's own pi factory definition (same bytes, child-local
     * execution) and child-local `agent_*` verbs keep their caller-bound execute.
     */
    const mirroredTools = fork
      ? capturedToolNames.flatMap((name) => {
          const inheritedTool = snapshotTools.get(name);
          if (!inheritedTool || localToolNames.has(name)) return [];
          if (builtinFactoryNames.has(name) || isLocalOrchestrator(name)) return [];
          return [inheritedTool];
        })
      : externalTools.filter((tool) => allowed.has(tool.name));
    // Preserve deferred/codemode exposure rather than flooding model declarations with MCP tools.
    // The declaration IS the registry: a name the model cannot see must not be reachable
    // through a script either, so execution is the only layer that narrows further.
    const activeToolNames = fork ? capturedToolNames : executable;
    const declared = new Set(activeToolNames);
    const projectTrusted = ctx.isProjectTrusted?.() ?? false;
    const extensionsRequested = !(
      extensionSelection === false ||
      (Array.isArray(extensionSelection) && !extensionSelection.length)
    );
    const rawSkillSelection = options.type.skills;
    const rawSkillRequested =
      rawSkillSelection === true ||
      (Array.isArray(rawSkillSelection) && rawSkillSelection.length > 0);
    // A fork replays the parent's captured system bytes, so the skill section cannot
    // change; skip both the inheritance and the discovery that would feed it.
    const skillsRequested = forkIgnored(
      rawSkillRequested,
      false,
      "skills is ignored on fork threads (a fork replays the parent's system prompt, which carries no skill section)",
    );
    const discovered =
      extensionsRequested || skillsRequested
        ? await discoverSubagentResources({ cwd: ctx.cwd, agentDir, projectTrusted })
        : { extensions: [], skills: [] };
    const extensionPaths = extensionsRequested
      ? selectSubagentExtensions(discovered.extensions, extensionSelection)
      : [];
    const inheritedSkills = skillsRequested
      ? pickInheritedSkills({
          selection: rawSkillSelection,
          discovered: discovered.skills,
          cwd: ctx.cwd,
          agentDir,
        })
      : EMPTY_INHERITED_SKILLS;
    // A whitelisted name the host lacks is a configuration error: the child silently loses
    // a capability the spec assumed, so this is louder than the informational notes above.
    for (const name of inheritedSkills.missing)
      note(`skills: "${name}" is not provided by the main session`, "warning");
    // A dropped SKILL.md is the usual reason a name looks absent.
    for (const warning of inheritedSkills.warnings)
      note(`skills: skill discovery warning: ${warning}`);
    const subagentExtensions = extensionPaths.length > 0;
    // Keep discovery settings OUT of this loader: reload() resolves packages with
    // auto-install enabled. An empty in-memory package/resource list ensures it
    // only loads the already-resolved files and cannot install missing packages.
    // A fork mirrors the root's request-affecting settings. pi checks compaction
    // before a run (AgentSession._prepareRun) against the last assistant message's
    // usage, which the fork inherits verbatim from the parent, so the child's own
    // defaults would summarize the replayed prefix before its first request and
    // break the cache-identical prefix. The fork eligibility guard cannot cover
    // this: it only refuses spawns that would compact under the *root's* settings,
    // so a root with compaction disabled or a lower reserve still forks.
    const settingsMirror: ForkSettingsSource = {};
    if (fork) {
      const rootSettings = getRootSettings?.();
      if (rootSettings?.compaction)
        settingsMirror.compaction = structuredClone(rootSettings.compaction);
    }
    const settingsManager = SettingsManager.inMemory(
      { ...settingsMirror, cacheWarming: "off" },
      { projectTrusted },
    );
    let parkQueue = () => {};
    const pauseBoundary = () => {
      if (!options.shouldPause()) return undefined;
      parkQueue();
      return { continue: false };
    };
    // A separate bus per driver: never share parent/other-child extension events.
    const childEvents = createEventBus();
    let diagnosticsClosed = false;
    let diagnosticsInitialized = false;
    // The startup signal belongs to one run; a stopped driver may be reused.
    const diagnosticsUnavailable = () =>
      diagnosticsClosed || (!diagnosticsInitialized && options.signal.aborted);
    if (subagentExtensions)
      childEvents.on(DIAGNOSTIC_PROBE_CHANNEL, (payload) => {
        try {
          if (diagnosticsUnavailable() || !payload || typeof payload !== "object") return;
          respondDiagnosticCapability(payload);
        } catch {
          /* Untrusted callbacks cannot escape into EventBus's stderr handler. */
        }
      });
    if (subagentExtensions)
      childEvents.on(
        DIAGNOSTIC_CHANNEL,
        diagnosticSink((diagnostic) => {
          if (diagnosticsUnavailable()) return;
          options.onEvent({ kind: "diagnostic", diagnostic });
          try {
            getRootContext().ui.notify(diagnosticText(options.path, diagnostic), diagnostic.level);
          } catch {
            // Agent-facing delivery remains available if the UI is absent/unavailable.
          }
        }),
      );
    // Assigned by createAgentSession below. The inline factory's handlers only run
    // while a request/run is in flight, so the recorder can close over the session.
    let session!: Awaited<ReturnType<typeof createAgentSession>>["session"];
    // Every driver records its last provider request, because every driver is the
    // parent of its own children (fresh roots included).
    const recorder = createCaptureRecorder({
      getSessionId: () => sessionManager.getSessionId(),
      getLeafId: () => sessionManager.getLeafId(),
      getModel: () => session?.model,
      getThinkingLevel: () => session?.thinkingLevel ?? "off",
    });
    // Same rule as extensions and skills: the replayed system prompt is the parent's,
    // so this child's loader-composed rules section never reaches the wire.
    const contextFilesEnabled = forkIgnored(
      options.type.contextFiles ?? false,
      false,
      "contextFiles is ignored on fork threads (a fork replays the parent's system prompt, which already carries the rules files it loaded)",
    );
    const loader = new DefaultResourceLoader({
      eventBus: childEvents,
      cwd: ctx.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      additionalExtensionPaths: extensionPaths,
      // Put bridges AFTER file extensions in the runner registry. First registration
      // wins there, including tools registered by file extensions on session_start
      // or later. SDK customTools would always override those child-local tools.
      extensionsOverride: subagentExtensions
        ? (base) => {
            const sourceInfo = createSyntheticSourceInfo("<subagent-inherited-tools>", {
              source: "sdk",
            });
            base.extensions.push({
              path: "<subagent-inherited-tools>",
              resolvedPath: "<subagent-inherited-tools>",
              sourceInfo,
              handlers: new Map(),
              tools: new Map(
                mirroredTools
                  .filter((tool) => !isLocalOrchestrator(tool.name))
                  .map((definition) => [definition.name, { definition, sourceInfo }]),
              ),
              messageRenderers: new Map(),
              commands: new Map(),
              flags: new Map(),
              shortcuts: new Map(),
            });
            return base;
          }
        : undefined,
      // Discovery off: the spec's inherited names are the child's whole skill surface.
      noSkills: true,
      additionalSkillPaths: [...inheritedSkills.paths],
      noPromptTemplates: true,
      // Opt-in per spec, resolved by this child's loader; see AgentSpec.contextFiles.
      noContextFiles: !contextFilesEnabled,
      noThemes: true,
      systemPrompt: [
        options.type.systemPrompt,
        `Your thread path is ${options.path}.`,
        options.parentPath
          ? `Your lexical parent is ${options.parentPath}; inherited conversation comes only from that parent.`
          : "You are an independent root thread with no inherited history.",
        HANDBACK_PROTOCOL,
        ...(canSpawnAndWait((name) => allowed.has(name)) ? SPAWN_PROTOCOL : []),
      ].join("\n\n"),
      appendSystemPromptOverride: () => [],
      extensionFactories: [
        // These orchestrators must see the CHILD loadout. Forwarding root codemode would
        // let scripts discover/call tools outside the child's allow/block policy. They are
        // recreated whenever the child DECLARES them: on a fork that is the parent's
        // captured set (whatever the spec allows), on a fresh root declaration is execution.
        ...(declared.has("codemode")
          ? [
              subagentExtensions
                ? { name: "child-codemode", factory: createCodemodeExtension(), replaceable: true }
                : createCodemodeExtension(),
            ]
          : []),
        ...(declared.has("tool_search")
          ? [
              subagentExtensions
                ? {
                    name: "child-tool-search",
                    factory: createToolSearchExtension(),
                    replaceable: true,
                  }
                : createToolSearchExtension(),
            ]
          : []),
        (pi) => {
          pi.on("turn_end", pauseBoundary);
          pi.on("agent_before_settle", pauseBoundary);
          // Every driver records its last request: fresh roots are the parents of
          // their own children, and a fork child is the parent of its grandchildren.
          pi.on("before_provider_request", recorder.handler);
          if (fork) {
            // The parent's exact system bytes head every request. The loader's own
            // systemPrompt stays as the stored head; forceSystemPrompt replaces it in
            // the provider projection, so it never reaches the wire.
            const systemBytes = fork.captured.systemBytes;
            pi.on("before_agent_start", (event) => {
              event.systemPromptOptions.forceSystemPrompt = systemBytes;
            });
          }
          pi.on("tool_call", (event) =>
            allowed.has(event.toolName)
              ? undefined
              : { block: true, reason: "Tool is not available to this agent" },
          );
        },
      ],
    });
    options.signal.throwIfAborted();
    try {
      await loader.reload();
    } catch (error) {
      diagnosticsClosed = true;
      childEvents.clear();
      throw error;
    }
    const loadedExtensions = loader.getExtensions();
    // Manager controls remain SDK custom tools so loaded extensions cannot replace
    // them. With reload disabled, preserve the existing SDK bridge behavior exactly.
    // A fork additionally registers every mirrored parent declaration (extension
    // tools and overridden builtins) plus its child-local verbs; execution is still
    // narrowed to the spec allowlist by the tool_call handler above.
    const customTools = [
      ...(fork ? options.tools : options.tools.filter((tool) => allowed.has(tool.name))),
      ...(subagentExtensions ? [] : mirroredTools),
    ].filter((tool) => !isLocalOrchestrator(tool.name));
    // Declared tools are also the registered ones. A fork's local verbs still arrive
    // through `customTools`, but only registration of a declared name keeps a
    // definition alive, so a fork drops whatever its parent never declared.
    try {
      ({ session } = await createAgentSession({
        cwd: ctx.cwd,
        agentDir,
        modelRuntime: runtime,
        model,
        thinkingLevel,
        scopedModels: [...initialScopedModels],
        settingsManager,
        resourceLoader: loader,
        sessionManager,
        // SDK `tools` is both a registry allowlist and an initial active list.
        // Register every permitted deferred tool, then narrow declarations after bind.
        tools: activeToolNames,
        customTools,
      }));
    } catch (error) {
      if (subagentExtensions) {
        // No session was returned, so normal disposal is unavailable. Give loaded
        // factories a shutdown-only runner with child-local metadata/persistence;
        // unavailable session actions remain throwing stubs, not root bridges.
        await (async () => {
          const runner = new ExtensionRunner(
            loadedExtensions.extensions,
            loadedExtensions.runtime,
            ctx.cwd,
            sessionManager,
            new ModelRegistry(runtime),
          );
          try {
            runner.bindCore(
              {
                ...createExtensionRuntime(),
                appendEntry: (customType, data) =>
                  sessionManager.appendCustomEntry(customType, data),
                getSessionName: () => sessionManager.getSessionName(),
                getSettings: () => settingsManager.getSettings(),
                getThinkingLevel: () => clampThinkingLevel(model, thinkingLevel),
              },
              {
                getModel: () => model,
                getScopedModels: () => initialScopedModels,
                isIdle: () => true,
                isProjectTrusted: () => projectTrusted,
                getSignal: () => undefined,
                abort: () => {},
                hasPendingMessages: () => false,
                shutdown: () => {},
                getContextUsage: () => undefined,
                compact: () => {},
                getSystemPrompt: () => loader.getSystemPrompt() ?? "",
              },
            );
            await runner.emit({ type: "session_shutdown", reason: "quit" });
          } finally {
            runner.invalidate();
          }
        })().catch(() => {
          // Best-effort cleanup must not hide the SDK's original startup failure.
        });
      }
      diagnosticsClosed = true;
      childEvents.clear();
      throw error;
    }
    const unsubscribeExtensionErrors = subagentExtensions
      ? session.extensionRunner.onError((error) =>
          options.onEvent({
            kind: "error",
            text: `Extension ${error.extensionPath} (${error.event}): ${error.error}`.slice(
              0,
              1000,
            ),
          }),
        )
      : () => {};
    let shutdownPromise: Promise<void> | undefined;
    const disposeSession = () => {
      if (!subagentExtensions) {
        diagnosticsClosed = true;
        childEvents.clear();
        session.dispose();
        return;
      }
      // SDK dispose invalidates contexts but does not emit session_shutdown. Await
      // handlers before invalidation so session-scoped resources can be released.
      return (shutdownPromise ??= (async () => {
        try {
          await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        } finally {
          unsubscribeExtensionErrors();
          diagnosticsClosed = true;
          childEvents.clear();
          session.dispose();
        }
      })());
    };
    let lastScopedModelsKey = "";
    /**
     * Report the model the child actually runs on. The driver identity decides the
     * model, so a child never silently drifts to another provider; only
     * /scoped-models is mirrored live so the child's own model cycling matches the
     * root session.
     */
    const updateResolved = () => {
      const currentModel = session.model;
      if (!currentModel) throw new Error(`Subagent ${options.path} has no selected model`);
      options.onEvent({
        kind: "settings",
        model: modelIdentity(currentModel),
        thinkingLevel: session.thinkingLevel,
      });
    };
    /**
     * One identity for the whole driver: the captured parent identity for a fork,
     * the modes.json role pin otherwise. Never the live parent or a restored
     * session's model.
     */
    const driverIdentity = `${provider}/${id}`;
    const assertDriverIdentity = (identity: string) => {
      if (identity === driverIdentity) return;
      throw new Error(
        fork
          ? `Agent ${JSON.stringify(options.path)} runs on ${identity} but its fork parent captured ${JSON.stringify(driverIdentity)}; resume the agent after changing the parent's model`
          : `Agent ${JSON.stringify(options.path)} runs on ${identity} but modes.json pins ${JSON.stringify(options.type.role)} to ${driverIdentity}; resume the agent after changing the mode`,
      );
    };
    const enforceDriverIdentity = async () => {
      const liveScopedModels = normalizeScopedModels(getRootContext().scopedModels);
      const key = scopedModelsKey(liveScopedModels);
      if (key !== lastScopedModelsKey) {
        session.setScopedModels([...liveScopedModels]);
        lastScopedModelsKey = key;
      }
      const currentModel = session.model;
      if (!currentModel || modelIdentity(currentModel) !== driverIdentity)
        await session.setModel(await resolveRuntimeModel(provider, id, liveScopedModels));
      updateResolved();
    };
    try {
      // Factories have already run: abort/load failures must use the same awaited
      // shutdown lifecycle as failures during extension binding, without emitting
      // session_start or starting a model turn.
      options.signal.throwIfAborted();
      if (subagentExtensions && loadedExtensions.errors.length) {
        throw new Error(
          `Subagent extension loading failed: ${loadedExtensions.errors
            .map(({ path, error }) => `${path}: ${error}`)
            .join("; ")}`,
        );
      }
      await enforceDriverIdentity();
      options.signal.throwIfAborted();
      await session.bindExtensions({ mode: "print" });
      session.setActiveToolsByName(activeToolNames);
      options.signal.throwIfAborted();
    } catch (error) {
      await disposeSession();
      throw error;
    }
    diagnosticsInitialized = true;
    const streamFunction = session.agent.streamFunction;
    // A model switch the SDK performs internally must not silently escape the identity.
    session.agent.streamFunction = async (requestModel, context, streamOptions) => {
      assertDriverIdentity(modelIdentity(requestModel));
      return streamFunction(requestModel, context, streamOptions);
    };
    const mailbox = new DurableMailbox(sessionManager);
    const emitCheckpoint = () =>
      options.onEvent({
        kind: "checkpoint",
        text: "",
        sessionFile: session.sessionFile,
        sessionLeafId: sessionManager.getLeafId(),
      });
    const restoreAppends = mailbox.wrapAppends(emitCheckpoint);
    const ensurePersistedSession = () => {
      if (session.sessionFile && existsSync(session.sessionFile)) return;
      sessionManager.appendMessage(buildBootstrapMessage());
      emit("activity", BOOTSTRAP_MESSAGE);
    };
    const queueAccepted = async (kind: "steer" | "followUp", content: string) => {
      const currentModel = session.model;
      if (!currentModel) throw new Error(`Subagent ${options.path} has no selected model`);
      assertDriverIdentity(modelIdentity(currentModel));
      ensurePersistedSession();
      const accepted = mailbox.accept(kind, content);
      emitCheckpoint();
      if (kind === "followUp") session.agent.followUp(buildQueuedUserMessage(accepted));
      else session.agent.steer(buildQueuedUserMessage(accepted));
      mailbox.markEnqueued(accepted.id);
    };
    const resumePending = async () => {
      for (const accepted of mailbox.replayablePending()) {
        if (accepted.kind === "update") {
          await session.sendCustomMessage(
            {
              customType: "subagent-update",
              content: accepted.content,
              display: true,
              details: buildUpdateDetails(accepted),
            },
            { triggerTurn: false },
          );
          mailbox.markEnqueued(accepted.id);
          continue;
        }
        if (accepted.kind === "followUp") session.agent.followUp(buildQueuedUserMessage(accepted));
        else session.agent.steer(buildQueuedUserMessage(accepted));
        mailbox.markEnqueued(accepted.id);
      }
    };
    const clearPromptQueues = () => {
      session.clearQueue();
      mailbox.clearQueuedInputs();
    };
    // In 0.99.2 a boundary's continue:false only declines EXTRA continuation;
    // the public core hook is needed to stop automatic tool/steering continuation.
    parkQueue = clearPromptQueues;
    const finishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finishTurn?.(turn, signal);
      if (options.shouldPause()) {
        clearPromptQueues();
        return { action: "end" };
      }
      return decision || undefined;
    };
    updateResolved();
    let disposed = false;
    let running = false;
    let aborted = false;
    let baseline = session.messages.length;
    // Subscribe after inherited/restored history is loaded; only new assistant events are counted.
    let settledInput = 0;
    let settledOutput = 0;
    let settledCost: number | undefined;
    const countedUsage = new WeakSet<object>();
    let finalOutput = "";
    let abortPromise: Promise<void> | undefined;
    const emit = (kind: "activity" | "error", text: string, detail?: string) =>
      options.onEvent({ kind, text: text.slice(0, 1000), ...(detail ? { detail } : {}) });
    const assistantUsage = (message: AssistantMessage) => {
      const usage = message.usage;
      const input = usage.input + usage.cacheRead + usage.cacheWrite;
      const output = usage.output;
      if (!Number.isFinite(input) || !Number.isFinite(output)) return;
      const total = usage.cost?.total;
      const costUsd = Number.isFinite(total) && total >= 0 ? total : undefined;
      return {
        input,
        output,
        costUsd,
        reported: input + output + usage.totalTokens > 0 || (costUsd ?? 0) > 0,
      };
    };

    // A fork file carries the PARENT's ownership entry earlier on the same branch;
    // the latest one is this thread's own (appended after the fork branch point).
    const ownership = sessionManager
      .getBranch()
      .filter((entry) => entry.type === "custom" && entry.customType === THREAD_OWNERSHIP_TYPE)
      .at(-1);
    const inheritedMetadata =
      ownership?.type === "custom"
        ? (ownership.data as { inheritedCount?: unknown })?.inheritedCount
        : undefined;
    const inheritedCount =
      typeof inheritedMetadata === "number" &&
      Number.isInteger(inheritedMetadata) &&
      inheritedMetadata >= 0
        ? inheritedMetadata
        : 0;
    const transcript = new TranscriptChannel(
      () => session.messages,
      // A restored compaction has replaced the original inherited prefix.
      session.messages.some((message) => message.role === "compactionSummary") ? 0 : inheritedCount,
    );
    const unsubscribe = session.subscribe((event) => {
      transcript.accept(event);
      if (event.type === "tool_execution_start")
        emit("activity", `Tool: ${event.toolName}`, toolArgumentSnippet(event.args));
      if (event.type === "tool_execution_end")
        emit(
          event.isError ? "error" : "activity",
          `Tool ${event.toolName}: ${event.isError ? "failed" : "finished"}`,
        );
      if (
        (event.type === "message_update" || event.type === "message_end") &&
        event.message.role === "assistant" &&
        !countedUsage.has(event.message)
      ) {
        const usage = assistantUsage(event.message);
        if (event.type === "message_update") {
          if (usage?.reported)
            options.onEvent({
              kind: "usage",
              inputTokens: settledInput + usage.input,
              outputTokens: settledOutput + usage.output,
              costUsd:
                usage.costUsd === undefined ? settledCost : (settledCost ?? 0) + usage.costUsd,
              partial: true,
            });
        } else {
          countedUsage.add(event.message);
          if (usage) {
            settledInput += usage.input;
            settledOutput += usage.output;
            if (usage.costUsd !== undefined) settledCost = (settledCost ?? 0) + usage.costUsd;
          }
          options.onEvent({
            kind: "usage",
            inputTokens: settledInput,
            outputTokens: settledOutput,
            costUsd: settledCost,
          });
          const text = event.message.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("");
          if (text) emit("activity", text);
        }
      }
    });
    const assertOpen = () => {
      if (disposed) throw new Error("Subagent driver is disposed");
    };
    return {
      get sessionFile() {
        const file = session.sessionFile;
        return file && existsSync(file) ? file : undefined;
      },
      get sessionLeafId() {
        return sessionManager.getLeafId();
      },
      /** The driver's last captured provider request, for grandchildren forks. */
      getForkCapture() {
        return recorder.get();
      },
      async prompt(message) {
        assertOpen();
        if (running) throw new Error("Subagent is already running; use steer instead");
        running = true;
        aborted = false;
        baseline = session.messages.length;
        finalOutput = "";
        try {
          await enforceDriverIdentity();
          await resumePending();
          // A stop can land while either await is in flight; on an idle session
          // session.abort() is a no-op, so the turn would otherwise run to completion.
          if (aborted) throw new Error("Subagent run aborted");
          await session.prompt(message, { expandPromptTemplates: false });
          await session.waitForIdle();
          const last = session.messages
            .slice(baseline)
            .filter((msg) => msg.role === "assistant")
            .at(-1);
          if (aborted || last?.stopReason === "aborted") throw new Error("Subagent run aborted");
          if (last?.stopReason === "error")
            throw new Error(last.errorMessage || "Subagent model failed");
          if (last && !options.shouldPause())
            finalOutput = last.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join("");
        } catch (error) {
          emit("error", error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          updateResolved();
          running = false;
        }
      },
      async steer(message) {
        assertOpen();
        await queueAccepted("steer", message);
      },
      snapshot() {
        return structuredClone(session.messages);
      },
      observeTranscript(listener) {
        assertOpen();
        return transcript.observe(listener);
      },
      output() {
        return finalOutput;
      },
      async abort() {
        if (disposed) return;
        if (running) aborted = true;
        clearPromptQueues();
        if (!abortPromise)
          abortPromise = session.abort().finally(() => {
            abortPromise = undefined;
          });
        await abortPromise;
      },
      dispose() {
        if (disposed) return shutdownPromise;
        disposed = true;
        aborted = true;
        restoreAppends();
        transcript.dispose();
        unsubscribe();
        return disposeSession();
      },
      async sendUpdate(content) {
        assertOpen();
        try {
          ensurePersistedSession();
          const accepted = mailbox.accept("update", content);
          emitCheckpoint();
          // SDK session method is sendCustomMessage (ExtensionAPI calls it sendMessage).
          await session.sendCustomMessage(
            {
              customType: "subagent-update",
              content,
              display: true,
              details: buildUpdateDetails(accepted),
            },
            { triggerTurn: false },
          );
          mailbox.markEnqueued(accepted.id);
          transcript.reconcile();
        } catch (error) {
          emit("error", error instanceof Error ? error.message : String(error));
          throw error;
        }
      },
    };
  };
  return createDriver;
}
