// Resolve per-tool user config roots from documented environment overrides.
// Read at call time so tests and subprocesses see the current environment.
import os from 'node:os'
import path from 'node:path'

/** Resolve an env-named directory root, falling back to `homeDir/...fallbackParts`. */
export function resolveConfigRoot(envName, homeDir = os.homedir(), ...fallbackParts) {
  const base = homeDir || os.homedir()
  const raw = process.env[envName]
  if (typeof raw === 'string' && raw.trim()) {
    const value = raw.trim()
    const expanded = value.startsWith('~') ? path.join(base, value.slice(1)) : value
    return path.resolve(expanded)
  }
  return path.resolve(base, ...fallbackParts)
}

export const claudeConfigDir = (homeDir = os.homedir()) => resolveConfigRoot('CLAUDE_CONFIG_DIR', homeDir, '.claude')
export const codexHome = (homeDir = os.homedir()) => resolveConfigRoot('CODEX_HOME', homeDir, '.codex')
export const piAgentDir = (homeDir = os.homedir()) => resolveConfigRoot('PI_CODING_AGENT_DIR', homeDir, '.pi', 'agent')
