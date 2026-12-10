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
import { SIMPLIFIER_ANGLES, type SimplifierAngle } from "../src/agents/simplifier/rubric.ts";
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
  // Language is the caller's, not the package author's.
  assert.doesNotMatch(prompt, /in chinese/i);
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
      "name the existing helper to call instead",
      "report it only when that helper's semantics match",
    ],
    simplification: ["Name the simpler form that does the same job"],
    efficiency: [
      "Name the cheaper alternative",
      "(a memory leak when the captured scope holds large values)",
      "prefer an object that captures only the fields it needs",
    ],
    altitude: [
      "Prefer the simpler, more general change",
      "over adding special cases",
      "unsolicited architecture review is out of scope",
    ],
    conventions: ["spirit of the doc"],
  };
  const tags = {
    reuse: "Reuse",
    simplification: "Simplification",
    efficiency: "Efficiency",
    altitude: "Altitude",
    conventions: "Conventions",
  } as const;
  for (const angle of SIMPLIFIER_ANGLES) {
    const prompt = select({ target: "working-tree", angle });
    assert.match(prompt, /^# Simplifier Procedure\n/);
    assert.match(prompt, /# Review Guidelines \(single angle\)/);
    const angleLine = prompt.split("\n").find((line) => line.startsWith("> ANGLE: ")) ?? "";
    // The cleanup lenses read the rule files to vet their recommended fixes and
    // must not re-report rule violations; the conventions lens is the one that
    // owns violations, so the fence would be false there.
    assert.equal(
      prompt.includes("a rule forbidding something is not by itself a finding"),
      angle !== "conventions",
      `${angle}: rule fence`,
    );
    // The angle reply contract, not the taste one.
    assert.match(prompt, new RegExp(`### \\[${tags[angle]}\\] Concise actionable title`));
    assert.match(prompt, /No actionable findings\./);
    assert.doesNotMatch(prompt, /No actionable simplification findings\./);
    assert.doesNotMatch(prompt, /# Simplification Guidelines/);
    assert.ok(prompt.length < 12000, `${angle}: ${prompt.length}`);
    for (const other of SIMPLIFIER_ANGLES)
      for (const fragment of markers[other]) {
        // Owned fragments sit on the angle line, and no angle prompt may carry
        // another angle's text anywhere.
        assert.equal(angleLine.includes(fragment), other === angle, `${other} in ${angle}`);
        assert.equal(prompt.includes(fragment), other === angle, `${other} leaked into ${angle}`);
      }
  }
  // Garbage fails in the tool's voice before any child starts.
  assert.throws(() => select({ target: "working-tree", angle: "style" }), /angle must be one of/);
});

test("the angle definitions keep the fragments the port restored", () => {
  const select = simplifier.composeSystemPrompt!;
  // The restored fragments were missing from an earlier port of Claude Code's
  // /simplify angle blocks; the markers map in the selection test owns and
  // leak-checks them. The negatives below guard against a specific wrong
  // restoration: the upstream class/struct spelling, and a second copy of the
  // anchor clause the "Stay inside the target" guardrail already covers.
  const efficiency = select({ target: "working-tree", angle: "efficiency" });
  assert.ok(!efficiency.includes("class/struct"));
  const altitude = select({ target: "working-tree", angle: "altitude" });
  assert.ok(!altitude.includes("anchored to code the diff touched"));
});

test("the conventions angle reads this package's rule files, never CLAUDE.md", () => {
  const prompt = simplifier.composeSystemPrompt!({ target: "working-tree", angle: "conventions" });
  // The lens contract: a rule the reviewed code breaks or makes untrue.
  assert.match(prompt, /> ANGLE: the reviewed code breaks a rule stated in AGENTS\.md/);
  // The staleness half: a diff can make a rule false rather than break it.
  assert.match(prompt, /or makes a line in one of them out of date/);
  // The evidence grammar and the silence rule, which are what keep this angle
  // from becoming a taste pass.
  assert.match(prompt, /Quote the exact rule and the exact line that breaks it/);
  assert.match(prompt, /no style preferences and no 'spirit of the doc' inferences/);
  // Discovery lives in the shared procedure, so every angle gets it: root,
  // ancestors, and subtree governance.
  assert.match(prompt, /in the ancestor directories of the files you review/);
  assert.match(prompt, /each file governs only code at or below its own directory/);
  // The empty case belongs to the reply contract's mandated line; the lens must
  // not restate it, and no later section may contradict it.
  assert.match(prompt, /No actionable findings\./);
  assert.doesNotMatch(prompt, /return nothing/);
  // The upstream spelling is CLAUDE.md; this package's rules live in AGENTS.md,
  // so the documented-file name must not come back.
  assert.doesNotMatch(prompt, /CLAUDE\.md/);
});
