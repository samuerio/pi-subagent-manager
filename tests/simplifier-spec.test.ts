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
} from "../src/agents/specs.ts";
import {
  ANGLE_DEFINITIONS,
  SIMPLIFIER_ANGLES,
  type SimplifierAngle,
} from "../src/agents/simplifier/rubric.ts";
import { AGENT_COLORS } from "../src/prefs/colors.ts";
import { agentTools } from "../src/orch/tools.ts";

const simplifier = getAgentSpec("simplifier");
const spawnTools = agentTools(() => ({}) as any, "/root");

test("the simplifier sits second to last, before the reviewer", () => {
  assert.equal(AGENT_SPECS.at(-2)?.name, "simplifier");
  assert.equal(AGENT_SPECS.at(-1)?.name, "reviewer");
  assert.equal(listAgentSpecs().at(-1)!.name, "reviewer");
  assert.deepEqual(
    spawnToolNames(),
    listAgentSpecs().map((spec) => spawnToolName(spec.name)),
  );
});

test("the simplifier reuses the worker role and its own display tokens", () => {
  assert.equal(simplifier.role, "subagents");
  assert.ok(AGENT_COLORS.includes(simplifier.color as (typeof AGENT_COLORS)[number]));
  assert.match(simplifier.icon ?? "", /^\p{Co}$/u);
  for (const spec of AGENT_SPECS) {
    if (spec.name === "simplifier") continue;
    assert.notEqual(spec.icon, simplifier.icon, spec.name);
    assert.notEqual(spec.color, simplifier.color, spec.name);
  }
});

test("the simplifier is read-only and never delegates", () => {
  const tools = policyToolList(specToolPolicy(simplifier)) ?? [];
  for (const tool of ["read", "bash", "grep", "find", "ls", "agent_update", "agent_pause"])
    assert.ok(tools.includes(tool), tool);
  for (const tool of ["write", "edit"]) assert.equal(tools.includes(tool), false, tool);
  for (const tool of ["agent_wait", "agent_steer", "agent_status", "agent_output", "agent_stop"])
    assert.equal(tools.includes(tool), false, tool);
  for (const spec of AGENT_SPECS)
    assert.equal(tools.includes(spawnToolName(spec.name)), false, spec.name);
});

test("simplifier_spawn swaps task for typed target params", () => {
  const tool = spawnTools.find((candidate) => candidate.name === "simplifier_spawn");
  assert.ok(tool);
  assert.deepEqual(Object.keys((tool.parameters as any).properties).sort(), [
    "angle",
    "description",
    "path",
    "target",
    "targetRef",
    "timeoutMs",
    "wait",
  ]);
  // Not name-branched in tools.ts: the seam lives on the spec.
  assert.ok(simplifier.parameters);
  assert.ok(simplifier.composeTask);
  assert.equal("task" in (tool.parameters as any).properties, false);
  assert.match(tool.description, /Identifies and reports review findings/);
  assert.match(tool.description, /target: working-tree/);
  assert.match(tool.description, /targetRef: main/);
  assert.match(tool.description, /targetRef: abc1234/);
  assert.match(tool.description, /targetRef: src\/orch/);
  // The old prose channel is gone: no extra-instructions invitation either.
  assert.doesNotMatch(tool.description, /Extra lines after the descriptor/);
  assert.doesNotMatch(tool.description, /pr:/i);
  assert.doesNotMatch(tool.description, /Simplifier Procedure/);
  // The angle selector is advertised, with the per-angle coverage nudge.
  assert.match(tool.description, /angle/);
  assert.match(tool.description, /reuse/);
  assert.match(tool.description, /one per angle/);
  // 2400 leaves room for the generated tool-surface line plus the angle
  // selector's documentation (the reviewer's tighter 2100 bound has no angle).
  assert.ok(tool.description.length < 2400, String(tool.description.length));
});

test("the simplifier prompt drops the unreachable descriptor-repair branch", () => {
  const prompt = simplifier.systemPrompt;
  assert.match(prompt, /first line is always a `TARGET:`/);
  assert.doesNotMatch(prompt, /extra instructions from the caller/);
  assert.doesNotMatch(prompt, /when the descriptor is missing/);
});

