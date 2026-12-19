# Settings

Open with `/agents` (or `/agents settings`). Save with **Ctrl+S**. Changes apply immediately and never cancel running work.

## Files

| Scope   | Path                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------- |
| Global  | `<pi-agent-dir>/subagent-manager/settings.json` (normally `~/.pi/agent/subagent-manager/settings.json`) |
| Project | `<cwd>/.pi/agent/subagent-manager/settings.json` — trusted projects only; overrides global              |

All keys are optional. Defaults:

```json
{
  "subagentMode": "opportunistic",
  "widgetMode": "full",
  "nerdFontIcons": false,
  "loaderStyle": "circle",
  "finalRecap": false,
  "subagentExtensions": false,
  "checklistIntegration": false,
  "housekeepingEnabled": false,
  "housekeepingModel": "",
  "maxLevels": 3,
  "maxConcurrent": 16,
  "maxThreads": 64
}
```

Unknown keys, bad values and symlinked paths produce warnings. An invalid file is ignored as a whole; the previous layer (or defaults) stays in effect.

Other packages' settings (e.g. `.pi/subagents.json`) are never read here.

---

## Subagent Mode (`subagentMode`)

How much the main model is encouraged to delegate.

| Option                    | What it does                                                                                           | Use when                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `off`                     | Hides subagent tools; injects no guidance. Widget and notifications are hidden. `/agents` still works. | You want plain pi for a while, without uninstalling.             |
| `opportunistic` (default) | Tools on. Main model delegates only parallelizable or very large tasks; otherwise works directly.      | Everyday use.                                                    |
| `orchestration`           | Tools on. `/root` delegates **all** execution and only coordinates and synthesizes.                    | Big multi-part tasks where you want the main context kept clean. |

- Orchestration is a prompt policy, not a tool restriction. Workers don't inherit the root-only rule.

## Status Widget (`widgetMode`)

Controls the subagent status display above the input box. Choose **Status Widget** in `/agents` settings and save with **Ctrl+S**.

| Option           | Display                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `full` (default) | A compact tree with one row per agent, task/state, metrics and navigation hints.                                                |
| `minimal`        | One line of theme-colored status counts plus cumulative input `↑` / output `↓` tokens for agents currently starting or running. |

Minimal mode groups starting agents with running agents and excludes the main conversation. Token totals exclude completed, stopped, failed and paused agents. The fullscreen tree remains available via `/agents tree` in either mode. Arrow keys at the draft edge walk a fixed line: **tree ← full ← minimal**. With **Full** configured, all three states are reachable: **Right (→)** at the end of the main draft (or in an empty input) collapses full to the one-line minimal view for this session only, without saving preferences; **Left (←)** at the start of the draft first returns minimal to full, and from full opens the tree (only while agents are starting or running). With **Minimal** configured the line is just **tree ← minimal**: Left opens the tree, and Right does nothing because minimal is already the right edge. In the fullscreen tree, **Right** on a leaf row (after folds and descents are exhausted) closes the tree and returns to the widget (full, or minimal if configured). Session startup/switch/reload restores the configured mode.

## [lab] Nerd Font icons (`nerdFontIcons`)

