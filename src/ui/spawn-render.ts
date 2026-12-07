import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  Container,
  Markdown,
  Spacer,
  Text,
  truncateToWidth,
  wrapTextWithAnsi,
  stripTerminalSequences,
  type Component,
} from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { LiveToolCall, SpawnLiveDetails, ThreadView } from "../types.ts";
import { OUTPUT_PAGE_CHARS, truncationNote } from "../types.ts";
import { modelLabel } from "./thread-tree.ts";
import { sanitizeBlock, sanitizeText, threadMetrics } from "./ui.ts";

/**
 * Shared display layer for the spawn verbs. Everything here is pure
 * presentation: the model-facing content (the ThreadView envelope) is produced
 * in orch/tools.ts and is unaffected by these renderers.
 */

type SpawnCallArgs = {
  path?: unknown;
  description?: unknown;
  wait?: unknown;
  timeoutMs?: unknown;
  angle?: unknown;
};

function callDescription(args: unknown): string {
  const description = (args as SpawnCallArgs | undefined)?.description;
  return typeof description === "string" ? description : "...";
}

function callPath(args: unknown): string {
  const path = (args as SpawnCallArgs | undefined)?.path;
  return typeof path === "string" ? path : "";
}

/** Simplifier angle badge, " [reuse]", riding right after the path handle; "" when absent. */
function callAnglePart(args: unknown): string {
  const angle = (args as SpawnCallArgs | undefined)?.angle;
  return typeof angle === "string" && angle.length > 0 ? ` [${angle}]` : "";
}

/**
 * One-line call preview: agent name, its path handle (the key agent_wait and the
 * widget/tree use), then the short description. Result renderers stay path-free:
 * by then the description and metrics already identify the line.
 * The call line carries no wait badge; detachedness is announced on the
 * status line, next to the state word it modifies. The simplifier's angle,
 * when the call selects one, badges right after the path handle. An explicit
 * timeoutMs, a request argument, rides at the tail of the line (pi's
 * bash-tool style).
 */
export function spawnCallText(args: SpawnCallArgs, name: string): string {
  const path = callPath(args);
  return `${name}${path ? ` ${path}` : ""}${callAnglePart(args)} ${callDescription(args)}${callTimeoutPart(args)}`;
}
/** True-tail badge (pi's bash-tool style): " (timeout 120s)", "" when absent. */
function callTimeoutPart(args: unknown): string {
  const timeout = (args as SpawnCallArgs | undefined)?.timeoutMs;
  return typeof timeout === "number" && Number.isFinite(timeout)
    ? ` (timeout ${formatTimeoutSeconds(timeout)}s)`
    : "";
}

export function renderSpawnCall(args: unknown, theme: Theme, name: string): Text {
  const path = callPath(args);
  const pathPart = path ? ` ${path}` : "";
  const angleText = callAnglePart(args);
  const description = callDescription(args);
  // Guarded fg: an empty span would paste an empty ANSI run onto every line.
  const timeoutText = callTimeoutPart(args);
  return new Text(
    // Volatile template is fine: every part is non-empty or omitted.
    `${theme.fg("toolTitle", theme.bold(name))}${pathPart}${angleText ? theme.fg("muted", angleText) : ""} ${theme.fg("muted", description)}${timeoutText ? theme.fg("muted", timeoutText) : ""}`,
    0,
    0,
  );
}
/**
 * One-line collapsed result: state, model, metrics. The description stays on the
 * call line directly above, so repeating it here would be noise.
 */
export function spawnCollapsedText(thread: ThreadView, detached = false): string {
  return `${thread.state}${stateBadge(detached)}  ${sanitizeText(modelLabel(thread))}  ${threadMetrics(thread)}`;
}
/**
 * Collapsed live block, activity first and status last (the same order as the
 * Agent widget rows and the settled report): the latest child call, then the
 * status line. No call yet means the status line alone.
 */
export function liveCollapsedLines(thread: SpawnLiveDetails): string[] {
  const last = [...(thread.recentCalls ?? [])].reverse().find((call) => !call.nested);
  const lines: string[] = [];
  if (last) lines.push(`→ ${last.name} ${last.summary}`);
  lines.push(statusLine(thread));
  return lines;
}

function statusLine(thread: ThreadView, detached = false): string {
  const model = thread.model
    ? `${sanitizeText(thread.model)}${thread.thinkingLevel ? `:${thread.thinkingLevel}` : ""}`
    : "model pending";
  return `${thread.state}${stateBadge(detached)} · ${model} · ${threadMetrics(thread)}`;
}

