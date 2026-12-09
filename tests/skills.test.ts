import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { EMPTY_INHERITED_SKILLS, pickInheritedSkills } from "../src/orch/skills.ts";

/** One skill directory whose frontmatter name is independent of the directory name. */
async function skill(root: string, dir: string, name: string): Promise<string> {
  const base = path.join(root, dir);
  await mkdir(base, { recursive: true });
  await writeFile(
    path.join(base, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${name} fixture\n---\n\n# ${name}\n`,
  );
  return base;
}

async function scratch(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-subagent-skills-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("pickInheritedSkills returns nothing when the spec inherits nothing", async (t) => {
  const root = await scratch(t);
  const discovered = [await skill(root, "alpha-dir", "alpha")];
  const options = { discovered, cwd: root, agentDir: path.join(root, "agent") };
  const empty = EMPTY_INHERITED_SKILLS;
  assert.deepEqual(pickInheritedSkills({ ...options, selection: undefined }), empty);
  assert.deepEqual(pickInheritedSkills({ ...options, selection: false }), empty);
  assert.deepEqual(pickInheritedSkills({ ...options, selection: [] }), empty);
});

test("pickInheritedSkills loads every discovered skill for selection true", async (t) => {
  const root = await scratch(t);
  const first = await skill(root, "first", "alpha");
  const second = await skill(root, "second", "beta");
  const picked = pickInheritedSkills({
    selection: true,
    discovered: [first, second],
    cwd: root,
    agentDir: path.join(root, "agent"),
  });
  assert.deepEqual(picked.paths, [first, second]);
  assert.deepEqual(picked.missing, []);
});

test("pickInheritedSkills matches by frontmatter name and returns the skill file", async (t) => {
  const root = await scratch(t);
  // Directory name deliberately differs from the skill name.
  const alpha = await skill(root, "dir-name", "alpha");
  await skill(root, "beta", "beta");
  const picked = pickInheritedSkills({
    selection: ["alpha"],
    discovered: [alpha, path.join(root, "beta")],
    cwd: root,
    agentDir: path.join(root, "agent"),
  });
  assert.deepEqual(picked.paths, [path.join(alpha, "SKILL.md")]);
  assert.deepEqual(picked.missing, []);
  assert.deepEqual(picked.shadowed, []);
});

test("pickInheritedSkills reports names the main session does not provide", async (t) => {
  const root = await scratch(t);
  const alpha = await skill(root, "alpha", "alpha");
  const picked = pickInheritedSkills({
    selection: ["alpha", "missing-one"],
    discovered: [alpha],
    cwd: root,
    agentDir: path.join(root, "agent"),
  });
  assert.deepEqual(picked.paths, [path.join(alpha, "SKILL.md")]);
  assert.deepEqual(picked.missing, ["missing-one"]);
});

test("pickInheritedSkills reports a name the spec already ships, and drops the copy", async (t) => {
  const root = await scratch(t);
  const own = await skill(root, "bundled", "alpha");
  const inherited = await skill(root, "installed", "alpha");
  const picked = pickInheritedSkills({
    selection: ["alpha"],
    discovered: [inherited],
    additionalSkillPaths: [own],
    cwd: root,
    agentDir: path.join(root, "agent"),
  });
  assert.deepEqual(picked.paths, []);
  assert.deepEqual(picked.shadowed, ["alpha"]);
  assert.deepEqual(picked.missing, []);
});

test("pickInheritedSkills does not report a spec-provided name as missing", async (t) => {
  const root = await scratch(t);
  const own = await skill(root, "bundled", "alpha");
  const picked = pickInheritedSkills({
    selection: ["alpha"],
    discovered: [],
    additionalSkillPaths: [own],
    cwd: root,
    agentDir: path.join(root, "agent"),
  });
  // The child still has the skill through the spec's own path; nothing to inherit.
  assert.deepEqual(picked, EMPTY_INHERITED_SKILLS);
});

test("pickInheritedSkills surfaces load warnings only when a name is missing", async (t) => {
  const root = await scratch(t);
  const alpha = await skill(root, "alpha", "alpha");
  // A SKILL.md without a description is dropped by pi's loader with a warning, which
  // would otherwise look identical to a skill nobody provides.
  const broken = path.join(root, "broken");
  await mkdir(broken, { recursive: true });
  await writeFile(path.join(broken, "SKILL.md"), "---\nname: broken\n---\n\n# broken\n");
  const options = { discovered: [alpha, broken], cwd: root, agentDir: path.join(root, "agent") };

  const healthy = pickInheritedSkills({ ...options, selection: ["alpha"] });
  assert.deepEqual(healthy.warnings, []);

  const gap = pickInheritedSkills({ ...options, selection: ["alpha", "missing-one"] });
  assert.deepEqual(gap.missing, ["missing-one"]);
  assert.equal(gap.warnings.length, 1);
  assert.match(gap.warnings[0], /description/);
  assert.match(gap.warnings[0], /broken[\\/]?SKILL\.md/);
});
