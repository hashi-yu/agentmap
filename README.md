<div align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="mamemop" width="340">
  </picture>
  <br><br>
  <p><b>See and tidy every AI coding agent setup on your Mac.</b></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-57606a" alt="MIT License"></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-57606a" alt="Node.js 20 or newer">
    <img src="https://img.shields.io/badge/dependencies-0-57606a" alt="Zero dependencies">
  </p>
</div>

mamemop is a fast, zero-dependency CLI and interactive TUI for macOS. It shows what is installed across Claude Code, Codex, Antigravity, pi, and OpenCode, and what needs your attention.

The name combines *mame* (豆, a tiny bean, and *まめ*, taking steady care of small details) with *mop*.

<p align="center">
  <img src="assets/tui.svg" alt="mamemop tui home screen: findings and categories on the left, a plain-English explanation of an exposed API key on the right" width="100%">
</p>

## Features

- **Everything in one place:** Skills, hooks, plugins, MCP servers, config files, and Git worktrees.
- **Plain English:** Press `Space` on anything to see what it means, why it matters, and what you can do.
- **Catches what you miss:** Exposed keys, bloated chat memory, and Git work you never pushed.
- **Safe cleanup:** Preview with `f`, confirm to apply, undo with `u`. Nothing changes until you confirm.
- **Fast and tiny:** Plain Node.js. No install step, and secrets are hidden in everything it shows.

<p align="center">
  <img src="assets/memory.svg" alt="mamemop Chat Memory screen: instructions and skills ranked by size, with bars" width="80%">
  <br>
  <sub>What fills a chat before you type anything.</sub>
</p>

## Quick Start

You need macOS and Node.js 20 or newer.

```bash
npx mamemop          # browse interactively
npx mamemop status   # quick health check
```

In an interactive terminal, `mamemop` on its own opens the TUI, the same as `mamemop tui`. It needs a window of at least 110 x 24; every other command works at any size. When piped, run without a terminal, or given `--json`, it prints the `status` health check instead, so scripts keep working.

Or run it from source:

```bash
git clone https://github.com/hashi-yu/mamemop.git
node mamemop/mamemop.mjs
```

## More

**Keys:** `↑` `↓` move, `Enter` open, `←` back, `Space` explain, `v` next view of a list row (Overview, Read, Tools, Memory), `/` search, `Tab` this project or all Mac, `f` preview fix, `u` undo, `t` next theme, `r` refresh, `?` all keys, `q` quit.

**Themes:** `bean` (the default), `retro`, `pastel` and `toy`. Press `t` to switch; only that saves the name, in `~/.config/mamemop/theme`. `npx mamemop --theme retro` or `MAMEMOP_THEME=retro` picks one for a single start and saves nothing.

**Commands:** inspect with `status`, `skills`, `mcp`, or `worktrees`. Diagnose with `audit` or `bloat`. Tidy with `clean` or `fix`, which only preview unless you add `--apply`. See them all with `npx mamemop --help`.

**Repos in other folders:** set `MAMEMOP_REPO_ROOTS="$HOME/clients:/path/to/repos"`.

**Tests:** `npm test` and `npm run test:pty`.

## License

[MIT](LICENSE)