/**
 * Detached spawns (wait:false) badge their state word only while the thread is
 * actually live: the badge answers "why did this result arrive while the agent
 * still works", a question settled states no longer raise. Text-only builders
 * stay ANSI-free: callers wrap the whole line in theme.fg, and a nested inner
 * reset would knock the rest of the line off its color.
 */
function stateBadge(detached: boolean): string {
  return detached ? " (detached)" : "";
}
const MAX_LIVE_TRAIL_LINES = 8;
const LIVE_PREVIEW_LINES = 4;
/** Task lines shown in the live expanded view; head-anchored, clipped with " …". */
const LIVE_TASK_LINES = 4;

/**
 * Wrapped muted task lines, head-anchored (reading order = the start, unlike the
 * tail-anchored trail/preview), clipped with an inline " …" on the last kept line
 * when the task exceeds max. The 2-column reserve keeps the marker from being
 * eaten by the outer truncateToWidth. Shared with the Agents tree detail area
 * (status-ui.ts) so both surfaces render a task identically.
 */
export function taskLines(task: string, width: number, theme: Theme, max: number): string[] {
  const w = Math.max(1, width);
  // The view is head-anchored: past max + 1 wrapped lines nothing is visible,
  // so only that budget is ever wrapped. Tasks are unbounded (model-authored)
  // and this runs on every streamed frame; wrapping a whole 54KB task costs
  // ~3.5ms per render, so the input is pre-sliced to the visible budget.
  const budget = max + 1;
  const wrapped: string[] = [];
  let clipped = false;
  for (const line of task.split("\n")) {
    const remaining = budget - wrapped.length;
    if (remaining <= 0) {
      // Budget full; a further visible line is what the marker announces.
      if (sanitizeText(line).trim().length > 0) clipped = true;
      break;
    }
    // Sanitize the whole line first (linear scan, cheap): slicing raw text
    // could cut an escape sequence in half and leave stray "[31m" garbage.
    const clean = sanitizeText(line).slice(0, remaining * w + 2);
    for (const piece of wrapTextWithAnsi(clean, w)) {
      // Blank paragraph separators must not spend the task budget.
      if (piece.trim().length === 0) continue;
      if (wrapped.length === budget) {
        clipped = true;
        break;
      }
      wrapped.push(piece);
    }
  }
  // Budget filled exactly: the (max+1)th line exists but nothing followed it,
  // so the overflow/later-line checks never fired. Dropped content must still
  // carry the marker.
  if (wrapped.length > max) clipped = true;
  const kept = wrapped.slice(0, max).map((line) => truncateToWidth(line, w));
  if (clipped && kept.length > 0) {
    const last = kept.length - 1;
    kept[last] =
      // Empty ellipsis: the inline " …" below is the one and only marker.
      truncateToWidth(wrapped[last], Math.max(1, w - 2), "") + theme.fg("dim", " …");
  }
  return kept.map((line) => theme.fg("muted", line));
}

function callColor(call: LiveToolCall, childActive: boolean): ThemeColor {
  if (call.isError) return "error";
  if (call.state === "running") return childActive ? "accent" : "muted";
  return "muted";
}
type ThemeColor = Parameters<Theme["fg"]>[0];

function callText(call: LiveToolCall, childActive: boolean): string {
  const prefix = call.nested ? "  ↳ " : "→ ";
  const body = `${call.name} ${call.summary}`;
  // A child aborted mid-call leaves a running marker behind; never present it as live.
  return call.state === "running" && !childActive
    ? `${prefix}${body} (interrupted)`
    : prefix + body;
}

/**
 * Live expanded view: the task header (same slot as the settled report), then
 * a rolling window of the child's tool calls (newest at the bottom, earlier
 * ones collapsed into a counter), then a tail of the latest assistant text.
 * The window is capped inside render(width) because renderResult never sees a
 * width.
 */