test("the simplifier prompt carries the procedure before the rubric", () => {
  const prompt = simplifier.systemPrompt;
  assert.match(prompt, /^# Simplifier Procedure\n/);
  for (const heading of [
    "## 1. Parse the target",
    "## 2. Resolve the scope yourself",
    "## 3. Guardrails",
    "## 4. Verify and consolidate findings",
    "## 5. Reply contract",
    "## When the target stays ambiguous",
    "# Simplification Guidelines",
    "## 1. Preserve Functionality",
    "## 2. Apply Project Standards",
    "## 3. Enhance Clarity",
    "## 4. Maintain Balance",
    "## 5. Focus Scope",
  ])
    assert.ok(prompt.includes(heading), heading);
  // Upper bound on the text this package composes. The platform adds the
  // project's context files to the system prompt separately when a spec opts
  // in, so that injection is not counted here.
  assert.ok(prompt.length < 12000, String(prompt.length));
});

test("guardrails and reply contract match how the manager runs a child", () => {
  const prompt = simplifier.systemPrompt;
  for (const fragment of [
    "git status --porcelain",
    "git diff HEAD",
    // The branch recipe is the reviewer's, interpolated from the shared
    // BRANCH_RESOLVE_RECIPE: upstream-first merge-base, no porcelain layering.
    "git rev-parse --abbrev-ref",
    "git merge-base HEAD",
    "never use `git diff <base>`",
    "agent_pause` and ask for the correct base",
    "git show --stat <sha>",
    "AGENTS.md",
    "REVIEW_GUIDELINES.md",
    "agent_pause",
    "Read-only",
    "Behavior stays exact",
    "Never mutate git state",
    "Tests are not the object",
    "One pass",
    "Only your last message is handed back",
    "`agent_update` included",
    "same line or mechanism",
    "Do not invent findings to satisfy a quota",
    "No actionable simplification findings.",
  ])
    assert.ok(prompt.includes(fragment), fragment);
  // The old editor rules existed only to bound writes; the writes are gone.
  assert.doesNotMatch(prompt, /move-extraction only|New files only as move-extraction/);
  assert.doesNotMatch(prompt, /baseline/);
  // The reviewer targets are pull-request shaped or session shaped; neither exists here.
  assert.doesNotMatch(prompt, /current session/);
  assert.doesNotMatch(prompt, /pr:</);
  // One language for every report this agent hands back, and exactly one copy of
  // the rule: it is the prompt's last line, which is also where every angle pass
  // puts it, so a caller never has to ask for a language.
  assert.match(prompt, /Answer in Chinese; keep the category tags in English\.$/);
  assert.equal(prompt.match(/Answer in Chinese/g)?.length, 1, "one copy of the language rule");
  assert.doesNotMatch(prompt, /[Rr]esponse in/);
});

test("the rubric keeps the authored taste sections near-verbatim", () => {
  const prompt = simplifier.systemPrompt;
  for (const fragment of [
    "Never change what the code does - only how it does it",
    "Avoid nested ternary operators",
    "Choose clarity over brevity",
    "Maintain Balance",
    'Prioritize "fewer lines" over readability',
    "Do not modify code. Report findings only.",
  ])
    assert.ok(prompt.includes(fragment), fragment);
});

test("the simplifier selects its system prompt by angle", () => {
  assert.ok(simplifier.composeSystemPrompt);
  const select = simplifier.composeSystemPrompt!;
  // No angle: the combined taste prompt, byte-identical, so existing callers
  // are unaffected.
  assert.equal(select({ target: "working-tree" }), simplifier.systemPrompt);
  assert.equal(select({ target: "branch", targetRef: "main" }), simplifier.systemPrompt);
  // Every fragment that belongs to exactly one lens, so each angle prompt
  // carries its own lens and never the other angles. Tags stay title-case so
  // [Reuse] findings are comparable across callers.
  const markers: Record<SimplifierAngle, readonly string[]> = {
    reuse: [
      "Flag new code that re-implements something the codebase already has",
      "name the existing helper to call instead",
    ],
    simplification: [
      "Flag unnecessary complexity the diff adds",
      "Name the simpler form that does the same job",
    ],
    efficiency: [
      "Flag wasted work the diff introduces",
      "Name the cheaper alternative",
      "(a memory leak when that scope holds large values)",
      "prefer a class/struct that copies only the fields it needs",
    ],
    altitude: [
      "Check that each change fixes the root cause at the right depth",
      "prefer the simpler, more general change",
      "over adding special cases",
    ],
    conventions: ["Find the AGENTS.md files that govern the changed code", "spirit of the doc"],
    comments: [
      "a comment earns its place only through a keep clause",
      "Keep clauses, nothing wider:",
      "are scent, not conviction",
    ],
  };
  const tags = {
    reuse: "Reuse",
    simplification: "Simplification",
    efficiency: "Efficiency",
    altitude: "Altitude",
    conventions: "Conventions",
    comments: "Comments",
  } as const;
  for (const angle of SIMPLIFIER_ANGLES) {
    const prompt = select({ target: "working-tree", angle });
    assert.match(prompt, /^# Simplifier Procedure\n/);
    assert.match(prompt, /# Review Guidelines \(single angle\)/);
    // The angle block runs from the descriptor to the exclusivity sentence; a
    // multi-paragraph definition (conventions) spans blank lines inside it.
    const angleBlock = prompt.slice(
      prompt.indexOf("> ANGLE: "),
      prompt.indexOf("Every finding must sit inside this angle"),
    );
    // The cleanup lenses read the rule files to vet their recommended fixes and
    // must not re-report rule violations; the conventions lens is the one that
    // owns violations, so the fence would be false there.
    assert.equal(
      prompt.includes("a rule forbidding something is not by itself a finding"),
      angle !== "conventions",
      `${angle}: rule fence`,
    );
    // The angle reply contract, not the taste one: reviewer-style prose with
    // the finding's own location first on the title line.
    assert.match(
      prompt,
      new RegExp(
        `### \\[${tags[angle]}\\] \`relative/path/to/file:line\` Concise actionable title`,
      ),
    );
    assert.doesNotMatch(prompt, /- Concrete cost:|- Behavior preservation:/);
    assert.match(prompt, /No actionable findings\./);
    assert.doesNotMatch(prompt, /No actionable simplification findings\./);
    assert.doesNotMatch(prompt, /# Simplification Guidelines/);
    // The same single copy every variant ends with, so the two prompts never
    // disagree about the language of the report.
    assert.match(prompt, /Answer in Chinese; keep the category tags in English\.$/);
    assert.equal(prompt.match(/Answer in Chinese/g)?.length, 1, `${angle}: one copy`);
    assert.ok(prompt.length < 12000, `${angle}: ${prompt.length}`);
    for (const other of SIMPLIFIER_ANGLES)
      for (const fragment of markers[other]) {
        // Owned fragments sit inside the angle block, and no angle prompt may
        // carry another angle's text anywhere.
        assert.equal(angleBlock.includes(fragment), other === angle, `${other} in ${angle}`);
        assert.equal(prompt.includes(fragment), other === angle, `${other} leaked into ${angle}`);
      }
  }
  // Both passes share the one prose reply shape; the taste pass just uses the
  // Category placeholder and its own vocabulary and sentinel.
  const taste = select({ target: "working-tree" });
  assert.match(taste, /### \[Category\] `relative\/path\/to\/file:line` Concise actionable title/);
  assert.doesNotMatch(taste, /- Concrete cost:|- Behavior preservation:/);
  assert.doesNotMatch(taste, /- Summary:|- Evidence:|- Recommended fix:/);
  assert.match(
    taste,
    /- (Reuse|Complexity|Redundancy|Readability|Consistency|Abstraction|Documentation)/,
  );
  assert.match(taste, /No actionable simplification findings\./);
  // Garbage fails in the tool's voice before any child starts.
  assert.throws(() => select({ target: "working-tree", angle: "style" }), /angle must be one of/);
});

/**
 * Claude Code upstream, verbatim, with only two edits applied.
 *
 * Cleanup angles: the /simplify skill's angle blocks, ccVersion 2.1.154 (edited
 * 2.1.216), rendered text from
 * https://raw.githubusercontent.com/asgeirtj/system_prompts_leaks/main/Anthropic/claude-code/skills/simplify/SKILL.md
 *
 * Conventions: skill-code-review-conventions-dimension.md, ccVersion 2.1.329,
 * from
 * https://raw.githubusercontent.com/Piebald-AI/claude-code-system-prompts/main/system-prompts/skill-code-review-conventions-dimension.md
 *
 * D1 (all five): CLAUDE.md -> AGENTS.md, CLAUDE.local.md -> AGENTS.override.md,
 *    ~/.claude/CLAUDE.md -> ~/.pi/agent/AGENTS.md. Upstream's per-directory
 *    shadowing rule is kept: pi's loader also picks one file per directory,
 *    with the same precedence.
 * D2 (conventions): "return nothing for this angle" -> "report no findings for
 *    this angle". Each angle child is its own process, so the parent can tell
 *    "nothing found" from "the child died" only by an exact sentinel; upstream
 *    orchestrates in-process, where an empty return is self-evident.
 *
 * Editing these strings changes the contract; it is not a wording refinement.
 */
const UPSTREAM_ANGLE_TEXT: Record<Exclude<SimplifierAngle, "comments">, string> = {
  reuse:
    "Flag new code that re-implements something the codebase already has — Grep shared/utility modules and files adjacent to the change, and name the existing helper to call instead.",
  simplification:
    "Flag unnecessary complexity the diff adds: redundant or derivable state, copy-paste with slight variation, deep nesting, dead code left behind. Name the simpler form that does the same job.",
  efficiency:
    "Flag wasted work the diff introduces: redundant computation or repeated I/O, independent operations run sequentially, blocking work added to startup or hot paths. Also flag long-lived objects built from closures or captured environments — they keep the entire enclosing scope alive for the object's lifetime (a memory leak when that scope holds large values); prefer a class/struct that copies only the fields it needs. Name the cheaper alternative.",
  altitude:
    "Check that each change fixes the root cause at the right depth rather than patching a symptom with a fragile bandaid. Special cases layered on shared infrastructure are a sign the fix isn't deep enough — prefer the simpler, more general change to the underlying mechanism over adding special cases, and name that change.",
  conventions:
    "Find the AGENTS.md files that govern the changed code: the repo-root AGENTS.md, plus any AGENTS.md or AGENTS.override.md in a directory that is an ancestor of a changed file (a directory's AGENTS.md only applies to files at or below it). Search for them in a command of its own, not on the `git diff` line, with every pattern quoted. Read each one that exists. The user-level ~/.pi/agent/AGENTS.md governs too, but take it only from your context, where the session puts it if it exists: if it isn't shown there, skip it, and never search for it, list it or read it. Then check the diff for clear violations of the rules these files state.\n\nOnly flag a violation when you can quote the exact rule and the exact line that breaks it — no style preferences, no vague \"spirit of the doc\" inferences. In the finding, name the AGENTS.md path and quote the rule so the report can cite it. If no AGENTS.md applies, report no findings for this angle.",
};

test("every upstream angle body stays verbatim upstream text", () => {
  const upstream = SIMPLIFIER_ANGLES.filter((angle) => angle !== "comments");
  assert.equal(upstream.length, Object.keys(UPSTREAM_ANGLE_TEXT).length);
  for (const angle of upstream)
    assert.equal(
      ANGLE_DEFINITIONS[angle],
      UPSTREAM_ANGLE_TEXT[angle as keyof typeof UPSTREAM_ANGLE_TEXT],
      angle,
    );
});

/**
 * The one authored angle, pinned here rather than upstream: poteto's pstack
 * comment-sicko rubric, cut to this package's vocabulary (no quota, no
 * rearchitecture escalation, no provenance clause). Editing the definition
 * means editing this pin.
 */
const AUTHORED_COMMENT_TEXT = [
  "The code is the explanation: a comment earns its place only through a keep clause, and when you are not sure a clause applies, the comment dies. A comment that fits no clause is a finding even when it sounds valuable.",
  [
    "Keep clauses, nothing wider:",
    "- legal or license headers",
    "- non-obvious behavior forced by an external dependency, platform, vendor or protocol this repository cannot reshape",
    "- `prettier-ignore` or a lint suppression whose rule is faulty, pedantic or style-only",
    "- doc comments that define a public API contract (the exported surface callers outside this repository code against)",
    "- a pointer to an issue, RFC or spec for a constraint the code cannot express; the pointer only, never an explanation in prose",
  ].join("\n"),
  "A surprise in our own code is not a keep clause: report the comment and the smallest local rename, extraction or type change that makes the behavior self-evident. A rearchitecture is another lens's finding, not this one's.",
  '"IMPORTANT", "do not remove", "too risky", "fine for now" and their long justifications are scent, not conviction. Read the nearby code first: a constraint no code, test or type backs is a finding.',
  "Suppressions (`eslint-disable`, `@ts-ignore`, `@ts-expect-error`) are ruled on before the comment is: look the rule up, and when it guards real behavior, report the suppression and the smallest change to the symbol that removes the need for it.",
  "Recommended fix: delete the comment. When it carried a constraint worth keeping, encode it as a type, assertion, constant name or test first, but only when that is cheap and local; suggest a repository-wide lint rule only when the same shape recurs. Behavior preservation: the behavior the comment described, which code, tests and types must keep carrying once it is gone.",
].join("\n\n");

test("the comments angle body is the authored text", () => {
  assert.equal(ANGLE_DEFINITIONS.comments, AUTHORED_COMMENT_TEXT);
});

test("both passes carry one comment stance and no keep-the-why escape", () => {
  const taste = simplifier.systemPrompt;
  const angle = simplifier.composeSystemPrompt!({ target: "working-tree", angle: "comments" });
  for (const prompt of [taste, angle]) {
    assert.match(prompt, /a comment earns its place only through a keep clause/);
    assert.match(prompt, /a lint suppression whose rule is faulty, pedantic or style-only/);
    // The old taste-rubric escape hatch: a comment that explained "why" won
    // over the delete stance, which is the contradiction this stance removes.
    assert.doesNotMatch(prompt, /why-information/);
  }
});
test("the conventions angle reads this package's rule files, never CLAUDE.md", () => {
  const prompt = simplifier.composeSystemPrompt!({ target: "working-tree", angle: "conventions" });
  // The lens contract: a rule the reviewed code breaks or makes untrue.
  assert.match(prompt, /> ANGLE: Find the AGENTS\.md files that govern the changed code/);
  // D1: upstream's per-directory files, renamed to this package's.
  assert.match(prompt, /any AGENTS\.md or AGENTS\.override\.md/);
  assert.match(prompt, /~\/\.pi\/agent\/AGENTS\.md/);
  // The evidence grammar and the silence rule, which are what keep this angle
  // from becoming a taste pass.
  assert.match(prompt, /quote the exact rule and the exact line that breaks it/);
  assert.match(prompt, /no style preferences, no vague "spirit of the doc" inferences/);
  // Discovery lives in the shared procedure, so every angle gets it: root,
  // ancestors, and subtree governance.
  assert.match(prompt, /in the ancestor directories of the files you review/);
  assert.match(prompt, /each file governs only code at or below its own directory/);
  // The empty case belongs to the reply contract's mandated line; the lens must
  // not contradict it, which is why D2 rewrote upstream's "return nothing".
  assert.match(prompt, /No actionable findings\./);
  assert.doesNotMatch(prompt, /return nothing/);
  // The upstream spelling is CLAUDE.md; this package's rules live in AGENTS.md,
  // so the documented-file name must not come back.
  assert.doesNotMatch(prompt, /CLAUDE\.md/);
  // The global file has exactly one governing instruction: the angle's "take it
  // only from your context, never search or read it". A shared "never trust a
  // preloaded copy, read it yourself" would contradict that about the same file,
  // and the two outcomes it allows are both wrong: a disk read breaks the angle,
  // and an over-generalised distrust drops the global rules silently.
  assert.match(prompt, /take it only from your context/);
  assert.doesNotMatch(prompt, /Never trust a preloaded or inherited copy/);
});
