# shepherdr

Spawn, delegate to and monitor **Pi** and **Claude Code** agents running in [Herdr](https://herdr.dev) Core terminals from Antigravity CLI (`agy`), locally or on connected remote machines. Background results arrive automatically as `<agent_report>` messages — no polling.

Ported from [pi-shepherdr](https://github.com/IgorWarzocha/howaboua-pi-stuff/tree/main/packages/pi-shepherdr) and [claude-mods/shepherdr](https://github.com/ramtinJ95/claude-mods/tree/main/plugins/shepherdr).

## Install

```sh
agy plugin install https://github.com/ramtinJ95/agy-plugins/tree/main/plugins/shepherdr
```

Requires:
- Antigravity CLI (`agy`) running inside a Herdr Core terminal (`herdr-app` or `hc`), Herdr Core 0.1.18+
- Node.js 22.18+ on `PATH`
- For Pi workers: `pi install npm:@howaboua/pi-shepherdr` (0.2.25+) wherever Pi workers run
- For Claude Code workers: `claude` on `PATH` (no extra Claude plugin required for spawned workers)

## What Antigravity gets

### Tools (MCP)
- **`agents`**: `help` (`{}`), `list`, `spawn`, `assign`, `send`, `answer` (Pi Ask), `read`, `watch`, `unwatch`, `{ commands: true, target }`.
- **`shepherdr_control`**: backs the `/shepherdr` skill (`status`, `orchestrate`, `normal`, `close-idle`, `statusline`).

### Slash command
- `/shepherdr` — list watched agents, Core machines, and orchestration mode (and restart stopped monitoring)
- `/shepherdr orchestrate` / `/shepherdr normal` — toggle orchestration guidance
- `/shepherdr close-idle` — close idle workers spawned by this session
- `/shepherdr statusline` — print the `statusLine` setup snippet and live preview for this installation

### Status line indicator
To show watched workers and orchestration mode below the default `agy` CLI status bar, add `statusLine` to `~/.gemini/antigravity-cli/settings.json` (or run `/shepherdr statusline` to get the exact installed script path):

```json
{
  "statusLine": {
    "type": "command",
    "command": "~/.gemini/config/plugins/shepherdr/scripts/statusline.mjs",
    "stack_with_default": true
  }
}
```

The script queries this terminal's live MCP server over its local Unix socket and outputs nothing when no workers are watched and orchestration mode is off. Pass `--plain` (no ANSI) or `--json` when composing it into an existing status line script.

## How background push works

The plugin's stdio MCP server keeps Herdr Core `events.subscribe` and transcript watchers running in-process:
- **Mid-turn**: `PreInvocation`, `PostInvocation`, and `Stop` hooks drain queued `<agent_report>`s directly into the running turn.
- **Idle**: when a watched worker settles while `agy` is idle, the MCP server pushes `<agent_report>` into this session's Core terminal via `terminal.send` (respecting any draft you're typing).

## Profiles

- **Claude Code profiles (default, Claude Opus 5.5)**: uses `$XDG_CONFIG_HOME/agy-shepherdr/profiles/` or `$XDG_CONFIG_HOME/claude-shepherdr/profiles/` when present, else bundled `claude-general`, `claude-explorer`, `claude-reviewer` (`claude-opus-5-5`, high effort, auto mode).
- **Pi profiles**: uses `~/.pi/agent/shepherdr/profiles/` when present, else bundled `general`, `explorer`, `reviewer` (used when explicitly requested).
