This repository is the monorepo for Antigravity plugins. Each plugin lives in `plugins/<name>/`.

## Layout

- `plugins/<name>/plugin.json` is the plugin manifest (`name` in lowercase `kebab-case`, matching the directory).
- `plugins/<name>/mcp_config.json` declares MCP servers (use `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `args`/`cwd`/`env`, never duplicate `PLUGIN_ROOT`/`PLUGIN_DATA` keys inside `env`).
- `plugins/<name>/hooks.json` declares lifecycle hooks with relative paths (`node ./scripts/...`, since hooks run with `<plugin-root>` as cwd).
- `plugins/<name>/skills/<skill>/SKILL.md` provides slash commands (`/<skill>`) and progressive instructions; frontmatter `name` must match the folder name.
- `plugins/<name>/scripts/` holds helper and server scripts (`0755` where executable). Keep runtime dependencies to Node.js built-ins only so `agy plugin install` works with zero build or `npm install` step.

## Verifying

- Run `agy plugin validate --strict plugins/<name>` before committing.
- Test live by installing locally (`agy plugin install ./plugins/<name>`) and driving an interactive `agy` session inside a Herdr Core terminal.
- Use small conventional commits scoped to the plugin (`feat(shepherdr): ...`) and bump `version` in `plugin.json` whenever behavior changes.
