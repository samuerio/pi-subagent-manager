import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  discoverAndLoadExtensions,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionError,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import piSubagent from "../../src/index.ts";
import { resetAgentSpecs, setAgentSpecs } from "../../src/agents/specs.ts";
import { testSpec } from "./spec.ts";
import { readRegistry } from "../../src/orch/registry.ts";
import type { AgentSpec } from "../../src/types.ts";
import type { ManagerSettings } from "../../src/prefs/settings.ts";

export { REGISTRY_DELTA_ENTRY, REGISTRY_ENTRY } from "../../src/orch/registry.ts";

export type LoggedRequest = {
  call: number;
  pathCall: number;
  provider: string;
  modelId: string;
  path: string | null;
  lexicalParent: string | null;
  system: string;
  messagesText: string;
  toolNames: string[];
  /** The provider-visible system field, serialized as sent. */
  wireSystem: string;
  /** Tool names as the provider sees them (OAuth casing included). */
  wireToolNames: string[];
};
export type OfflineHarness = {
  directory: string;
  cwd: string;
  errors: ExtensionError[];
  requests: LoggedRequest[];
  open(manager: SessionManager): Promise<AgentSession>;
  close(session: AgentSession): Promise<void>;
  tool<T>(
    session: AgentSession,
    name: string,
    args: Record<string, unknown>,
    onUpdate?: (partial: unknown) => void,
    signal?: AbortSignal,
  ): Promise<T>;
};

export const registry = (manager: SessionManager, fromId?: string) => {
  const saved = readRegistry(manager.getBranch(fromId));
  assert.ok(saved, "durable registry entry exists");
  return saved;
};

const answerLike = (
  model: { provider: string; id: string; api: string },
  text: string,
): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  provider: model.provider,
  model: model.id,
  api: model.api,
  stopReason: "stop",
  timestamp: Date.now(),
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});

