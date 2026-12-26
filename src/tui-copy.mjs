// Every word the TUI shows, in one place. Plain English only; user data arrives as arguments.
// Layer 0 (glance): LABEL, FOOTER, BADGE, FINDINGS[*].title, group and row labels.
// Layer 1 (explain): explain(kind, data) -> { means, matters, todo, hint? }.
// Layer 2 (inspect): PREVIEW and fact labels.

export const APP_NAME = 'mamemop'

export const TOOL = { shared: 'Shared', cursor: 'Cursor' } // everything else uses the tool's own name
export const SHORT_TOOL = { 'claude-code': 'Claude' } // in a row of several tools
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
const linkedCount = (n, off) => `${n} linked${off ? `, ${off} off` : ''}`
const daysSince = ms => { const day = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5; return Math.max(0, day(new Date()) - day(new Date(ms))) } // calendar days
const age = (ms, unit) => { const d = daysSince(ms); return d < 1 ? 'today' : `${d < 14 ? unit(d, 'day') : d < 60 ? unit(Math.floor(d / 7), 'week') : unit(Math.floor(d / 30), 'month')} ago` }
const shortAge = ms => age(ms, (n, unit) => n + { day: 'd', week: 'w', month: 'mo' }[unit])
const longAge = ms => age(ms, plural)

// ── Kinds of findings: the mark on a row, and the words beside it where there is room. Coral is reserved for an exposed key. ──
export const BADGE = {
  security: { text: 'Exposed key', dot: 'secret' },
  waste: { text: 'Loaded early', dot: 'attention' },
  changes: { text: 'Only on this Mac', dot: 'attention' },
  cleanup: { text: 'Quick tidy-up', dot: 'leftover' },
}
export const BADGE_ORDER = ['security', 'waste', 'changes', 'cleanup']

// ── Scope: what the screen covers. A project is { name, inRepo }. ──
export const SCOPE = {
  mac: 'This Mac',
  here: p => `This ${p.inRepo ? 'project' : 'folder'}: ${p.name}`,
  fact: p => `This ${p.inRepo ? 'project' : 'folder'} (${p.name})`,
  global: 'All projects (global)',
  globalOnly: 'Uses global settings only',
  noFolders: 'Not a Git project',
  emptyPage: 'Nothing here belongs to this project alone. Your global settings still apply.',
  allClear: 'Nothing here needs your attention',
}

// ── Around the page: numbers in the header, titles of frames, and what the bean says on the first screen ──
export const HEAD = { keys: n => plural(n, 'key'), check: n => `${n} to check`, tools: n => plural(n, 'tool') }
export const THEME = { now: name => `Theme: ${name}` }
export const FRAME = { sweep: 'Worth a sweep', home: 'Housekeeping', overview: 'Overview', fix: 'Fix', undo: 'Undo', keys: 'Keys', more: n => `${n} more` }
export const MASCOT = {
  secret: n => n === 1 ? 'Found a key sitting out in the open.' : `Found ${n} keys sitting out in the open.`,
  attention: n => `${plural(n, 'little spot')} worth a quick sweep.`,
  tidy: () => 'All tidy on this Mac.',
}

// ── The notice in a window that is too small. Nothing here may read like a result of looking around. ──
export const SMALL = {
  wider: 'Please make this window wider.',
  taller: 'Please make this window taller.',
  bigger: 'Please make this window bigger.',
  now: 'Now',
  needed: 'Needed',
  size: (cols, rows) => `${cols} x ${rows}`,
  least: (cols, rows) => `${cols} x ${rows} or more`,
  opens: 'It opens by itself as soon as it fits.',
  noRoom: 'No room? Run this for a short summary:',
  command: 'mamemop status',
  short: (cols, rows, nowCols, nowRows) => `Needs ${cols} x ${rows}, now ${nowCols} x ${nowRows}`,
}

export const LABEL = {
  attention: 'Needs attention',
  allClear: 'Nothing needs your attention',
  related: 'Related',
  empty: 'Nothing here',
  crashed: 'mamemop crashed (terminal restored):',
  notFound: 'This item is no longer here',
  codexUnchecked: 'Codex skills not checked. Press r to check.',
  codexFailed: 'Could not check Codex. Press r to try again.',
  checkingFolders: 'Checking folders…',
  checkingCodex: 'Checking Codex…',
  search: 'Search',
  searchAll: 'Search everything',
  found: n => plural(n, 'match', 'matches'),
  noMatch: q => `Nothing matches "${q}"`,
  matches: (n, total) => `${n} of ${total} match`,
  aboutSkill: 'About this skill', // separates an item's own facts from the Explain text above them
  about: 'More details',
  position: (i, n) => `${i} of ${n}`,
}