export function liveExpandedLines(thread: SpawnLiveDetails, width: number, theme: Theme): string[] {
  // Same skeleton as the settled report: breathing room, task header, rule,
  // the body (activity), then the status footer — so the live→settled morph
  // swaps the body without reshuffling the header. A child with no output yet
  // now shows its brief instead of just a status line.
  const lines: string[] = [""];
  const childActive = thread.state === "starting" || thread.state === "running";
  const calls = thread.recentCalls ?? [];
  const task = thread.task?.trim();
  // Guard the rule on lines actually produced: a task that trims truthy but
  // sanitizes to nothing would otherwise hang a rule under no instruction.
  const taskHeader = task ? taskLines(task, width, theme, LIVE_TASK_LINES) : [];
  if (taskHeader.length > 0) lines.push(...taskHeader);
  const preview = thread.assistantPreview?.trim();
  // Settled-style rule between instruction and body; no dangling rule when
  // there is no body or no header (mirrors settledThreadView).
  if (taskHeader.length > 0 && (calls.length > 0 || preview))
    lines.push(theme.fg("muted", "\u2500".repeat(Math.max(1, width))));
  if (calls.length) {
    const rendered = calls.map((call) => ({
      color: callColor(call, childActive),
      line: callText(call, childActive),
    }));
    const kept: typeof rendered = [];
    let used = 0;
    for (let index = rendered.length - 1; index >= 0; index--) {
      const cost = wrapTextWithAnsi(rendered[index].line, Math.max(1, width)).length;
      // The newest call stays visible even when a narrow terminal wraps it
      // past the cap; the cap only bounds the older trail behind it.
      if (index < rendered.length - 1 && used + cost > MAX_LIVE_TRAIL_LINES) break;
      used += cost;
      kept.unshift(rendered[index]);
    }
    const dropped = rendered.length - kept.length;
    if (dropped > 0) lines.push(theme.fg("dim", `⋯ ${dropped} earlier calls`));
    for (const entry of kept)
      lines.push(truncateToWidth(theme.fg(entry.color, entry.line), Math.max(1, width)));
  }
  if (preview) {
    const wrapped = preview
      .split("\n")
      .flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width)));
    for (const line of wrapped.slice(-LIVE_PREVIEW_LINES))
      lines.push(truncateToWidth(line, Math.max(1, width)));
  }
  lines.push("", theme.fg("muted", statusLine(thread)));
  return lines;
}

export function renderSpawnResult(
  result: unknown,
  options: unknown,
  theme: Theme,
  context?: unknown,
): Text | Container | Component {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const text = content?.[0]?.type === "text" ? content[0].text : undefined;
  const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
  const isError = (context as { isError?: boolean } | undefined)?.isError === true;
  // On the throw path createErrorToolResult wipes details; render the envelope
  // text alone, dyed in error color, without an extra header row.
  const thread = (result as { details?: unknown }).details as SpawnLiveDetails | undefined;
  if (!thread?.path) {
    if (isError) return new Text(theme.fg("error", text ?? "(no output)"), 0, 0);
    return new Text(text ?? "(no output)", 0, 0);
  }

  // In-flight updates stream a live view; the authoritative partial flag guards
  // the settled state, whose report layout is the final render below.
  const partial = (options as { isPartial?: boolean } | undefined)?.isPartial === true;
  // Detachedness comes from the same call args the call line showed, so the
  // badge survives transcript replay; resume-flipped manager flags are never
  // consulted (record.async also turns true on resume and would over-badge).
  const detached =
    isDetachedArgs((context as { args?: unknown } | undefined)?.args) &&
    (thread.state === "starting" || thread.state === "running");
  if (partial && (thread.state === "starting" || thread.state === "running")) {
    if (!expanded)
      return new Text(
        // Partial streaming is foreground-only (tools.ts single-shots detached
        // spawns), so the live lines never carry the badge.
        theme.fg("muted", liveCollapsedLines(thread).join("\n")),
        0,
        0,
      );
    return {
      render: (width: number) => liveExpandedLines(thread, Math.max(1, width), theme),
      invalidate: () => {},
    };
  }

  if (!expanded) return new Text(theme.fg("muted", spawnCollapsedText(thread, detached)), 0, 0);
  return settledThreadView(thread, theme, detached);
}

/**
 * Settled expanded report: what was asked (task, muted), a full-width rule
 * separating instruction from answer, then the output, and finally the footer
 * (state, model, metrics) right above the session file. A grounded agent_steer
 * report may carry a `steered:` note line between the footer and the session
 * line. Shared by the spawn verbs and the thread-management tools
 * (agent_wait/steer/status/stop).
 */
