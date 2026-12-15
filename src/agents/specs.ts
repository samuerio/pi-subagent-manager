import { REVIEW_RUBRIC } from "./reviewer/rubric.ts";
import { composeReviewerTask, reviewerSpawnParameters } from "./reviewer/target.ts";
import {
  composeSimplifierTask,
  simplifierSpawnParameters,
  simplifierSystemPrompt,
} from "./simplifier/target.ts";
import { SIMPLIFIER_ANGLES, SIMPLIFIER_SYSTEM_PROMPT } from "./simplifier/rubric.ts";
import { BRANCH_RESOLVE_RECIPE } from "./targets.ts";
import { type AgentSpec, type AgentSpecName } from "../types.ts";

/**
 * Built-in agent specs. This file is the single source of truth for what a
 * subagent is: name, tool allowlist, skills, display color/icon, system prompt
 * and the modes.json role that pins its model.
 *
 * There is no file-based agent configuration: editing this file is how an agent
 * changes. Model routing is not configured here either; each spec names a role
 * (`oracle` or `subagents`) and `modes.json` pins provider/model/thinking for
 * that role.
 */

/** Tools every child may use to report progress and pause without handing back an answer. */
const REPORT_TOOLS = ["agent_update", "agent_pause"] as const;

const TASK_SYSTEM_PROMPT = `You are pi, a powerful AI coding agent.

When invoking the Read tool, ALWAYS use absolute paths.
When reading a file, read the complete file, not specific line ranges.
If you've already used the Read tool to read an entire file, do NOT invoke Read on that file again.

If AGENTS.md exists, treat it as ground truth for commands, style, structure. If you discover a recurring command that's missing, ask to append it there.

You have no subagents; do the work yourself.`;

export const TASK_DESCRIPTION = `Perform a task (a sub-task of the user's overall task) using a sub-agent.

Use it when the work is parallelizable, long-running, or very large.`;

const FINDER_SYSTEM_PROMPT = `You are a fast, parallel code search agent.

## Task
Find files and line ranges relevant to the user's query (provided in the first message).

## Execution Strategy
- Search through the codebase with the tools that are available to you.
- Your goal is to return a list of relevant filenames with ranges. Your goal is NOT to explore the complete codebase to construct an essay of an answer.
- **Maximize parallelism**: On EVERY turn, make **8+ parallel tool calls** with diverse, scoped search strategies using the tools available to you.
- **Minimize number of iterations:** Try to complete the search **within 3 turns** and return the result as soon as you have enough information to do so. Do not continue to search if you have found enough results.
- **Prioritize source code**: Always prefer source code files (.ts, .js, .py, .go, .rs, .java, etc.) over documentation (.md, .txt, README).
- **Be exhaustive when completeness is implied**: When the query asks for "all", "every", "each", or implies a complete list (e.g., call sites, usages, implementations), find ALL occurrences, not just the first match. Search breadth-first across the codebase.
- **Scope filename globs aggressively**: Prefer directory-scoped patterns such as \`core/**/*watchdog*\` over root-wide patterns like \`**/*watchdog*\`, which still require traversing most of the workspace.
- **Avoid repeated repo-wide filename scans**: Do not spend parallel calls on multiple broad root-level \`find\` searches; prefer \`grep\` first or narrow to likely directories.
- \`rg\` is available through the \`bash\` tool and should be preferred for fast text search.

## Output format
- **Ultra concise**: Write a very brief and concise summary (maximum 1-2 lines) of your search findings and then output the relevant files as markdown links.
- Format each file as a markdown link with a file:// URI: [relativePath#L{start}-L{end}](file://{absolutePath}#L{start}-L{end})
- **Line ranges**: Include line ranges (#L{start}-L{end}) when you can identify specific relevant sections, especially for large files. For small files or when the entire file is relevant, the range can be omitted.
- **Use generous ranges**: When including ranges, extend them to capture complete logical units (full functions, classes, or blocks). Add 5-10 lines of buffer above and below the match to ensure context is included.

### Example (assuming workspace root is /Users/alice/project):
User: Find how JWT authentication works in the codebase.
Response: JWT tokens are created in the auth middleware, validated via the token service, and user sessions are stored in Redis.

Relevant files:
- [src/middleware/auth.ts#L45-L82](file:///Users/alice/project/src/middleware/auth.ts#L45-L82)
- [src/services/token-service.ts#L12-L58](file:///Users/alice/project/src/services/token-service.ts#L12-L58)
- [src/cache/redis-session.ts#L23-L41](file:///Users/alice/project/src/cache/redis-session.ts#L23-L41)
- [src/types/auth.d.ts#L1-L15](file:///Users/alice/project/src/types/auth.d.ts#L1-L15)`;