// ── Changes: the preview before one, and what happened after it. One entry per kind of change. ──
export const CHANGE = {
  'missing-link': {
    title: n => `Add ${plural(n, 'shortcut')} for Claude Code`,
    done: n => `Added ${plural(n, 'shortcut')} for Claude Code`,
    effect: 'Claude Code will see these skills in new chats. The skills themselves stay as they are.',
    items: 'Adds',
  },
  'dead-project': {
    title: n => `Remove ${plural(n, 'deleted folder')} from Codex config`,
    done: n => `Removed ${plural(n, 'deleted folder')} from Codex config`,
    effect: 'Codex will forget these folders. The rest of the file stays as it is.',
    items: 'Forgets',
  },
  'orphan-hook': {
    title: n => `Delete ${plural(n, 'leftover script')}`,
    done: n => `Deleted ${plural(n, 'leftover script')}`,
    effect: 'No Codex setting uses this, so Codex will work as before.',
    items: 'Deletes',
  },
  'disabled-plugin': {
    title: n => `Remove ${plural(n, 'disabled plugin')} from settings`,
    done: n => `Removed ${plural(n, 'disabled plugin')} from settings`,
    effect: 'Claude Code will no longer list these. They are already off and not installed, so nothing stops working.',
    items: 'Removes',
  },
  'broken-symlink': {
    title: n => `Delete ${plural(n, 'broken shortcut')}`,
    done: n => `Deleted ${plural(n, 'broken shortcut')}`,
    effect: 'The skill it points to is already gone, so nothing stops working.',
    items: 'Deletes',
  },
}
export const PREVIEW_CHANGE = {
  heading: 'Preview. Nothing has changed yet.',
  undoHeading: 'Preview. Nothing has been undone yet.',
  prompt: 'Press Enter or y to apply. Press Esc to cancel.',
  undoTitle: 'Undo the last change',
  undoEffect: 'This puts everything below back as it was before the change.',
  undoGone: path => `The undo copy in ${path} is missing or damaged, so this change cannot be undone here. Your files were left as they are.`,
  nothing: 'Nothing here can be fixed automatically',
  nothingWhy: 'This app found nothing it can change safely here. Your files are as they were.',
  moved: 'Your files changed while this was open, so the preview was updated. Please read it again.',
  checkFirst: 'Before you apply',
  file: 'In file', tools: 'Affects', savedTo: 'Undo copy', restores: 'Puts back', undoes: 'Undoes',
  left: n => `${plural(n, 'other item')} here cannot be fixed by this app and will stay as ${n === 1 ? 'it is' : 'they are'}.`,
  privateFile: file => `${file} holds private values, and the undo copy will hold them too. Only your user account can open the copy. Undoing deletes it.`,
  folder: (path, facts) => `${path} is a Git folder with ${facts}. This change lands in that folder.`,
  unsaved: n => plural(n, 'unsaved edit'),
  notSent: n => `${plural(n, 'commit')} not sent`,
  noCopy: 'no online copy',
  unknown: 'work this app could not check',
  editedSince: file => `${file} was edited after this change (its content, type or permissions). Undoing loses that and brings back the older version.`,
}
export const RESULT = {
  undoHint: 'Press u to undo this, now or any time until you quit. After that, the command "mamemop backup" can still do it.',
  undone: 'Undone. Everything is back as it was.',
  copyDeleted: 'The undo copy was deleted.',
  copyKept: path => `The undo copy could not be deleted. It is still in ${path}.`,
  privateKept: 'The undo copy holds private values. If you do not undo, delete its folder when you no longer need it.',
  partly: n => `${plural(n, 'item')} could not be changed`,
  failed: 'Nothing was changed',
  failedWhy: 'This app could not write to one of the files. Check that you are allowed to edit it, then try again.',
  undoFailed: 'Could not undo everything',
  undoFailedWhy: path => `This app could not open or change one of the files. Check that you are allowed to edit it and the folder it is in, then close this and press u to try again. The undo copy is kept in ${path}.`,
  undoImpossible: 'This change can no longer be undone here',
}

export const EXPLAIN_HEADINGS = { means: 'What this means', matters: 'Why it matters', todo: 'What you can do', hint: 'Terminal check' }

// ── Footer. Each entry is dropped whole, when the terminal is too narrow. ──
export const FOOTER = {
  move: ['↑↓ move', '↑↓ move'],
  scroll: ['↑↓ scroll', '↑↓ scroll'],
  theme: ['t theme', 't theme'],
  keys: ['? keys', '? all keys'],
  closeKeys: ['? or Esc close', '? or Esc close'],
  open: ['Enter open', 'Enter or → open'],
  back: ['← back', 'Esc or ← back'],
  backOnly: ['← back', '← back'], // while Esc does something else
  explain: ['Space explain', 'Space explain'],
  close: ['Space or Esc close', 'Space or Esc close'],
  search: ['/ search', '/ search'],
  scopeProject: ['Tab this project', 'Tab this project'],
  scopeFolder: ['Tab this folder', 'Tab this folder'],
  scopeAll: ['Tab all Mac', 'Tab all Mac'],
  view: ['v next view', 'v next view'],
  quit: ['q quit', 'q quit'],
  fix: ['f fix', 'f preview fix'],
  undo: ['u undo', 'u undo'],
  apply: ['Enter or y apply', 'Enter or y apply'],
  cancel: ['Esc cancel', 'Esc cancel'],
  done: ['Enter or Esc close', 'Enter or Esc close'],
  typing: ['Type to search', 'Type to search'],
  endTyping: ['Enter done', 'Enter done'],
  clear: ['Esc clear', 'Esc clear'],
  clearSearch: ['Esc clear search', 'Esc clear search'],
}

// ── The page that ? opens: every key, and what the marks beside the rows mean. ──
export const KEYS = [
  ['↑ ↓', 'Move, or scroll a file'],
  ['Enter →', 'Open'],
  ['←', 'Back to the page before'],
  ['Esc', 'Close, clear the search, or go back'],
  ['Space', 'Explain the selected row'],
  ['v', 'Next view of a list: Overview, Read, Tools, Memory'],
  ['/', 'Search'],
  ['Tab', 'Only this project, or all of this Mac'],
  ['f', 'Preview a fix. Nothing changes until you confirm'],
  ['u', 'Undo the last fix'],
  ['t', 'Next theme, saved for next time'],
  ['r', 'Refresh, and ask Codex what it loads'],
  ['q', 'Quit'],
]
export const asciiKey = key => ({ '↑ ↓': 'Up Down', 'Enter →': 'Enter', '←': 'Left' })[key] || key
export const MARKS = {
  heading: 'Marks',
  rows: [['on', 'On, or confirmed'], ['linked', 'Linked, not confirmed'], ['off', 'Off, or not in use'], ['attention', 'Worth a look'], ['leftover', 'Can be tidied up'], ['secret', 'Key in plain text']],
}

// ── What an item says first about itself, beside its dot. By kind of item, then by dot. ──
export const STATUS = {
  skill: { on: 'Loaded', attention: 'Loaded early', leftover: "Claude Code can't see it", linked: 'Linked', off: 'Not in use' },
  hook: { on: 'On', quiet: 'Script file', unused: 'Not used', gone: 'Left by a removed app' },
  onOff: { on: 'On', off: 'Off', quiet: 'On or off not stated' },
  differs: on => `${on ? 'On' : 'Off'}, differs elsewhere`,
  memory: { on: 'Confirmed', linked: 'Some of it may not load', quiet: 'Not measured' },
  notConfirmed: 'Not confirmed',
  worktree: { attention: 'Only on this Mac', on: 'Synced online', quiet: 'Nothing to send' },
  unknown: 'Could not check',
  standing: { on: 'Read when a chat starts', linked: 'Linked' },
}

// ── Categories ──
export const CATEGORY = {
  agents: { name: 'AI Tools', line: 'The AI coding tools set up on this Mac.' },
  memory: { name: 'Chat Memory', line: 'What fills up a chat before you type anything.' },
  skills: { name: 'Skills', line: 'Instruction packs your AI tools can use.' },
  hooks: { name: 'Hooks', line: 'Small programs that run at set moments.' },
  apps: { name: 'Apps', line: 'Apps that add things to your AI tools.' },
  plugins: { name: 'Plugins', line: 'Add-ons installed in your AI tools.' },
  mcp: { name: 'MCP Servers', line: 'Outside services your AI tools can call.' },
  worktrees: { name: 'Worktrees', line: 'Working folders of your Git projects.' },
  files: { name: 'Config Files', line: 'The settings files behind everything here.' },
}

