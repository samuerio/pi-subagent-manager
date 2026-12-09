# Threads and lifecycle

## Paths

`/root` is the main pi conversation. Every subagent gets a path under a root.

```text
/root
  /root/coding-researcher
  /root/change-file-names
    /root/change-file-names/review
/k                           # independent root: no /root history
  /k/l                       # inherits /k, never /root/...
```

- Relative names resolve under the calling agent.
- A single-segment absolute path (e.g. `/fix-auth`) from the main thread starts an independent root fresh. Only `/root` can spawn those: an agent may address only its descendants, so fresh spawning is a main-thread action.
- A nested parent must already exist.
- `/root` can address every tree. Children can spawn immediate children and address only their descendants.
- Dot segments, URL escapes and ambiguous slash spellings are rejected.
- Name paths after the **task** (`fix-auth`), not the agent name.

## Context

Relative-path children are **true forks** of their **lexical parent** (the path one level up).

- **Verbatim replay:** the child's session file is a `SessionManager.forkFrom` copy of the parent's, stamped with the session id the cached bytes were sent under (the provider scopes its prompt-cache bucket by that id, not by the live one), and its first request replays the parent's last request bytes (system prompt, declared tool set, transcript) plus one identity tail, so it hits the provider's prompt-cache prefix. Parallel siblings share the same prefix.
- **Staleness:** a capture is current when its leaf entry is on the parent's live branch. Entry ids survive `forkFrom` verbatim, so this holds even when the session id changed (a `/fork` copy); `/tree` to an abandoned branch or back to the first prompt drops the leaf off the branch and the spawn is refused.
- **Declared vs executable:** the child declares the parent's full tool set (byte-identical); only the spec's allowlist is executable, everything else is blocked without terminating the turn.
- **Model/thinking:** the child runs the parent's captured model and thinking level, not the `modes.json` role pin.
- **Fork requirements:** the parent must run an `openai-completions`, `openai-responses` or `anthropic-messages` model, have a persisted session file, and have sent at least one request. Otherwise the spawn is refused with the reason (there is no fallback path).
- **Anthropic replay:** the capture stores the system head with the OAuth Claude Code identity block stripped (the transport regenerates it) and the wire tool names, which are Claude Code-cased on OAuth tokens; the child resolves those names case-insensitively back to its own spelling and the transport re-applies the casing, so the declaration bytes match.
- **Responses declarations:** a transport with `supportsAdditionalTools` declares every tool as an accumulating `additional_tools` item at the head of `input` and leaves the top-level `tools` array empty, so the capture takes the head from the first real system message and the declaration order from those items. Tools loaded mid-conversation join the order; a removal announced only as text cannot be seen, which over-lists the captured set without changing the bytes the child sends.
- **Anthropic tail:** a model that inlines mid-conversation system messages (`supportsMidConvoSystemMessages`, e.g. Opus 5) can leave one pending at the very end of the wire request; the child's identity tail lands in front of it, so the child's cache breakpoint matches no entry at that position and cache reads resume at the parent's previous write. The child re-sends what the parent sent after that point once, then continues normally. This costs part of one cache read on the child's first request, only for `anthropic-messages` parents and only when the fork runs in the turn that injected the message; `openai-*` families append strictly and are unaffected. Refusing these forks would cost more than the miss, so eligibility allows them.
- **Command forks after a restart:** `/agents fork:<agent>` at idle may run before this process sends anything. It then runs one silent probe (an empty prompt aborted at the provider boundary) so the child still replays real bytes; probe artifacts are blanked and omitted from the parent's projection. Tool-driven spawns always follow a request and never probe.
- **Cache warmth:** the probe's request is aborted before the network, so it supplies bytes but never warms the provider's bucket. A fork is hot only when the session id it claims has already sent that prefix: `/clone` (new id, entries copied verbatim) forked immediately measured 2.7% cache read, and 96.9% after one real turn in the cloned session. Nothing else changes: a fork copy measured 92-97%, a nested grandchild 96.1%, and a steered child's second turn 99.6%.
- **Frozen:** later parent turns don't change the child's context.
- **Subagent extensions:** the experimental extension selection is ignored on fork threads (it would break the byte-identical declarations); it still applies to independent roots.
- **Independent roots** (`/k`) are not forks: spec system prompt, `modes.json` role-pinned model, no inherited history.
- **Context files:** a fork child also carries the parent's captured `<project_context>`, because that section is part of the system bytes it replays. The per-spec `inheritContextFiles` flag governs independent roots only, so a fork always carries whatever the parent loaded.

## States

| Child action           | State       | Parent receives              |
| ---------------------- | ----------- | ---------------------------- |
| Returns a final answer | `completed` | The final answer only        |
| Calls `agent_pause`    | `paused`    | Status and reason, no answer |
| Is stopped             | `stopped`   | —                            |
| Errors                 | `failed`    | The error                    |

Every state keeps the session. Any of them can be resumed with `agent_steer`.

- `agent_update` reports progress without ending the task.
- Pause takes effect at the turn boundary. Call it alone, not alongside other tools.
- `agent_stop` cancels a thread and its working descendants. Resume a stopped ancestor before its descendants.
- Wait timeouts don't kill children.
- Progress and completion notices don't force a parent turn; the parent sees them on its next turn.

## Persistence

**Transcripts.** Each child is a normal pi JSONL session in the main session directory (normally `<pi-agent-dir>/sessions/<encoded-cwd>/`), named like `task /root/fix-auth`, with a `parentSession` link.

- In `pi --resume` / `/resume` with **Threaded** sorting and empty search, children nest under parents.
- Recent/Fuzzy sorting and search show flat rows. Named-only filtering can hide an unnamed parent.

**Registry.** The parent saves its thread tree, pending steering and progress mailboxes in its own session.

- `/reload` or reopening the parent restores retained threads.
- Interrupted work comes back **paused**, never auto-restarted.
- Older transcripts under `<pi-agent-dir>/subagents/<parent-session-id>/` still reopen through the registry.

**Resuming.**

- Resume the **main session** to keep the managed tree and tool policies.
- Opening a child directly gives a normal, unmanaged session. Don't do this while the parent is running it.
- `pi --continue` may pick a recently active child. Use `pi --resume` to choose the main session.

**Branching.**

- A forked main session gets a fresh registry, so two parents never write the same child transcript.
- Tree navigation in the parent restores that branch's registry and each child's transcript leaf.
- Resuming from an older checkpoint branches the child file; newer branches stay intact.
- In-memory main sessions don't survive process exit, and they cannot spawn subagents: child transcripts need a session directory. Start pi without `--no-session` to use subagents.
