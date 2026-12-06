import {
  composeTargetTask,
  type TargetFocus,
  TARGET_KINDS,
  targetParameters,
  targetRefError as sharedTargetRefError,
} from "../targets.ts";

/**
 * The reviewer's dispatch vocabulary, shared through `TARGET_KINDS` in
 * src/agents/targets.ts; descriptors must stay in step with the child's
 * "Parse the target" section.
 */
export const SIMPLIFIER_TARGETS = TARGET_KINDS;

/**
 * Per-kind scope sentences for the composed first message, sourced from the
 * procedure's own "Parse the target" semantics. No commands and no unfilled
 * placeholders: grammar lives in the procedure, scope in this message.
 */
export const SIMPLIFIER_FOCUS: Record<(typeof SIMPLIFIER_TARGETS)[number], TargetFocus> = {
  "working-tree": (ref) =>
    ref === undefined
      ? "Report simplification findings for the current code changes (staged, unstaged and untracked files)."
      : `Report simplification findings for the current code changes (staged, unstaged and untracked files) in the worktree at ${ref} (a worktree of the current repository).`,
  branch: (ref) =>
    `Report simplification findings for the files this branch touched against '${ref}', in the current checkout.`,
  commit: (ref) => `Report simplification findings for the change introduced by commit '${ref}'.`,
  paths: (ref) =>
    `Report simplification findings for these files or directories as they stand: ${ref}; there is no diff to compare against.`,
};

/**
 * Parameters for the simplifier's spawn verb: typed target instead of a free
 * `task`, so scope claims and pasted diffs never reach the reviewer.
 */
export const simplifierSpawnParameters = targetParameters(
  SIMPLIFIER_TARGETS,
  "What to review for simplification findings, mapped to the child's TARGET descriptor. working-tree: omit targetRef for the current checkout or pass an absolute worktree path; branch: base branch name; commit: git SHA; paths: comma-separated paths.",
);

/** Ref grammar bound to the simplifier's vocabulary; same voice as the tool's errors. */
export function targetRefError(target: string, ref: string | undefined): string | undefined {
  return sharedTargetRefError(SIMPLIFIER_TARGETS, target, ref);
}

/**
 * The simplifier's first message: TARGET descriptor, focus sentence,
 * self-sufficiency rule. A malformed target throws here, before any child
 * starts.
 */
export function composeSimplifierTask(params: { target: string; targetRef?: string }): string {
  return composeTargetTask(params, {
    targets: SIMPLIFIER_TARGETS,
    focus: SIMPLIFIER_FOCUS,
    instruction:
      "Read AGENTS.md from the repository root yourself; resolve the scope from git and the working directory; do not ask for context.",
  });
}
