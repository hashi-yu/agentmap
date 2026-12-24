# agentmap

Zero-dependency CLI and interactive TUI for inspecting and tidying AI coding agent setups on macOS — see where skills, hooks, plugins, MCP servers, worktrees, and config files live, which tools can see them, and what needs attention.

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
- **Chat Memory:** ranks what fills a chat before you type anything (standing instructions, skills, MCP servers) with a bar for each measured size, the same sizes as `agentmap bloat`. Each item counts once, skills that no tool has confirmed loading are listed apart, and MCP servers show as not measured. It is worked out after the first frame.
- **Confirmed cleanup and fixes:** press `f` on a missing skill shortcut, deleted Codex folder, leftover script, disabled plugin, or broken shortcut to preview exactly what would change. Nothing is written until you confirm, an undo copy is saved first, and `u` puts everything back.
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
| `f` | Preview a fix for the selected item, where there is one |
| `Enter` / `y` | Apply the previewed change (`Esc` cancels) |
| `u` | Undo the last change: at once on its result, with a preview later in the session |
| `r` | Refresh (also asks Codex what skills it loads) |
| `q` / `Ctrl+C` | Quit and restore terminal |

## CLI commands

All commands are read-only until you confirm a change: maintain commands need `--apply` (which writes an automatic rollback backup first), and `tui` previews with `f` and writes only after you press `Enter` or `y` (undo with `u`).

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

- **Read-only until you confirm:** browsing, searching, explaining, refreshing and previewing in `agentmap tui` never edit files under `$HOME`. Every `git` call passes `GIT_OPTIONAL_LOCKS=0` and `-c core.fsmonitor=false`.
- **Undo copies:** each applied change first saves the files it touches in `~/.agentmap-backups` (folders `0700`, files `0600`). The preview says when such a copy will hold private values, and when a change lands in a Git folder with unsaved, unsent or local-only work. Undoing in the TUI deletes the copy. If you keep a change, the copy stays until you delete it; `agentmap backup` lists them.
- **Mandatory redaction gate (`src/redact.mjs`):** dedicated credential files (`.credentials.json`, `auth.json`, `.enc`, etc.) are blocked before opening; structured configs, URLs, scripts, and prose pass through 4-layer redaction and ANSI escape stripping before anything reaches the screen.
- **No surprise Codex runs:** `codex debug prompt-input` is never run on TUI launch — only when you explicitly press `r`, with parsed results cached under `os.tmpdir()`.

## Tests

```bash
# Redaction and rollback unit tests (mock HOME, 0 secret leaks)
npm test

# End-to-end real-PTY TUI test suite (macOS / Python 3)
npm run test:pty
```

## License

MIT