export function settledThreadView(
  thread: ThreadView & {
    outputTruncated?: boolean;
    outputCharacters?: number;
  },
  theme: Theme,
  detached = false,
  note?: string,
): Container {
  const settled = thread.state !== "starting" && thread.state !== "running";
  const container = new Container();
  // Breathing room between the call line above and the report body.
  container.addChild(new Spacer(1));
  // Child-authored: the task and answer are text the parent model produced, so
  // strip terminal commands before Text/Markdown pass them to the terminal.
  const rawTask = thread.task?.trim();
  const task = rawTask ? sanitizeBlock(rawTask) : undefined;
  const rawOutput = thread.error ?? thread.output;
  const output = rawOutput === undefined ? undefined : sanitizeBlock(rawOutput);
  if (task) container.addChild(new Text(theme.fg("muted", task), 0, 0));
  if (task && output?.trim()) {
    // The rule takes the spacer's slot: task/answer stay separated at any scroll
    // position without spending an extra line.
    container.addChild({
      render: (width: number) => [theme.fg("muted", "\u2500".repeat(Math.max(0, width)))],
      invalidate: () => {},
    });
  }
  if (output?.trim()) {
    container.addChild(new Markdown(output.trim(), 0, 0, getMarkdownTheme()));
  } else if (settled) {
    container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
  }
  // An unsettled child has not produced output yet; saying so would be noise.
  // UI-only line: the model-facing channel for truncation is the structured
  // outputTruncated/outputCharacters fields (compact()) plus the async
  // completion message copy in index.ts, which shares this exact wording.
  if (thread.outputTruncated) {
    container.addChild(
      new Text(
        theme.fg("muted", `(${truncationNote(thread.outputCharacters, thread.path)})`),
        0,
        0,
      ),
    );
  }
  container.addChild(new Spacer(1));
  container.addChild(new Text(theme.fg("muted", statusLine(thread, detached)), 0, 0));
  // agent_steer's authored instruction, full text: a footer line, not the
  // task header (the rule pairs the task with its output; a mid-life steer
  // did not produce this output and must not claim the causal slot).
  if (note) {
    container.addChild(new Spacer(1));
    container.addChild(new Text(theme.fg("muted", note), 0, 0));
  }
  if (thread.sessionFile) {
    container.addChild(new Text(theme.fg("dim", `session: ${thread.sessionFile}`), 0, 0));
  }
  return container;
}

/**
 * Thread tools take no description: the call line is just the name and path.
 * An explicit timeoutMs (agent_wait's wait ceiling, agent_steer's re-armed
 * report timer) is appended in pi's bash-tool style, muted and in seconds.
 */
export function renderThreadCall(
  args: unknown,
  theme: Theme,
  name: string,
  messagePreview = false,
): Text {
  const path = callPath(args);
  // The thread tools share the spawn verbs' exact badge format (one
  // callTimeoutPart for every call-line surface: no wording drift).
  const timeoutText = callTimeoutPart(args);
  const timeoutPart = timeoutText ? theme.fg("muted", timeoutText) : "";
  const range = callRange(args);
  // agent_steer's message is the call's actionable core (the spawn
  // description's role): capped single muted line before the tail badge.
  const messageText = messagePreview ? callMessagePreview(args) : "";
  const messagePart = messageText ? theme.fg("muted", messageText) : "";
  return new Text(
    `${theme.fg("toolTitle", theme.bold(name))}${path ? ` ${path}` : ""}${range ? theme.fg("muted", range) : ""}${messagePart}${timeoutPart}`,
    0,
    0,
  );
}

/**
 * agent_steer's full message as the expanded report's footnote line, "" when
 * absent. Newlines are kept (the report is the full-text surface); control
 * characters and terminal sequences are not.
 */
