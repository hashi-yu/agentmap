# agentmap

Zero-dependency CLI and interactive TUI for inspecting AI coding agent setups on macOS — see where skills, hooks, plugins, MCP servers, worktrees, and config files live, which tools can see them, and what needs attention.

Supports Claude Code, Codex, Antigravity, pi, and OpenCode, plus companion apps such as Orca, T3 Code, bb, and herdr.

## Quick start

Requires Node.js 20+. No `npm install` needed.

```bash
# Launch the interactive TUI
node agentmap.mjs tui

# Or run the default health-check summary
node agentmap.mjs
```

To use `agentmap` from any directory:

```bash
chmod +x agentmap.mjs
ln -sf "$(pwd)/agentmap.mjs" ~/.local/bin/agentmap
```

## Interactive TUI (`agentmap tui`)

- **Fast startup:** pure filesystem Phase 1 loads first (typically under 200 ms), then background `git` and process checks fill in without shifting your cursor.
- **Plain-English progressive disclosure:** clean overview first, one key (`Space`) for a plain-English explanation (`What this means` / `Why it matters` / `What you can do`), `Enter` to drill into related items or redacted raw files.
- **Global & project scope:** press `Tab` to switch between everything on your Mac and the current Git project (`This project`).
- **Cross-category search:** press `/` on the top screen to search across findings, skills, hooks, apps, plugins, MCP servers, worktrees, and config files at once.
- **Work only on this Mac:** flags local commits and branches that have not been pushed to any remote, alongside unsaved edits and last-edited age.
- **Per-tool skill visibility:** shows which tools load, link, disable, or miss each skill, plus fast usage recency from `~/.claude.json`.
- **Adaptive layout & wide-character safety:** switches cleanly between wide 2-pane (`>= 110` columns) and narrow 1-pane (`< 110` columns) using CUP-anchored ANSI rendering so CJK filenames and Japanese `SKILL.md` files never shift borders.

### Keybindings

| Key | Action |
|---|---|
| `↑` / `↓` | Move selection (`PageUp` / `PageDown` jump a page) |
| `Enter` / `→` | Open item, related entity, or redacted file preview |
| `←` | Go back one page |
| `Space` | Toggle plain-English explanation |
| `Esc` / `Backspace` | Close explanation → clear search → go back |
| `Tab` | Switch between All on this Mac and This project |
| `/` | Search everything (on top screen) or filter current list |
| `r` | Refresh (also asks Codex what skills it loads) |
| `q` / `Ctrl+C` | Quit and restore terminal |

## CLI commands

All commands are read-only unless a maintain command is explicitly passed `--apply` (which writes an automatic rollback backup first).

- **Inspect:** `status` (default), `tui`, `here`, `skills`, `skill <name>`, `hooks`, `apps`, `plugins`, `mcp`, `worktrees`
- **Diagnose:** `bloat`, `audit`, `unused`, `diff`
- **Maintain:** `clean`, `fix`, `backup` (dry-run by default; `--apply` executes)
- **Export:** `json`, `help`

Run `agentmap --help` or `agentmap <command> --help` for filters, sorting, and `--json` output.

### Where projects are found

`worktrees` and the TUI look in standard folders such as `~/Projects`, `~/Code`, and `~/src`, in project paths recorded by Claude Code and Codex, and in the current folder. If your repos live elsewhere, set `AGENTMAP_REPO_ROOTS` to a colon-separated list of the folders that hold them:

```bash
export AGENTMAP_REPO_ROOTS="$HOME/clients:/Volumes/work/repos"
```

## Safety & privacy

- **Read-only TUI:** `agentmap tui` never edits files under `$HOME`. Every `git` call passes `GIT_OPTIONAL_LOCKS=0` and `-c core.fsmonitor=false`.
- **Mandatory redaction gate (`src/redact.mjs`):** dedicated credential files (`.credentials.json`, `auth.json`, `.enc`, etc.) are blocked before opening; structured configs, URLs, scripts, and prose pass through 4-layer redaction and ANSI escape stripping before anything reaches the screen.
- **No surprise Codex runs:** `codex debug prompt-input` is never run on TUI launch — only when you explicitly press `r`, with parsed results cached under `os.tmpdir()`.

## Tests

```bash
# Redaction unit tests (mock HOME, 0 secret leaks)
npm test

# End-to-end real-PTY TUI test suite (macOS / Python 3)
npm run test:pty
```

## License

MIT
