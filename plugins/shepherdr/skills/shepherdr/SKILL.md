---
name: shepherdr
description: >-
  Inspect watched Herdr Core agents and machines, restart monitoring, switch
  orchestration mode (/shepherdr orchestrate or /shepherdr normal), close idle
  spawned workers (/shepherdr close-idle), or print statusLine setup
  instructions (/shepherdr statusline).
---

# Shepherdr Control

When the user invokes `/shepherdr` (with optional arguments `orchestrate`, `normal`, `close-idle`, or `statusline`), call the `shepherdr_control` MCP tool immediately with the matching `command`:

- `/shepherdr` (no arguments) -> `shepherdr_control({ command: "status" })`
- `/shepherdr orchestrate` -> `shepherdr_control({ command: "orchestrate" })`
- `/shepherdr normal` -> `shepherdr_control({ command: "normal" })`
- `/shepherdr close-idle` -> `shepherdr_control({ command: "close-idle" })`
- `/shepherdr statusline` -> `shepherdr_control({ command: "statusline" })`

Relay the tool's output concisely to the user without adding extra tool calls.

For spawning, delegating to, messaging, answering, reading, or watching Claude Code and Pi workers in Herdr Core terminals, use the `agents` MCP tool (call `agents({})` first to inspect available profiles and rules). Prefer the Claude Code profiles (`claude-general`, `claude-explorer`, `claude-reviewer` on `claude-opus-5-5`) by default unless the user explicitly asks for Pi.