function steerNoteText(args: unknown): string {
  const message = (args as { message?: unknown } | undefined)?.message;
  if (typeof message !== "string") return "";
  const body = stripTerminalSequences(message)
    .replace(/[^\S\n]/g, " ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  return body ? `steered: ${body}` : "";
}

const CALL_PREVIEW_COLUMNS = 60;
/** agent_steer's capped call-line message preview: " <text>", "" when absent. */
function callMessagePreview(args: unknown): string {
  const message = (args as { message?: unknown } | undefined)?.message;
  if (typeof message !== "string") return "";
  const flat = sanitizeText(message).replace(/\s+/g, " ").trim();
  if (!flat) return "";
  // Column-based clipping: code-unit slicing can split a surrogate pair, and
  // wide CJK/emoji columns would double the intended line budget.
  const clipped = truncateToWidth(flat, CALL_PREVIEW_COLUMNS, "");
  // truncateToWidth appends its own reset when it clips; strip it so the
  // ellipsis stays inside the caller's fg span and the body stays within 60
  // columns (total line = up to 60 columns + the ellipsis).
  const bare = clipped === flat ? flat : stripTerminalSequences(clipped).trimEnd();
  return bare === flat ? ` ${flat}` : ` ${bare}…`;
}

function formatTimeoutSeconds(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}

/**
 * agent_output's read range, 1-based inclusive like read's `:1-80`, rendered
 * whenever the model passed offset and/or limit (null counts as absent —
 * strict schemas emit null for omitted optionals). For a full page the end
 * numeral equals the follow-up call's offset, so the model can copy it over.
 * An absent limit is filled from the shared execute default. The end numeral
 * is the request boundary, not the actual-content boundary: on a short last
 * page it can overshoot the true end, but it still equals the follow-up
 * call's offset, which is what the model copies over.
 */
function callRange(args: unknown): string {
  const { offset, limit } = (args ?? {}) as {
    offset?: unknown;
    limit?: unknown;
  };
  const start = typeof offset === "number" && Number.isFinite(offset) ? Math.max(0, offset) : null;
  const size = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : null;
  if (start === null && size === null) return "";
  const from = start ?? 0;
  return `:C${from + 1}-C${from + (size ?? OUTPUT_PAGE_CHARS)}`;
}

/**
 * Renderer for the thread-management tools. Same visual language as the spawn
 * verbs: a single ThreadView collapses to the status line and expands into the
 * settled report; agent_status's list collapses to a state census and expands
 * to one status line per thread. Anything else falls back to the envelope text.
 */
export function renderThreadResult(
  result: unknown,
  options: unknown,
  theme: Theme,
  context?: unknown,
  steerNote = false,
): Text | Container | Component {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  const text = content?.[0]?.type === "text" ? content[0].text : undefined;
  const expanded = (options as { expanded?: boolean } | undefined)?.expanded === true;
  const isError = (context as { isError?: boolean } | undefined)?.isError === true;
  const fallback = () =>
    isError
      ? new Text(theme.fg("error", text ?? "(no output)"), 0, 0)
      : new Text(text ?? "(no output)", 0, 0);

  const details = (result as { details?: unknown }).details;
  if (Array.isArray(details)) {
    const threads = details.filter(
      (entry): entry is ThreadView =>
        !!entry &&
        typeof (entry as ThreadView).path === "string" &&
        typeof (entry as ThreadView).state === "string",
    );
    if (!threads.length) return fallback();
    if (!expanded) {
      const counts = new Map<string, number>();
      for (const thread of threads) counts.set(thread.state, (counts.get(thread.state) ?? 0) + 1);
      const census = [...counts].map(([state, n]) => `${state} ${n}`).join(", ");
      return new Text(theme.fg("muted", `${threads.length} threads: ${census}`), 0, 0);
    }
    const container = new Container();
    for (const thread of threads)
      container.addChild(
        new Text(theme.fg("muted", `${thread.path}  ${spawnCollapsedText(thread)}`), 0, 0),
      );
    return container;
  }

  // agent_output's pagination payload: {path, text, totalCharacters, nextOffset}.
  const page = details as
    | {
        path?: unknown;
        text?: unknown;
        totalCharacters?: unknown;
        nextOffset?: unknown;
      }
    | undefined;
  if (
    typeof page?.path === "string" &&
    typeof page.text === "string" &&
    typeof page.totalCharacters === "number"
  )
    return renderOutputPage({ text: page.text }, expanded, theme);

  // The state duck-check separates real views from lookalikes: error results
  // arrive with details wiped by createErrorToolResult, and any unexpected
  // payload shape renders as its envelope text instead of garbage fields.
  const thread = details as ThreadView | undefined;
  if (!thread?.path || typeof thread.state !== "string") return fallback();
  if (!expanded) return new Text(theme.fg("muted", spawnCollapsedText(thread)), 0, 0);
  // agent_steer annotates the expanded report with its full authored message.
  return settledThreadView(
    thread,
    theme,
    false,
    // The note rides the same opt-in switch as the call-line preview, so the
    // annotation stays keyed to agent_steer, not to any message-shaped arg.
    steerNote ? steerNoteText((context as { args?: unknown } | undefined)?.args) : undefined,
  );
}

/**
 * One page of a thread's output. Pagination guidance is data-side: the
 * execute appends the "[N more characters … Use offset=X to continue.]"
 * directive to the page text, so the expanded view is just the body and the
 * collapsed view is silent — the call line's :C range carries the position,
 * and the JSON envelope's nextOffset carries it to the model.
 */
function renderOutputPage(
  page: { text: string },
  expanded: boolean,
  theme: Theme,
): Text | Container {
  if (!expanded) return new Text("", 0, 0);
  const container = new Container();
  container.addChild(new Spacer(1));
  if (page.text.trim()) container.addChild(new Markdown(page.text, 0, 0, getMarkdownTheme()));
  else container.addChild(new Text(theme.fg("muted", "(empty page)"), 0, 0));
  return container;
}

function isDetachedArgs(args: unknown): boolean {
  return (args as { wait?: unknown } | undefined)?.wait === false;
}