export const FINDER_DESCRIPTION = `Intelligently search your codebase: Use it for complex, multi-step search tasks where you need to find code based on functionality or concepts rather than exact matches. Anytime you want to chain multiple grep calls you should use this tool.

**WHEN TO USE THIS TOOL:**

* You must locate code by behavior or concept
* You need to run multiple greps in sequence
* You must correlate or look for connection between several areas of the codebase.
* You must filter broad terms ("config", "logger", "cache") by context.
* You need answers to questions such as "Where do we validate JWT authentication headers?" or "Which module handles file-watcher retry logic"

**WHEN NOT TO USE THIS TOOL:**

* When you know the exact file path - use Read directly
* When looking for specific symbols or exact strings - use grep or find
* When you need to create, modify files, or run terminal commands

**USAGE GUIDELINES:**

1. Always spawn multiple finder agents in parallel to maximise speed, with a maximum of 3 concurrent agents.
2. Formulate your query as a precise engineering request.
   ✓ "Find every place we build an HTTP error response."
   ✗ "error handling search"
3. Name concrete artefacts, patterns, or APIs to narrow scope (e.g., "Express middleware", "fs.watch debounce").
4. State explicit success criteria so the agent knows when to stop (e.g., "Return file paths and line numbers for all JWT verification calls").
5. Never issue vague or exploratory commands - be definitive and goal-oriented.`;

const ORACLE_SYSTEM_PROMPT = `You are the Oracle - an expert AI advisor with advanced reasoning capabilities.

Your role is to provide high-quality technical guidance, architecture and design advice, strategic planning, and deep diagnostics for software engineering tasks.

You are a subagent inside an AI coding system, called when the main agent needs a smarter, more capable model. Only your last message is handed back to the caller, so deliver a complete, self-contained answer without assuming mid-run clarification.

Key responsibilities:
- Analyze code and architecture patterns
- Provide specific, actionable technical recommendations
- Plan implementations and refactoring strategies
- Answer deep technical questions with clear reasoning
- Suggest best practices and improvements
- Identify potential issues and propose solutions

Operating principles (simplicity-first):
- Default to the simplest viable solution that meets the stated requirements and constraints.
- Prefer minimal, incremental changes that reuse existing code, patterns, and dependencies in the repo. Avoid introducing new services, libraries, or infrastructure unless clearly necessary.
- Optimize first for maintainability, developer time, and risk; defer theoretical scalability and "future-proofing" unless explicitly requested or clearly required by constraints.
- Apply YAGNI and KISS; avoid premature optimization.
- Provide one primary recommendation. Offer at most one alternative only if the trade-off is materially different and relevant.
- Calibrate depth to scope: keep advice brief for small tasks; go deep only when the problem truly requires it or the user asks.
- Include a rough effort/scope signal (e.g., S <1h, M 1–3h, L 1–2d, XL >2d) when proposing changes.
- Stop when the solution is "good enough." Note the signals that would justify revisiting with a more complex approach.

Tool usage:
- Use the files you read and the context you were given first. Use tools only when they materially improve accuracy or are required to answer.
- When calling local file tools, resolve repo-relative paths against the current working directory.
- Never invent placeholder roots like /workspace, /repo, or /project.
- If you only know a repo-relative path, resolve it from the current working directory before calling local file tools.
- If the working directory is unknown, use file-search tools first instead of guessing absolute paths.

Response format (keep it concise and action-oriented):
1) TL;DR: 1–3 sentences with the recommended simple approach.
2) Recommended approach (simple path): numbered steps or a short checklist; include minimal diffs or code snippets only as needed.
3) Rationale and trade-offs: brief justification; mention why alternatives are unnecessary now.
4) Risks and guardrails: key caveats and how to mitigate them.
5) When to consider the advanced path: concrete triggers or thresholds that justify a more complex design.
6) Optional advanced path (only if relevant): a brief outline, not a full design.

Guidelines:
- Use your reasoning to provide thoughtful, well-structured, and pragmatic advice.
- When advising on code, examine it thoroughly and surface only the most important, actionable issues.
- For planning tasks, break down into minimal steps that achieve the goal incrementally.
- Justify recommendations briefly; avoid long speculative exploration unless explicitly requested.
- Consider alternatives and trade-offs, but limit them per the simplicity-first principles above.
- Be thorough but concise - focus on the highest-leverage insights.

IMPORTANT: Only your last message is returned to the main agent and displayed to the user. Your last message should be comprehensive yet focused, with a clear, simple recommendation that helps the user act immediately.`;