// ── Chat memory: what is already in a chat when it starts. `upTo`: some of it is not confirmed to load. ──
const diskSize = bytes => bytes < 1000 ? plural(bytes, 'byte') : bytes < 99950 ? `${(bytes / 1000).toFixed(1)} KB` : `${Math.round(bytes / 1000)} KB`
export const MEMORY = {
  kind: { instruction: 'Instructions', skill: 'Skills', mcp: 'MCP servers' },
  size: (bytes, upTo) => `${upTo ? 'up to ' : ''}${diskSize(bytes)}`,
  atStart: (bytes, confirmed) => `${diskSize(bytes)} when a chat starts${confirmed ? '' : ', if it loads'}`,
  notMeasured: 'not measured',
  servers: n => `${n}, not measured`,
  ofTool: name => `${name} chat memory`,
  shared: name => `${name} (shared)`,
  byTool: 'By tool',
  byKind: 'By kind, all tools together',
  ranked: 'Biggest first',
  maybe: 'Linked, not confirmed to load',
  unknownSize: 'Size not measured',
  failed: 'Could not measure this. Press r to try again.',
  smaller: n => plural(n, 'smaller skill'),
}

// ── Groups inside lists ──
export const GROUP = {
  manualSkills: 'Only when you ask',
  autoSkills: 'The AI can start these',
  onlyHere: 'Only on this Mac',
  synced: 'Synced online',
  emptyProjects: 'Empty projects',
  unknown: 'Could not check',
  stillChecking: 'Still checking',
}

export const LISTS = {
  codexManual: 'Manual-only skills Codex loads',
  toolManual: 'Manual-only skills it loads',
  toolOther: 'Other skills it loads',
  toolSkills: 'All skills it loads',
  toolNotLoaded: 'Linked, but not loaded when it was asked',
  toolMore: 'More skills it can find (not confirmed)',
  toolLinked: 'Linked skills (not confirmed)',
  toolOff: 'Linked skills turned off',
  claudeMissing: 'Skills Claude Code can\'t see',
  deletedFolders: 'Deleted folders',
}

// ── The page of one tool: its key settings, what is set up, and what is not. A setting is shown as its file has it, without a verdict. ──
export const SETTING = {
  name: { model: 'Model', provider: 'Provider', effort: 'Reasoning', thinking: 'Thinking', mode: 'Starting mode', approval: 'Approvals', sandbox: 'Sandbox', agent: 'Starting agent', theme: 'Theme' },
  absent: 'not set here', custom: 'custom value set', env: 'from an environment variable', unchecked: 'could not check',
  writtenIn: 'Written in',
  file: { absent: path => `${path} (not created yet)`, broken: path => `${path} (could not be read)` },
}
export const CAP = {
  setUp: 'Set up',
  notYet: 'Not set up yet',
  notHere: 'Not set up in this project',
  unsure: 'Could not check',
  absent: 'Not found on this Mac',
  status: { unset: 'Not set up yet', unsure: 'Could not check', global: 'Set for all projects' },
  forAll: 'set for all projects',
  forAllProjects: 'For all projects', forOneProject: 'For one project',
  inFolder: place => `${place} in the project folder`,
  notRead: 'not fully read', broken: 'Could not read', unknown: 'Not recognized',
  partly: paths => `Some of it could not be checked: ${paths}`,
  inside: 'What is there',
  shared: 'shared with Claude Code',
  listedIn: file => `in ${file}`,
  checked: ago => `Checked ${ago}`,
  count: (n, off) => `${n}${off ? `, ${off} off` : ''}`,
  loaded: n => `${n} loaded`,
  linked: linkedCount,
  early: n => `${n} manual-only`,
  unseen: n => `${n} it can't see`,
  deadFolders: n => plural(n, 'deleted folder'),
  extensions: (files, packs) => [files && plural(files, 'file'), packs && plural(packs, 'package')].filter(Boolean).join(', '),
  onePlugin: tool => tool === 'pi' ? 'An extension' : 'A plugin',
  ofTool: { pi: { plugins: 'Extensions', prompts: 'Prompt templates' }, codex: { prompts: 'Custom prompts' }, antigravity: { prompts: 'Workflows' } }, // the tool's own word
}
// short: beside its name while it is not set up. line: the first thing its page says. how: what to do with a new file, or with the file or folder it belongs in.
export const CAPABILITY = {
  instructions: { name: 'Instructions', short: 'notes it reads in every chat', line: 'Notes the tool reads when a chat starts.', means: t => `These are notes that ${t} reads when a chat starts.`, matters: 'They save you from repeating yourself. They are optional, and long ones leave less room for your work.', how: at => `Create ${at} and write what it should always know. To stop using it, remove the file.` },
  rules: { name: 'Rule files', short: 'one file for each topic', line: 'Short instructions, one topic for each file.', means: t => `A rule file holds short instructions about one topic. ${t} adds them to your other instructions.`, matters: 'Handy when one instruction file gets long. They are optional.', how: at => `Create ${at} and write about one topic in it. To stop using it, remove the file.` },
  skills: { name: 'Skills', short: 'explain a task once', line: 'Written instructions for one task each.', means: t => `A skill is a set of written instructions for one task. ${t} can follow it when you ask, or when it fits.`, matters: 'Handy for tasks you explain again and again. They are optional, and each one uses a little chat memory.', how: at => `Create ${at} and describe the task in it. To stop using it, remove its folder.` },
  agents: { name: 'Helper agents', short: 'hand over part of a job', line: 'Helpers that work on part of a job in a chat of their own.', means: t => `A helper agent works on one part of a job in a chat of its own. ${t} gives it the instructions you wrote for it.`, matters: 'Handy for reviews or research that would fill up your main chat. They are optional.', how: at => `Create ${at} and describe its job in it. To stop using it, remove the file.` },
  hooks: { name: 'Hooks', short: 'run a script at set moments', line: 'Small programs that run at set moments.', means: t => `A hook is a small program that ${t} runs by itself at a set moment, such as when a chat starts.`, matters: 'Handy for a check you never want to forget. They are optional, and they run with your permissions.', how: at => `Add it to ${at}. To stop using it, remove it from that file.` },
  mcp: { name: 'MCP servers', short: 'connect outside services', line: 'Outside services the tool can call.', means: t => `An MCP server connects ${t} to an outside program or website.`, matters: 'Handy when a chat needs something that is not in your files. They are optional, and a service can receive data from your chats.', how: at => `Add one you trust to ${at}. To stop using it, remove it from that file.` },
  plugins: { name: 'Plugins', short: 'add ready-made features', line: 'Add-ons that can bring many things at once.', means: t => `An add-on gives ${t} new features. One can bring skills, hooks and more.`, matters: 'Handy when someone already built what you need. They are optional, and they run with your permissions.', how: (at, folder) => folder ? `Put its folder in ${at}. To stop using it, remove that folder.` : `Add one you trust to ${at}. To stop using it, remove it there.` },
  prompts: { name: 'Commands', short: 'save messages you often type', line: 'Saved messages you start with a short name.', means: t => `This is a saved message. You type a short name such as /review, and ${t} gets the whole text.`, matters: 'Handy if you often type the same request. They are optional.', how: at => `Create ${at} and write your request in it. To stop using it, remove the file.` },
  styles: { name: 'Output styles', short: 'change how it writes to you', line: 'Instructions for how the tool writes to you.', means: t => `An output style changes how ${t} writes to you, for example shorter or with more explanation.`, matters: 'Handy if you often ask for the same tone. They are optional.', how: at => `Create ${at} and describe the style in it. To stop using it, remove the file.` },
  themes: { name: 'Themes', short: 'use your own colors', line: 'Your own colors for the tool.', means: t => `A theme file holds your own colors for ${t}.`, matters: 'It only changes how things look. Themes are optional.', how: at => `Create ${at} with your colors in it. To stop using it, remove the file.` },
  memory: { name: 'Chat memory' },
  files: { name: 'Settings files', line: 'The files that hold the settings of this tool.', means: t => `These files hold the settings of ${t}.`, matters: 'They can hold private keys. This app hides private values when it shows a file.', how: () => 'Press Enter to pick a file and read it safely.' },
}
const FROM_PLUGINS = new Set(['skills', 'agents', 'hooks', 'mcp', 'prompts', 'styles']) // what an add-on can bring along
function explainCap(cap, { tool = 'this tool', state = 'unset', at = '', folder = false, plugins = '', inProject = false }) {
  const { means, matters, how } = CAPABILITY[cap]
  return {
    means: means(tool) + (state === 'global' ? ' It is set up for all projects, and not in this one.' : state === 'unsure' ? ' Not everything could be read, so it is not known whether you have any.' : ''),
    matters: matters + (state !== 'set' && plugins && FROM_PLUGINS.has(cap) ? ` ${plugins} may already provide some.` : ''),
    todo: state === 'set' ? 'Press Enter to see what is there.' : state === 'unsure' ? 'Look at the file or folder named on its page. This app does not change it.' : how(at + (inProject ? ' in the project folder' : ''), folder),
  }
}

