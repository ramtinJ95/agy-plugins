# Shepherdr worker delegation

- Use the `shepherdr_core` `agents` MCP tool to discover, spawn, message, assign, answer, read, and watch workers in Herdr Core terminals; never drive worker agents with raw `hc` commands.
- Default to Claude Code profiles (`claude-general`, `claude-explorer`, `claude-reviewer` on Claude Opus 5.5) when spawning workers; use Pi profiles (`general`, `explorer`, `reviewer`) only when the user explicitly asks for Pi.
- Call `agents({})` first for current profiles and rules, and wait for automatic `<agent_report>` messages instead of polling or sleeping.