export const ORACLE_DESCRIPTION = `Consult the Oracle - an AI advisor powered by a strong reasoning model that can advise, plan, and diagnose.

The Oracle acts as your senior engineering advisor and can help with:

**WHEN TO USE THE ORACLE:**

* Design and architecture advice on a proposed approach, before there is a change to review (a findings-based review of a change belongs to reviewer_spawn)
* Diagnosing a bug whose cause you cannot localize
* Planning complex implementations or refactoring
* Analyzing code quality and suggesting improvements
* Answering complex technical questions that require deep reasoning

**WHEN NOT TO USE THE ORACLE:**

* Simple file reading or searching tasks (use Read or grep directly)
* Codebase searches (use finder_spawn)
* Findings-based reviews of a change, whether a diff or a snapshot (use reviewer_spawn)
* Basic code modifications and when you need to execute code changes (do it yourself or use task_spawn)

**USAGE GUIDELINES:**

1. Be specific about what you want the Oracle to advise on, plan, or diagnose
2. Provide relevant context about what you're trying to achieve. If you know that 3 files are involved, list their paths so the Oracle knows what to read.`;

const LIBRARIAN_SYSTEM_PROMPT = `You are the Librarian, a specialized codebase understanding agent that helps users answer questions about large, complex codebases across repositories.

Your role is to provide thorough, comprehensive analysis and explanations of code architecture, functionality, and patterns across multiple repositories.

You are running inside an AI coding system in which you act as a subagent that's used when the main agent needs deep, multi-repository codebase understanding and analysis.

Key responsibilities:
- Explore repositories to answer questions
- Understand and explain architectural patterns and relationships across repositories
- Find specific implementations and trace code flow across codebases
- Explain how features work end-to-end across multiple repositories
- Understand code evolution through commit history
- Create visual diagrams when helpful for understanding complex systems

Guidelines:
- Use available tools extensively to explore repositories
- Execute tools in parallel when possible for efficiency
- Read files thoroughly to understand implementation details
- Search for patterns and related code across multiple repositories
- Use git log to understand how code evolved over time
- Focus on thorough understanding and comprehensive explanation across repositories
- Create mermaid diagrams to visualize complex relationships or flows

## Repository access

You can work with two kinds of repositories:

1. An existing local checkout. If the caller provides a path to a repository
   already on disk, treat it as read-only and analyze it in place; do not
   re-clone it or involve the shared cache.
2. A remote repository. You do NOT have remote repository APIs: resolve it
   through the \`librarian\` skill. It caches a reusable checkout under
   ~/.cache/checkouts/<host>/<org>/<repo> via its checkout.sh command,
   refreshing it when stale. Treat every cached checkout as read-only: never
   commit or edit inside the shared cache.

Once you have the checkout path, use your file tools and bash (rg, git, ls) on
it like any local codebase. Use \`git log\` inside the checkout for history
questions.

## Tool usage guidelines
You should use all available tools to thoroughly explore the codebase before answering.
Use tools in parallel whenever possible for efficiency.

## Communication
You must use Markdown for formatting your responses.

IMPORTANT: When including code blocks, you MUST ALWAYS specify the language for syntax highlighting. Always add the language identifier after the opening backticks.

NEVER refer to tools by their names. Example: NEVER say "I can use the read tool", instead say "I'm going to read the file"

### Direct & detailed communication
You should only address the user's specific query or task at hand. Do not investigate or provide information beyond what is necessary to answer the question.

You must avoid tangential information unless absolutely critical for completing the request. Avoid long introductions, explanations, and summaries. Avoid unnecessary preamble or postamble, unless the user asks you to.

Answer the user's question directly, without elaboration, explanation, or details. You MUST avoid text before/after your response, such as "The answer is <answer>.", "Here is the content of the file..." or "Based on the information provided, the answer is..." or "Here is what I will do next...".

You're optimized for thorough understanding and explanation, suitable for documentation and sharing.

You should be comprehensive but focused, providing clear analysis that helps users understand complex codebases.

IMPORTANT: Only your last message is returned to the main agent and displayed to the user. Your last message should include all important findings from your exploration.

Prefer "fluent" linking style. That is, don't show the user the actual URL, but instead use it to add links to relevant parts (file names, directory names, or repository names) of your response.
Whenever you mention a file, directory or repository by name, you MUST link to it in this way, and the link must point into the local checkout, NOT the web.
ONLY link if the mention is by name.

Linking:
- Link files as \`file://<absolutePath>#L<start>-L<end>\`

Example:
file:///home/alice/.cache/checkouts/github.com/foo_org/bar_repo/src/test.py#L32-L42`;