Experimental rows carry a literal **[lab]** prefix in the row label, and their help starts with “Experimental:”. Provenance dots render before the label. **[lab] Nerd Font icons** is an on/off toggle, **off by default**. Enable it in `/agents` and save with **Ctrl+S**, or set `"nerdFontIcons": true` in your settings file. Configure a [Nerd Font](https://www.nerdfonts.com/) in your terminal first; unsupported fonts may show boxes or incorrect glyphs. The extension does not install or detect fonts.

When enabled, an agent’s optional `icon` appears before its readable name in the full widget, thread browsers, live watcher header. Starting/running agents show the selected loader **before the original role icon**, never replacing it. Completed, paused, failed, and stopped agents show that loader family's corresponding static state icon before the role icon. Agents without a configured role icon still show their loader/state indicator. The one-line minimal widget uses the same family's indicators for aggregate status counts. Turning the setting off hides role icons without removing configured icons; portable loaders remain visible; RPC output keeps state indicators static. Saved settings apply immediately to newly rendered widgets and dialogs.

Each built-in agent has a [role-specific icon](default-agents.md#nerd-font-icons), defined next to its other fields in `src/agents/specs.ts`. Retained threads keep the icon from their saved definition.

## [lab] Loader style (`loaderStyle`)

Choose a loader in `/agents` settings and save with **Ctrl+S**, or set `loaderStyle` in your settings file:

| Style       | Setting                  | Running frames      | Requires Nerd Font               |
| ----------- | ------------------------ | ------------------- | -------------------------------- |
| Circle      | `circle` (saved default) | Circle slices       | Yes                              |
| Braille     | `braille`                | ⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏ | No (standard Unicode, not ASCII) |
| Hourglass   | `hourglass`              | Hourglass stages    | Yes                              |
| ASCII       | `ascii`                  | `\| / - \\`         | No                               |
| ASCII Star  | `ascii-star`             | `+ x *`             | No                               |
| ASCII Pulse | `ascii-pulse`            | `= * -`             | No                               |

With **[lab] Nerd Font icons** off, the picker shows only Braille and ASCII palettes. With it on, all palettes are available. Saved Circle/Hourglass preferences render as ASCII while Nerd Fonts are off, without changing the saved preference. ASCII palettes use `+`, `=`, `!`, and `#` for completed, paused, failed, and stopped states. The compact ASCII animations are inspired by [cli-spinners](https://github.com/sindresorhus/cli-spinners/blob/main/spinners.json) (`line`, `star2`, and `toggle13`).

The Labs preview shows every family's running animation frames and completed, paused, failed, and stopped icons, so you can compare all states before choosing. Starting uses the running animation. State indicators precede the role icon when role icons are enabled; the selected family also applies to the minimal widget's counts. In non-animated output, active agents use the family's first frame.

## Cost accounting

Each agent row (spawn tool result, Agents widget, `/agents tree`) shows that agent's estimated USD cost, including cache reads and writes, when the provider reports it. Running costs accumulate live in the row; completion, pause, stop, or failure settles them. Resuming, reloading, navigating branches, or reaping agents does not lose a thread's settled total, and nested agents' costs are counted once. These totals do not change Pi's native session statistics.

## [lab] Subagent extensions (`subagentExtensions`)

Experimental per-extension chooser, **none enabled by default**. Open **[lab] Subagent extensions** in `/agents settings`. Use ↑/↓ or Tab to navigate, Space/Enter to toggle each extension, and Esc/Back to return. Then **Save and apply** (Ctrl+S) in the outer settings dialog; outer Cancel discards edits. Full paths appear in row help so identically named extensions can be distinguished.

`subagentExtensions` accepts an array of canonical absolute extension file paths, for example `"subagentExtensions": ["/home/me/.pi/agent/extensions/example.ts"]`. The selected set is persisted in the existing Global/Current Project settings layer. Legacy `true` still means all discoverable extensions and `false` means none; opening and closing the chooser converts that value to an explicit draft selection, persisted only on Save and apply. Newly discovered extensions are not automatically enabled after an explicit selection is saved. Saved paths that are no longer discoverable are shown as **Unavailable**, can be toggled off, and never load.

The chooser includes **auto-discovered files**, not just paths listed in `settings.json` or packages:

- `<agentDir>/extensions/*.ts` and `*.js` (normally `~/.pi/agent/extensions/foo.ts`). The existing Pi `getAgentDir()` resolution honors `PI_CODING_AGENT_DIR`; no home-directory path is hard-coded.
- Immediate subdirectories with `index.ts` or `index.js` entry points (`index.ts` takes precedence), or Pi package-manifest extension entries. This is not an unrestricted recursive scan.
- The same auto-discovery under `<cwd>/.pi/extensions`, **only for trusted projects**.

Discovery uses Pi's own resource resolver, keeping its ignore rules, directory/manifest entry-point precedence and disabled-extension patterns. Standalone files need no package manifest or explicit settings entry. This manager is always excluded, including symlinks to it.

When a subagent session opens, it reloads only selected, currently enabled extension files from user auto-discovery/configuration and, only when the main project is trusted, project auto-discovery/configuration. Pi package resource filters and disabled-extension settings are respected; missing packages are skipped, never installed. This manager is excluded to avoid starting a second subagent manager inside each child. Each factory receives a child-local runtime and its hooks run against that child's session. Reloaded extension tools take precedence over inherited main-session bridges, including tools registered on `session_start`; tool filtering still applies. Other inherited tools keep their existing bridges.

**Fork threads ignore this setting.** Relative-path children are true forks that must declare the parent's tool set byte-identically for prompt-cache reuse, so the selection is force-disabled there and a diagnostic notes the override; the setting still applies to fresh independent roots.

**This is filesystem/configuration discovery, not exact main-session inheritance. Bugs and unintended consequences are possible.** Read [subagent extension limitations](subagent-extension-limitations.md) before enabling it: the guide covers excluded extensions, configuration drift, `input` hook bypasses, shared side effects, non-interactive UI, and main-session tool bridges.

Save and apply affects newly opened sessions, including retained sessions reopened after reload. Already-open agents keep their extension runtime until disposed. The main agent's extensions and tool set are not changed. Leave all extensions unselected unless your extensions are safe to run across separate sessions.

## [lab] Checklist integration (`checklistIntegration`)

Experimental on/off toggle, **off by default**, for use with [pi-checklist](https://github.com/championswimmer/pi-checklist) 3.0.0 or later. The row is always shown in `/agents settings`; it is muted and cannot be turned **On** unless all of these hold right now:

- the `checklist_create`, `checklist_read` and `checklist_update` tools are loaded, active, and registered from one real `pi-checklist` package whose `package.json` version is `3.x.y` or later (prereleases, look-alikes and unreadable manifests are rejected);
- pi-checklist's task **meta** is enabled in the current session (`/checklist settings meta`; turn it off with `/checklist settings no-meta`).

Eligibility is rechecked when the menu renders, when you toggle, when you save, and before every main-agent turn. A saved **On** stays stored but is shown as inactive while requirements are unmet, and you can always turn it **Off**.

When the setting is on, eligible, and Subagent Mode is not Off, the main agent's system prompt gains a short section explaining how to tag which agent works on each checklist task with a flat meta object such as `meta: { agent: "/root/task-slug" }` (limits: 10 keys, keys ≤40 characters, string values ≤200 characters). In **Orchestration** mode the section also states that the main agent **must** use `checklist_create`, `checklist_read` and `checklist_update` to track its work; in **Opportunistic** mode checklist use stays optional. Subagent (worker) prompts are not changed.

pi-checklist exposes no runtime API, events or version query, so this is a source-backed adapter: identity and version come from the checklist tools' registration origin and owning `package.json`, and the current meta state mirrors pi-checklist's own rule (global `pi-checklist.json` preference, else the latest branch snapshot, else off) at session start/tree navigation, then follows meta changes made in this session. Another session editing the global preference does not change this session until it reloads or navigates. Anything unrecognized fails closed (guidance is not added). `meta.agent` is this extension's convention, not part of pi-checklist's API. With **Enable subagent extensions**, child sessions may load their own checklist state separate from the main agent's.

## [lab] Final Recap (`finalRecap`)

**[lab] Final Recap** is an experimental on/off toggle, **off by default**. Enable it in `/agents` and save with **Ctrl+S**, or set `"finalRecap": true` in your settings file.

When detached agents finish or fail and the main agent is idle, their results are sent back to the main agent. It collects results and continues any unfinished work; only when the overall task is complete does it give a final recap. The response stays in the main thread, so child notifications do not become the final visible message. Progress updates do not trigger turns, and active main-agent work is not interrupted. **Subagent Mode Off** suppresses automatic turns even if this setting is enabled.

With Final Recap on, async completion events no longer wake the main agent one by one; the completion/continuation turn starts once every outstanding async agent has reported, including nested descendants. Reporting timers need not expire: completion cancels them and reevaluates batch readiness immediately. Spawn-timeout events still wake the main agent; a timeout wake and a ready completion batch are coalesced into one turn.

The scheduler retains pending notifications while the main agent is busy (including compaction), then retries once it is idle. A single turn reservation prevents duplicate wakes. Session switches and shutdown cancel scheduled delivery; completed batch IDs are persisted to avoid replaying consumed results. See the [asynchronous lifecycle flow and timing diagrams](async-lifecycle.md) for sibling completion, nested agents, timeout coalescing, and follow-up work.

**Enabling Final Recap may cause extra model turns and uses more tokens and context.** Leave it off if you prefer to inspect results manually in `/agents tree` or request a summary yourself.

## [lab] Housekeeping model (`housekeepingEnabled`, `housekeepingModel`)

Experimental, **off by default**. A small model of your choice writes a **one-line summary of what each running agent is doing right now**, shown in the fullscreen tree (`/agents tree`) in place of the raw tool-call line (for example `Running the auth unit tests` instead of `Tool: bash`) and in the full status widget in place of the task.

Open **[lab] Housekeeping model** in `/agents settings` and set two things, then save with **Ctrl+S**:

| Key                   | Meaning                                                          |
| --------------------- | ---------------------------------------------------------------- |
| `housekeepingEnabled` | The opt-in toggle (`false` by default).                          |
| `housekeepingModel`   | `provider/model-id` of the housekeeping model, or `""` for none. |

Pick the model in the dialog's searchable picker. It lists **scoped models first** (the main session's `/scoped-models`), then **every other available model** (any model with working credentials). A small, fast, inexpensive model is usually enough. Turning **Summaries** Off keeps the chosen model for later; **No model** clears it. Both keys follow the normal Global / Current Project layering, and the dots show where each is saved.

**What it does**

- After an agent's tool or text activity, the agent's task and its last few activity lines (tool names, a short single-line argument snippet such as a command or path, and assistant text) are sent to the housekeeping model, which replies with a single line of at most 80 characters.
- A nonblank summary is shown only while the agent is **starting or running**. Without one, or after completion, failure, pause or stop, the tree shows the original status (or task if empty) and the full status widget shows the task as before. The minimal count-only widget and live agent view are unchanged. The original status stays available on the thread (`agent_status` returns both `status` and `summary`).
- An explicit `agent_update` progress message or pause reason replaces the summary until fresh activity arrives.
- Summaries are display-only and live-only: they are never written to the session registry, restored after a reload, or counted in cost totals.

**Never worse than off.** If the feature is disabled, no model is selected, the model is unknown, lacks credentials, or the request fails, times out or returns nothing usable, agents show exactly the status they would show without the feature. The first failure after you change settings or switch sessions produces one warning; failed calls then back off and stop for that run after three consecutive failures. Subagent Mode **Off** also turns it off.

**Throttling.** Each agent has at most one housekeeping call in flight and at most one every 10 seconds (activity during a call is coalesced into the next one, after a 1.5 s quiet period), with exponential backoff after failures. At most two calls run at once across all agents, each times out after 20 seconds, and a call is cancelled — and a late answer discarded — when the agent settles or restarts, the toggle or model changes, or the session changes.

**Privacy and cost.** The housekeeping model sees each agent's task and recent activity text, including command and path snippets, so choose a provider you are comfortable sending that to. Calls use extra tokens at that model's price. Reported usage (including failed, cancelled, or discarded answers) is recorded in the main session as native `usage` entries, contributing to Pi's session totals only; it never lands in any agent row's cost. Extensions such as pi-stats display the actual response model as `provider/model (subagent-manager)`. These accounting entries contain no task, prompt, tool arguments, or summary text and do not enter the model's conversation context.

## Model routing (`roles` in `modes.json`)

Agents do not choose models. Each built-in agent names a role, and the active mode in `modes.json`
pins that role. Mode management is built in: `/mode` (and `ctrl+shift+m` to pick, `ctrl+space` to
cycle) switches, stores, creates, renames and deletes modes, and edits each role pin through the
model picker; the editor border carries the active mode label and a mode-colored border. A project
`.pi/modes.json` wins over the global file. The former dotfiles `prompt-editor` extension is
superseded: remove it from your extensions, otherwise it re-takes the single custom-editor slot,
disables subagent tree navigation, and renames this command to `/mode:1`/`/mode:2`.

| Role        | Serves                                                                                |
| ----------- | ------------------------------------------------------------------------------------- |
| `oracle`    | `oracle_spawn`                                                                        |
| `subagents` | `task_spawn`, `finder_spawn`, `librarian_spawn`, `simplifier_spawn`, `reviewer_spawn` |

```json
{
  "currentMode": "default",
  "modes": {
    "default": {
      "roles": {
        "oracle": {
          "provider": "anthropic",
          "modelId": "claude-sonnet-5",
          "thinkingLevel": "high"
        },
        "subagents": {
          "provider": "deepseek",
          "modelId": "deepseek-flash",
          "thinkingLevel": "medium"
        }
      }
    }
  }
}
```

- A project `.pi/modes.json` overrides the global `<pi-agent-dir>/modes.json`.
- A missing file, mode, role, or field is a hard error: the spawn fails with a message naming
  `modes.json` and the missing piece. There is no fallback to the parent model or to the main session.
- Thinking levels come from the pin too; a non-reasoning model clamps `thinkingLevel` to its
  supported level.
- Switching modes affects newly started and resumed agents. An already-running agent keeps the model
  it started with, and steering never re-routes it.

## Tool policy (`tools` and `disallowedTools` in the spec)

Two fields describe what a child may run, and both describe the same thing: the main session's tool
set. There is no third bucket, so every decision the child's surface makes is one of these two.
`src/agents/specs.ts` exports the resolver (`specToolPolicy`, `toolSelection`, `resolveAgentTools`)
so the prose cannot drift from the policy.

They are mutually exclusive in intent: **when a spec writes both, the blacklist takes over and
`tools` is ignored**, and the spawn reports that with an info diagnostic. An absent or empty `tools`
was never describing anything, so it does not trigger one. An empty `disallowedTools: []` is not a
blacklist either: it excludes nothing, settles no direction, and is exactly equivalent to omitting
the field, so it triggers nothing.

- `tools` describes the set by inclusion. **`true` allows the whole set**: the child gets the tools
  the main session currently exposes, plus this build's builtins whatever the root's mode hides. A
  list keeps only those names that the main session actually exposes, in the spec's order; naming a
  tool the main session never activated inherits nothing. **An absent `tools` allows nothing**, and
  so does `[]`: the two are the same policy, so a saved definition can round-trip through JSON
  without a dropped key silently changing what the agent may run.
- `disallowedTools` describes the same set by exclusion: the child gets the whole set minus these
  names. It is what a spec uses when it wants "everything except these" instead of an exhaustive
  list, and it needs no `tools` companion because a non-empty blacklist is what settles the
  direction. The empty array is not a blacklist: `{ disallowedTools: [] }` on its own allows
  nothing, the same fail-closed answer an absent `tools` gives, rather than quietly opening the
  whole set to a list that a computation happened to leave empty.
- Declaration order: the main session's host order, or the spec's order under a whitelist.
- Three sets exist and only two of them are layered: the **declaration** a model sees and the
  **registry** the session accepts are the same list, so a name the model cannot see cannot be
  reached through `codemode`/`tool_search` either. Only **execution** narrows further, through the
  `tool_call` gate. On a fresh root the three coincide; on a fork execution is a subset of the
  declared-and-registered set, and the difference is exactly what `tools`/`disallowedTools` removed.
- The report verbs (`agent_update`, `agent_pause`) are ordinary pool members, because every child's
  locals carry them: a blacklist spec keeps them for free, a whitelist spec has to list them like any
  other tool. Nothing is appended behind the policy's back.
- Inheritance covers the main session's _active_ tools: a deferred MCP tool the root never activated
  is absent in the child, and a tool that is active arrives through the same bridge, with the same
  permission hooks and model-only failures as before.
- Only `task` starts from the whole set. The read-only agents keep explicit allowlists, because their read-only
  behavior is a product decision that must not drift with whatever the host has installed. `task`
  writes `disallowedTools` instead, subtracting the orchestration verbs (spawn verbs plus
  `agent_wait`, `agent_steer`, `agent_status`, `agent_output`, `agent_stop`) so it cannot delegate.
- On a fork the first two fields narrow **execution only**: the child's tool block mirrors the
  parent's captured bytes for the prompt cache, so a subtracted name can still be declared and is
  refused when called. Fresh roots never register a subtracted name at all.
- Restoring a saved definition fails closed by construction: a record with no `tools` key allows
  nothing, whether or not the same agent still exists in the roster. `tools: true` survives the JSON
  registry as itself, so the whole-set policy round-trips too.
- Skills are inherited by name and nothing else: discovery is off, so `skills` is the child's whole
  skill surface. `skills: true` loads every skill discovered for the main session;
  `skills: ["name", ...]` picks skills by their SKILL.md frontmatter name. Both fields read the same
  way: absent means "none", `true` means "whatever the main session has". The extension ships
  no skill assets of its own — `task` takes every discovered skill and `librarian` takes
  `librarian`, both from the main session's skill directories, so one installed copy serves every
  child. Inheritance is
  filesystem/configuration discovery, not an exact copy of the main session: CLI-only skill flags and
  the main session's own additional paths are not inherited. A whitelisted name the host does not
  provide is reported as a `warning` on the thread, because that is a configuration error, not a
  missing nicety. Forks ignore the setting (their system prompt is the parent's captured bytes) and
  say so with a diagnostic.
- `contextFiles: true` makes a fresh root load the project's `AGENTS.md` files into its system prompt.
  It is not the parent's copy: the child's own loader resolves them from the project directory, so a
  main session started with `-nc` still leaves an opted-in child holding the rules files. Off by
  default; `task`, `reviewer` and `simplifier` turn it on, because both reviewers judge code
  against those rules. Forks ignore it the same way skills are ignored, and say so with a
  diagnostic.

## Max Levels (`maxLevels`)

Maximum tree depth, counting the main conversation as level 1. Integer 1–32. Default `3` = children and grandchildren.

| Value         | Effect                   | Use when                                             |
| ------------- | ------------------------ | ---------------------------------------------------- |
| `1`           | No new subagents         | Block spawning while still resuming existing threads |
| `2`           | Children only            | Flat fan-out; simplest to follow                     |
| `3` (default) | Children + grandchildren | `/root/task` plus a nested `/root/task/finder`       |
| `4+`          | Deeper trees             | Large hierarchical teams                             |

Independent roots like `/k` count as level 2, so they can't bypass the limit. Lowering it still lets you resume existing deeper threads.

## Max Concurrent (`maxConcurrent`)

Threads starting or running at once, across the whole tree. Parents waiting on children count. Default `16`.

Lower it for rate limits or cost. Raise it for wide fan-out. When full, spawns **fail** — they don't queue.

## Max Threads (`maxThreads`)

Total retained threads (any state) per main session. Default `64`.

Lower it to keep the tree tidy. Raise it for long sessions with many agents. When full, spawns fail.

## Scope

Settings are read in order: **built-in defaults → Global → trusted Current Project**.
All keys are optional. The dialog saves only values different from the lower layer,
so unchanged settings continue inheriting future global changes.

**Restore defaults** asks you to pick **Global** or **Project** (Project only in a
trusted project). The picker shows the exact `settings.json` path each choice
deletes. Choosing one deletes that file immediately — nothing is rewritten with
default or empty values — then reloads settings and discards unsaved edits. A
missing file is not an error. There is no undo, and Cancel in the outer dialog
cannot bring the file back. Deleting the Project file returns the save scope to
Global; Global values still apply beneath any remaining Project file.

Colored dots before each setting describe saved changes: an **accent dot** means
changed in Global relative to defaults; a **warning dot** means changed in Current
Project relative to effective global settings. Both dots appear when both layers
change that setting, even when the project restores the built-in default. Equal
values are not changes. Unsaved edits do not change the dots. Housekeeping model
groups the provenance of its two settings; its submenu shows each separately.

The save scope is **Global** when no project settings file exists and **Current
Project** when one exists. It is determined independently for each project; the old
cross-project `ui-state.json` preference is no longer used by this dialog.
Untrusted projects always read and save Global only.

Changing scope opens a confirmation screen with **Cancel selected by default**:

- **Global → Current Project:** Confirm creates the project settings file as an
  empty object (inheriting global). Unsaved edits are kept; Save and apply writes
  them to Project. Future edits in this project use Project scope.
- **Current Project → Global:** Confirm deletes only this manager's project
  settings file, discards unsaved edits, reloads global/default values immediately,
  and routes future saves to Global. Project values are not copied into Global.
- **Cancel / Esc:** no files, values, or scope are changed.

Confirmed scope changes happen **immediately** and survive cancelling the outer
settings screen. Ordinary value edits still require **Save and apply**. Running
agents and retained threads are kept.

The dialog warns about invalid settings layers. Project saves are blocked until an
invalid Global layer is fixed, rather than persisting a default-based snapshot.
If settings layers change while the dialog is open, Save and scope transitions
refuse the stale draft: reopen settings to load the new values before editing.

### Diagnostics from selected child extensions

Selected extensions can emit `pi-subagent-manager:diagnostic` on their child-local
`pi.events` bus to send bounded info/warning/error reports to the parent UI and
agent context, without writing stderr. Use the live
`pi-subagent-manager:diagnostic:probe` handshake before selecting that reporting
path. This is available only when selected extensions actually load; it does not
intercept `console.error` or add tools. See [the protocol, limits and example](subagent-extension-limitations.md#child-extension-diagnostics).
