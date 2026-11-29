---
name: shepherdr
description: >-
  Inspect watched Herdr Core agents and machines, restart monitoring, switch
  orchestration mode (/shepherdr orchestrate or /shepherdr normal), or close
  idle spawned workers (/shepherdr close-idle).
---

# Shepherdr Control

When the user invokes `/shepherdr` (with optional arguments `orchestrate`, `normal`, or `close-idle`), call the `shepherdr_control` MCP tool immediately with the matching `command`:

- `/shepherdr` (no arguments) -> `shepherdr_control({ command: "status" })`
- `/shepherdr orchestrate` -> `shepherdr_control({ command: "orchestrate" })`
- `/shepherdr normal` -> `shepherdr_control({ command: "normal" })`
- `/shepherdr close-idle` -> `shepherdr_control({ command: "close-idle" })`

Relay the tool's output concisely to the user without adding extra tool calls.

For spawning, delegating to, messaging, answering, reading, or watching Pi and Claude Code workers in Herdr Core terminals, use the `agents` MCP tool (call `agents({})` first to inspect available profiles and rules).
