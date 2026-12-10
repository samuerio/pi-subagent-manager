import type { AgentSpec } from "../types.ts";

export interface ForkTailInput {
  /** Full actual thread path; nested forks are /root/<a>/<b>. */
  path: string;
  /** The lexical parent's path. Forks always have one. */
  parentPath: string;
  spec: AgentSpec;
  /**
   * The names the policy can execute without asking the host, in declaration order.
   * Undefined when the spec inherits the main session's tool set, which a spec
   * constant cannot enumerate; the driver-side gate stays authoritative either way.
   */
  allowedTools: string[] | undefined;
  /** The policy keeps spawn verbs AND agent_wait, so the protocol is usable. */
  hasSpawnProtocol: boolean;
  /** The task text passed to the spawn tool. */
  task: string;
}

/** The handback/pause contract every child receives, fork or fresh root.
 * runtime.ts interpolates the same constants for its system prompt, so the
 * two surfaces cannot drift apart. */
export const HANDBACK_PROTOCOL = `When finished, give your final answer normally so it can be handed back. To retain unfinished work without a final answer, call agent_pause (if available), then stop; resume only when instructed.`;

/** Spawn naming/parallelism rules, only for children that can actually spawn and wait. */
export const SPAWN_PROTOCOL = [
  `Name child paths with concise task-based kebab-case slugs (e.g. /root/controller-security-research), independent of type; relative names fork your conversation, and only the main thread can spawn fresh independent roots.`,
  `For independent parallel work, launch all siblings with a spawn tool and wait:false before calling agent_wait. Children share the main conversation's depth and concurrency limits; waiting parents count as active. Do not delegate work beyond your assigned scope.`,
] as const;

/**
 * The identity tail (plan §"身份尾巴"): the ONLY allowed divergence from the
 * parent's bytes. system is already replaying the captured head, so the
 * spec's role contract and the task envelope travel as one user message.
 *
 * Shape, in order:
 *   1. Fork declaration: child identity, thread path, spec type, lexical
 *      parent, inherited-context framing, declared-vs-executable tools.
 *   2. The spec's systemPrompt, verbatim.
 *   3. Handback/pause protocol.
 *   4. The spawn naming protocol, only when hasSpawnProtocol.
 *   5. The task boundary: `Task from your lexical parent (<path>):` then the
 *      task text. One line, because the three blocks above are also imperative
 *      text addressed to the child in the same voice: without it a terse task
 *      reads as the tail of the protocol paragraph. It carries the parent path
 *      only, since a fork inherits the parent's transcript and the child has to
 *      tell the assigning agent apart from the human turns in it. The child's
 *      own path is already in block 1, so no recipient field.
 *
 * English, one message, no extra system-reminder wrappers.
 */
export function buildForkTail(input: ForkTailInput): string {
  const declaration =
    `You are now a newly spawned child agent. Your thread path is ${input.path}, ` +
    `type ${input.spec.name}; your lexical parent is ${input.parentPath}. ` +
    `The preceding conversation is inherited parent context; inherited tool calls are historical records. ` +
    `Declared tools mirror the parent for cache compatibility; ` +
    (input.allowedTools === undefined
      ? `this agent inherits the main session's tool set, narrowed by its own tool policy.`
      : `only the following are executable: ${input.allowedTools.join(", ") || "none"}.`);

  const blocks = [declaration, input.spec.systemPrompt, HANDBACK_PROTOCOL];
  if (input.hasSpawnProtocol) blocks.push(...SPAWN_PROTOCOL);
  blocks.push(`Task from your lexical parent (${input.parentPath}):\n${input.task}`);
  return blocks.join("\n\n");
}
