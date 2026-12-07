import { Type } from "typebox";
import {
  composeTargetTask,
  type TargetFocus,
  TARGET_KINDS,
  TARGET_KIND_HINTS,
  targetParameters,
  targetRefError as sharedTargetRefError,
} from "../targets.ts";
import type { ComposeParams } from "../../types.ts";
import {
  ANGLE_TAG,
  SIMPLIFIER_ANGLES,
  simplifierAngle,
  simplifierAngleSystemPrompt,
  SIMPLIFIER_SYSTEM_PROMPT,
} from "./rubric.ts";

/**
 * Matches the reviewer's dispatch vocabulary, shared through `TARGET_KINDS`
 * in src/agents/targets.ts; descriptors must stay in step with the child's
 * "Parse the target" section.
 */
export const SIMPLIFIER_TARGETS = TARGET_KINDS;

/**
 * Per-kind scope sentences for the composed first message, parameterized by
 * the finding label: the combined pass reports "simplification findings"; an
 * angle child reports "<Angle> findings", so the scope sentence narrows with
 * the lens. No commands and no unfilled placeholders: grammar lives in the
 * procedure, scope in this message.
 */
export function simplifierFocus(
  label: string,
): Record<(typeof SIMPLIFIER_TARGETS)[number], TargetFocus> {
  return {
    "working-tree": (ref) =>
      ref === undefined
        ? `Report ${label} for the current code changes (staged, unstaged and untracked files).`
        : `Report ${label} for the current code changes (staged, unstaged and untracked files) in the worktree at ${ref} (a worktree of the current repository).`,
    branch: (ref) =>
      `Report ${label} for the files this branch touched against '${ref}', in the current checkout.`,
    commit: (ref) => `Report ${label} for the change introduced by commit '${ref}'.`,
    paths: (ref) =>
      `Report ${label} for these files or directories as they stand: ${ref}; there is no diff to compare against.`,
  };
}

/** The combined pass's focus record; the shipped default. */
export const SIMPLIFIER_FOCUS = simplifierFocus("simplification findings");

/**
 * Parameters for the simplifier's spawn verb: typed target instead of a free
 * `task`, so scope claims and pasted diffs never reach the reviewer, plus the
 * optional `angle` selector. No angle means the combined taste pass, exactly
 * as before; an angle narrows one child to that single lens.
 */
export const simplifierSpawnParameters = targetParameters(
  SIMPLIFIER_TARGETS,
  `What to review for simplification findings, mapped to the child's TARGET descriptor. ${TARGET_KIND_HINTS}`,
  undefined,
  {
    angle: Type.Optional(
      Type.Union(
        SIMPLIFIER_ANGLES.map((angle) => Type.Literal(angle)),
        {
          description:
            "Narrow this child to one lens. Omit for the combined pass; for full coverage spawn four children, one per angle, and run them in parallel.",
        },
      ),
    ),
  },
);

/** Ref grammar bound to the simplifier's vocabulary; same voice as the tool's errors. */
export function targetRefError(target: string, ref: string | undefined): string | undefined {
  return sharedTargetRefError(SIMPLIFIER_TARGETS, target, ref);
}

/**
 * The only keys a simplifier_spawn call may carry into the compose gates,
 * derived from the spawn schema itself so the gate and the tool surface
 * cannot drift apart when a field is added or removed.
 */
const SIMPLIFIER_PARAM_KEYS = new Set(
  Object.keys((simplifierSpawnParameters as { properties: Record<string, unknown> }).properties),
);

/**
 * The simplifier's first message: TARGET descriptor, focus sentence,
 * self-sufficiency rule. A malformed target, a malformed angle or an unknown
 * parameter key throws here, before any child starts: a typo'd key (e.g.
 * `angl`) would otherwise silently drop the selector and run the combined
 * pass, defeating the fail-fast the second gate exists for.
 */
export function composeSimplifierTask(params: ComposeParams): string {
  for (const key of Object.keys(params)) {
    if (!SIMPLIFIER_PARAM_KEYS.has(key))
      throw new Error(
        `unknown parameter "${key}"; simplifier_spawn accepts ${[...SIMPLIFIER_PARAM_KEYS].join(", ")}`,
      );
  }
  const angle = simplifierAngle(params.angle);
  return composeTargetTask(params, {
    targets: SIMPLIFIER_TARGETS,
    focus: angle === undefined ? SIMPLIFIER_FOCUS : simplifierFocus(`${ANGLE_TAG[angle]} findings`),
    instruction:
      "Read AGENTS.md from the repository root and REVIEW_GUIDELINES.md beside the nearest ancestor `.pi` directory and at the repository root yourself; resolve the scope from git and the working directory; do not ask for context.",
  });
}

/**
 * Per-spawn system-prompt selection for the simplifier: no `angle` keeps the
 * combined taste prompt byte-identical; an angle swaps in the single-angle
 * cleanup contract. Wired as the spec's `composeSystemPrompt`.
 */
export function simplifierSystemPrompt(params: ComposeParams): string {
  const angle = simplifierAngle(params.angle);
  return angle === undefined ? SIMPLIFIER_SYSTEM_PROMPT : simplifierAngleSystemPrompt(angle);
}