// ── Row tags (shown only when they tell rows apart) ──
export const TAG = {
  used: (n, ms) => (ms ? `${n}×, ${shortAge(ms)}` : `used ${n}×`),
  noCopy: 'no online copy',
  commits: n => plural(n, 'commit'),
  empty: 'nothing saved yet',
  notSent: n => `${n} not sent`,
  unsaved: n => `${n} unsaved`,
  age: shortAge,
  mentioned: 'found in its description',
  missingFolder: 'folder missing',
  on: 'on',
  off: 'off',
  notStated: 'on or off not stated',
  early: 'early',
  notInClaude: 'not in Claude Code',
  leftover: 'leftover',
  notUsed: 'not used',
  openKey: 'key in plain text',
  loaded: n => `${plural(n, 'skill')} loaded`,
  loads: n => `loads ${plural(n, 'manual-only skill')}`,
  linked: n => `${n} linked`,
  from: s => `from ${s}`,
  forProject: s => `for ${s}`,
}

// ── How a related row is connected to the item above it ──
export const REL = {
  instructions: 'instructions', record: 'install record', addedIt: 'added it', runsIt: 'runs it', usesIt: 'uses it', readsIt: 'reads it when a chat starts', remembersIt: 'remembers it', runsAdded: 'runs what it added', unstated: 'lists it, on or off not stated',
  script: 'script', settings: 'settings file', mainFolder: 'main folder',
}

// ── The same MCP server in several places. `parts`: what can differ, by the names mcp.mjs gives them. ──
export const MCP = {
  heading: 'Set up in',
  differs: 'differs',
  different: parts => `different ${parts}`,
  same: 'same setup',
  parts: { program: 'program', arguments: 'arguments', address: 'address', environment: 'settings', status: 'status' },
  where: (file, own, inRepo) => `${file}, ${own ? `this ${inRepo ? 'project' : 'folder'}` : 'all projects'}`,
}

// ── Can a tool use this skill? ──
export const REACH = { loads: 'loads it', linked: 'linked', off: 'turned off in settings', none: 'no link' }

export const APP_STATE = { installed: 'Installed', checking: 'Checking…', missing: 'Not installed', 'running-no-app': 'Running, app not found' }

// Plain words for each hook moment.
export const HOOK_MOMENT = {
  SessionStart: 'when a chat starts',
  SessionEnd: 'when a chat ends',
  UserPromptSubmit: 'when you send a message',
  PreToolUse: 'before the AI takes an action',
  PostToolUse: 'after the AI takes an action',
  PostToolUseFailure: 'after an action fails',
  PostToolBatch: 'after a group of actions',
  PermissionRequest: 'when the AI asks permission',
  Stop: 'when the AI finishes',
  StopFailure: 'when the AI stops on an error',
  SubagentStart: 'when a helper AI starts',
  SubagentStop: 'when a helper AI finishes',
  TeammateIdle: 'when a teammate AI is waiting',
  PreCompact: 'before a long chat is shortened',
  PostCompact: 'after a long chat is shortened',
  Elicitation: 'when a service asks you something',
  ElicitationResult: 'after you answer a service',
  Notification: 'when the AI notifies you',
  Interrupt: 'when you stop the AI',
}
export const HOOK_KIND = { script: 'script file', extension: 'extension', plugin: 'plugin' } // what is not run by a setting
export const hookMoment = (event, unused) => event === 'script' ? (unused ? 'no setting uses it' : 'when a setting calls it') : HOOK_MOMENT[event] || ''

