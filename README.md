# agy-plugins

A monorepo of plugins for [Google Antigravity](https://antigravity.google) (`agy` CLI and Antigravity App). New plugins live under `plugins/<name>/`.

| Plugin | What it does |
| --- | --- |
| [notes-compaction](plugins/notes-compaction) | Autonomous recovery notes with pre-compaction checkpoint nudges, Stop-hook enforcement, and automatic post-compaction note re-injection |
| [shepherdr](plugins/shepherdr) | Spawn, delegate to and monitor Pi and Claude Code agents in Herdr Core terminals from Antigravity, with background results pushed back into the session |

## Install

Install a plugin directly from GitHub or from a local checkout:

```sh
agy plugin install https://github.com/ramtinJ95/agy-plugins/tree/main/plugins/shepherdr
```

Or locally while developing:

```sh
agy plugin install ./plugins/shepherdr
```

## Validate

```sh
agy plugin validate --strict plugins/shepherdr
```