export async function withOfflineHarness(
  options: {
    /**
     * Agent roster for the run. Defaults to one `worker` agent with the full
     * manager control surface. Model routing comes from the modes.json pins the
     * harness writes, so a spec never carries a model.
     */
    specs?: AgentSpec[];
    onRequest(
      request: LoggedRequest,
    ): AssistantMessage | Promise<AssistantMessage>;
    scopedModels?: string[];
    managerSettings?: Partial<ManagerSettings>;
    builtinTools?: boolean;
    /** Provider API family. Anthropic drives the anthropic payload shape. */
    api?: "openai-completions" | "anthropic-messages";
    /** Simulate an OAuth token: anthropic renames builtins to Claude Code casing. */
    oauth?: boolean;
    extensionFactories?: ExtensionFactory[];
  },
  body: (harness: OfflineHarness) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "pi-subagent-integration-"),
  );
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  const sessions = new Set<AgentSession>();
  const errors: ExtensionError[] = [];
  const requests: LoggedRequest[] = [];
  const byPath = new Map<string, number>();
  // The offline provider stands in for a real one, so it also stands in for the
  // payload hook real providers call; true-fork capture depends on it. Direct
  // tool invocations (no model turn) prime one real parent request so captured
  // bytes and the parent session file both exist.
  let captureSeen = false;
  let priming = false;
  try {
    const cwd = path.join(directory, "workspace");
    await mkdir(cwd);
    if (options.managerSettings) {
      await mkdir(path.join(directory, "subagent-manager"));
      await writeFile(
        path.join(directory, "subagent-manager", "settings.json"),
        JSON.stringify(options.managerSettings),
      );
    }
    // Both roles pin the offline provider so spawns never consult the parent model.
    await writeFile(
      path.join(directory, "modes.json"),
      JSON.stringify({
        version: 1,
        currentMode: "default",
        modes: {
          default: {
            roles: {
              main: {
                provider: "integration-test",
                modelId: "offline",
                thinkingLevel: "off",
              },
              oracle: {
                provider: "integration-test",
                modelId: "offline",
                thinkingLevel: "off",
              },
              subagents: {
                provider: "integration-test",
                modelId: "offline",
                thinkingLevel: "off",
              },
            },
          },
        },
      }),
    );
    setAgentSpecs(
      options.specs ?? [
        testSpec("worker", {
          tools: [
            "agent_update",
            "agent_pause",
            "agent_wait",
            "agent_steer",
            "agent_status",
            "agent_output",
            "agent_stop",
            "worker_spawn",
          ],
        }),
      ],
    );
    const loaded = await discoverAndLoadExtensions(
      [fileURLToPath(new URL("../../src/index.ts", import.meta.url))],
      cwd,
      directory,
    );
    assert.deepEqual(loaded.errors, []);
    assert.ok(
      loaded.extensions.some((extension) =>
        [...extension.tools.keys()].some((name) => name.endsWith("_spawn")),
      ),
    );

    const runtime = await ModelRuntime.create({
      authPath: path.join(directory, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    const api = options.api ?? "openai-completions";
    runtime.registerProvider("integration-test", {
      api,
      baseUrl: "http://invalid.local",
      models: [
        {
          id: "offline",
          name: "Offline",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
        {
          id: "offline-alt",
          name: "Offline Alt",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000,
          maxTokens: 1000,
        },
      ],
      streamSimple(model, context, streamOptions) {
        const systemText = getCurrentSystemPrompt(context.messages);
        const declaredTools = getCurrentTools(context.messages);
        // pi-ai's Claude Code casing for OAuth tokens, mirrored so a capture
        // sees the wire names a real anthropic request would carry.
        const ccNames = new Map(
          [
            "Read", "Write", "Edit", "Bash", "Grep", "Glob", "AskUserQuestion",
            "EnterPlanMode", "ExitPlanMode", "KillShell", "NotebookEdit", "Skill",
            "Task", "TaskOutput", "TodoWrite", "WebFetch", "WebSearch",
          ].map((name) => [name.toLowerCase(), name]),
        );
        const wireName = (name: string) =>
          api === "anthropic-messages" && options.oauth
            ? (ccNames.get(name.toLowerCase()) ?? name)
            : name;
        const conversation = context.messages.filter(
          (message) => message.role !== "system",
        );
        const payload =
          api === "anthropic-messages"
            ? {
                model: model.id,
                max_tokens: 1000,
                system: [
                  ...(options.oauth
                    ? [
                        {
                          type: "text",
                          text: "You are Claude Code, Anthropic's official CLI for Claude.",
                          cache_control: { type: "ephemeral" },
                        },
                      ]
                    : []),
                  {
                    type: "text",
                    text: systemText,
                    cache_control: { type: "ephemeral" },
                  },
                ],
                messages: conversation,
                tools: declaredTools.map((tool) => ({
                  name: wireName(tool.name),
                  description: tool.description,
                  input_schema: tool.parameters,
                })),
              }
            : {
                messages: [
                  { role: "system", content: systemText },
                  ...conversation,
                ],
                tools: declaredTools.map((tool) => ({
                  type: "function",
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.parameters,
                  },
                })),
              };
        const payloadHook = streamOptions?.onPayload?.(payload, model);
        const system = JSON.stringify(systemText);
        const messagesText = JSON.stringify(context.messages);
        // Fresh roots carry their path in the system prompt; true forks replay
        // the parent's system bytes and carry the identity tail in a user
        // message. Nested forks copy their parent's tail, so take the last one.
        const searchable = `${system}\n${messagesText}`;
        const lastMatch = (pattern: RegExp) =>
          [...searchable.matchAll(pattern)].at(-1)?.[1];
        const pathKey =
          lastMatch(
            /Your thread path is (\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)/g,
          ) ?? system;
        const request: LoggedRequest = {
          call: requests.length + 1,
          pathCall: (byPath.get(pathKey) ?? 0) + 1,
          provider: model.provider,
          modelId: model.id,
          path:
            typeof pathKey === "string" && pathKey.startsWith("/")
              ? pathKey
              : null,
          lexicalParent:
            lastMatch(/your lexical parent is (\/root(?:\/[A-Za-z0-9_-]+)*)/gi) ??
            null,
          system,
          messagesText,
          toolNames: getCurrentTools(context.messages).map((tool) => tool.name),
          wireSystem: JSON.stringify((payload as { system?: unknown }).system ?? null),
          wireToolNames: declaredTools.map((tool) => wireName(tool.name)),
        };
        const isPrime = priming;
        if (!isPrime) {
          byPath.set(pathKey, request.pathCall);
          requests.push(request);
        }
        const reply = isPrime
          ? {
              ...answerLike(model, "Parent context acknowledged"),
            }
          : options.onRequest(request);
        const stream = createAssistantMessageEventStream();
        void Promise.resolve()
          .then(async () => {
            await payloadHook;
            if (!isPrime) captureSeen = true;
            const message = await reply;
            stream.push({ type: "start", partial: message });
            stream.push({
              type: "done",
              reason: message.stopReason as "stop" | "toolUse",
              message,
            });
            stream.end(message);
          })
          .catch((error: unknown) => {
            const message: AssistantMessage = {
              role: "assistant",
              content: [],
              provider: model.provider,
              model: model.id,
              api: model.api,
              stopReason: "error",
              errorMessage: String(error),
              timestamp: Date.now(),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            };
            stream.push({ type: "error", reason: "error", error: message });
            stream.end(message);
          });
        return stream;
      },
    });
    await runtime.setRuntimeApiKey("integration-test", "offline-runtime-key");
    const scopedModels = (
      options.scopedModels ?? [
        "integration-test/offline",
        "integration-test/offline-alt",
      ]
    ).map((identity) => {
      const slash = identity.indexOf("/");
      return {
        model: runtime.getModel(
          identity.slice(0, slash),
          identity.slice(slash + 1),
        )!,
      };
    });

    const open = async (manager: SessionManager) => {
      captureSeen = false;
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: directory,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt: "OFFLINE PARENT",
        appendSystemPrompt: [],
        extensionFactories: [piSubagent, ...(options.extensionFactories ?? [])],
      });
      await resourceLoader.reload();
      const { session, extensionsResult } = await createAgentSession({
        cwd,
        agentDir: directory,
        modelRuntime: runtime,
        model: runtime.getModel("integration-test", "offline"),
        scopedModels,
        sessionManager: manager,
        settingsManager,
        resourceLoader,
        noTools: options.builtinTools ? undefined : "builtin",
        thinkingLevel: "off",
      });
      sessions.add(session);
      assert.deepEqual(extensionsResult.errors, []);
      await session.bindExtensions({
        mode: "print",
        onError: (error) => errors.push(error),
      });
      const enabled = options.managerSettings?.subagentMode !== "off";
      const spawnTools = session
        .getActiveToolNames()
        .filter((name) => name.endsWith("_spawn"));
      assert.equal(spawnTools.length > 0, enabled);
      assert.equal(
        session
          .getAllTools()
          .some(
            (tool) => tool.name === "agent_steer" && tool.exposure !== "hidden",
          ),
        enabled,
      );
      return session;
    };
    const close = async (session: AgentSession) => {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      session.dispose();
      sessions.delete(session);
    };
    const tool = async <T>(
      session: AgentSession,
      name: string,
      args: Record<string, unknown>,
      onUpdate?: (partial: unknown) => void,
      signal?: AbortSignal,
    ): Promise<T> => {
      if (name.endsWith("_spawn") && !captureSeen) {
        priming = true;
        try {
          await session.prompt("Inherited parent context for the fork");
        } finally {
          priming = false;
        }
      }
      const definition = session.getToolDefinition(name);
      assert.ok(definition, `${name} registered by extension`);
      const id = `integration-${name}`;
      const result = await definition.execute(
        id,
        args,
        signal,
        onUpdate,
        session.extensionRunner.createToolContext(id, undefined),
      );
      return result.details as T;
    };

    await body({ directory, cwd, errors, requests, open, close, tool });
  } finally {
    for (const session of sessions) {
      await session.extensionRunner.emit({
        type: "session_shutdown",
        reason: "quit",
      });
      session.dispose();
    }
    resetAgentSpecs();
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
}
