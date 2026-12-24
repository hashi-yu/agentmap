#!/usr/bin/env python3
"""Seed a disposable HOME and TMPDIR for test/tui-pty.py.

Creates generic fixtures only: sample skills, one sample settings file with a
random placeholder credential, and a few local Git repositories. No fixture is
specific to a person or a real machine.
"""
import json
import os
import random
import shlex
import string
import subprocess
import sys

AUTO_SKILLS = [f'ci-auto-{i:02d}' for i in range(1, 7)]
MANUAL_SKILLS = ['ci-manual-01', 'ci-manual-02']
LONG_SKILL = 'ci-manual-01'


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    os.chmod(path, mode)


def skill_text(name):
    if name == LONG_SKILL:
        body = ''.join('本文です。\n' for _ in range(60))
        return (
            '---\n'
            f'name: {name}\n'
            'description: 日本語の説明。 sample skill with a long body.\n'
            'disable-model-invocation: true\n'
            '---\n'
            '# 見出し\n\n'
            'A long sample skill used to check scrolling through a file.\n'
            + body
        )
    manual = name in MANUAL_SKILLS
    flag = 'disable-model-invocation: true\n' if manual else ''
    return (
        '---\n'
        f'name: {name}\n'
        f'description: Sample skill {name}.\n'
        f'{flag}'
        '---\n'
        f'# {name}\n\n'
        'Sample body.\n'
    )


def git(cwd, home, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update({
        'HOME': home,
        'GIT_CONFIG_GLOBAL': '/dev/null',
        'GIT_CONFIG_NOSYSTEM': '1',
        'GIT_TERMINAL_PROMPT': '0',
    })
    cmd = [
        'git', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false',
        '-c', 'user.name=Agentmap CI', '-c', 'user.email=ci@example.invalid',
        '-C', cwd, *args,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, env=env)
    if result.returncode != 0:
        raise RuntimeError(f'git {" ".join(args)} failed in {cwd}: {result.stderr.strip()}')
    return result.stdout


def init_repo(path, home):
    os.makedirs(path, exist_ok=True)
    git(path, home, 'init', '-q', '-b', 'main')


def sample_commit(path, home, message):
    write(os.path.join(path, 'README.md'), f'# {os.path.basename(path)}\n')
    git(path, home, 'add', '.')
    git(path, home, 'commit', '-qm', message)


def add_bare_remote(path, home, remote):
    os.makedirs(remote, exist_ok=True)
    git(remote, home, 'init', '-q', '--bare')
    git(path, home, 'remote', 'add', 'origin', remote)
    git(path, home, 'push', '-q', '-u', 'origin', 'main')


def main():
    if len(sys.argv) != 2:
        print('usage: seed-pty-home.py <empty-root-dir>', file=sys.stderr)
        return 2
    root = os.path.realpath(sys.argv[1])
    os.makedirs(root, exist_ok=True)
    root = os.path.realpath(root)
    home = os.path.realpath(os.path.join(root, 'home'))
    tmp = os.path.realpath(os.path.join(root, 'tmp'))
    if os.path.exists(home) and os.listdir(home):
        print(f'refusing to seed non-empty HOME: {home}', file=sys.stderr)
        return 2
    os.makedirs(home, exist_ok=True)
    os.makedirs(tmp, exist_ok=True)
    remotes = os.path.realpath(os.path.join(root, 'remotes'))
    os.makedirs(remotes, exist_ok=True)

    # Skills: six automatic and two manual-only. The first manual one has a long
    # body with non-ASCII prose; the second is left out of Claude Code's folder
    # so the missing-shortcut path is exercised too.
    agents_skills = os.path.join(home, '.agents', 'skills')
    claude_skills = os.path.join(home, '.claude', 'skills')
    os.makedirs(claude_skills, exist_ok=True)
    for name in AUTO_SKILLS + MANUAL_SKILLS:
        write(os.path.join(agents_skills, name, 'SKILL.md'), skill_text(name))
    for name in AUTO_SKILLS + MANUAL_SKILLS:
        if name == 'ci-manual-02':
            continue
        os.symlink(
            os.path.join('..', '..', '.agents', 'skills', name),
            os.path.join(claude_skills, name),
        )
    # Keep the missing-shortcut skill linked for Antigravity, so Claude Code is
    # the only tool with no link to it.
    gemini_skills = os.path.join(home, '.gemini', 'config', 'skills')
    os.makedirs(gemini_skills, exist_ok=True)
    os.symlink(
        os.path.join('..', '..', '..', '.agents', 'skills', 'ci-manual-02'),
        os.path.join(gemini_skills, 'ci-manual-02'),
    )

    # One placeholder credential with a random value, so no real secret pattern
    # is present in the seed and no displayed text can collide with its fragments.
    rng = random.Random(15015)
    placeholder = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
    write(
        os.path.join(home, '.claude', 'settings.json'),
        json.dumps({'env': {'OPENCODE_API_KEY': placeholder}}, indent=2) + '\n',
    )

    # Sample repositories: an offline repo, a repo with one unsent commit, a
    # clean synced repo, and a non-ASCII repo folder for wide-label checks.
    projects = os.path.join(home, 'Projects')
    os.makedirs(projects, exist_ok=True)

    solo = os.path.join(projects, 'solo')
    init_repo(solo, home)
    sample_commit(solo, home, 'initial')
    git(solo, home, 'commit', '-q', '--allow-empty', '-m', 'second')

    unsent = os.path.join(projects, 'unsent')
    init_repo(unsent, home)
    sample_commit(unsent, home, 'initial')
    add_bare_remote(unsent, home, os.path.join(remotes, 'unsent.git'))
    git(unsent, home, 'commit', '-q', '--allow-empty', '-m', 'local only work')

    synced = os.path.join(projects, 'synced')
    init_repo(synced, home)
    sample_commit(synced, home, 'initial')
    add_bare_remote(synced, home, os.path.join(remotes, 'synced.git'))

    localized = os.path.join(projects, '日本語')
    init_repo(localized, home)
    sample_commit(localized, home, 'initial')

    print(f'HOME={shlex.quote(home)}')
    print(f'TMPDIR={shlex.quote(tmp)}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
