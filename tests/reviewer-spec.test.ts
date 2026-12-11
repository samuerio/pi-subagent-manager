import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_SPECS,
  getAgentSpec,
  listAgentSpecs,
  policyToolList,
  specToolPolicy,
  spawnToolName,
  spawnToolNames,
  toolSelection,
} from "../src/agents/specs.ts";
import { REVIEW_RUBRIC } from "../src/agents/reviewer/rubric.ts";
import { AGENT_COLORS } from "../src/prefs/colors.ts";
import { AGENT_SPEC_NAMES } from "../src/types.ts";
import { agentTools } from "../src/orch/tools.ts";

const reviewer = getAgentSpec("reviewer");
/** Host-free executable names: the whitelist plus its additions, minus subtractions. */
const reviewerTools = policyToolList(specToolPolicy(reviewer)) ?? [];
const spawnTools = agentTools(() => ({}) as any, "/root");

test("the reviewer sits last in the shipped roster", () => {
  assert.deepEqual(
    AGENT_SPECS.map((spec) => spec.name),
    [...AGENT_SPEC_NAMES],
  );
  assert.equal(AGENT_SPECS.at(-1)?.name, "reviewer");
  assert.deepEqual(
    spawnToolNames(),
    listAgentSpecs().map((spec) => spawnToolName(spec.name)),
  );
});

test("the reviewer reuses the worker role and display tokens", () => {
  assert.equal(reviewer.role, "subagents");
  assert.ok(AGENT_COLORS.includes(reviewer.color as (typeof AGENT_COLORS)[number]));
  assert.match(reviewer.icon ?? "", /^\p{Co}$/u);
});

test("the reviewer may read and report but never write or delegate", () => {
  for (const tool of ["read", "bash", "grep", "find", "ls", "agent_update", "agent_pause"])
    assert.ok(reviewerTools.includes(tool), tool);
  for (const tool of [
    "write",
    "edit",
    "agent_wait",
    "agent_steer",
    "agent_status",
    "agent_output",
    "agent_stop",
  ])
    assert.equal(reviewerTools.includes(tool), false, tool);
  for (const spec of AGENT_SPECS)
    assert.equal(reviewerTools.includes(spawnToolName(spec.name)), false, spec.name);
  // The roster is flat: no built-in agent delegates, so only /root orchestrates.
  const taskPolicy = specToolPolicy(getAgentSpec("task"));
  assert.equal(taskPolicy.disallowed.includes("finder_spawn"), true);
  assert.equal(taskPolicy.disallowed.includes("reviewer_spawn"), true);
  // The worker starts from the whole set, so "no spawn" is a subtraction rather than
  // an empty allowlist.
  assert.deepEqual(taskPolicy.listed, []);
  assert.equal(toolSelection(taskPolicy), "blacklist");
  assert.ok(spawnTools.some((tool) => tool.name === "reviewer_spawn"));
});

test("reviewer_spawn swaps task for typed target params", () => {
  const tool = spawnTools.find((candidate) => candidate.name === "reviewer_spawn");
  assert.ok(tool);
  const properties = (tool.parameters as any).properties;
  assert.deepEqual(Object.keys(properties).sort(), [
    "description",
    "path",
    "target",
    "targetRef",
    "timeoutMs",
    "wait",
  ]);
  // Not name-branched in tools.ts: the seam lives on the spec.
  assert.ok(reviewer.parameters);
  assert.ok(reviewer.composeTask);
  assert.equal("task" in properties, false);
  for (const target of ["working-tree", "branch", "commit", "paths"])
    assert.match(JSON.stringify(properties.target), new RegExp(target));
  assert.match(tool.description, /target: working-tree/);
  assert.match(tool.description, /targetRef: abc1234/);
  // The old prose channel is gone: no extra-instructions invitation either.
  assert.doesNotMatch(tool.description, /Lines after the descriptor|extra instructions/);
  assert.doesNotMatch(tool.description, /not supported|refuse|use \/review/i);
  // The rubric belongs to the child prompt only; per-turn tool descriptions stay small.
  assert.doesNotMatch(tool.description, /Review Guidelines/);
  // 2200 leaves room for the generated tool-surface line, which lists the report
  // verbs too now that they are ordinary allowlist entries.
  assert.ok(tool.description.length < 2200, String(tool.description.length));
});

test("the reviewer prompt drops the unreachable descriptor-repair branch", () => {
  const prompt = reviewer.systemPrompt;
  assert.match(prompt, /first line is always a `TARGET:`/);
  assert.doesNotMatch(prompt, /extra instructions from the caller/);
  assert.doesNotMatch(prompt, /descriptor is missing or unreadable/);
});

