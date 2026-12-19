# Built-in agents

Six agents ship with the extension. They are code, not files: each one is an entry in
[`src/agents/specs.ts`](../src/agents/specs.ts) with a name, tool description, system prompt, tool
policy, skills, color, icon, and model role. Adding an agent means adding an entry there; the
spawn tool, prompt guidance, `/agents` completion, and the widget badge all derive from that table.

Retained threads keep the definition they were saved with, so changing a spec never rewrites an
existing agent's history.

## The six agents

| Agent        | Spawn tool         | Role        | Tools                                                                                    |
| ------------ | ------------------ | ----------- | ---------------------------------------------------------------------------------------- |
| `task`       | `task_spawn`       | `subagents` | inherits the main session's tools minus every orchestration verb; cannot spawn subagents |
| `finder`     | `finder_spawn`     | `subagents` | read, bash, grep, find, ls, progress/pause                                               |
| `oracle`     | `oracle_spawn`     | `oracle`    | read, bash, grep, find, ls, progress/pause                                               |
| `librarian`  | `librarian_spawn`  | `subagents` | read, bash, grep, find, ls, progress/pause, plus the inherited `librarian` skill         |
| `simplifier` | `simplifier_spawn` | `subagents` | read, bash, grep, find, ls, progress/pause                                               |
| `reviewer`   | `reviewer_spawn`   | `subagents` | read, bash, grep, find, ls, progress/pause                                               |

`task` has no allowlist of its own: it writes only `disallowedTools`, the shipped roster's spawn
verbs, so it starts from the tools the main session currently exposes and a newly installed
extension or activated MCP server reaches it without editing the spec table. This build's builtins
are always part of that pool, even when the main session's mode hides them.
Everything the orchestrator owns (those spawn verbs plus `agent_wait`, `agent_steer`, `agent_status`,
`agent_output`, `agent_stop`) is subtracted again, which is what keeps a `task` child the deepest
level of its subtree. A work tool the main session never activated stays absent. An embedder that
installs its own table through `setAgentSpecs` must add its own spawn verbs to this subtraction
itself, because `task`'s list is the shipped `AGENT_SPEC_NAMES`.

- **`task`** does the work: implementation, refactoring, debugging, and any bounded job. It searches
  with its own `grep`/`find`/`bash` and writes the change itself. It also inherits every skill the
  main session has discovered (never shipped with the package), so a delegated job keeps the
  capabilities the parent had, such as browser automation through its own `bash`. No
  built-in agent delegates: only `/root` orchestrates, and a `task` child is the deepest level a
  spawn can reach. It is also the only agent that receives the project's context
  spawn can reach. It receives the project's context files (`AGENTS.md` and friends) in its system
  prompt, as do `reviewer` and `simplifier`; `finder`, `oracle` and `librarian` start without them
  and read the rule files themselves when a task needs them.
- **`finder`** searches. It returns file paths with line ranges instead of essays, and is designed for
  many parallel calls and a handful of turns.
- **`oracle`** advises on design and architecture, plans implementations, and takes on hard
  reasoning and diagnosis questions. Findings-based reviews of a change (diff or snapshot) belong
  to `reviewer_spawn`; `oracle` does not edit files. It can read and search with its own
  `read`/`grep`/`find`/`bash`, but hands exhaustive codebase sweeps to `finder_spawn`.
- **`librarian`** understands repositories outside the workspace, locally or by cloning through its
  skill's `checkout.sh`.
- **`simplifier`** reports simplification findings instead of editing: behavior stays exact, and
  every finding is self-contained: its location, what it found and why it costs, and the smallest
  fix including any behavior that must survive it. Both passes answer in the same terse prose
  shape: the location rides the title line, then one paragraph of why and the fix; the combined
  pass keeps its seven-category vocabulary and its own sentinel. It takes a typed `target`
  (`working-tree`, `branch`,
  `commit`, `paths`) plus `targetRef`, and an optional `angle` (`reuse`, `simplification`,
  `efficiency`, `altitude`, `conventions`, `comments`) that narrows one child to a single lens:
  omit it for the combined pass, or spawn one child per angle, for full coverage. The
  `conventions` lens is not a cleanup check but a rule check, reporting lines that break a rule
  an `AGENTS.md` states, quoting the rule, the line and the file it came from; `comments` is
  authored here rather than ported, a kill-biased comment lens whose keep list is narrower than
  the combined pass's prose. It
  reads `AGENTS.md` and `REVIEW_GUIDELINES.md` itself, and runs a single
  read-only pass that treats zero findings as a valid outcome. It never edits files and never
  mutates git state, so it can run alongside `reviewer_spawn` on the same target; whoever applies
  the findings (the parent or a `task` child) runs the project's tests.
  Its report is written in Chinese, with the category tags left in English.