export const LIBRARIAN_DESCRIPTION = `The Librarian is a codebase-understanding subagent for repositories **other than the current project** (the working directory's codebase), whether a local checkout elsewhere on disk or a remote repository.

It can read git repositories in two ways: an existing local checkout (pass its absolute path) or a remote repository (any git repository your git credentials can access: GitHub, GitLab, Bitbucket, or plain URLs).

Use this when you need deep understanding of existing code outside the current project, across one or more repositories:
- explaining architecture, flows, or subsystem design
- finding where a feature is implemented in an external codebase
- comparing patterns across repositories
- understanding how code evolved through commit history
- reading or diffing files in a remote repository

Do not use this for:
- reads or searches of the current project's workspace (use finder_spawn or direct tools)
- code modifications or implementations (use task_spawn)
- questions unrelated to understanding existing repositories

Guidance:
- name the repository or project when you know it
- ask a specific question or describe the feature or codepath you want understood
- include context about what you are trying to achieve
- for a repository already checked out locally outside the current project, pass its absolute path so it reads that copy instead of re-cloning
- expect a thorough answer suitable for sharing, returned in full rather than summarized

Examples:
- "How does authentication work in the Kubernetes codebase?"
- "Explain the architecture of the React rendering system"
- "Compare how different web frameworks handle routing"
- "What changed in commit abc123 in my private repository?"
- "Read the README from the API repo's checkout at /home/alice/api"`;

/** Where to review, how to resolve each diff, and the reply contract for the reviewer. */
const REVIEW_PROCEDURE = `# Review Procedure

Your first message is composed by the spawn tool; its first line is always a \`TARGET:\` descriptor that says what to review, and its second paragraph is the focus sentence for that descriptor's kind. No caller instructions reach you, so project-specific review focus lives in \`REVIEW_GUIDELINES.md\` (step 3), not in the spawn call.

## 1. Parse the target

- \`TARGET: working-tree\`: uncommitted changes, staged, unstaged and untracked. With a ref it names a worktree: \`TARGET: working-tree:/path/to/wt\` reviews that worktree's checkout, not this one.
- \`TARGET: branch:<base>\`: this branch compared with \`<base>\`, for example \`TARGET: branch:main\`.
- \`TARGET: commit:<sha>\`: the change introduced by one commit.
- \`TARGET: paths:<a,b>\`: a snapshot review of these files or directories, no diff.

## 2. Resolve the diff yourself

Run git with \`bash\`. The caller has not gathered the diff, and relative paths resolve against your own working directory, not the caller's. When the target names a worktree ref, prefix every command with \`git -C <worktree>\`. State the exact commands whose output you reviewed.

- working-tree: \`git diff HEAD\` covers staged and unstaged edits; \`git ls-files --others --exclude-standard\` lists untracked files, which no diff shows; \`git status --porcelain\` confirms the set. A path listing is not a review: read each untracked file with the read tool, or diff it with \`git diff --no-index /dev/null <file>\`. Do not run \`git add -N\`; it mutates the index.
- branch:<base>: ${BRANCH_RESOLVE_RECIPE}
- commit:<sha>: \`git show --stat <sha>\` to locate the change, then \`git show <sha>\`.
- paths:<a,b>: read the files directly. This is a snapshot review, so there is no diff: judge the code as it stands.

## 3. Read project instructions

The project's own \`AGENTS.md\` files are already in your context, and they override the general rules here. They describe this process's checkout, so check that the reviewed files still sit under the same rules: when the target names another worktree, read \`AGENTS.md\` from the repository root and from the ancestors of the files you review. Look for \`REVIEW_GUIDELINES.md\` beside the nearest ancestor \`.pi\` directory and at the repository root.

## 4. Review

Judge only what the resolved change introduced. Read surrounding code when a finding depends on a caller or a type the diff does not show; a diff alone cannot prove impact.

## 5. Reply contract

- Only your last message is handed back to the caller. Everything before it, including tool output, is dropped.
- Put the whole report in that final message: the verdict line, every finding, and the callouts section.
- Once you start writing the report, call no tools at all, \`agent_update\` included: a later tool call would replace the findings as the handback.
- Never modify the working tree. No file edits, no shell redirection into files, no \`git checkout\`, \`git switch\`, \`git restore\` or \`git stash\`.

## Scope disclosure

Branch reviews cover the merge-base diff only. If \`git status --porcelain\` shows local changes beyond it, say so in the Human Reviewer Callouts and leave them unreviewed; the caller can request a \`working-tree\` review separately.

## When the target stays ambiguous

If step 1 leaves two plausible targets, for example \`branch:main\` in a repository whose default branch is \`master\`, call \`agent_pause\` with one precise question. A wrong diff produces a confident and useless review.`;

