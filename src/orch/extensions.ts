import { realpath, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const MANAGER_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

async function canonical(file: string): Promise<string> {
  return realpath(file).catch(() => path.resolve(file));
}

/** Exclude this manager before executing factories, including installed copies and symlinks. */
async function isManagerExtension(file: string, packageRoot?: string): Promise<boolean> {
  const resolved = await canonical(file);
  if (resolved === (await canonical(MANAGER_ENTRY))) return true;
  // Explicit paths and auto-discovered symlinks may not have package metadata.
  let directory = packageRoot ?? path.dirname(resolved);
  while (true) {
    try {
      const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
      return manifest.name === "pi-subagent-manager";
    } catch {
      const parent = path.dirname(directory);
      if (parent === directory) return false;
      directory = parent;
    }
  }
}

export interface DiscoveredSubagentResources {
  /** Extension entry files, in resolver order, deduplicated by real path. */
  extensions: string[];
  /** Skill files or directories, in resolver order, deduplicated by real path. */
  skills: string[];
}

/**
 * The public ExtensionAPI cannot inspect the main session's resource loader. This is
 * deliberately filesystem/configuration discovery, not exact main-set inheritance: CLI-only
 * and inline extensions are not reloaded, CLI-only skill paths are not inherited, and the
 * main session's own additional paths are invisible here. Missing packages are never installed.
 */
export async function discoverSubagentResources(options: {
  cwd: string;
  agentDir: string;
  projectTrusted: boolean;
}): Promise<DiscoveredSubagentResources> {
  const settingsManager = SettingsManager.create(options.cwd, options.agentDir, {
    projectTrusted: options.projectTrusted,
  });
  const packages = new DefaultPackageManager({ ...options, settingsManager });
  // Pi's resolver includes auto-discovery in <agentDir>/extensions and, when
  // trusted, <cwd>/.pi/extensions: direct .ts/.js files and directory entry points.
  // Reuse it so index/manifest precedence, ignore rules and disabled-resource
  // patterns stay identical to Pi instead of bypassing them with a second scan.
  const resources = await packages.resolve(async () => "skip");
  // Disabled resources are filtered per type: a user who turned a skill off does not
  // want it reappearing in every inheriting child. Dedupe is per type, by real path,
  // because the same package may be reachable through more than one configured path.
  const seen = { extensions: new Set<string>(), skills: new Set<string>() };
  const unique = async (kind: keyof typeof seen, file: string): Promise<string | undefined> => {
    const resolved = await canonical(file);
    if (seen[kind].has(resolved)) return undefined;
    seen[kind].add(resolved);
    return resolved;
  };
  const result: DiscoveredSubagentResources = { extensions: [], skills: [] };
  for (const resource of resources.extensions) {
    if (!resource.enabled || resource.path.startsWith("builtin:")) continue;
    if (await isManagerExtension(resource.path, resource.metadata.packageRoot)) continue;
    const resolved = await unique("extensions", resource.path);
    if (resolved !== undefined) result.extensions.push(resolved);
  }
  for (const resource of resources.skills) {
    if (!resource.enabled) continue;
    const resolved = await unique("skills", resource.path);
    if (resolved !== undefined) result.skills.push(resolved);
  }
  return result;
}

/** Intersect saved selections with current trusted discovery; never load arbitrary saved paths. */
export function selectSubagentExtensions(
  available: string[],
  selection: boolean | readonly string[],
): string[] {
  if (selection === true) return [...available];
  if (selection === false) return [];
  const selected = new Set(selection);
  return available.filter((file) => selected.has(file));
}