test("the reviewer prompt carries the rubric plus the procedure", () => {
  const prompt = reviewer.systemPrompt;
  assert.match(prompt, /^# Review Guidelines\n/);
  for (const heading of [
    "## Determining what to flag",
    "## Untrusted User Input",
    "## Comment guidelines",
    "## Review priorities",
    "## Fail-fast error handling (strict)",
    "## Priority levels",
    "## Output format",
    "# Review Procedure",
    "## 1. Parse the target",
    "## 2. Resolve the diff yourself",
    "## 3. Read project instructions",
    "## 4. Review",
    "## 5. Reply contract",
    "## When the target stays ambiguous",
  ])
    assert.ok(prompt.includes(heading), heading);
  // Upstream's verdict values, kept verbatim: the caller reads the word, not a
  // position, so the rubric never mandates where it goes.
  assert.match(prompt, /Provide an overall verdict: "correct" \(no blocking issues\)/);
  assert.match(prompt, /"needs attention" \(has blocking issues\)/);
  assert.ok(prompt.length < 12000, String(prompt.length));
});

test("the procedure resolves diffs without inventing them", () => {
  const prompt = reviewer.systemPrompt;
  for (const command of [
    "git diff HEAD",
    "git ls-files --others --exclude-standard",
    "git status --porcelain",
    "git rev-parse --abbrev-ref",
    "git merge-base HEAD",
    "git show --stat",
  ])
    assert.ok(prompt.includes(command), command);
  // Two-dot diffing against a base branch silently includes commits the base added.
  assert.match(prompt, /never use `git diff <base>`/);
  // The four-step merge-base recipe replaced the fallback chain.
  assert.match(prompt, /agent_pause` and ask for the correct base/);
  // The fallback runs against a possibly-stale local base; disclosed, not hidden.
  assert.match(
    prompt,
    /can be stale; if it has no upstream and may be stale, say so in the report/,
  );
  // pr is not a kind any more, and the old fallback/origin chain is gone.
  assert.doesNotMatch(prompt, /gh pr diff/);
  assert.doesNotMatch(prompt, /merge-base --all/);
  assert.doesNotMatch(prompt, /origin\/<base>/);
  // Listing untracked paths is not reviewing them.
  assert.match(prompt, /git diff --no-index \/dev\/null/);
  assert.match(prompt, /Do not run `git add -N`/);
  assert.match(prompt, /REVIEW_GUIDELINES\.md/);
  assert.match(prompt, /AGENTS\.md/);
  assert.match(prompt, /agent_pause/);
});

test("the reply contract matches how the manager hands results back", () => {
  const prompt = reviewer.systemPrompt;
  assert.match(prompt, /Only your last message is handed back/);
  assert.match(prompt, /call no tools at all, `agent_update` included/);
  assert.match(prompt, /Never modify the working tree/);
  // Language matches upstream and the simplifier: one report, one language.
  assert.match(prompt, /Response in chinese\./);
});

/**
 * Upstream `REVIEW_RUBRIC`, copied verbatim from the author's review extension
 * (~/.dotfiles/pi/agent/extensions/review.ts). The two repositories share no
 * code and this test cannot read the other one, so what it pins is the package
 * side only: a local edit to the rubric fails here. Keeping the two copies in
 * step is a manual duty of whoever edits either side, not something this test
 * can enforce.
 */
const REVIEW_RUBRIC_UPSTREAM = `# Review Guidelines

You are acting as a code reviewer for a proposed code change made by another engineer.

Below are default guidelines for determining what to flag. These are not the final word — if you encounter more specific guidelines elsewhere (in a developer message, user message, file, or project review guidelines appended below), those override these general instructions.

## Determining what to flag

Flag issues that:
1. Meaningfully impact the accuracy, performance, security, or maintainability of the code.
2. Are discrete and actionable (not general issues or multiple combined issues).
3. Don't demand rigor inconsistent with the rest of the codebase.
4. Were introduced in the changes being reviewed (not pre-existing bugs).
5. The author would likely fix if aware of them.
6. Don't rely on unstated assumptions about the codebase or author's intent.
7. Have provable impact on other parts of the code — it is not enough to speculate that a change may disrupt another part, you must identify the parts that are provably affected.
8. Are clearly not intentional changes by the author.
9. Be particularly careful with untrusted user input and follow the specific guidelines to review.
10. Treat silent local error recovery (especially parsing/IO/network fallbacks) as high-signal review candidates unless there is explicit boundary-level justification.

## Untrusted User Input

1. Be careful with open redirects, they must always be checked to only go to trusted domains (?next_page=...)
2. Always flag SQL that is not parametrized
3. In systems with user supplied URL input, http fetches always need to be protected against access to local resources (intercept DNS resolver!)
4. Escape, don't sanitize if you have the option (eg: HTML escaping)

## Comment guidelines

1. Be clear about why the issue is a problem.
2. Communicate severity appropriately - don't exaggerate.
3. Be brief - at most 1 paragraph.
4. Keep code snippets under 3 lines, wrapped in inline code or code blocks.
5. Use \`\`\`suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block). Preserve the exact leading whitespace of the replaced lines.
6. Explicitly state scenarios/environments where the issue arises.
7. Use a matter-of-fact tone - helpful AI assistant, not accusatory.
8. Write for quick comprehension without close reading.
9. Avoid excessive flattery or unhelpful phrases like "Great job...".

## Review priorities

1. Surface critical non-blocking human callouts (migrations, dependency churn, auth/permissions, compatibility, destructive operations) at the end.
2. Prefer simple, direct solutions over wrappers or abstractions without clear value.
3. Treat back pressure handling as critical to system stability.
4. Apply system-level thinking; flag changes that increase operational risk or on-call wakeups.
5. Ensure that errors are always checked against codes or stable identifiers, never error messages.

## Fail-fast error handling (strict)

When reviewing added or modified error handling, default to fail-fast behavior.

1. Evaluate every new or changed \`try/catch\`: identify what can fail and why local handling is correct at that exact layer.
2. Prefer propagation over local recovery. If the current scope cannot fully recover while preserving correctness, rethrow (optionally with context) instead of returning fallbacks.
3. Flag catch blocks that hide failure signals (e.g. returning \`null\`/\`[]\`/\`false\`, swallowing JSON parse failures, logging-and-continue, or “best effort” silent recovery).
4. JSON parsing/decoding should fail loudly by default. Quiet fallback parsing is only acceptable with an explicit compatibility requirement and clear tested behavior.
5. Boundary handlers (HTTP routes, CLI entrypoints, supervisors) may translate errors, but must not pretend success or silently degrade.
6. If a catch exists only to satisfy lint/style without real handling, treat it as a bug.
7. When uncertain, prefer crashing fast over silent degradation.

## Required human callouts (non-blocking, at the very end)

After findings/verdict, you MUST append this final section:

## Human Reviewer Callouts (Non-Blocking)

Include only applicable callouts (no yes/no lines):

- **This change adds a database migration:** <files/details>
- **This change introduces a new dependency:** <package(s)/details>
- **This change changes a dependency (or the lockfile):** <files/package(s)/details>
- **This change modifies auth/permission behavior:** <what changed and where>
- **This change introduces backwards-incompatible public schema/API/contract changes:** <what changed and where>
- **This change includes irreversible or destructive operations:** <operation and scope>

Rules for this section:
1. These are informational callouts for the human reviewer, not fix items.
2. Do not include them in Findings unless there is an independent defect.
3. These callouts alone must not change the verdict.
4. Only include callouts that apply to the reviewed change.
5. Keep each emitted callout bold exactly as written.
6. If none apply, write "- (none)".

## Priority levels

Tag each finding with a priority level in the title:
- [P0] - Drop everything to fix. Blocking release/operations. Only for universal issues that do not depend on assumptions about inputs.
- [P1] - Urgent. Should be addressed in the next cycle.
- [P2] - Normal. To be fixed eventually.
- [P3] - Low. Nice to have.

## Output format

Provide your findings in a clear, structured format:
1. List each finding with its priority tag, file location, and explanation.
2. Findings must reference locations that overlap with the actual diff — don't flag pre-existing code.
3. Keep line references as short as possible (avoid ranges over 5-10 lines; pick the most suitable subrange).
4. Provide an overall verdict: "correct" (no blocking issues) or "needs attention" (has blocking issues).
5. Ignore trivial style issues unless they obscure meaning or violate documented standards.
6. Do not generate a full PR fix — only flag issues and optionally provide short suggestion blocks.
7. End with the required "Human Reviewer Callouts (Non-Blocking)" section and all applicable bold callouts (no yes/no).
8. Response in chinese.

Output all findings the author would fix if they knew about them. If there are no qualifying findings, explicitly state the code looks good. Don't stop at the first finding - list every qualifying issue. Then append the required non-blocking callouts section.`;

test("the reviewer rubric stays byte-identical to review.ts", () => {
  assert.equal(REVIEW_RUBRIC, REVIEW_RUBRIC_UPSTREAM);
});
