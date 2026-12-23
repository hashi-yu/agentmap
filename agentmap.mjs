#!/usr/bin/env node
// agentmap: where AI coding agents' config lives on this machine, who installed it, and which agent loads it.
// Read-only unless a maintain command is given --apply. Entry point: parses argv, picks a command from the table, reports errors.
import { COMMANDS, GROUPS, DEFAULT_COMMAND, LIST_FLAGS, CliError, fail } from './src/commands.mjs'
import { setColor, bold, dim, pad } from './src/render.mjs'

const GLOBAL_FLAGS = {
  json: { help: 'print the selected rows as JSON' },
  'no-color': { help: 'no colour (also off when NO_COLOR is set or stdout is not a terminal)' },
  help: { help: 'show help (also -h)' },
}
// A command's own flags are { name: help } or { name: { arg, help } } when the flag takes a value.
const ownFlags = cmd => Object.entries(cmd.flags || {}).map(([name, flag]) => [name, typeof flag === 'string' ? { help: flag } : flag])
const flagsOf = cmd => ({
  ...(cmd.filters || {}),
  ...Object.fromEntries(ownFlags(cmd)),
  ...(cmd.filters ? LIST_FLAGS : {}),
  ...GLOBAL_FLAGS,
})
// Flags that take a value, in any command, so `--sort uses skills` still finds the command.
const VALUE_FLAGS = new Set(Object.values(COMMANDS).flatMap(cmd => Object.entries(flagsOf(cmd)).filter(([, f]) => f.arg).map(([name]) => name)))

function parse(argv) {
  const positionals = [], opts = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '-h') { opts.help = true; continue }
    if (!token.startsWith('--') || token === '--') { if (token.startsWith('-') && token !== '-') fail(`unknown option ${token}`); positionals.push(token); continue }
    const eq = token.indexOf('='), name = token.slice(2, eq < 0 ? undefined : eq)
    if (!VALUE_FLAGS.has(name)) { if (eq >= 0 && name in { ...GLOBAL_FLAGS, ...LIST_FLAGS }) fail(`--${name} takes no value`); opts[name] = eq < 0 ? true : token.slice(eq + 1); continue }
    if (eq >= 0) opts[name] = token.slice(eq + 1)
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts[name] = argv[++i]
    else fail(`--${name} needs a value`)
  }
  return { positionals, opts }
}

// A flag too wide for the column puts its help on the next line.
const flagLine = ([name, f]) => { const flag = `--${name}${f.arg ? ' ' + f.arg : ''}`; return flag.length > 26 ? `  ${flag}\n  ${pad('', 26)} ${f.help}` : `  ${pad(flag, 26)} ${f.help}` }

const usageOf = name => [name, ...(COMMANDS[name]?.args || []).map(a => `<${a}>`)].join(' ')
const HELP_SUMMARY = 'this text; agentmap <command> --help lists that command\'s filters'

function help() {
  const commandLine = name => `  ${pad(usageOf(name), 14)} ${name === 'help' ? HELP_SUMMARY : COMMANDS[name].summary}${name === DEFAULT_COMMAND ? dim('  (default)') : ''}`
  console.log(`${bold('agentmap')} — where AI coding agents' config lives, who installed it, and which agent loads it.

${bold('Usage')}
  agentmap                      health check of this Mac (same as agentmap ${DEFAULT_COMMAND})
  agentmap <command> [options]

${GROUPS.map(group => `${bold(group.title)}${group.note ? dim('  ' + group.note) : ''}\n${group.commands.map(commandLine).join('\n')}`).join('\n\n')}

${bold('Options')}
${Object.entries({ ...LIST_FLAGS, ...GLOBAL_FLAGS }).map(flagLine).join('\n')}
${flagLine(['apply', { help: 'clean, fix, backup: execute instead of previewing' }])}

  With no filter, sort or limit a command prints a summary dashboard.
  With any of them, or --all, it prints a table. --json prints data.

${bold('Examples')}
  agentmap                               is anything wrong on this Mac?
  agentmap tui                           browse it all interactively
  agentmap here                          what agents read in this project
  agentmap skills --sort uses --limit 8  the eight most used skills
  agentmap skill bro                     everything about one skill
  agentmap bloat --leak                  user-only skills that still cost tokens every turn
  agentmap audit --severity bad          only the checks that need action
  agentmap worktrees --dirty             worktrees with uncommitted changes
  agentmap clean                         preview the cleanup (changes nothing)
  agentmap clean --kind dead-project --apply
                                         apply one kind, with a rollback backup
  agentmap backup --restore <id>         preview undoing an applied change`)
}

function commandHelp(name, cmd) {
  const filters = Object.entries(cmd.filters || {}), own = ownFlags(cmd)
  console.log(`${bold(`agentmap ${name}`)} — ${cmd.summary}

${bold('Usage')}
  agentmap ${usageOf(name)} [options]`)
  if (cmd.notes) console.log('\n' + cmd.notes.map(line => '  ' + line).join('\n'))
  if (filters.length) console.log(`\n${bold('Filters')}\n${filters.map(flagLine).join('\n')}`)
  if (cmd.sorts) console.log(`\n${bold('Sort keys')}\n  ${Object.keys(cmd.sorts).join(', ')}${cmd.defaultSort ? dim(`   default: ${cmd.defaultSort}`) : ''}`)
  console.log(`\n${bold('Options')}\n${[...own, ...Object.entries({ ...(cmd.filters ? LIST_FLAGS : {}), ...GLOBAL_FLAGS })].map(flagLine).join('\n')}`)
}

function main(argv) {
  const { positionals, opts } = parse(argv)
  setColor(!!process.stdout.isTTY && !opts['no-color'] && !process.env.NO_COLOR)
  let [name, ...args] = positionals
  // `agentmap help <command>` is `agentmap <command> --help`.
  if (name === 'help' && args.length) { [name, ...args] = args; opts.help = true }
  if (name === 'help' || (!name && opts.help)) {
    for (const flag of Object.keys(opts)) if (!(flag in GLOBAL_FLAGS)) fail(`unknown option --${flag} (see agentmap --help)`)
    return help()
  }
  const bare = !name
  name ||= DEFAULT_COMMAND
  const cmd = COMMANDS[name] || fail(`unknown command "${name}" (see agentmap --help)`)
  const allowed = flagsOf(cmd)
  for (const flag of Object.keys(opts)) if (!(flag in allowed)) fail(bare ? `unknown option --${flag} (see agentmap --help)` : `unknown option --${flag} for "${name}" (see agentmap ${name} --help)`)
  for (const flag of Object.keys(opts)) if (opts[flag] !== true && !allowed[flag].arg) fail(`--${flag} takes no value`)
  if (opts.help) return commandHelp(name, cmd)
  const want = cmd.args || []
  if (args.length < want.length) fail(`"${name}" needs <${want[args.length]}> (see agentmap ${name} --help)`)
  if (args.length > want.length) fail(`unexpected argument "${args[want.length]}" for "${name}"`)
  cmd.run(args, opts)
}

process.stdout.on('error', e => { if (e.code === 'EPIPE') process.exit(0); throw e })
try {
  main(process.argv.slice(2))
} catch (e) {
  if (!(e instanceof CliError)) throw e
  process.stderr.write(`agentmap: ${e.message}\n`)
  process.exit(1)
}