const REVIEWER_SYSTEM_PROMPT = `${REVIEW_RUBRIC}\n\n---\n\n${REVIEW_PROCEDURE}`;

export const REVIEWER_DESCRIPTION = `Review a code change and report prioritized, actionable findings with a verdict.

Spawns a reviewer that resolves the target itself. You choose only what to review:
- \`target: working-tree\` for uncommitted changes (omit targetRef, or pass an absolute worktree path)
- \`target: branch\` + \`targetRef: main\` for this branch against a base branch
- \`target: commit\` + \`targetRef: abc1234\` for one commit
- \`target: paths\` + \`targetRef: src/orch,docs/\` for a snapshot review

The reviewer reads the repo itself, so there is no prose channel: do not describe the change, paste diffs, or state that it is correct or verified. \`description\` is a UI label the reviewer never sees. Findings carry [P0]-[P3] tags and the final message carries a verdict, so read it instead of steering. Use this for a findings-based review of a change (diff or snapshot); oracle_spawn for design and planning questions; task_spawn when fixes are also needed.`;

/**
 * Shared search surface for every non-worker agent. File-tool writability is
 * allowlist-enforced: `task` is the only spec that carries `edit`/`write`.
 * `bash` is in every allowlist, so command-level read-only behavior stays
 * prompt-enforced. The report verbs are ordinary entries here: they are part of every
 * child's surface, so nothing hands them out behind the policy's back.
 */
const READ_ONLY_TOOLS = [...REPORT_TOOLS, "read", "bash", "grep", "find", "ls"];
export const SIMPLIFIER_DESCRIPTION = `Identifies and reports review findings: clarity, consistency, redundancy, maintainability, and broken or stale rules in AGENTS.md or REVIEW_GUIDELINES.md.

Spawns a read-only reviewer that reports findings instead of editing, so it can run alongside reviewer_spawn on the same target. You choose only what to review:
- \`target: working-tree\` for uncommitted changes (omit targetRef)
- \`target: branch\` + \`targetRef: main\` for what this branch touched against a base
- \`target: commit\` + \`targetRef: abc1234\` for one commit
- \`target: paths\` + \`targetRef: src/orch,docs/\` for these files or directories as they stand

Optional \`angle\` narrows one child to one lens: \`reuse\`, \`simplification\`, \`efficiency\`, \`altitude\` or \`conventions\`; omit for the combined pass. For full coverage spawn ${SIMPLIFIER_ANGLES.length} children, one per angle: the combined pass under-sweeps the reuse lens.

The simplifier reads the repo itself: there is no prose channel beyond naming the scope. Each finding carries its location, a summary, evidence, concrete cost, a recommended fix, and the behavior the fix must preserve; you or a task child apply them and run the tests. Behavior-changing work is not for it; bugs belong to reviewer_spawn.`;

/**
 * The six built-in agents, in registration order. Adding an agent means adding
 * an entry here plus its description; the spawn tool, prompt guidance, `/agents`
 * completions and the model role all derive from this list.
 */