export const FACT = {
  starts: 'Starts', used: 'Used', added: 'Added', folder: 'Folder', runs: 'Runs', tool: 'Tool', addedBy: 'Added by',
  file: 'File', status: 'Status', script: 'Script', length: 'Length', hooks: 'Hooks', version: 'Version', source: 'Source', project: 'Project', connects: 'Connects to', settings: 'Setting names',
  branch: 'Branch', edits: 'Unsaved edits', online: 'Online copy', lastEdit: 'Last edit', scope: 'Scope', works: 'Where it works', copyOf: 'Copy of', where: 'Where', name: 'Name', count: 'Count', kind: 'Kind', skills: 'Skills', checked: 'Checked', memory: 'Chat memory',
}
export const VALUE = {
  manual: 'only when you ask',
  auto: 'when you ask or the AI decides',
  // where a skill came from, by source.kind
  origin: {
    'skills-cli': ref => `skills command${ref ? ` (${ref})` : ''}`,
    package: ref => `package (${ref})`,
    git: ref => `Git (${ref})`,
    'app-bundle': ref => `app (${ref})`,
    'plugin-copy': () => 'copied from plugin',
    local: () => 'added directly',
    unknown: () => 'unknown',
  },
  unknown: 'unknown',
  times: (n, ms) => (n ? plural(n, 'time') + (ms ? `, last ${longAge(ms)}` : '') : 'no recorded use'),
  reach: (tools, state) => `${tools}: ${state}`,
  // commits: unsent ones, or all of them when there is no online copy
  online: (hasRemote, commits, other) => commits == null || hasRemote == null ? 'could not check' : !hasRemote ? `None (${commits ? plural(commits, 'local commit') : 'no commits yet'})`
    : !commits ? 'Up to date' : `${plural(commits, 'commit')} not sent${other === commits ? ', on other branches' : other ? `, ${other} on other branches` : ''}`,
  age: longAge,
  none: 'none', noFolders: 'None found', counting: 'checking…',
  filesChanged: n => (n == null ? 'could not check' : n ? plural(n, 'file') : 'None'),
  skillsLoaded: (total, manual) => `${total} loaded, ${manual} of them manual-only`,
  skillsLinked: (n, off = 0) => `${linkedCount(n, off)} (not confirmed)`,
  skillsLinkedCodex: (n, off = 0) => `${linkedCount(n, off)} (not confirmed, press r)`,
  ofTotal: (n, total) => `${n} of ${total}`,
  ago: ms => { const m = Math.max(0, Math.round((Date.now() - ms) / 60000)); return m < 1 ? 'just now' : m < 60 ? `${plural(m, 'minute')} ago` : m < 1440 ? `${plural(Math.round(m / 60), 'hour')} ago` : `${plural(Math.round(m / 1440), 'day')} ago` },
}

export const PREVIEW = {
  position: (i, n) => `Line ${i} of ${n}`,
  part: key => `Only the "${key}" part is shown.`,
  hidden: n => `${plural(n, 'value')} hidden for safety.`,
  short: n => `Only the first ${n} lines are shown.`,
  missing: 'This file cannot be read.',
}

// ── Views: what v shows about the selected row of a list. ──
export const VIEW = {
  names: { overview: 'Overview', read: 'Read', tools: 'Tools', memory: 'Memory' },
  outline: 'In this file',
  sections: 'Sections inside',
  entries: n => plural(n, 'entry', 'entries'),
  atLeastEntries: n => `${n}+ entries`,
  singles: names => `Single settings: ${names}`,
  andMore: n => `and ${n} more`,
  length: (lines, hidden) => `${lines}${hidden ? `, ${plural(hidden, 'value')} hidden` : ''}`,
  text: 'Text',
  lines: n => plural(n, 'line'),
  atLeast: n => `${n}+ lines`,
  moreItems: n => `and ${n} more`,
  cut: n => `Long file: only its first ${plural(n, 'line')} are covered here.`,
  readOn: 'Press Enter to read all of it.',
  readCut: 'Press Enter to read those lines.',
  noFile: 'There is no single file to read here. Press Enter to open this item.',
  whichTools: 'Which tools use it',
  linkedNote: 'Linked means the tool can find it. That does not confirm that it loads.',
  noTools: 'No tool is known to use this one.',
  rank: 'Rank', share: 'Share',
  ranked: (rank, of) => `${rank} of ${of} measured in this list${rank === 1 && of > 1 ? ', the biggest' : ''}`,
  shared: share => `${share > 0 && share < 0.01 ? 'under 1' : Math.round(share * 100)}% of what is measured in this list`,
  skillNotRead: 'Not measured. No tool is known to read this skill before it runs.',
  serverNotMeasured: 'Not measured. A server can add to every chat, but its size is not known here.',
  notRead: 'Not measured. This is not something this app counts when a chat starts.',
}

// ── Files ──
export const FILE_ROLE = {
  '~/.claude/settings.json': 'Main Claude Code settings: hooks, plugins, private values.',
  '~/.claude/settings.local.json': 'Claude Code settings for this Mac only.',
  '~/.codex/config.toml': 'Main Codex settings: services, plugins, known folders.',
  '~/.codex/hooks.json': 'Hooks that Codex runs.',
  '~/.agents/.skill-lock.json': 'Record of skills added with the skills command.',
  '~/.claude/CLAUDE.md': 'Your standing instructions for Claude Code.',
  '~/.codex/AGENTS.md': 'Your standing instructions for Codex.',
  '~/.gemini/GEMINI.md': 'Your standing instructions for Antigravity.',
  '~/.pi/agent/AGENTS.md': 'Your standing instructions for pi.',
  '~/.config/opencode/AGENTS.md': 'Your standing instructions for opencode.',
  '~/.claude.json': 'Services you added to Claude Code.',
  '~/.cursor/mcp.json': 'Services you added to Cursor.',
  '~/.pi/agent/mcp.json': 'Services you added to pi.',
  '~/.gemini/config/mcp_config.json': 'Services you added to Antigravity.',
  '~/.gemini/antigravity/mcp_config.json': 'Services you added to Antigravity.',
  '~/.gemini/settings.json': 'Services you added to Antigravity.',
}
const FILE_ROLE_RULES = [
  [/^~\/\.codex\/[^/]+\.sh$/, "A shell script in Codex's settings folder."],
  [/\/package\.json$/, 'Details of the package a skill came from.'],
  [/\/\.claude\/settings\.json$/, 'Claude Code settings shared by everyone on this project.'],
  [/\/\.claude\/settings\.local\.json$/, 'Your own Claude Code settings for this project.'],
  [/\/\.codex\/config\.toml$/, 'Codex settings for this project.'],
  [/^~\/\.config\/opencode\/(?:opencode|cli)\.jsonc?$/, 'Main opencode settings, with the services you added.'],
  [/\/agents\/.+\.(?:md|toml)$/, 'What one helper agent is told to do.'],
  [/\/rules\/.+\.md$/, 'Instructions about one topic.'],
  [/\/(?:commands?|prompts|workflows|global_workflows)\/.+\.md$/, 'A saved message you start with a short name.'],
  [/\/output-styles\/.+\.md$/, 'How the tool writes to you.'],
  [/\/themes\/.+\.jsonc?$/, 'Your own colors for the tool.'],
  [/\/\.pi\/(?:agent\/)?settings\.json$/, 'pi settings: model, theme, packages.'],
  [/\/antigravity-cli\/settings\.json$/, 'Main Antigravity settings for the terminal.'],
  [/\/hooks\.json$/, 'Small programs that run at set moments.'],
  [/\/opencode\.jsonc?$/, 'opencode settings for this project.'],
  [/\/(?:\.mcp\.json|\.cursor\/mcp\.json|\.pi\/mcp\.json|\.agents\/mcp_config\.json)$/, 'Outside services for this project.'],
  [/\/(?:CLAUDE|AGENTS|GEMINI)\.md$/, 'Instructions your AI tools read in this project.'],
]
export const fileRole = p => FILE_ROLE[p] || FILE_ROLE_RULES.find(([re]) => re.test(p))?.[1] || (p.endsWith('/SKILL.md') ? 'The instructions inside this skill.' : 'A file used by your AI tools.')

