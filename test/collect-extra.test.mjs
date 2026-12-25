// projectRoot() memoization: repeated lookups reuse one git rev-parse spawn. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MODULE = new URL('../src/collect-extra.mjs', import.meta.url).href
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function probeDir(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-rootcache-${name}-`)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'git.log')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_LOG"\nexec "$REAL_GIT" "$@"\n`)
  fs.chmodSync(path.join(bin, 'git'), 0o755)
  const env = {
    ...process.env,
    HOME: root,
    GIT_LOG: log,
    REAL_GIT: realGit,
    GIT_CEILING_DIRECTORIES: root,
    PATH: bin + ':' + process.env.PATH,
  }
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  const run = (body, cwd = root) => {
    const script = `const path = await import('node:path'); const { projectRoot, clearProjectRootCache } = await import(${JSON.stringify(MODULE)}); ${body}`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  return { root, run, calls }
}

test('projectRoot memoizes the git toplevel for repeated calls inside a repo', t => {
  const h = probeDir(t, 'repo')
  const repo = path.join(h.root, 'repo')
  const sub = path.join(repo, 'sub', 'dir')
  fs.mkdirSync(sub, { recursive: true })
  execFileSync(realGit, ['init', '-q', repo])
  const out = JSON.parse(h.run(`
    const sub = ${JSON.stringify(sub)};
    const results = [projectRoot(sub), projectRoot(sub + '/'), projectRoot(path.join(sub, '.')), projectRoot()];
    clearProjectRootCache();
    const afterClear = projectRoot(sub);
    console.log(JSON.stringify({ results, afterClear }));
  `, sub))
  assert.deepEqual(out.results, Array(4).fill({ abs: sub, repoRoot: repo }))
  assert.deepEqual(out.afterClear, { abs: sub, repoRoot: repo })
  assert.equal(h.calls().length, 2, 'one git spawn before clearProjectRootCache() and one after')
})

test('projectRoot memoizes non-git directories as null without spawning again', t => {
  const h = probeDir(t, 'plain')
  const plain = path.join(h.root, 'plain', 'dir')
  fs.mkdirSync(plain, { recursive: true })
  const out = JSON.parse(h.run(`
    const plain = ${JSON.stringify(plain)};
    const results = [projectRoot(plain), projectRoot(plain + '/'), projectRoot(path.join(plain, '.'))];
    console.log(JSON.stringify(results));
  `))
  assert.deepEqual(out, Array(3).fill({ abs: plain, repoRoot: null }))
  assert.equal(h.calls().length, 1, 'a cached non-git result must not spawn git again')
})
