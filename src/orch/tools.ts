import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ThreadManager } from "./manager.ts";
import { createLiveThrottler } from "./live-throttle.ts";
import { listAgentSpecs, spawnToolName, toolSurface } from "../agents/specs.ts";
import type {
  AgentSpec,
  LiveToolCall,
  SpawnLiveDetails,
  ThreadView,
  TranscriptObservation,
  TranscriptSnapshot,
} from "../types.ts";
import { OUTPUT_PAGE_CHARS, OUTPUT_PREVIEW_CHARS, SPAWN_BASE_FIELDS } from "../types.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import {
  renderSpawnCall,
  renderSpawnResult,
  renderThreadCall,
  renderThreadResult,
} from "../ui/spawn-render.ts";
import { captureToolCall } from "../ui/tool-call-format.ts";

const LIVE_HEARTBEAT_MS = 1000;
const ASSISTANT_PREVIEW_CHARS = 2000;

const path = Type.String({
  description: "Absolute agent path, or name relative to the caller",
});
const text = Type.String({ minLength: 1 });
function compact(
  thread: ThreadView,
): ThreadView & { outputTruncated?: boolean; outputCharacters?: number } {
  if (thread.output && thread.output.length > OUTPUT_PREVIEW_CHARS)
    return {
      ...thread,
      output: thread.output.slice(0, OUTPUT_PREVIEW_CHARS),
      outputTruncated: true,
      // True untruncated length; renderers and the completion message read
      // this instead of a third hardcoded cap.
      outputCharacters: thread.output.length,
    };
  return thread;
}

function result(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
    details: value,
  };
}

const isActive = (thread: ThreadView) => thread.state === "starting" || thread.state === "running";

/** Tail of the latest assistant text for the expanded live preview. */
function assistantPreview(snapshot: TranscriptSnapshot): string | undefined {
  const message =
    snapshot.assistant ??
    [...snapshot.messages].reverse().find((item) => item.role === "assistant");
  if (!message) return undefined;
  const content = (message as { content?: unknown }).content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((block) => (block as { type?: string })?.type === "text")
            .map((block) => String((block as { text?: string }).text ?? ""))
            .join("\n")
        : "";
  // Assistant text can quote untrusted file/network content; strip terminal
  // commands before the preview ever reaches details (same layer as ui.ts).
  const trimmed = stripTerminalSequences(text)
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .trim();
  return trimmed ? trimmed.slice(-ASSISTANT_PREVIEW_CHARS) : undefined;
}

/** Live-only details for in-flight updates; fresh object per emit, never persisted. */
function liveDetails(
  snapshot: TranscriptSnapshot,
  calls?: LiveToolCall[],
): SpawnLiveDetails | undefined {
  const thread = snapshot.thread;
  if (!thread?.path) return undefined;
  const recentCalls = calls ?? snapshot.tools.map((tool) => captureToolCall(tool, process.cwd()));
  const preview = assistantPreview(snapshot);
  return {
    ...compact(thread),
    ...(recentCalls.length ? { recentCalls } : {}),
    ...(preview ? { assistantPreview: preview } : {}),
  };
}

/**
 * While a foreground spawn blocks, stream the child's tool calls and metrics to
 * the renderer via onUpdate. Subscription happens inside onStart, which the
 * manager fires before its internal wait begins; snapshots are cumulative, so
 * a late first delivery still carries the full state.
 */
