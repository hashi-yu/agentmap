#!/usr/bin/env python3
"""Public repository hygiene check.

Scans tracked files, and on pull requests the changed files and added diff
lines, for personal home paths, real secret shapes, local-only files, and
legacy agentmap names. Intentional test fixtures/assertions under test/ and
this script itself are excluded from secret/path content-pattern checks; path
checks still apply to every file. Legacy-name detection applies everywhere
except this script's own detection strings.
"""
import os
import re
import subprocess
import sys

LOCAL_ONLY = [
    (re.compile(r'(?:^|/)\.claude(?:/|$)'), 'local-only .claude/ path'),
    (re.compile(r'(?:^|/)\.pstack(?:/|$)'), 'local-only .pstack/ path'),
    (re.compile(r'(?:^|/)HANDOFF\.md$'), 'local-only HANDOFF.md'),
    (re.compile(r'(?:^|/)docs/MANUAL\.ja\.md$'), 'local-only docs/MANUAL.ja.md'),
    (re.compile(r'(?:^|/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$'), 'stray lockfile'),
    (re.compile(r'(?:^|/)\.env(?:\.[^/]+)?$'), 'local-only .env file'),
    (re.compile(r'(?:^|/)\.DS_Store$'), 'local-only .DS_Store'),
    (re.compile(r'(?:^|/)__pycache__(?:/|$)'), 'local-only __pycache__'),
    (re.compile(r'\.pyc$'), 'local-only Python bytecode'),
]

PERSONAL_PATH = re.compile(r'/(?:Users|home)/')

SECRET_PATTERNS = [
    ('private key block', re.compile(r'-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----')),
    ('GitHub token', re.compile(r'\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b')),
    ('OpenAI or Anthropic key', re.compile(r'\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}\b')),
    ('Slack token', re.compile(r'\bxox[baprs]-[A-Za-z0-9-]{10,}\b')),
    ('Google API key', re.compile(r'\bAIza[0-9A-Za-z_-]{20,}\b')),
    ('AWS access key', re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b')),
    ('GitLab token', re.compile(r'\bglpat-[0-9A-Za-z_-]{10,}\b')),
    ('npm token', re.compile(r'\bnpm_[A-Za-z0-9]{20,}\b')),
    ('PyPI token', re.compile(r'\bpypi-[A-Za-z0-9_-]{20,}\b')),
    ('Hugging Face token', re.compile(r'\bhf_[A-Za-z0-9]{20,}\b')),
    ('other API token', re.compile(r'\b(?:gsk_|xai-)[A-Za-z0-9]{20,}\b')),
    ('JWT', re.compile(r'\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b')),
    ('credential assignment', re.compile(
        r'(?i)\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password)\b'
        r'\s*[:=]\s*["\']([A-Za-z0-9/+_=-]{24,})["\']'
    )),
]

SCRIPT_PATH = '.github/scripts/check-hygiene.py'
LEGACY_NAME = re.compile(r'agentmap', re.I)
LEGACY_EXEMPT = {SCRIPT_PATH}


def git(*args):
    result = subprocess.run(['git', *args], capture_output=True)
    if result.returncode != 0:
        raise RuntimeError(f'git {" ".join(args)} failed: {result.stderr.decode("utf-8", "replace").strip()}')
    return result.stdout.decode('utf-8', 'replace')


def is_test_fixture(path):
    return path.startswith('test/') or path == SCRIPT_PATH


def check_path(path):
    issues = []
    for pattern, label in LOCAL_ONLY:
        if pattern.search(path):
            issues.append(f'{path}: {label}')
    return issues


def scan_text(path, text, issues):
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(text):
            issues.append(f'{path}: {label}')
    if PERSONAL_PATH.search(text):
        issues.append(f'{path}: hardcoded personal home path')


def scan_legacy(path, text, issues):
    if path in LEGACY_EXEMPT:
        return
    if LEGACY_NAME.search(text):
        issues.append(f'{path}: legacy agentmap name (agentmap / AGENTMAP_)')


def check_content(path, issues):
    if path in LEGACY_EXEMPT:
        return
    try:
        with open(path, 'rb') as f:
            data = f.read()
    except OSError as e:
        if not is_test_fixture(path):
            issues.append(f'{path}: cannot read ({e})')
        return
    if b'\0' in data[:8192]:
        return
    text = data.decode('utf-8', 'replace')
    if not is_test_fixture(path):
        scan_text(path, text, issues)
    scan_legacy(path, text, issues)


def check_diff(base, head, issues):
    merge_base = subprocess.run(
        ['git', 'merge-base', base, head], capture_output=True, text=True
    )
    if merge_base.returncode != 0:
        raise RuntimeError(f'git merge-base {base} {head} failed: {merge_base.stderr.strip()}')
    mb = merge_base.stdout.strip()
    changed_raw = subprocess.run(
        ['git', 'diff', '--name-only', '--diff-filter=ACMR', '-z', mb, head],
        capture_output=True, check=True,
    ).stdout.decode('utf-8', 'replace')
    changed = [p for p in changed_raw.split('\0') if p]
    for path in changed:
        issues.extend(check_path(path))

    diff = subprocess.run(
        ['git', 'diff', '--unified=0', '--no-color', mb, head],
        capture_output=True, check=True,
    ).stdout.decode('utf-8', 'replace')
    current = None
    for line in diff.splitlines():
        if line.startswith('+++ b/'):
            current = line[6:]
        elif line.startswith('+++ '):
            current = None
        elif line.startswith('+') and not line.startswith('+++') and current:
            if not is_test_fixture(current):
                scan_text(f'{current} (diff)', line[1:], issues)
            if current not in LEGACY_EXEMPT:
                scan_legacy(f'{current} (diff)', line[1:], issues)
    return changed


def main():
    try:
        root = git('rev-parse', '--show-toplevel').strip()
    except RuntimeError as e:
        print(f'FAIL {e}', file=sys.stderr)
        return 1
    os.chdir(root)

    issues = []
    tracked = [p for p in git('ls-files', '-z').split('\0') if p]
    for path in tracked:
        issues.extend(check_path(path))
        check_content(path, issues)

    base = os.environ.get('PR_BASE_SHA', '').strip()
    base_ref = os.environ.get('PR_BASE_REF', '').strip()
    if not base and base_ref:
        base = f'refs/remotes/origin/{base_ref}'
    checked_diff = None
    if base:
        exists = subprocess.run(['git', 'cat-file', '-e', f'{base}^{{commit}}'], capture_output=True)
        if exists.returncode == 0:
            checked_diff = check_diff(base, 'HEAD', issues)
        else:
            issues.append(f'PR base commit {base} is not available for diff hygiene')

    print(f'hygiene: scanned {len(tracked)} tracked files')
    if checked_diff is not None:
        print(f'hygiene: scanned {len(checked_diff)} changed files against {base}')
    if issues:
        print(f'FAIL public hygiene: {len(issues)} issue(s)')
        for issue in issues:
            print(f'  {issue}')
        return 1
    print('PASS public hygiene')
    return 0


if __name__ == '__main__':
    sys.exit(main())