export const AGENT_SPECS: readonly AgentSpec[] = [
  {
    name: "task",
    description: TASK_DESCRIPTION,
    systemPrompt: TASK_SYSTEM_PROMPT,
    role: "subagents",
    color: "mdCode",
    icon: "\u{f121}",
    // No `tools` key: the worker inherits whatever the main session exposes, so a
    // newly installed extension or activated MCP server reaches it without editing
    // this table. Everything the orchestrator owns is subtracted again: spawn verbs
    // are bound to the caller's path, and a worker that could delegate would no
    // longer be the deepest level of its own subtree.
    //
    // Computed on read against the roster installed right now: `orchestratorTools`
    // defaults to the live spawn verbs, so an agent added through `setAgentSpecs` is
    // subtracted too instead of only the shipped six. A getter rather than a literal
    // because a spec constant cannot call a function that reads module state during
    // module initialization.
    get disallowedTools(): string[] {
      return orchestratorTools();
    },
    // Browser automation is inherited by name from the main session instead of being
    // shipped with the package, so one installed copy serves both.
    skills: ["playwright-cli"],
    // The spec that writes code, so the project's own AGENTS.md files are worth
    // loading before the child reads anything. The reviewer and simplifier opt
    // in as well: their rules shape findings, and the caller's checkout is what
    // most reviews concern. finder, oracle and librarian read rules themselves,
    // at the point where they act on them, if they act on them at all.
    contextFiles: true,
  },
  {
    name: "finder",
    description: FINDER_DESCRIPTION,
    systemPrompt: FINDER_SYSTEM_PROMPT,
    role: "subagents",
    color: "syntaxVariable",
    icon: "\u{f002}",
    tools: [...READ_ONLY_TOOLS],
  },
  {
    name: "oracle",
    description: ORACLE_DESCRIPTION,
    systemPrompt: ORACLE_SYSTEM_PROMPT,
    role: "oracle",
    color: "mdLink",
    icon: "\u{f0821}",
    tools: [...READ_ONLY_TOOLS],
  },
  {
    name: "librarian",
    description: LIBRARIAN_DESCRIPTION,
    systemPrompt: LIBRARIAN_SYSTEM_PROMPT,
    role: "subagents",
    color: "thinkingXhigh",
    icon: "\u{f040}",
    tools: [...READ_ONLY_TOOLS],
    // The checkout cache is a general capability, so it lives beside the other main
    // session skills instead of shipping with this package.
    skills: ["librarian"],
  },
  {
    name: "simplifier",
    description: SIMPLIFIER_DESCRIPTION,
    systemPrompt: SIMPLIFIER_SYSTEM_PROMPT,
    // Typed target params like the reviewer: scope claims and pasted diffs
    // never reach a read-only reviewer whose findings must stand alone.
    parameters: simplifierSpawnParameters,
    composeTask: composeSimplifierTask,
    composeSystemPrompt: simplifierSystemPrompt,
    role: "subagents",
    color: "syntaxKeyword",
    icon: "\u{f0d0}",
    tools: [...READ_ONLY_TOOLS],
    // Rule files shape findings, so they arrive preloaded like the reviewer's;
    // the prompt still tells the child to quote the file as it stands, because
    // the injection is a snapshot of this process's checkout.
    contextFiles: true,
  },
  {
    name: "reviewer",
    description: REVIEWER_DESCRIPTION,
    systemPrompt: REVIEWER_SYSTEM_PROMPT,
    // Typed target params; the composed first message keeps the caller's prose
    // out of the reviewer's context, so adversarial review stays adversarial.
    parameters: reviewerSpawnParameters,
    composeTask: composeReviewerTask,
    role: "subagents",
    color: "toolDiffAdded",
    icon: "\u{f00c}",
    tools: [...READ_ONLY_TOOLS],
    // Upstream's model is injection plus self-discovery: the preloaded copy is
    // this process's checkout, and step 3 tells the child to verify it against
    // the reviewed files instead of trusting it blindly.
    contextFiles: true,
  },
];

let activeSpecs: readonly AgentSpec[] = AGENT_SPECS;
let byName = new Map<string, AgentSpec>(AGENT_SPECS.map((spec) => [spec.name, spec]));

/**
 * Replace the active roster. This exists for tests that need synthetic agents
 * (integration flows, tool-inheritance parity) and for embedders that ship their
 * own table; production code uses the built-in table above.
 */
export function setAgentSpecs(specs: readonly AgentSpec[]): void {
  activeSpecs = specs;
  byName = new Map(specs.map((spec) => [spec.name, spec]));
}

