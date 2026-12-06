# notes-compaction

Autonomous recovery notes across Antigravity context compactions. The agent maintains concise checkpoint notes on its own, receives one-shot reminders before auto-compaction fires, gets a `Stop`-hook backstop if context crosses the urgent threshold without a saved checkpoint, and automatically reloads its notes right after compaction.

Adapted for Google Antigravity (`agy`) from [pi-notes-compaction](https://github.com/IgorWarzocha/howaboua-pi-stuff/tree/main/packages/pi-notes-compaction) and [claude-mods/notes-compaction](https://github.com/ramtinJ95/claude-mods/tree/main/plugins/notes-compaction).

## Install

```sh
agy plugin install https://github.com/ramtinJ95/agy-plugins/tree/main/plugins/notes-compaction
```

Requires:
- Antigravity CLI (`agy`) or Antigravity App
- Node.js on `PATH` (no build or `npm install` step; Node built-ins only)

## How it works

Everything runs autonomously via always-on rules and lifecycle hooks — no MCP server and no manual slash commands required:

- **Static guidance (`rules/AGENTS.md`)**: Teaches the agent to keep one concise, authoritative Markdown note per task/topic inside the conversation's notes directory (`<artifactDirectoryPath>/scratch/notes/`) using native `read_file`/`write_file`/`edit_file` (without `ArtifactMetadata`), updating recovery state near the end of substantive turns.
- **Session pointer (`SessionStart` / first `PreInvocation`)**: Announces the conversation's notes directory once per session so normal turns stay prompt-cache warm.
- **Pre-compaction nudges (`PreInvocation`)**: Reads `input_tokens + cache_read_tokens` from `transcript.jsonl` plus an estimate of tool output since the last model response, and injects one-shot `<context_window_reminder>` steps at **80%** and **90%** of the compaction budget.
- **Urgent checkpoint backstop (`Stop`)**: Watches note writes via `PostToolUse` (and file timestamps in the notes directory). If a turn crosses **90%** and finishes without a fresh note saved since the urgent warning, `Stop` asks the agent to save its checkpoint once before ending the turn (never loops on `continuationActive`, errors, or cancellations).
- **Post-compaction recovery (`PreInvocation`)**: Detects compaction (via compaction steps in `transcript.jsonl` or a sharp token drop), resets reminders for the new window, and immediately injects a `<context_window>` message listing recent notes and the transcript paths (`transcript.jsonl` / `transcript_full.jsonl`).

## Setting the compaction budget

The plugin automatically reads Antigravity's native **`AGY_CLI_AUTO_COMPACT_OVERRIDE`** environment variable (supports raw token counts like `500000`, `K`/`M` shorthand like `500K` or `0.5M`, or percentages like `80%`).

For example, to compact at 500k tokens with nudges at **400k (80%)** and **450k (90%)**:

```sh
export AGY_CLI_AUTO_COMPACT_OVERRIDE=500K
```

Verify the active compaction threshold inside `agy` with `/context`.

Optional plugin-only override (takes precedence over `AGY_CLI_AUTO_COMPACT_OVERRIDE`, same syntax):

```sh
export AGY_NOTES_COMPACTION_BUDGET=500K
```

When neither variable is set, the reminder budget defaults to `200k` tokens.

## Storage

- **Notes**: Stored inside each conversation's native `<artifactDirectoryPath>/scratch/notes/` directory (`~/.gemini/antigravity-cli/brain/<conversationId>/scratch/notes/` in CLI). Using `scratch/` keeps internal recovery notes out of Antigravity's artifact-review / OSC 7501 `"Approve plan"` status detection while remaining writable inside the terminal sandbox, isolated per conversation (and per subagent), and cleaned up alongside conversations.
- **Hook state**: Stored per conversation under `$PLUGIN_DATA/sessions/<conversationId>.json` (or `$XDG_DATA_HOME/agy-notes-compaction/sessions/`).

## Differences from Pi / Claude Code

Antigravity does not expose a compaction-replacement hook or programmatic `/compact`, so this plugin wraps Antigravity's native auto-compaction and `/compact` rather than adding a `new_context` tool. Earlier conversation details stay accessible through Antigravity's native `transcript.jsonl` and `transcript_full.jsonl`.
