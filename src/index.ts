import {
  CAPABILITY_PROBE_CHANNEL,
  respondDiagnosticCapability,
  diagnosticAgentText,
} from "./orch/diagnostics.ts";
import { randomUUID } from "node:crypto";
import {
  buildSessionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { fuzzyFilter } from "@earendil-works/pi-tui";
import { ThreadManager } from "./orch/manager.ts";
import { loadManagerSettings } from "./prefs/settings.ts";
import { configureAgents } from "./ui/settings-ui.ts";
import { AgentNavigationController } from "./ui/status-ui.ts";
import { AgentNavigationEditor } from "./ui/agent-navigation-editor.ts";
import { ModesController } from "./modes/runtime.ts";
import {
  buildHistoryList,
  collectUserPromptsFromEntries,
  historiesMatch,
  loadPromptHistoryForCwd,
} from "./modes/history.ts";
import { createDriverFactory } from "./orch/runtime.ts";
import { createCaptureRecorder } from "./orch/capture.ts";
import { registerRootProbe } from "./orch/root-probe.ts";
import { ForkIneligibleError } from "./orch/eligibility.ts";
import { resolveRoleRouting } from "./orch/routing.ts";
import {
  createHousekeepingCompleter,
  HousekeepingSummarizer,
  resolveHousekeepingModel,
} from "./orch/housekeeping.ts";
import { createInheritedToolSource } from "./orch/inherited-tools.ts";
import { subagentPrompt } from "./orch/prompt.ts";
import {
  ChecklistMetaMirror,
  checklistStatus,
} from "./orch/checklist-integration.ts";
import { agentTools } from "./orch/tools.ts";
import { OUTPUT_PREVIEW_CHARS, truncationNote, type ThreadEvent } from "./types.ts";
import { updateWidget } from "./ui/ui.ts";
import { canOpenDialog, dialogMenu } from "./ui/dialog.ts";
import {
  getAgentSpec,
  isAgentSpecName,
  listAgentSpecs,
} from "./agents/specs.ts";
import { readRegistry, RegistryWriter } from "./orch/registry.ts";

const ROOT_MAILBOX_ENTRY = "pi-subagent:root-mailbox:v1";
const ROOT_SUMMARY_MESSAGE = "pi-subagent:final-recap";
const ROOT_WAKE_MESSAGE = "pi-subagent:wake";
type RootNotification = {
  rootSessionId: string;
  content: string;
  finalRecap?: boolean;
  /** Start a main-agent turn so it reacts to this event (async completion, spawn timeout). */
  trigger?: boolean;
  details: { mailboxId: string; path: string; state: string };
};

export default function piSubagent(pi: ExtensionAPI): void {
  let capabilityActive = true;
  pi.events.on(CAPABILITY_PROBE_CHANNEL, (payload) => {
    if (capabilityActive && limits.subagentMode !== "off")
      respondDiagnosticCapability(payload);
  });
  let context: ExtensionContext | undefined;
  const inheritedTools = createInheritedToolSource(pi);
  let manager: ThreadManager | undefined;
  let limits = loadManagerSettings({
    cwd: process.cwd(),
    agentDir: getAgentDir(),
    includeProject: false,
  }).settings;
  // [labs] Housekeeping: inert unless opted in, a model is chosen, and it resolves with credentials.
  const housekeeping = new HousekeepingSummarizer({
    isEnabled: () =>
      limits.subagentMode !== "off" &&
      limits.housekeepingEnabled &&
      limits.housekeepingModel !== "" &&
      context !== undefined &&
      resolveHousekeepingModel(context, limits.housekeepingModel) !== undefined,
    complete: createHousekeepingCompleter(() => context, () => limits.housekeepingModel),
    apply: (path, run, summary) =>
      manager?.setSummary(path, run, summary) ?? false,
    clear: (path, run) => void manager?.clearSummary(path, run),
    onFailure: (message) =>
      context?.ui.notify(
        `Housekeeping summaries failed (${message}); showing normal agent status instead.`,
        "warning",
      ),
  });
  let housekeepingKey = "";
  /** Settings changed: drop in-flight work and stale summaries so the new choice starts clean. */
  const syncHousekeeping = () => {
    const key = `${limits.subagentMode === "off"}|${limits.housekeepingEnabled}|${limits.housekeepingModel}`;
    if (key === housekeepingKey) return;
    housekeepingKey = key;
    housekeeping.cancelAll();
    manager?.clearSummaries();
  };
  const loadLimits = (ctx: ExtensionContext) => {
    const loaded = loadManagerSettings({
      cwd: ctx.cwd,
      agentDir: getAgentDir(),
      includeProject: ctx.isProjectTrusted(),
    });
    limits = loaded.settings;
    syncHousekeeping();
    return loaded.diagnostics;
  };
  const checklistMirror = new ChecklistMetaMirror(() => getAgentDir());
  const currentChecklistStatus = (ctx: ExtensionContext) =>
    checklistStatus(pi, checklistMirror, ctx);
  let generation = 0;
  let rootTurnEnded = false;
  const hiddenWidgetThreads = new Set<string>();
  let widgetCollapsed = false;
  let rootTurnRunning = false;
  let suspendingSummaries = false;
  // One arbiter owns both timeout wakes and completion/continuation turns.
  let rootTurnTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeRequested = false;
  const cancelSummary = () => {
    if (rootTurnTimer !== undefined) clearTimeout(rootTurnTimer);
    rootTurnTimer = undefined;
    wakeRequested = false;
    rootTurnRunning = false;
  };
  // Right at a tree leaf steps tree → full: leave any session collapse behind.
  const returnToWidget = () => {
    if (!widgetCollapsed) return;
    widgetCollapsed = false;
    if (context) refreshWidget(context);
  };
  let navigation = new AgentNavigationController(returnToWidget);
  let navigationEditor: AgentNavigationEditor | undefined;
  // modes.json management (the former dotfiles prompt-editor): owns /mode,
  // shortcuts, the modes file and the editor border/label hooks.
  const modes = new ModesController(pi);
  modes.requestRender = () => navigationEditor?.requestRenderNow();
  /** One diagnostic per session when the border color path breaks. */
  let borderColorWarned = false;
  // /mode command + ctrl+shift+m / ctrl+space shortcuts.
  modes.registerUi(pi);
  let navigationEditorFactory: Parameters<
    ExtensionContext["ui"]["setEditorComponent"]
  >[0];
  let navigationGeneration = 0;
  const closeNavigation = (disposeEditor = false) => {
    navigationGeneration++;
    navigation.close();
    if (disposeEditor) {
      navigationEditor?.dispose();
      navigationEditor = undefined;
    }
  };
  const installNavigationEditor = (
    ctx: ExtensionContext,
    seedHistory: boolean,
  ): boolean => {
    // Pi has one custom-editor slot: do not replace another integration.
    if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.ui.setEditorComponent)
      return false;
    const existingFactory = ctx.ui.getEditorComponent?.();
    if (existingFactory && existingFactory !== navigationEditorFactory)
      return false;
    // The host only transfers raw text, not cursor/undo/expanded-paste state.
    if (ctx.ui.getEditorText?.()) return false;
    const history = buildSessionContext(
      ctx.sessionManager.getBranch(),
    ).messages.flatMap((message) => {
      if (message.role !== "user") return [];
      const content = message.content;
      return [
        typeof content === "string"
          ? content
          : content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
              .join(""),
      ];
    });
    navigationEditorFactory = (tui, theme, keys) => {
      const editor = new AgentNavigationEditor(tui, theme, keys, {
        // Initial startup hydrates after session_start; replacement editors do not.
        initialHistory: seedHistory ? history : undefined,
        generation: () => navigationGeneration,
        // modes.json surface: label in the border, mode/bash-aware border color.
        modeLabelProvider: () => modes.currentModeName,
        modeLabelColor: (text) =>
          (context?.ui.theme ?? ctx.ui.theme).fg("dim", text),
        borderColorProvider: (_label, isBashMode) => {
          // Read the theme live so a runtime theme switch is not frozen out.
          const theme = context?.ui.theme ?? ctx.ui.theme;
          try {
            if (isBashMode) return theme.getBashModeBorderColor();
            return modes.getModeBorderColor(theme, modes.currentModeName);
          } catch (error) {
            // The two-level theme fallback inside getModeBorderColor already
            // handles missing theme methods; anything reaching here is a real
            // bug and must not stay silent.
            if (!borderColorWarned) {
              borderColorWarned = true;
              console.warn(
                `Editor border color failed: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
            return (text: string) => text;
          }
        },
        canOpen: () =>
          manager !== undefined &&
          context?.mode === "tui" &&
          limits.subagentMode !== "off" &&
          !navigation.isOpen &&
          manager
            .list()
            .some(
              (thread) =>
                thread.path !== "/root" &&
                (thread.state === "starting" || thread.state === "running"),
            ),
        openTree: () =>
          manager && context
            ? navigation.open(
                context,
                manager.scope("/root"),
                undefined,
                limits.nerdFontIcons,
                limits.loaderStyle,
              )
            : undefined,
        canCollapse: () =>
          manager !== undefined &&
          context?.mode === "tui" &&
          limits.subagentMode !== "off" &&
          !navigation.isOpen &&
          !widgetCollapsed &&
          limits.widgetMode === "full" &&
          widgetThreads().some((thread) => thread.path !== "/root"),
        collapseWidget: () => {
          widgetCollapsed = true;
          if (context) refreshWidget(context);
        },
        // Left from the session-collapsed one-liner returns to full before the tree.
        canExpand: () =>
          manager !== undefined &&
          context?.mode === "tui" &&
          limits.subagentMode !== "off" &&
          !navigation.isOpen &&
          widgetCollapsed &&
          limits.widgetMode === "full" &&
          widgetThreads().some((thread) => thread.path !== "/root"),
        expandWidget: () => {
          widgetCollapsed = false;
          if (context) refreshWidget(context);
        },
        onError: (error) =>
          context?.ui.notify(
            error instanceof Error ? error.message : String(error),
            "error",
          ),
      });
      navigationEditor = editor;
      return editor;
    };
    ctx.ui.setEditorComponent(navigationEditorFactory);
    return true;
  };
  /** One warning per session when a foreign extension owns the editor slot. */
  let editorSlotWarned = false;
  const checkEditorSlot = (ctx: ExtensionContext) => {
    if (editorSlotWarned || !ctx.hasUI || !ctx.ui.getEditorComponent) return;
    const factory = ctx.ui.getEditorComponent();
    if (factory && factory !== navigationEditorFactory) {
      editorSlotWarned = true;
      ctx.ui.notify(
        "Another extension owns the input editor; subagent tree navigation is disabled. " +
          "If you still load the dotfiles prompt-editor, remove it: mode management is built into pi-subagent-manager (/mode).",
        "warning",
      );
    }
  };
  /** Merge cross-session prompts into the live editor without reinstalling it. */
  const mergePromptHistory = async (ctx: ExtensionContext) => {
    // Own cancel token: bumping the shared navigationGeneration would cancel a
    // direction-key navigation the user queued between keystroke and microtask.
    const editor = navigationEditor;
    const currentPrompts = collectUserPromptsFromEntries(
      ctx.sessionManager.getBranch(),
    );
    const immediate = buildHistoryList(currentPrompts, []);
    const previous = await loadPromptHistoryForCwd(
      ctx.cwd,
      ctx.sessionManager.getSessionFile() ?? undefined,
    );
    if (!editor || navigationEditor !== editor) return;
    const merged = buildHistoryList(currentPrompts, previous);
    if (historiesMatch(merged, immediate)) return;
    navigationEditor.replaceHistory(merged.map((entry) => entry.text));
  };
  const registryWriter = new RegistryWriter((customType, data) =>
    pi.appendEntry(customType, data),
  );
  const requireManager = () => {
    if (!manager)
      throw new Error(
        "Subagent threads are not initialized; start a Pi session first",
      );
    return manager;
  };
  const widgetThreads = () =>
    requireManager()
      .list()
      .filter((thread) => {
        // Resuming a retained session makes it visible for this task, even after it settles again.
        if (thread.state === "starting" || thread.state === "running")
          hiddenWidgetThreads.delete(thread.path);
        return !hiddenWidgetThreads.has(thread.path);
      });
  const requireContext = () => {
    if (!context) throw new Error("No active Pi session");
    return context;
  };
  const persist = () => {
    if (!manager) return;
    registryWriter.write(
      requireContext().sessionManager.getSessionId(),
      manager.saved(),
    );
  };
  const warnDelivery = (error: unknown) => {
    if (limits.subagentMode === "off") return;
    const message = error instanceof Error ? error.message : String(error);
    context?.ui.notify(`Subagent delivery failed: ${message}`, "warning");
  };
  const sendRootNotification = (notification: RootNotification) => {
    if (limits.subagentMode === "off" || context?.isIdle?.() === false) return;
    // Never submit to Pi's streaming queue: off must also suppress pending delivery.
    pi.sendMessage(
      {
        customType: "pi-subagent:update",
        content: notification.content,
        // Keep asynchronous child updates in model context, not the main chat.
        // Idle/settlement delivery can follow the root's final answer; rendering it
        // would leave a child's output as the last visible message. The widget and
        // agent browser provide status/output without displacing the root response.
        display: false,
        details: notification.details,
      },
      { triggerTurn: false },
    );
    if (notification.trigger === true) wakeRequested = true;
  };
  const pendingSummaries = (ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getBranch();
    const summarized = new Set(
      entries.flatMap((entry) => {
        if (
          entry.type !== "custom_message" ||
          entry.customType !== ROOT_SUMMARY_MESSAGE
        )
          return [];
        const ids = (entry.details as { mailboxIds?: unknown } | undefined)
          ?.mailboxIds;
        return Array.isArray(ids)
          ? ids.filter((id): id is string => typeof id === "string")
          : [];
      }),
    );
    return entries.flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== ROOT_MAILBOX_ENTRY)
        return [];
      const notification = entry.data as RootNotification | undefined;
      return notification?.rootSessionId ===
        ctx.sessionManager.getSessionId() &&
        notification.finalRecap === true &&
        typeof notification.content === "string" &&
        typeof notification.details?.mailboxId === "string" &&
        !summarized.has(notification.details.mailboxId)
        ? [notification]
        : [];
    });
  };
  const pendingRootNotifications = (ctx: ExtensionContext) => {
    const entries = ctx.sessionManager.getBranch();
    const delivered = new Set(
      entries.flatMap((entry) => {
        if (
          entry.type !== "custom_message" ||
          entry.customType !== "pi-subagent:update"
        )
          return [];
        const id = (entry.details as { mailboxId?: unknown } | undefined)
          ?.mailboxId;
        return typeof id === "string" ? [id] : [];
      }),
    );
    return entries.flatMap((entry) => {
      if (entry.type !== "custom" || entry.customType !== ROOT_MAILBOX_ENTRY)
        return [];
      const notification = entry.data as RootNotification | undefined;
      if (
        notification?.rootSessionId !== ctx.sessionManager.getSessionId() ||
        typeof notification.content !== "string" ||
        typeof notification.details?.mailboxId !== "string" ||
        delivered.has(notification.details.mailboxId)
      )
        return [];
      delivered.add(notification.details.mailboxId);
      return [notification];
    });
  };
  const scheduleRootTurn = (ctx: ExtensionContext) => {
    if (
      limits.subagentMode === "off" ||
      rootTurnRunning ||
      suspendingSummaries ||
      rootTurnTimer !== undefined
    )
      return;
    // Include undelivered mailbox entries: a completion may arrive while Pi is
    // compacting, which does not necessarily produce an agent_settled event.
    if (
      !wakeRequested &&
      !(
        limits.finalRecap &&
        (manager?.outstandingAsync() ?? 0) === 0 &&
        pendingSummaries(ctx).length > 0
      ) &&
      !pendingRootNotifications(ctx).some(
        (notification) => notification.trigger === true,
      )
    )
      return;
    const currentGeneration = generation;
    // Zero-delay deferral crosses the SDK settlement boundary; busy retries also
    // cover compaction and other non-agent busy periods. Reporting timers are
    // deliberately irrelevant to completion readiness.
    rootTurnTimer = setTimeout(
      () => {
        rootTurnTimer = undefined;
        if (
          currentGeneration !== generation ||
          context?.sessionManager !== ctx.sessionManager ||
          limits.subagentMode === "off" ||
          suspendingSummaries ||
          rootTurnRunning
        )
          return;
        if (ctx.isIdle() === false) {
          scheduleRootTurn(ctx);
          return;
        }
        drainRootMailbox(ctx);
        const notifications =
          limits.finalRecap && (manager?.outstandingAsync() ?? 0) === 0
            ? pendingSummaries(ctx)
            : [];
        if (!notifications.length && !wakeRequested) return;
        const wasWakeRequested = wakeRequested;
        wakeRequested = false;
        rootTurnRunning = true; // Also reserves a normal wake until agent_settled.
        try {
          pi.sendMessage(
            notifications.length
              ? {
                  customType: ROOT_SUMMARY_MESSAGE,
                  content:
                    "The asynchronous subagent batch has finished. Collect and inspect its results " +
                    "(use agent_output if more detail is needed), then continue any unfinished work in the user's task. " +
                    "If the overall task is complete, give a concise final recap covering results and failures. " +
                    "Do not spawn or resume agents solely to summarize.\nAgents: " +
                    [
                      ...new Set(
                        notifications.map(
                          (notification) => notification.details.path,
                        ),
                      ),
                    ].join(", "),
                  display: false,
                  details: {
                    mailboxIds: notifications.map(
                      (notification) => notification.details.mailboxId,
                    ),
                  },
                }
              : {
                  customType: ROOT_WAKE_MESSAGE,
                  content:
                    "Asynchronous subagent event(s) arrived (see the preceding subagent notifications). " +
                    "Collect results with agent_output and continue any unfinished work; recap when the overall task is complete. " +
                    "For a timeout event decide to wait, steer, stop or re-arm with agent_steer using path and timeoutMs only " +
                    "(omit message; resets the reporting timer from now without interrupting the running agent).",
                  display: false,
                  details: {},
                },
            { triggerTurn: true },
          );
        } catch (error) {
          rootTurnRunning = false;
          wakeRequested = wasWakeRequested;
          warnDelivery(error);
        }
      },
      ctx.isIdle() === false ? 100 : 0,
    );
    rootTurnTimer.unref?.();
  };
  const drainRootMailbox = (ctx: ExtensionContext) => {
    if (limits.subagentMode === "off" || ctx.isIdle?.() === false) return;
    for (const notification of pendingRootNotifications(ctx))
      sendRootNotification(notification);
  };
  const restoreRootMailbox = (ctx: ExtensionContext) => {
    drainRootMailbox(ctx);
    scheduleRootTurn(ctx);
  };
  pi.on("agent_settled", async (_event, ctx) => {
    if (context?.sessionManager === ctx.sessionManager) {
      rootTurnRunning = false;
      restoreRootMailbox(ctx);
    }
  });
  const delivery = (event: ThreadEvent) => {
    if (event.kind === "change" || event.kind === "metrics") return;
    const thread = event.thread;
    const fmtMs = (ms: number) => `${Math.round(ms / 1000)}s`;
    const elapsed =
      (thread.elapsedMs ?? 0) +
      (thread.startedAt ? Date.now() - thread.startedAt : 0);
    const message =
      event.kind === "diagnostic"
        ? diagnosticAgentText(thread.path, event.diagnostic)
        : event.kind === "update"
          ? `Progress from ${thread.path}: ${event.message}`
          : event.kind === "timeout"
            ? `Agent ${thread.path} hit its ${fmtMs(event.timeoutMs)} spawn timeout and is STILL RUNNING (not stopped). ` +
              `State: ${thread.state}; status: ${thread.status}; elapsed: ${fmtMs(elapsed)}; ` +
              `tokens: ${thread.inputTokens ?? 0} in / ${thread.outputTokens ?? 0} out.\n` +
              `Recent output:\n${event.recentOutput || "(none yet)"}\n` +
              "Decide: agent_steer with timeoutMs only (no message) to be notified again later without disturbing it, agent_wait for it, agent_steer to redirect, agent_stop to cancel, or let it continue."
            : thread.state === "completed"
              ? `Agent ${thread.path} completed. Final answer:\n${thread.output?.slice(0, OUTPUT_PREVIEW_CHARS) ?? "(no text)"}${(thread.output?.length ?? 0) > OUTPUT_PREVIEW_CHARS ? `\n[${truncationNote(thread.output?.length, thread.path)}.]` : ""}`
              : `Agent ${thread.path} is ${thread.state}: ${thread.status}. ${thread.state === "paused" ? "No answer handback; send input to resume the same session." : "Session retained for further input."}`;
    try {
      if (event.recipient === "/root") {
        const recap =
          limits.finalRecap &&
          !suspendingSummaries &&
          event.kind === "settled" &&
          event.async &&
          ["completed", "failed", "stopped"].includes(thread.state);
        const notification: RootNotification = {
          rootSessionId: requireContext().sessionManager.getSessionId(),
          content: message,
          // Foreground results already handled by a busy main thread do not need
          // another turn. Completions during a summary do need a follow-up summary.
          finalRecap: recap,
          // Recap mode defers the turn until every outstanding async agent has reported.
          trigger:
            !suspendingSummaries &&
            (event.kind === "timeout" ||
              (event.kind === "settled" && event.async && !recap)),
          details: {
            mailboxId: randomUUID(),
            path: thread.path,
            state: thread.state,
          },
        };
        // Persist first; defer delivery until the root is idle and the plugin is enabled.
        // The eventual transcript message carries its ID for branch-local recovery.
        pi.appendEntry(ROOT_MAILBOX_ENTRY, notification);
        restoreRootMailbox(requireContext());
      } else {
        void requireManager()
          .deliver(event.recipient, message)
          .catch(warnDelivery);
        // Global outstandingAsync includes nested descendants, so their last
        // settlement must unblock a root batch even when its parent has finished.
        if (event.kind === "settled") restoreRootMailbox(requireContext());
      }
    } catch (error) {
      warnDelivery(error);
    }
  };

  const makeDriverFactory = () =>
    createDriverFactory(
      requireContext,
      () => inheritedTools.snapshot(),
      () => limits.subagentExtensions,
      // True-fork children mirror the parent's request-affecting settings
      // (compaction/temperature/maxTokens) so their first request matches.
      () => pi.getSettings(),
    );
  let driverFactory = makeDriverFactory();
  const toolsFor = (path: string) => agentTools(requireManager, path);
  const rootTools = toolsFor("/root");
  let toolsEnabled: boolean | undefined;
  const syncTools = () => {
    const enabled = limits.subagentMode !== "off";
    if (toolsEnabled === enabled) return;
    toolsEnabled = enabled;
    for (const tool of rootTools) {
      pi.registerTool({
        ...tool,
        // Hidden tools are neither model-visible nor discoverable/callable via codemode.
        exposure: enabled ? "direct" : "hidden",
        prepareLoadout: inheritedTools.captureLoadout,
        execute: (...args) => {
          if (limits.subagentMode === "off")
            throw new Error("Subagent Mode is off");
          inheritedTools.captureContext(args[4]);
          return tool.execute(...args);
        },
      });
    }
  };
  const refreshWidget = (ctx: ExtensionContext) => {
    if (limits.subagentMode === "off") {
      if (ctx.hasUI) ctx.ui.setWidget("pi-subagent", undefined);
    } else
      updateWidget(
        ctx,
        widgetThreads(),
        widgetCollapsed ? "minimal" : limits.widgetMode,
        limits.nerdFontIcons,
        rootTurnEnded,
        limits.loaderStyle,
        widgetCollapsed && limits.widgetMode === "full",
      );
  };
  pi.on("agent_start", async (_event, ctx) => {
    // A new task must not resurrect the previous task's settled agents. Automatic
    // final-recap turns still belong to that task and keep its results visible.
    if (manager && !rootTurnRunning) {
      for (const thread of manager.list()) {
        if (thread.state !== "starting" && thread.state !== "running")
          hiddenWidgetThreads.add(thread.path);
      }
    }
    rootTurnEnded = false;
    if (manager) refreshWidget(ctx);
  });
  pi.on("agent_end", async (_event, ctx) => {
    rootTurnEnded = true;
    if (manager) refreshWidget(ctx);
  });
  syncTools();
  // Parent-side capture: the last request bytes the provider actually saw. True
  // fork spawns replay these verbatim for a prompt-cache prefix hit. The handler
  // must return undefined: the runner replaces the payload with any non-undefined
  // handler result, and capture is a passive observer of the wire bytes.
  const rootCapture = createCaptureRecorder({
    getSessionId: () => requireContext().sessionManager.getSessionId(),
    // /tree does not change the session id: the capture leaf is what lets
    // eligibility prove the capture still belongs to the ACTIVE branch.
    getLeafId: () => requireContext().sessionManager.getLeafId(),
    getModel: () => requireContext().model,
    getThinkingLevel: () => requireContext().thinkingLevel ?? "off",
  });
  // Nothing can fork while subagents are off, so the per-request parse is
  // skipped entirely until the mode is turned back on (later requests recapture).
  pi.on("before_provider_request", (event) =>
    limits.subagentMode === "off" ? undefined : rootCapture.handler(event),
  );

  pi.on("before_agent_start", async (event, ctx) => {
    // Re-verify on every turn: the Labs opt-in AND live checklist eligibility must both hold.
    const prompt = subagentPrompt(
      limits,
      limits.checklistIntegration &&
        limits.subagentMode !== "off" &&
        currentChecklistStatus(ctx).eligible,
    );
    if (!prompt) return;
    return {
      systemPrompt: `${event.systemPrompt}\n\n${prompt}`,
    };
  });

  // Command-driven forks can run before any request this process: the probe
  // forces one complete payload into `rootCapture` without letting it reach the
  // provider, so a relaunched session still forks on real bytes.
  const rootProbe = registerRootProbe(pi, {
    capture: rootCapture,
    subagentMode: () => limits.subagentMode,
    hasPendingRootTurn: () =>
      rootTurnRunning ||
      rootTurnTimer !== undefined ||
      (manager !== undefined && pendingSummaries(requireContext()).length > 0),
  });

  const attachSession = async (
    ctx: ExtensionContext,
    installEditor = false,
    seedHistory = true,
  ) => {
    cancelSummary();
    housekeeping.cancelAll();
    const token = ++generation;
    closeNavigation(installEditor);
    navigation = new AgentNavigationController(returnToWidget);
    // session_start already belongs to the replacement session: never append the old registry here.
    if (manager) await manager.shutdown();
    inheritedTools.reset();
    // pi-checklist reseeds its own state on these same lifecycle events.
    checklistMirror.reset(ctx);
    context = ctx;
    rootTurnEnded = false;
    if (installEditor) {
      widgetCollapsed = false;
      hiddenWidgetThreads.clear();
    }
    registryWriter.reset();
    const settingsDiagnostics = loadLimits(ctx);
    syncTools();
    driverFactory = makeDriverFactory();
    const instance = new ThreadManager({
      ...limits,
      createDriver: driverFactory,
      roleModel: (role) => {
        const routing = resolveRoleRouting(requireContext().cwd, role);
        return { model: routing.model, thinkingLevel: routing.thinking };
      },
      // Fork inputs of the main conversation: the captured request bytes plus the
      // session file/leaf the child will forkFrom. No /tree invalidation bookkeeping
      // here: /tree keeps the session id, so the real guard is the capture leaf —
      // eligibility rejects a capture whose leaf is off the ACTIVE branch path.
      rootForkInputs: () => {
        const ctx = requireContext();
        return {
          captured: rootCapture.get(),
          ...(rootCapture.unparsedApi() !== undefined
            ? { unparsedApi: rootCapture.unparsedApi() }
            : {}),
          // Live entry ids, not the session id: forkFrom copies entries verbatim,
          // so membership proves the capture still describes this branch even
          // when the session id changed underneath it.
          branchIds: new Set(ctx.sessionManager.getBranch().map((entry) => entry.id)),
          sessionFile: ctx.sessionManager.getSessionFile(),
          leafId: ctx.sessionManager.getLeafId(),
          modelIdentity: ctx.model
            ? {
                provider: ctx.model.provider,
                model: ctx.model.id,
                api: ctx.model.api,
              }
            : undefined,
        };
      },
      // Resolve through the live registry: undefined (unknown identity) refuses the
      // fork. Virtual models resolve with api "pi-virtual" and are refused by
      // eligibility, which owns that rule.
      resolveForkModel: (identity) => {
        const model = requireContext().modelRegistry.find(identity.provider, identity.model);
        return model ? { api: model.api } : undefined;
      },
      getType: getAgentSpec,
      toolsFor,
      onEventError: (error, event) => {
        const message = error instanceof Error ? error.message : String(error);
        context?.ui.notify(
          `Subagent ${event.kind} notification failed: ${message}`,
          "warning",
        );
      },
      onActivity: (activity) => {
        if (token === generation) housekeeping.notify(activity);
      },
      onEvent: (event) => {
        if (token !== generation) return;
        // Settled agents and explicit progress reports (which replace the summary) cancel pending
        // housekeeping so an older request cannot reapply stale text; fresh activity reschedules.
        if (
          event.kind === "update" ||
          (event.thread.state !== "starting" &&
            event.thread.state !== "running")
        )
          housekeeping.settle(event.thread.path);
        refreshWidget(requireContext());
        if (event.kind !== "metrics") persist();
        delivery(event);
      },
    });
    manager = instance;
    if (installEditor) {
      // Only merge when the editor was actually installed: otherwise the
      // history has no consumer (headless) or would target a stale editor.
      if (installNavigationEditor(ctx, seedHistory)) {
        void mergePromptHistory(ctx).catch((error) =>
          console.warn(
            `Prompt history merge failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      }
    }
    try {
      const saved = readRegistry(ctx.sessionManager.getBranch());
      // Forked parents own a new registry; they must not share writable child transcripts.
      if (saved?.rootSessionId === ctx.sessionManager.getSessionId())
        instance.restore(saved.threads);
      else if (saved) persist();
    } catch (error) {
      if (limits.subagentMode !== "off")
        ctx.ui.notify(
          `Could not restore subagent registry: ${String(error)}`,
          "error",
        );
    }
    restoreRootMailbox(ctx);
    refreshWidget(ctx);
    if (limits.subagentMode !== "off" && settingsDiagnostics.length)
      ctx.ui.notify(settingsDiagnostics.join("\n"), "warning");
  };
  pi.on("session_start", async (event, ctx) => {
    capabilityActive = true;
    editorSlotWarned = false;
    // Apply the persisted mode (fresh sessions) or infer the current one first,
    // so the model/thinking level is settled before the session attaches. A
    // held lock, an unreadable file or a failing provider must never take the
    // session down: warn and attach normally.
    try {
      await modes.onSessionStart(ctx, event);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Mode initialization failed: ${message}`);
      if (ctx.hasUI)
        ctx.ui.notify(`Mode initialization failed: ${message}`, "warning");
    }
    await attachSession(ctx, true, event.reason !== "startup");
    checkEditorSlot(ctx);
    // Re-check after the microtask queue: a foreign editor installed later in
    // the same lifecycle still evicts the navigation editor. The identity
    // guard keeps a replaced session's ctx untouched.
    setTimeout(() => {
      if (context === ctx) checkEditorSlot(ctx);
    }, 0);
  });
  pi.on("model_select", (event, ctx) => {
    void modes
      .onModelSelect(ctx, event)
      .catch((error) =>
        console.warn(
          `Mode re-inference after model switch failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  });
  // A manual thinking-level change leaves the mode's pin behind, mirroring
  // model_select; without it the overlay pin goes stale and /mode store
  // would persist the old level.
  pi.on("thinking_level_select", (event, ctx) => {
    void modes
      .onThinkingLevelSelect(ctx, event)
      .catch((error) =>
        console.warn(
          `Mode overlay update after thinking change failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  });
  pi.on("session_tree", async (_event, ctx) => attachSession(ctx));
  const stopWorkingThreads = async () => {
    cancelSummary();
    closeNavigation();
    suspendingSummaries = true;
    try {
      if (!manager) return;
      for (const thread of manager.list()) {
        const state = manager.get(thread.path).state;
        if (state === "starting" || state === "running")
          await manager.stop("/root", thread.path);
      }
    } finally {
      cancelSummary();
      suspendingSummaries = false;
    }
  };
  // Finish old-thread cancellation while appendEntry still points to the old branch/session.
  pi.on("session_before_tree", stopWorkingThreads);
  pi.on("session_before_switch", stopWorkingThreads);
  pi.on("session_before_fork", stopWorkingThreads);
  pi.on("session_shutdown", async () => {
    capabilityActive = false;
    cancelSummary();
    housekeeping.cancelAll();
    generation++;
    closeNavigation(true);
    await manager?.shutdown();
    // A clean close leaves an exact checkpoint, so the next resume replays no deltas.
    registryWriter.reset();
    persist();
    if (context?.hasUI) context.ui.setWidget("pi-subagent", undefined);
    manager = undefined;
    context = undefined;
  });
  const agentSubcommands = ["tree", "settings", "reload", "reap"] as const;
  const spawnModes = ["fork", "fresh"] as const;
  const agentNames = listAgentSpecs().map((spec) => spec.name);
  /** `/agents fork:<agent> <task>` inherits the main conversation; `fresh:` starts with no context. */
  const spawnFromCommand = async (
    ctx: ExtensionContext,
    mode: (typeof spawnModes)[number],
    agentName: string,
    task: string,
  ) => {
    if (limits.subagentMode === "off") {
      ctx.ui.notify(
        "Subagent Mode is off. Change it in /agents settings.",
        "warning",
      );
      return;
    }
    const current = requireManager();
    if (!isAgentSpecName(agentName)) {
      ctx.ui.notify(
        `Unknown agent: ${agentName}; available: ${agentNames.join(", ")}`,
        "error",
      );
      return;
    }
    const base =
      agentName.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^[^A-Za-z0-9]+/, "") ||
      "agent";
    const taken = new Set(current.list().map((thread) => thread.path));
    const prefix = mode === "fork" ? "/root/" : "/";
    let n = 1;
    while (taken.has(`${prefix}${base}-${n}`)) n++;
    const path = `${prefix}${base}-${n}`;
    const start = () =>
      current.scope("/root").spawn({ path, type: agentName, task, wait: false });
    try {
      try {
        await start();
      } catch (error) {
        // A fork needs the parent's last request bytes. Only the command path
        // can run before one exists, so probe once and retry with real bytes.
        const stale =
          error instanceof ForkIneligibleError &&
          (error.reason === "no-capture" || error.reason === "session-mismatch");
        if (!stale || !(await rootProbe.run(ctx))) throw error;
        await start();
      }
      persist();
      refreshWidget(ctx);
      ctx.ui.notify(
        `Started ${agentName} (${mode === "fork" ? "forked context" : "fresh context"}) at ${path}`,
        "info",
      );
    } catch (error) {
      ctx.ui.notify(
        error instanceof Error ? error.message : String(error),
        "error",
      );
    }
  };
  pi.registerCommand("agents", {
    description:
      "Configure agent settings, show the live tree, or run /agents fork:<agent> | fresh:<agent> <task>",
    getArgumentCompletions: (argumentText) => {
      const text = argumentText.trimStart();
      const completed = text.match(/^(\S+)(\s+)([\s\S]*)$/);
      if (completed) {
        const command = completed[1]!.toLowerCase();
        if (command === "tree") {
          const paths = (manager?.list() ?? [])
            .map((thread) => thread.path)
            .filter((path) => path !== "/root");
          const matched = fuzzyFilter(
            paths,
            completed[3]!.trimStart(),
            (path) => path,
          );
          if (matched.length === 0) return null;
          return matched.map((path) => ({
            value: `tree ${path}`,
            label: path,
          }));
        }
        if ((agentSubcommands as readonly string[]).includes(command))
          return null;
        if (/^(fork|fresh):/.test(command)) return null;
      }
      const lower = text.toLowerCase();
      const colon = lower.indexOf(":");
      // "fo", "fork", "fork:", "fork:wo" -> every matching `fork:<agent>` / `fresh:<agent>`.
      if (lower === "f")
        return spawnModes.map((mode) => ({
          value: `${mode}:`,
          label: `${mode}:`,
        }));
      // Local name: do not shadow the ModesController instance (`modes`).
      const matchedModes = spawnModes.filter((mode) =>
        colon >= 0
          ? lower.slice(0, colon) === mode
          : lower.length >= 2 && mode.startsWith(lower),
      );
      if (matchedModes.length) {
        const filter = colon >= 0 ? lower.slice(colon + 1) : "";
        const matched = filter
          ? fuzzyFilter(agentNames, filter, (name) => name)
          : agentNames;
        const out = matchedModes.flatMap((mode) =>
          matched.map((name) => ({
            value: `${mode}:${name}`,
            label: `${mode}:${name}`,
          })),
        );
        if (out.length) return out;
      }
      const matched = fuzzyFilter([...agentSubcommands], text, (name) => name);
      if (matched.length === 0) return null;
      return matched.map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const [command, ...rest] = args.trim().split(/\s+/);
      const spawnMatch = args
        .trim()
        .match(/^(fork|fresh):(\S+)(?:\s+([\s\S]*))?$/);
      if (spawnMatch) {
        const task = spawnMatch[3]?.trim();
        if (!task)
          ctx.ui.notify(
            `Usage: /agents ${spawnMatch[1]}:${spawnMatch[2]} <task>`,
            "warning",
          );
        else
          await spawnFromCommand(
            ctx,
            spawnMatch[1] as "fork" | "fresh",
            spawnMatch[2]!,
            task,
          );
      } else if (command === "reload") {
        const diagnostics = loadLimits(ctx);
        requireManager().setLimits(limits);
        syncTools();
        refreshWidget(ctx);
        restoreRootMailbox(ctx);
        ctx.ui.notify(
          diagnostics.length
            ? diagnostics.join("\n")
            : `Reloaded settings; agents: ${agentNames.join(", ")}; maximum ${limits.maxLevels} levels`,
          diagnostics.length ? "warning" : "info",
        );
      } else if (!command || command === "settings") {
        await configureAgents(ctx, {
          settings: limits,
          agentDir: getAgentDir(),
          checklistStatus: () => currentChecklistStatus(ctx),
          apply: () => {
            const diagnostics = loadLimits(ctx);
            requireManager().setLimits(limits);
            syncTools();
            refreshWidget(ctx);
            restoreRootMailbox(ctx);
            if (diagnostics.length)
              ctx.ui.notify(diagnostics.join("\n"), "warning");
          },
        });
      } else if (command === "reap") {
        const current = requireManager();
        const candidates = current.reapCandidates();
        if (!candidates.length) {
          ctx.ui.notify("No completed agents eligible for reaping.", "info");
          return;
        }
        if (!canOpenDialog(ctx)) return;
        closeNavigation();
        const warning = `${candidates.length} completed agent${candidates.length === 1 ? "" : "s"} will be reaped.\nYou will not be able to resume them anymore.`;
        const choice = await dialogMenu(
          ctx,
          "Reap completed agents?",
          [
            { id: "confirm", label: "Confirm", help: warning },
            { id: "cancel", label: "Cancel", help: warning },
          ],
          { selectedId: "cancel" },
        );
        if (choice !== "confirm" || manager !== current) return;
        const reaped = current.reap(candidates);
        persist();
        refreshWidget(ctx);
        ctx.ui.notify(
          reaped.length
            ? `Reaped ${reaped.length} completed agent(s); their sessions can no longer be resumed.`
            : "No completed agents eligible for reaping.",
          "info",
        );
      } else if (command === "tree") {
        await navigation.open(
          ctx,
          requireManager().scope("/root"),
          rest.join(" ") || undefined,
          limits.nerdFontIcons,
          limits.loaderStyle,
        );
      } else
        ctx.ui.notify(
          `Usage: /agents [tree [path] | settings | reload | reap | fork:<agent> <task> | fresh:<agent> <task>]\nAgents: ${agentNames.join(", ")}`,
          "warning",
        );
    },
  });
}