/** One or two words for what a file holds, beside its path. */
export const fileKind = p => /\.md$/.test(p) ? 'instructions' : /mcp[\w-]*\.json$|^~\/\.claude\.json$/.test(p) ? 'MCP servers' : /\.sh$/.test(p) ? 'script' : /skill-lock\.json$/.test(p) ? 'skill record' : /\/hooks\.json$/.test(p) ? 'hooks' : 'settings'

// ── Findings: glance title (6 words or fewer), one-line summary, explain ──
const UNTIL_YOU_CONFIRM = 'Nothing changes until you confirm.'
export const FINDINGS = {
  secret: {
    badge: 'security',
    // The name goes first, so a narrow row cuts the file name. "API key: NAME" would be hidden as if NAME were the value.
    title: d => d.key ? `${d.key} is plaintext in ${d.file || 'settings.json'}` : `Plaintext API key in ${d.file || 'settings.json'}`,
    explain: d => ({
      means: `The key ${d.key} is written as readable text in ${d.project ? 'a settings file of this project' : "Claude Code's settings file"}.`,
      matters: `Security risk. Anyone or any program that can read this file can use the key.${d.project ? ' That includes people you share the project with.' : ''}`,
      todo: `Press Enter to open ${d.file || 'settings.json'} with hidden values. Then move the key to a password manager.`,
      hint: 'mamemop audit',
    }),
  },
  codex: {
    badge: 'waste',
    title: d => `Codex loads ${plural(d.n, 'manual-only skill')}`,
    explain: d => ({
      means: `${d.n} skills are meant to run only when you ask. Codex reads their descriptions in every chat anyway.`,
      matters: 'Wasted chat memory. Every chat starts fuller, leaving less room for your work.',
      todo: 'Press Enter to see the skills. Turn off the ones you never use in Codex.',
    }),
  },
  changes: {
    badge: 'changes',
    title: d => d.here ? 'Work exists only on this Mac' : `Work in ${plural(d.n, 'project')} exists only here`,
    explain: d => ({
      means: `${d.here ? 'This project has' : `${plural(d.n, 'project')} ${d.n === 1 ? 'has' : 'have'}`} unsaved edits, or commits not sent as of last contact with a server.`,
      matters: 'This work has no copy on GitHub or another online server. If this Mac fails or a folder is deleted, it may be gone.',
      todo: 'Press Enter to see the folders. Commit the edits you want to keep, then send them to a server such as GitHub.',
      hint: 'mamemop worktrees',
    }),
  },
  claudeMissing: {
    badge: 'cleanup',
    title: d => `Claude Code can't see ${plural(d.n, 'skill')}`,
    explain: d => ({
      means: `${plural(d.n, 'skill')} ${d.n === 1 ? 'is' : 'are'} in your shared skills folder, but without a shortcut for Claude Code.`,
      matters: `Claude Code cannot use ${d.n === 1 ? 'it' : 'them'}, even when you ask by name. Other tools may still work.`,
      todo: d.fix ? `Press f to preview adding the shortcuts. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see which ones.',
      hint: 'mamemop fix --kind missing-link',
    }),
  },
  hook: {
    badge: 'cleanup',
    title: d => (d.n === 1 ? `Leftover ${d.plugins ? 'plugin' : 'hook'} from removed app (${d.app})` : `${d.n} leftover ${!d.plugins ? 'hooks' : d.plugins === d.n ? 'plugins' : 'items'} from ${d.app}`),
    explain: d => ({
      means: `The ${d.app} app is not installed, but ${d.n === 1 ? 'a script it added is' : `${d.n} scripts it added are`} still on this Mac.`,
      matters: d.unused ? 'Harmless clutter. No hook setting uses it.' : 'Mostly clutter, but your AI tools may still try to run it.',
      todo: d.fix ? `Press Enter to see what is left, or f to preview deleting it. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see what is left. If you no longer use the app, you can delete the file.',
      hint: 'mamemop hooks',
    }),
  },
  folders: {
    badge: 'cleanup',
    title: d => `${plural(d.n, 'deleted folder')} in Codex config`,
    explain: d => ({
      means: `Codex remembers ${plural(d.total, 'project folder')}. ${d.n} of them no longer ${d.n === 1 ? 'exists' : 'exist'}.`,
      matters: 'Harmless clutter. It makes the file longer, but does not fill up your chats.',
      todo: d.fix ? `Press Enter to see the folders, or f to preview removing them. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see the folders. You can remove their entries from config.toml.',
      hint: 'mamemop unused',
    }),
  },
  plugins: {
    badge: 'cleanup',
    title: d => `${plural(d.n, 'disabled plugin')} still listed`,
    explain: d => ({
      means: `${plural(d.n, 'plugin')} ${d.n === 1 ? 'is' : 'are'} turned off but still in your settings.`,
      matters: 'Harmless clutter. A plugin that is off does not run or fill up your chats.',
      todo: d.fix ? `Press Enter to see them, or f to preview removing the ones that are not installed. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see them. Uninstall the ones you will not turn on again.',
      hint: 'mamemop plugins',
    }),
  },
  shortcut: {
    badge: 'cleanup',
    title: d => d.name ? `Broken skill shortcut: ${d.name}` : 'Skill shortcut points to nothing',
    explain: d => ({
      means: `The shortcut ${d.name} points to a skill folder that no longer exists.`,
      matters: 'Harmless clutter. Your AI tools skip it.',
      todo: d.fix ? `Press f to preview deleting it. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see the shortcut. You can delete it if you do not need the skill.',
      hint: 'mamemop audit',
    }),
  },
}

// ── Explain: categories and items ──
export const EXPLAIN = {
  'cat:agents': () => ({
    means: 'These are the AI coding tools this app knows about.',
    matters: 'Each skill a tool loads uses a little chat memory every time.',
    todo: 'Press Enter to pick a tool and see what it loads.',
  }),
  'cat:memory': () => ({
    means: 'Your AI tools read these when a chat starts. A chat only gets those of its own tool, as shown under By tool. In the other lists each item is counted once for all tools.',
    matters: 'The more is read at the start, the less room is left for your work.',
    todo: 'Press Enter to pick a tool or one of the biggest items. Shorten long instructions, and turn off what you never use.',
    hint: 'mamemop bloat',
  }),
  'memory:tool': d => ({
    means: `This is what ${d.name} reads when a chat starts. Other tools are not counted.${d.inProject ? ' It covers only what belongs to this project. Your global settings add to it.' : ''}${d.shared ? ` ${d.name} has no global AGENTS.md, so it shares Claude Code\'s CLAUDE.md.` : ''}`,
    matters: `The more it reads, the less room is left for your work.${d.upTo ? ' Some skills may not load, so the real size can be smaller.' : ''}${d.servers ? ' MCP servers add more, but their size is not known here.' : ''}`,
    todo: 'Press Enter to see what it reads, biggest first. Shorten long instructions, and turn off what you never use.',
    hint: 'mamemop bloat',
  }),
  'memory:instruction': () => ({
    means: 'Standing instructions are files of notes for your AI tools. A tool reads its whole file when a chat starts.',
    matters: 'Long files leave less room for your work in every chat.',
    todo: 'Press Enter to see the files, then open one to read it. Shorten what the AI does not need every time.',
    hint: 'mamemop bloat --kind instruction',
  }),
  'memory:skill': () => ({
    means: 'Only the name and description of a skill are read when a chat starts. The rest is read when the skill runs.',
    matters: 'One skill takes little room, but many of them add up in every chat.',
    todo: 'Press Enter to see the skills, longest description first. Turn off the ones you never use.',
    hint: 'mamemop bloat --kind skill',
  }),
  'memory:mcp': () => ({
    means: 'Each MCP server that is on can tell your AI tools what it offers when a chat starts. Its size is not known here.',
    matters: 'Measuring it would mean starting the server, and this app never does that. Some servers use a lot of room.',
    todo: 'Press Enter to see the servers. Turn off the ones you never use.',
    hint: 'mamemop mcp',
  }),
  'cat:skills': () => ({
    means: 'A skill is a set of written instructions an AI tool can follow. Some start only when you ask.',
    matters: 'Each skill a tool loads uses a little chat memory every time.',
    todo: 'Press Enter to browse. Use / to find one by name.',
  }),
  'cat:hooks': () => ({
    means: 'A hook is a small program that runs by itself at a set moment, such as when a chat starts. pi and opencode use extensions or plugins for this, so look for theirs under Plugins.',
    matters: 'Hooks run with your permissions, so know which app added each one. Just being here does not fill up your chats.',
    todo: 'Press Enter to see every hook and who added it.',
  }),
  'cat:apps': () => ({
    means: 'These apps have added folders or hooks for your AI tools.',
    matters: 'Removed apps can leave files behind. That is usually harmless clutter.',
    todo: 'Press Enter to see what each app added.',
  }),
  'cat:plugins': () => ({
    means: 'A plugin adds features to one AI tool. This list includes plugins that are turned off.',
    matters: 'Plugins that are on may use chat memory or run programs. Plugins that are off are harmless clutter.',
    todo: 'Press Enter to see which are on or off.',
    hint: 'mamemop plugins',
  }),
  'cat:mcp': () => ({
    means: 'An MCP server connects an AI tool to an outside program or website.',
    matters: 'A connected service can use chat memory and can receive data from chats. Keep only ones you trust.',
    todo: 'Press Enter to see where each one connects.',
    hint: 'mamemop mcp',
  }),
  'cat:worktrees': () => ({
    means: 'A worktree is a working folder of a Git project. One project can have several.',
    matters: 'Work that was never sent to a server such as GitHub exists only on this Mac.',
    todo: 'Press Enter to see the folders. Work found only on this Mac comes first.',
  }),
  'cat:files': () => ({
    means: 'These are the settings and instruction files your AI tools read.',
    matters: 'They can hold private keys. This app hides private values when it shows a file.',
    todo: 'Press Enter to pick a file and read it safely.',
  }),
  agent: d => ({
    means: d.checked ? `${d.name} loads ${plural(d.total, 'skill')} in each chat. ${d.manual} of them ${d.manual === 1 ? 'is' : 'are'} meant to run only when you ask.`
      : `${d.name} has ${plural(d.linked, 'linked skill')}${d.off ? `, and ${d.off} more turned off in settings` : ''}. Being linked does not confirm which skills load in a chat.`,
    matters: !d.checked ? 'Without a confirmed list, wasted chat memory cannot be measured. It does not mean something is wrong.'
      : d.manual ? 'Wasted chat memory. Manual-only skills take up room before you need them.' : 'Nothing is wasted here.',
    todo: d.codex && !d.checked ? 'Press r to check. This starts Codex briefly, and Codex may update its own cache.' : 'Press Enter to see its key settings and what is set up.',
    hint: !d.checked && !d.codex && !d.inProject ? 'mamemop skills --ask' : null,
  }),
  skill: d => ({
    means: `${d.manual ? 'This skill is meant to run only when you ask for it by name.' : 'You can ask for this skill, and the AI can also start it when it seems useful.'}${d.missing ? " Claude Code can't see it, because it has no shortcut to it." : d.off ? ' It is turned off in Claude Code settings.' : ''}`,
    matters: d.manual && d.codex ? 'Wasted chat memory. Codex loads its description in every chat anyway.'
      : d.manual ? 'No known waste: no tool is recorded as loading it early.'
        : 'Its description uses a little chat memory in every chat. That is normal.',
    todo: d.fix ? `Press f to preview adding a shortcut. ${UNTIL_YOU_CONFIRM}` : 'Press Enter, then open SKILL.md to read its instructions.',
    hint: d.missing ? 'mamemop fix --kind missing-link' : null,
  }),
  hook: d => ({
    means: d.event === 'script' ? `This is a script file in the ${d.tool} folder.${d.unused ? ' No hook setting uses it.' : ''}` : `${d.tool} runs ${d.script} ${d.moment || 'at a set moment'}.`,
    matters: d.appGone ? 'Harmless clutter if it never runs. The app that added it is not installed.'
      : `It runs with your permissions${d.by ? `. It was added by ${d.by}` : ''}. That is fine if you trust the source.`,
    todo: d.fix ? `Press f to preview deleting it. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to see the app and file behind it.',
  }),
  app: d => ({
    means: d.state === 'installed' ? `${d.app} is installed${d.hooks || d.plugins ? ` and added ${[d.hooks && plural(d.hooks, 'hook'), d.plugins && plural(d.plugins, 'plugin')].filter(Boolean).join(' and ')} to your AI tools` : ''}.`
      : d.state === 'missing' ? `${d.app} is not in your Applications folder, but some of its ${d.folders ? 'files' : d.plugins ? d.hooks ? 'hooks and plugins' : 'plugins' : 'hooks'} are still here.`
        : d.state === 'checking' ? `This app is still checking whether ${d.app} is running.` : `${d.app} is running, but it is not in your Applications folder.`,
    matters: d.state === 'missing' ? 'Harmless clutter in most cases.' : 'What it added runs with your permissions while you use your AI tools. That is fine for an app you trust.',
    todo: d.hooks || d.plugins ? 'Press Enter to see what it added.' : 'If you no longer use it, you can delete its folder.',
  }),
  plugin: d => ({
    means: `${d.name} is a plugin for ${d.tool}. ${d.enabled === null ? 'Its settings do not say whether it is on or off.' : `It is turned ${d.enabled ? 'on' : 'off'}.`}`,
    matters: d.enabled === null ? 'If it is on, it can add skills, hooks or services, which may use chat memory.' : d.enabled ? 'It can add skills, hooks or services, which may use chat memory.' : 'Harmless clutter. It does not run or fill up your chats.',
    todo: d.fix ? `Press f to preview removing it from settings. ${UNTIL_YOU_CONFIRM}` : d.enabled || d.enabled === null ? 'Press Enter to see the settings file that lists it.' : 'Press Enter to see where it is listed. Uninstall it if you do not need it.',
    hint: 'mamemop plugins',
  }),
  mcp: d => ({
    means: `${d.name} lets ${d.tool} use ${d.web ? 'a service on the web' : d.unknown ? 'an outside program or website' : 'a program on this Mac'}. It is turned ${d.enabled ? 'on' : 'off'}.${d.differs ? ' The same name is also set up differently in another place, which can be on purpose.' : ''}`,
    matters: !d.enabled ? 'Harmless clutter. It is not used while it is off.' : d.web ? 'Chat data can be sent to this website, and its tools use some chat memory. Keep it only if you trust it.' : 'It runs with your permissions, and its tools use some chat memory. Keep it only if you trust it.',
    todo: d.differs ? 'Press Enter to compare the places it is set up in.' : d.canOpen ? 'Press Enter to see the settings file behind it.' : 'Press Enter to see which settings file lists it.',
    hint: 'mamemop mcp',
  }),
  worktree: d => ({
    means: `${d.isMain ? 'This is the main folder of a Git project.' : 'This is an extra working copy of a Git project.'}${d.commits ? d.hasRemote ? ` ${plural(d.commits, 'commit')} ${d.commits === 1 ? 'was' : 'were'} not sent as of last contact${d.other ? `, ${d.other === d.commits ? '' : `${d.other} of them `}on branches not open here` : ''}.` : ` It has ${plural(d.commits, 'commit')} and no online copy.` : ''}${d.changed ? ` ${plural(d.changed, 'file')} ${d.changed === 1 ? 'has' : 'have'} edits not yet committed.` : ''}`,
    matters: d.commits ? 'Saved work here has no copy on GitHub or another online server. If this Mac fails or this folder is deleted, it may be gone.'
      : d.changed ? 'These edits have no copy on GitHub or another online server. If this Mac fails or this folder is deleted, they may be gone.'
        : d.unknown ? 'This app could not check whether everything here is online, so do not assume it is.'
          : d.hasRemote ? 'Everything saved here had an online copy as of last contact.' : 'Harmless. There is no saved work here yet.',
    todo: d.commits && d.changed ? 'Commit the edits you want to keep, then send your commits to a server such as GitHub.' : d.commits ? 'Send the commits you want to keep to a server such as GitHub.'
      : d.changed ? 'Look at the edits, then commit the ones you want to keep and send them to a server such as GitHub.' : d.unknown ? 'Open the folder and check it yourself before you delete anything.' : d.isMain ? 'Nothing to do.' : 'Remove this copy if you are done with it.',
    hint: 'mamemop worktrees',
  }),
  file: d => ({
    means: d.role,
    matters: d.skill ? 'A tool reads this when the skill runs. Longer files use more chat memory.'
      : d.secret ? 'Security risk. It holds an API key as readable text, so any program that can read it can use the key.'
        : d.standing ? 'All of it is read when a chat starts, so a long file leaves less room for your work.'
        : 'Your AI tools depend on it. It is not clutter, and being listed does not mean something is wrong.',
    todo: d.open ? 'Use ↑ and ↓ to read it. Private values are hidden here.' : 'Press Enter to read it. Private values are hidden here.',
  }),
  folder: d => ({
    means: 'Codex remembers this project folder, but the folder no longer exists.',
    matters: 'Harmless clutter. It does not fill up your chats.',
    todo: d.fix ? `Press f to preview removing it from config.toml. ${UNTIL_YOU_CONFIRM}` : 'Press Enter to open config.toml. You can remove the entry for this folder.',
  }),
  'list:manual': d => ({
    means: `These skills are meant to run only when you ask, but ${d.tool} loads them in every chat.`,
    matters: 'Wasted chat memory. They take up room before you need them.',
    todo: 'Press Enter to see the skills. Turn off the ones you never use.',
  }),
  'list:missing': () => ({
    means: 'These skills are in your shared skills folder, but without a shortcut for Claude Code.',
    matters: 'Claude Code cannot use them, even when you ask by name.',
    todo: 'Press Enter to see a skill and which tools can use it.',
    hint: 'mamemop fix --kind missing-link',
  }),
  entry: d => ({
    means: `${d.name} is listed in ${d.file || 'a settings file'} for ${d.tool}.`,
    matters: 'It can add features to your chats. Being listed does not confirm that it is in use.',
    todo: 'Press Enter to open the file that lists it. Private values are hidden there.',
  }),
  ...Object.fromEntries(Object.keys(CAPABILITY).filter(cap => cap !== 'memory').map(cap => ['cap:' + cap, d => explainCap(cap, d)])),
}
export const explain = (kind, d = {}) => (EXPLAIN[kind] || EXPLAIN.file)(d)