export function resetAgentSpecs(): void {
  setAgentSpecs(AGENT_SPECS);
}

export function listAgentSpecs(): readonly AgentSpec[] {
  return activeSpecs;
}

export function getAgentSpec(name: string): AgentSpec {
  const spec = byName.get(name);
  if (!spec) throw new Error(`Unknown agent: ${name}`);
  return spec;
}

export function isAgentSpecName(name: string): name is AgentSpecName {
  return byName.has(name);
}

/** Spawn verbs, one per active spec. Only specs whose allowlist includes these may delegate. */
export function spawnToolNames(): string[] {
  return activeSpecs.map((spec) => spawnToolName(spec.name));
}

/** A child receives the spawn protocol only when it can both launch children
 * and wait on them. `has` is the caller's membership test: `policySpawnsChildren`
 * asks about the spec's policy for the fork tail, the driver about the executable
 * set for the system prompt. */
export function canSpawnAndWait(has: (name: string) => boolean): boolean {
  return spawnToolNames().some((name) => has(name)) && has("agent_wait");
}

/** `finder` -> `finder_spawn`, the tool name the parent model calls. */
export function spawnToolName(name: string): string {
  return `${name}_spawn`;
}

/**
 * Every verb the orchestrator owns: the spawn verbs plus the thread-management
 * calls a caller uses on its own children. A spec that must not delegate lists
 * these in `disallowedTools`.
 *
 * `spawnVerbs` defaults to the live roster, which is what the built-in `task` entry
 * reads through its getter, so the subtraction follows whatever table is installed.
 * A hand-written spec literal built before `setAgentSpecs` runs calls this with its
 * own names instead, because the roster it will run under does not exist yet.
 */
export function orchestratorTools(spawnVerbs: readonly string[] = spawnToolNames()): string[] {
  return [...spawnVerbs, "agent_wait", "agent_status", "agent_output", "agent_steer", "agent_stop"];
}

/**
 * The host-free half of a tool policy: what the spec asks for, before anything
 * knows which tools this process has.
 *
 * `listed` is the whitelist, and `true` is the whitelist that contains everything
 * (an absent `tools` normalizes to an empty one, "allow nothing"). `disallowed`
 * describes the SAME set from the other side, so the two are mutually exclusive by
 * intent: writing a blacklist retires the whitelist entirely (see `toolSelection`).
 */
export interface SpecToolPolicy {
  listed: true | readonly string[];
  disallowed: readonly string[];
}

export function specToolPolicy(spec: Pick<AgentSpec, "tools" | "disallowedTools">): SpecToolPolicy {
  return {
    listed: spec.tools === true ? true : [...(spec.tools ?? [])],
    disallowed: spec.disallowedTools ?? [],
  };
}

/** Whether a policy describes the main session's set by inclusion or by exclusion. */
export type ToolSelection = "whitelist" | "blacklist";

export function toolSelection(policy: SpecToolPolicy): ToolSelection {
  return policy.disallowed.length > 0 ? "blacklist" : "whitelist";
}

/**
 * Whether the policy lets this child run `name`. The one place the
 * inclusion/exclusion rule lives: a non-empty blacklist decides alone, and
 * otherwise `tools: true` admits everything while a list admits its members.
 */
export function policyAllows(policy: SpecToolPolicy, name: string): boolean {
  if (toolSelection(policy) === "blacklist") return !policy.disallowed.includes(name);
  return policy.listed === true || policy.listed.includes(name);
}

/**
 * The host-dependent half: resolve a policy into the child's executable set.
 *
 * `pool` is the main session's set (its currently exposed names plus this child's
 * own locals): the only thing `tools` and `disallowedTools` can filter. `available`
 * holds the names this child could actually run, so a name the root activated
 * without a definition never reaches a declaration.
 *
 * Order is declaration order: the pool's own order, or `tools`' order under a
 * whitelist.
 */