- **`reviewer`** reviews a change against a fixed rubric and returns prioritized findings with a
  verdict. It resolves the diff itself: its typed `target` is one of
  `working-tree`, `branch`, `commit`, `paths` (plus `targetRef`), and the prompt tells it to read
  project instructions and to keep its whole report in the final message. Its report is written in
  Chinese, with the priority tags and the verdict values left in English.

`agent_update` and `agent_pause` are in every allowlist. They let a child report progress without
ending its task, or stop at a turn boundary while keeping its session for a later `agent_steer`.

## Model routing

An agent never carries a model. Each spec names a role, and the active mode in `modes.json` pins that
role's provider, model, and thinking level:

| Role        | Serves                                                                                |
| ----------- | ------------------------------------------------------------------------------------- |
| `oracle`    | `oracle_spawn`                                                                        |
| `subagents` | `task_spawn`, `finder_spawn`, `librarian_spawn`, `simplifier_spawn`, `reviewer_spawn` |

A missing pin is a hard error that names the file and the missing field. See
[settings](settings.md#model-routing-roles-in-modesjson) for the shape, path precedence, and behavior
when a mode changes while agents are running.

## Customizing

Edit the spec. There is no forked prompt file and no settings overlay, deliberately: a single table is
easier to review than a cascade of `.md` and `.yml` layers. Practical changes:

- **Different prompt or tools:** edit that spec's `systemPrompt` and `tools` arrays.
- **Fewer/more delegation rights:** add or remove `*_spawn` and `agent_*` entries from `tools`.
  Names are matched exactly; an unavailable name is ignored rather than fatal.
- **New agent:** add an entry, pick a `role`, and it registers as `<name>_spawn` at load time;
  `/agents` completion and prompt guidance are generated from the table. Keep `src/types.ts`
  `AGENT_SPEC_NAMES` in sync for the `AgentSpecName` type and the roster test in
  `tests/specs.test.ts`.
- **Different model per agent:** put the agent in its own role in `modes.json` instead of reusing
  `subagents`.
- **Project context files:** `contextFiles: true` loads the project's `AGENTS.md` files into
  that child's system prompt. `task`, `reviewer` and `simplifier` set it: the worker writes code
  and both reviewers judge it against those rules. Leave it off for an agent that only reads the
  rule files itself, which is fresher. Fork threads ignore it either way (see
  [threads](threads.md#context)).

## Nerd Font icons

The optional **[lab] Nerd Font icons** [setting](settings.md#lab-nerd-font-icons-nerdfonticons) is off
by default and requires a Nerd Font in your terminal. Each spec carries a literal glyph:

| Agent        | Nerd Fonts identifier | Codepoint |
| ------------ | --------------------- | --------- |
| `task`       | `nf-fa-code`          | `U+F121`  |
| `finder`     | `nf-fa-search`        | `U+F002`  |
| `oracle`     | `nf-md-floor_plan`    | `U+F0821` |
| `librarian`  | `nf-fa-pencil`        | `U+F040`  |
| `simplifier` | `nf-fa-magic`         | `U+F0D0`  |
| `reviewer`   | `nf-fa-check`         | `U+F00C`  |

Codepoints were checked against the
[official Nerd Fonts glyph mapping](https://raw.githubusercontent.com/ryanoasis/nerd-fonts/master/glyphnames.json).
Roles may share a glyph if you edit the table; the shipped six are distinct.

## Why these agents

The roster is deliberately small: one worker, one searcher, one advisor, one reader of foreign
repositories, one simplification reviewer, and one correctness reviewer. `task` covers the
implementation work that used to be split across several roles, and `oracle` is the only agent on
the advisor role, so a strong reasoning model can be budgeted for it alone. `reviewer` shares the
worker role because reviewing is a diff-shaped task, not a reasoning budget problem; move it to
`oracle` in `src/agents/specs.ts` if you want a stronger model to review. `simplifier` is the
quality counterpart of `reviewer`: both are read-only, resolve the same typed targets, and share
one branch recipe (src/agents/targets.ts), so they run in parallel on one change without
reviewing two different scopes. `simplifier` proposes (clarity, reuse, and consistency
findings) and whoever implements (the parent or a `task` child) disposes: validates, applies the
findings, and runs the project's tests.

The reviewer's rubric is a copy of the author's standalone review extension, which in turn adapts
Codex's review prompt. There is no shared code between the two, so the copy in
[`src/agents/reviewer/rubric.ts`](../src/agents/reviewer/rubric.ts) is the authoritative one for this
package and must be updated by hand.

The 2026 model shortlist research in `docs/` predates the switch to `modes.json` pinning and is kept
as history, not as configuration guidance.