async function runForeground(
  service: ReturnType<ThreadManager["scope"]>,
  params: {
    path: string;
    task: string;
    description?: string;
    timeoutMs?: number;
    wait?: boolean;
    systemPrompt?: string;
  },
  type: string,
  signal: AbortSignal | undefined,
  onUpdate: (partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void,
): Promise<SpawnLiveDetails> {
  const throttler = createLiveThrottler({
    heartbeatMs: LIVE_HEARTBEAT_MS,
    emit: (snapshot) => {
      // A driver rebuilds snapshot.tools per turn; accumulate across turns so
      // the trail stays continuous, resetting it when the driver is replaced.
      if (generation !== undefined && snapshot.generation !== generation) calls.clear();
      generation = snapshot.generation;
      for (const tool of snapshot.tools)
        calls.set(tool.toolCallId, captureToolCall(tool, process.cwd()));
      const details = liveDetails(snapshot, [...calls.values()]);
      if (!details) return;
      onUpdate({
        content: [{ type: "text", text: JSON.stringify(compact(details), null, 2) }],
        details,
      });
    },
  });
  const calls = new Map<string, LiveToolCall>();
  let generation: number | undefined;
  let observation: Promise<TranscriptObservation | undefined> | undefined;
  try {
    const view = await service.spawn(
      {
        path: params.path,
        type,
        task: params.task,
        ...(params.description !== undefined ? { description: params.description } : {}),
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.systemPrompt !== undefined ? { systemPrompt: params.systemPrompt } : {}),
        // Foreground wait is manager behavior; the model's wait flag stays true.
        onStart: (started) => {
          if (!isActive(started) || !service.observeTranscript) return;
          observation = service
            .observeTranscript(started.path, (snapshot) => throttler.push(snapshot))
            .catch((error) => {
              // Live streaming is best-effort; the spawn itself must proceed.
              console.warn(
                `Subagent transcript subscription failed: ${error instanceof Error ? error.message : String(error)}`,
              );
              return undefined;
            });
        },
      },
      signal,
    );
    // The settled view is rebuilt without the live-only fields.
    return { ...compact(view) };
  } finally {
    throttler.flush();
    throttler.stop();
    void observation
      ?.then((entry) => entry?.unsubscribe())
      .catch((error) => {
        // Unsubscribe is cleanup; a failure here only leaks a listener.
        console.warn(
          `Subagent transcript unsubscribe failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }
}

/**
 * Spawn parameters shared by every spawn verb. There is no `type` field: the tool
 * name IS the agent, so the model cannot pick a spec that its own allowlist
 * excluded.
 */
const SpawnParams = Type.Object({
  ...SPAWN_BASE_FIELDS,
  task: text,
});

/**
 * The spawn description is the spec's prose, the generated tool surface, and
 * the shared mechanics, because there is no agent_types tool to discover
 * capabilities at runtime.
 */
function spawnDescription(spec: AgentSpec, toolName: string): string {
  return `${spec.description}

${toolSurface(spec)}

Spawns a \`${spec.name}\` child. A relative name forks the lexical parent verbatim: replayed request bytes and declared tools (execution follows its tool policy, so a declared tool can still be blocked); forking needs an openai-completions, openai-responses or anthropic-messages parent with a prior request, else the spawn fails with the reason. a non-root caller may spawn only its immediate children, and only /root may nest /root/<name> under an existing thread, where the intermediate thread supplies the snapshot. An absolute single-segment /<name> from the main thread starts a fresh independent root with no inherited context. Foreground waits by default; wait:false runs detached, and on completion, failure or stop you get a message event, so do not poll. Optional timeoutMs (30000–300000) reports a status event if the child is still running; it is not stopped. For parallel work, spawn all independent siblings with wait:false before agent_wait. Existing paths are retained; resume them with agent_steer rather than ${toolName}.`;
}

/**
 * All threads see the same verbs, with caller identity bound by closure, never
 * model input. Spawn verbs are generated from the spec table so adding an agent
 * never touches this file.
 */
export function agentTools(getManager: () => ThreadManager, caller: string): ToolDefinition[] {
  const threads = () => getManager().scope(caller);
  const make = (
    name: string,
    description: string,
    parameters: any,
    execute: (
      params: any,
      signal?: AbortSignal,
      onUpdate?: (partial: {
        content: Array<{ type: "text"; text: string }>;
        details: unknown;
      }) => void,
    ) => Promise<any> | any,
  ): ToolDefinition => ({
    name,
    label: name,
    description,
    parameters,
    execute: async (_id, params, signal, onUpdate) => execute(params, signal, onUpdate),
  });
  /** Thread-management verbs share the spawn verbs' collapsed/report visuals. */
  const threadTool = (
    name: string,
    description: string,
    parameters: any,
    execute: Parameters<typeof make>[3],
    renderOpts: { steerUi?: boolean } = {},
  ): ToolDefinition => ({
    ...make(name, description, parameters, execute),
    renderCall: (args: unknown, theme: Theme) =>
      renderThreadCall(args, theme, name, renderOpts.steerUi === true),
    renderResult: (result: unknown, options: unknown, theme: Theme, context?: unknown) =>
      renderThreadResult(result, options, theme, context, renderOpts.steerUi === true),
  });

  const spawnTools = listAgentSpecs().map((spec) => {
    const toolName = spawnToolName(spec.name);
    return {
      ...make(
        toolName,
        spawnDescription(spec, toolName),
        spec.parameters ?? SpawnParams,
        async (params, signal, onUpdate) => {
          const service = threads();
          // A spec may own typed input: its composeTask renders the child's
          // first message from the params, leaving the caller no prose channel
          // from which the child could inherit claims or stale diffs.
          const task = spec.composeTask?.(params) ?? params.task;
          // A typed spec may also select a prompt variant per spawn (e.g. the
          // simplifier's angle); the manager stamps it onto the child's
          // definition so drivers, fork tails and saved threads all agree.
          const systemPrompt = spec.composeSystemPrompt?.(params);
          // Detached spawns keep their single-shot result; foreground spawns stream live.
          if (params.wait === false || !onUpdate)
            return result(
              compact(
                await service.spawn(
                  {
                    path: params.path,
                    type: spec.name,
                    task,
                    ...(params.description !== undefined
                      ? { description: params.description }
                      : {}),
                    ...(params.wait !== undefined ? { wait: params.wait } : {}),
                    ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
                    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
                  },
                  signal,
                ),
              ),
            );
          return result(
            await runForeground(
              service,
              // runForeground normalizes an undefined systemPrompt to an
              // absent key, so the value passes straight through here.
              { ...params, task, systemPrompt },
              spec.name,
              signal,
              onUpdate,
            ),
          );
        },
      ),
      renderCall: (args: unknown, theme: Theme) => renderSpawnCall(args, theme, toolName),
      renderResult: renderSpawnResult,
    };
  });
  return [
    ...spawnTools,
    threadTool(
      "agent_wait",
      "Wait for a descendant to complete, fail, stop or pause. Paused means no final answer handback. Cancellation/timeouts do not stop the child; poll status or wait again.",
      Type.Object({
        path,
        timeoutMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 3600000 })),
      }),
      async (params, signal) =>
        result(compact(await threads().wait(params.path, params.timeoutMs, signal))),
    ),
    threadTool(
      "agent_steer",
      'Send input to a descendant and/or re-arm its report-only timeout. With message: working threads receive queued steering; completed, stopped, paused and failed threads resume the SAME session with its previous context. With timeoutMs (30000–300000): the timeout fires that many ms from now, replacing any pending timer. To extend a running background agent\'s reporting timer without sending input, call agent_steer({path: "/root/task", timeoutMs: 120000}) and omit message entirely. This resets the timer to 120000 ms from now, not an addition to the old deadline. timeoutMs WITHOUT message only re-arms the timeout of a running child (error if not running) and does not steer, interrupt or resume it; with both, steer and re-arm. At least one is required. Returns immediately; use agent_wait for the result.',
      Type.Object({
        path,
        message: Type.Optional(
          Type.String({
            minLength: 1,
            description: "Input to send or resume with. Omit entirely for a timer-only re-arm.",
          }),
        ),
        timeoutMs: Type.Optional(
          Type.Integer({
            minimum: 30000,
            maximum: 300000,
            description:
              "Reset the report-only timer to this many ms from now, replacing any pending timer. With no message, only re-arms a running agent; does not send input, interrupt or resume it.",
          }),
        ),
      }),
      async (params) =>
        result(compact(await threads().steer(params.path, params.message, params.timeoutMs))),
      { steerUi: true },
    ),
    threadTool(
      "agent_status",
      "Read a thread's status, including bounded child extension diagnostics, or list visible descendants. Root can inspect all trees. Completion and failure retain the session; pause retains it without final answer handback.",
      Type.Object({ path: Type.Optional(path) }),
      (params) =>
        result(params.path ? compact(threads().get(params.path)) : threads().list().map(compact)),
    ),
    make(
      "agent_update",
      "Child-only: send progress to the parent without ending this task. Delivery is recorded and displayed but does not interrupt or automatically restart the parent model.",
      Type.Object({ message: Type.String({ minLength: 1, maxLength: 8000 }) }),
      (params) => result(compact(threads().update(params.message))),
    ),
    make(
      "agent_pause",
      "Child-only: stop at this turn boundary WITHOUT returning a final answer. Keep the SAME session for user/parent input via agent_steer. To finish and hand back an answer instead, simply return your final assistant answer. Both states can be resumed.",
      Type.Object({ reason: text }),
      (params) => ({
        ...result({
          path: caller,
          pauseRequested: true,
          status: threads().pause(params.reason).status,
        }),
        terminate: true,
      }),
    ),
    threadTool(
      "agent_stop",
      "Stop a descendant and its working children. Session history is retained; resume with agent_steer. This is cooperative cancellation, not sandbox process termination. A target that already completed, failed, or was stopped is left untouched: the stop is a no-op that returns its unchanged view and keeps its final answer.",
      Type.Object({ path }),
      async (params) => result(compact(await threads().stop(params.path))),
    ),
    threadTool(
      "agent_output",
      "Read completed thread output in character pages. When any result reports outputTruncated, call agent_output <path> for the rest. Paused threads deliberately have no final answer handback. All sessions can be viewed by the user with /agents tree; select a thread and press Enter to inspect it.",
      Type.Object({
        path,
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: OUTPUT_PREVIEW_CHARS })),
      }),
      (params) => {
        const output = threads().output(params.path),
          offset = params.offset ?? 0,
          limit = params.limit ?? OUTPUT_PAGE_CHARS,
          total = output.length;
        // Overshooting the end is a model arithmetic error (or content the
        // model cannot see: paused threads withhold their turn output, so an
        // empty output is not evidence the child produced nothing); say so in
        // the page body, cause-neutral, so the model does not over-conclude.
        if (offset >= total)
          return result({
            path: threads().get(params.path).path,
            text:
              total === 0
                ? "(no content available; the thread may be paused or its output empty)"
                : `(no content at offset ${offset}; the output is ${total} characters)`,
            totalCharacters: total,
            nextOffset: null,
          });
        const text = output.slice(offset, offset + limit),
          nextOffset = offset + limit < total ? offset + limit : null;
        return result({
          path: threads().get(params.path).path,
          // Pagination guidance is data-side (like read's "[N more lines]"):
          // the directive reaches the model as executable instructions.
          text:
            nextOffset !== null
              ? `${text}\n\n[${total - offset - limit} more characters in this output. Use offset=${nextOffset} to continue.]`
              : text,
          totalCharacters: total,
          nextOffset,
        });
      },
    ),
  ];
}
