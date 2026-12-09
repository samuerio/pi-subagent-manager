import { loadSkills } from "@earendil-works/pi-coding-agent";

export interface InheritedSkills {
  /** Skill files to add to the child's loader, in whitelist order. */
  paths: string[];
  /** Whitelisted names the main session's discovery does not provide. */
  missing: string[];
  /** Whitelisted names the spec already ships itself, so inheritance is a no-op. */
  shadowed: string[];
  /**
   * Validation failures from the inherited load pass, as `message (path)`. Pi drops a
   * skill whose SKILL.md cannot be read or lacks a description, so without these a
   * broken skill reads exactly like an absent one.
   */
  warnings: string[];
}

export const EMPTY_INHERITED_SKILLS: InheritedSkills = {
  paths: [],
  missing: [],
  shadowed: [],
  warnings: [],
};

/**
 * Resolve `AgentSpec.inheritSkills` against the main session's discovered skill paths.
 *
 * `discovered` holds files and directories from the resolver, so a name whitelist has to
 * load them before it can match: Pi identifies skills by their frontmatter `name`, never by
 * the directory name. Paths are returned as files rather than directories because
 * `loadSkillsFromDir` recurses, and a directory would drag in sibling skills the whitelist
 * never asked for.
 */
export function pickInheritedSkills(options: {
  selection: boolean | readonly string[] | undefined;
  discovered: readonly string[];
  /** The spec's own paths; used only to detect names it already provides. */
  additionalSkillPaths?: readonly string[];
  cwd: string;
  agentDir: string;
}): InheritedSkills {
  const selection = options.selection;
  if (selection === true) return { ...EMPTY_INHERITED_SKILLS, paths: [...options.discovered] };
  if (!Array.isArray(selection) || selection.length === 0) return EMPTY_INHERITED_SKILLS;

  // Pi's own name precedence applies inside one call: first occurrence wins.
  const load = (
    skillPaths: readonly string[],
  ): { files: Map<string, string>; warnings: string[] } => {
    if (skillPaths.length === 0) return { files: new Map(), warnings: [] };
    const { skills, diagnostics } = loadSkills({
      cwd: options.cwd,
      agentDir: options.agentDir,
      skillPaths: [...skillPaths],
      includeDefaults: false,
    });
    return {
      files: new Map(skills.map((skill) => [skill.name, skill.filePath])),
      warnings: diagnostics.map((entry) =>
        entry.path === undefined ? entry.message : `${entry.message} (${entry.path})`,
      ),
    };
  };

  const own = load(options.additionalSkillPaths ?? []).files;
  const inherited = load(options.discovered);
  const paths: string[] = [];
  const missing: string[] = [];
  const shadowed: string[] = [];
  for (const name of new Set(selection)) {
    const file = inherited.files.get(name);
    if (file === undefined) {
      // A spec-provided copy still satisfies the child when discovery lacks the name.
      if (!own.has(name)) missing.push(name);
      continue;
    }
    if (own.has(name)) {
      shadowed.push(name);
      continue;
    }
    paths.push(file);
  }
  // Warnings only matter when a name is actually missing; a broken unrelated skill must
  // not turn every spawn into a stream of diagnostics.
  return { paths, missing, shadowed, warnings: missing.length > 0 ? inherited.warnings : [] };
}
