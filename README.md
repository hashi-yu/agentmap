# agentmap

**agentmap** is a fast, zero-dependency CLI and interactive TUI for inspecting and tidying AI coding agent setups on macOS. It works across Claude Code, Codex, Antigravity, pi, and OpenCode.

See what is installed, what slows chats down, and what needs attention — all in one screen.

```bash
git clone https://github.com/hashi-yu/agentmap.git
node agentmap/agentmap.mjs tui
```

## Features

- **Cross-tool visibility** — Inspect skills, hooks, plugins, MCP servers, config files, and Git worktrees in one place.
- **Plain-English TUI** — Clean overview first, press `Space` for a plain-English explanation, `Tab` to switch between Mac-wide and current project, and `/` to search everything.
- **Catch leaks, bloat, and unsent work** — Flags exposed secret keys, ranks what fills chat memory at startup, and highlights local commits or branches not pushed to any remote.
- **Safe cleanup with 1-key undo** — Preview changes with `f`, apply only after confirmation, and roll back with `u` via automatic backups in `~/.agentmap-backups`.
- **Fast and zero-dependency** — Pure Node.js 20+, under 200 ms first frame, mandatory secret redaction, and read-only until you confirm.

## Quick Start

Requires macOS and Node.js 20+. No `npm install` needed.

```bash
git clone https://github.com/hashi-yu/agentmap.git
cd agentmap

# Interactive TUI
node agentmap.mjs tui

# Quick health-check summary in the terminal
node agentmap.mjs
```

To run `agentmap` from any directory:

```bash
chmod +x agentmap.mjs
ln -sf "$(pwd)/agentmap.mjs" ~/.local/bin/agentmap
```

## Usage & More

- **TUI keys:** `↑`/`↓` move, `Enter` open, `←` back, `Space` explain, `Tab` switch scope, `/` search, `f` preview fix, `u` undo, `r` refresh (also checks Codex), `q` quit.
- **CLI commands:** `status` (default), `tui`, `here`, `skills`, `hooks`, `apps`, `plugins`, `mcp`, `worktrees`, `bloat`, `audit`, `unused`, `diff`, `clean`, `fix`, `backup`, `json`. Run `agentmap --help` for options and `--json` support.
- **Custom repo roots:** Set `AGENTMAP_REPO_ROOTS="$HOME/clients:/path/to/repos"` if your repositories live outside standard project folders.
- **Tests:** `npm test` (redaction & rollback unit tests) and `npm run test:pty` (end-to-end TUI suite).

## License

MIT