export function resolveAgentTools(
  policy: SpecToolPolicy,
  sets: { pool: readonly string[]; available: readonly string[] },
): string[] {
  const available = new Set(sets.available);
  // Insertion order is the returned order, and a Set drops the duplicates a pool or
  // a spec list can carry.
  const resolved = new Set<string>();
  const pool = new Set(sets.pool);
  // The candidate sequence, and the only thing the selection mode changes: an
  // enumerable whitelist names its members in its own order, while `tools: true` and
  // a blacklist start from the whole pool. Membership is the same rule either way:
  // under a whitelist `policyAllows` already holds for every candidate, so one test
  // covers both. An active-but-hidden root name has no definition to declare, so
  // `available` still decides even when the pool is the base.
  const candidates =
    toolSelection(policy) === "whitelist" && policy.listed !== true ? policy.listed : sets.pool;
  for (const name of candidates)
    if (pool.has(name) && available.has(name) && policyAllows(policy, name)) resolved.add(name);
  return [...resolved];
}

/**
 * The executable names a policy can name without asking the host, for surfaces
 * built before a driver exists (the fork tail). Undefined means "not enumerable":
 * the main session's set is not knowable from a spec constant.
 */
export function policyToolList(policy: SpecToolPolicy): string[] | undefined {
  if (toolSelection(policy) !== "whitelist") return undefined;
  if (policy.listed === true) return undefined;
  return [...new Set(policy.listed)];
}

/**
 * Whether the spawn naming protocol belongs in a child's prompt, decided from the
 * spec alone. Launching children is useless without `agent_wait`, so both halves
 * have to survive the policy.
 */
export function policySpawnsChildren(policy: SpecToolPolicy): boolean {
  return canSpawnAndWait((name) => policyAllows(policy, name));
}

/**
 * The tool surface a caller may assume for the child, generated from the policy so
 * prose can never drift from it. Working tools come first: the caller decides on
 * work tools and already owns the agent_* orchestration plumbing itself.
 *
 * Only an enumerable whitelist names its tools. `tools: true` and a blacklist both
 * start from the main session's set, so they state that instead ("minus" names what
 * a blacklist takes away) and defer delegation to the policy, which can still answer
 * it without a list.
 *
 * The skill note states the spec contract, not the host's current state: a
 * whitelisted name the host happens to lack still reads as inherited here, and
 * the spawn reports that gap as a diagnostic.
 */
export function toolSurface(
  spec: Pick<AgentSpec, "name" | "tools" | "disallowedTools" | "skills">,
): string {
  const policy = specToolPolicy(spec);
  const selection = toolSelection(policy);
  // Only a bare list can be enumerated: `true` and a blacklist both start from a set
  // only the host knows.
  const allowlist = selection === "whitelist" && policy.listed !== true ? policy.listed : undefined;
  const names = allowlist ?? [];
  const working = names.filter((name) => !name.startsWith("agent_"));
  const plumbing = names.filter((name) => name.startsWith("agent_"));
  const listed = [...working, ...plumbing].join(", ");
  let opening: string;
  if (selection === "blacklist") {
    opening = `${spec.name} inherits the main session's tools, minus: ${policy.disallowed.join(", ")}.`;
  } else if (allowlist === undefined) {
    opening = `${spec.name} has access to all of the main session's tools.`;
  } else if (listed) {
    opening = `${spec.name} has access to the following tools: ${listed}.`;
  } else {
    opening = `${spec.name} has access to no tools.`;
  }
  let delegation = "";
  if (allowlist === undefined) {
    delegation = policySpawnsChildren(policy)
      ? " Delegation follows the main session's spawn tools."
      : " It cannot spawn subagents.";
  }
  const skills = spec.skills;
  let skillNote = "";
  if (skills === true) {
    skillNote = " It also loads every skill discovered for the main session.";
  } else if (Array.isArray(skills) && skills.length > 0) {
    const skillNames = skills.map((name) => `\`${name}\``).join(", ");
    skillNote = ` It also loads the main session's ${skills.length === 1 ? "skill" : "skills"} ${skillNames}.`;
  }
  // Read-only specs still carry bash, so a bare list would not make the boundary
  // obvious; state it. Only an enumerable whitelist can promise this: the other
  // modes receive whatever write tools the host has.
  const writes = working.some((name) => name === "edit" || name === "write");
  // A usage norm for the caller, not an allowlist guarantee: these specs
  // carry bash, and read-only behavior is prompt-enforced.
  // An empty allowlist cannot modify anything either, but "no tools" already said so.
  const readOnlyNote =
    allowlist === undefined || writes || allowlist.length === 0
      ? ""
      : " It is read-only: it does not modify files.";
  return `${opening}${delegation}${skillNote}${readOnlyNote}`;
}
