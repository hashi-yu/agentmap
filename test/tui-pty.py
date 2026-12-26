#!/usr/bin/env python3
"""Drives `node mamemop.mjs tui`, and `node mamemop.mjs` on its own, in real pseudo-terminals. Run: python3 -B test/tui-pty.py   (exit 0 = all passed, macOS)

Two kinds of session, never mixed:
- this Mac's own HOME, read under sandbox-exec with every write to HOME denied to the app and its children
- a throwaway HOME full of made-up secrets, where every reachable screen is opened and no 6 characters of any
  secret may appear anywhere in the terminal's byte stream
A fake `codex` that only logs its calls is first on PATH in every session, and every session has a private TMPDIR,
so the real Codex never starts and the real cache is never touched. Nothing is written next to this file.
"""
import sys; sys.dont_write_bytecode = True
import argparse, atexit, codecs, datetime, fcntl, glob, hashlib, json, os, pty, random, re, select, shutil, signal, statistics, string, struct, subprocess, tempfile, termios, time, unicodedata

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(REPO, 'mamemop.mjs')
HOME = os.path.expanduser('~')
SIZES = [(110, 30), (160, 45)]
MIN_SIZE = (110, 24)  # below this there is only a notice that asks for more room
UP, DOWN, RIGHT, LEFT, ENTER, ESC, SPACE, BKSP, TAB, PGUP, PGDN = b'\x1b[A', b'\x1b[B', b'\x1b[C', b'\x1b[D', b'\r', b'\x1b', b' ', b'\x7f', b'\t', b'\x1b[5~', b'\x1b[6~'
HEADINGS = ['What this means', 'Why it matters', 'What you can do']
JP = re.compile(r'[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]')
JP_RUN = re.compile(JP.pattern + '+')
BANNED = [re.compile(p, re.I) for p in [r'\bleak', r'orphan', r'prunable', r'\bdirty\b', r'user-only', r'visibility source', r'mode: user', r'mode: auto', r'\bd[0-9]\b',
          r'adaptive:', r'j/k', r'Enter/l', r'Esc/h', r'Tab links', r'1/2/3', r'items:', r'links \(', r'-> ', r'\[(bad|warn|info)\]', r'PageUp|PageDown|PgUp|PgDn', r'drawer|inline', r'symlink', r'\boverrides?\b', r'no backup']]
COLOR_SGR = re.compile(rb'\x1b\[(?:[0-9;]*;)?(?:[34][0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m')

TMP = os.path.realpath(tempfile.mkdtemp(prefix='mamemop-pty-'))
OWNER = os.getpid()
atexit.register(lambda: os.getpid() == OWNER and shutil.rmtree(TMP, ignore_errors=True))
SHIM, CODEX_LOG, GREP_LOG = os.path.join(TMP, 'bin'), os.path.join(TMP, 'codex-calls.log'), os.path.join(TMP, 'grep-calls.log')
CLEAN_ENV = {k: v for k, v in os.environ.items() if k not in ('NO_COLOR', 'FORCE_COLOR', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR') and not k.startswith(('MAMEMOP_', 'GIT_'))}
DARWIN = sys.platform == 'darwin'
REAL_HOME_BEFORE = None
EXPECTED_CODEX_CALLS = 0


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    os.chmod(path, mode)
    return path


def read(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return ''


def codex_calls():
    return len(read(CODEX_LOG).splitlines())


# ───────────────────────── terminal simulator (its width rules come from unicodedata, not from the app) ─────────────────────────
BEAN_W, BEAN_H = 18, 8  # the only place where anything but the terminal's own background may show
PROFILES = {'modern-amb1': (1, True), 'modern-amb2': (2, True), 'legacy-amb1': (1, False)}  # (ambiguous width, joins emoji sequences)


def cp_width(ch, amb):
    o = ord(ch)
    if o < 32 or 0x7f <= o < 0xa0 or 0x1160 <= o <= 0x11ff:
        return 0
    if o == 0xad:
        return 1
    if unicodedata.category(ch) in ('Mn', 'Me', 'Cf'):
        return 0
    return {'W': 2, 'F': 2, 'A': amb}.get(unicodedata.east_asian_width(ch), 1)


class Screen:
    """Cell-accurate VT100 subset: CUP, EL, ED, SGR (only its background), DEC private modes. A cell is [text, width 2|1|0, frame, background]."""

    def __init__(self, rows, cols, amb, modern):
        self.amb, self.modern = amb, modern
        self.overflow = self.split = self.frames = self.fid = self.st = 0
        self.par, self.zwj, self.bg = '', False, None
        self.resize(rows, cols)

    def resize(self, rows, cols):
        self.rows, self.cols, self.r, self.c, self.last = rows, cols, 0, 0, None
        self.clear()

    def clear(self):
        self.g = [[None] * self.cols for _ in range(self.rows)]

    def _kill(self, r, c, lo, hi):
        cell = self.g[r][c]
        if cell is None:
            return
        other = c + 1 if cell[1] == 2 and hi <= c + 1 < self.cols else c - 1 if cell[1] == 0 and 0 <= c - 1 < lo else None
        if other is not None and self.g[r][other] is not None:
            self.split += cell[2] == self.fid  # a wide character drawn in this very frame got cut in half
            self.g[r][other] = None
        self.g[r][c] = None

    def erase(self, r, lo, hi):
        for c in range(lo, hi):
            self._kill(r, c, lo, hi)

    def _widen(self, r, c):
        if self.c != c + 1:
            return
        if c + 2 > self.cols:
            self.overflow += 1
            return
        self._kill(r, c + 1, c + 1, c + 2)
        self.g[r][c][1] = 2
        self.g[r][c + 1] = ['', 0, self.fid, self.bg]
        self.c += 1

    def put(self, ch):
        o, w = ord(ch), cp_width(ch, self.amb)
        cell = self.g[self.last[0]][self.last[1]] if self.last else None
        if self.modern and cell is not None:
            joins = self.zwj and w == 2 and cell[1] == 2
            flag = 0x1f1e6 <= o <= 0x1f1ff and len(cell[0]) == 1 and 0x1f1e6 <= ord(cell[0]) <= 0x1f1ff
            if joins or flag or (0x1f3fb <= o <= 0x1f3ff and cell[1] == 2):
                cell[0] += ch
                self.zwj = False
                if flag and cell[1] == 1:
                    self._widen(*self.last)
                return
        if w == 0:
            if cell is not None:
                cell[0] += ch
                if o == 0x200d:
                    self.zwj = self.modern
                if o == 0xfe0f and self.modern and cell[1] == 1:
                    self._widen(*self.last)
            return
        self.zwj = False
        if self.c + w > self.cols:
            self.overflow += 1  # autowrap is off, so the character would be clipped
            return
        self.erase(self.r, self.c, self.c + w)
        self.g[self.r][self.c] = [ch, w, self.fid, self.bg]
        if w == 2:
            self.g[self.r][self.c + 1] = ['', 0, self.fid, self.bg]
        self.last = (self.r, self.c)
        self.c += w

    def csi(self, par, fin):
        if par.startswith('?'):
            if fin in 'hl' and par == '?1049':
                self.clear()
            elif par == '?2026':
                self.fid += fin == 'h'
                self.frames += fin == 'l'
            return
        ps = [int(x) if x.isdigit() else 0 for x in par.split(';')] if par else [0]
        if fin == 'm':
            while ps:
                p = ps.pop(0)
                if p in (38, 48):
                    n = ps[:5 if ps[:1] == [2] else 2][1:]; del ps[:len(n) + 1]
                    self.bg = n if p == 48 else self.bg
                elif 40 <= p <= 47 or 100 <= p <= 107:
                    self.bg = [p]
                elif p in (0, 49):
                    self.bg = None
            return
        if fin == 'H':
            self.r, self.c = min(max(ps[0], 1), self.rows) - 1, min(max(ps[1] if len(ps) > 1 else 1, 1), self.cols) - 1
            self.last, self.zwj = None, False
        elif fin == 'K':
            self.erase(self.r, self.c if ps[0] == 0 else 0, self.cols if ps[0] != 1 else self.c + 1)
        elif fin == 'J' and ps[0] == 2:
            self.clear()

    def feed(self, text):
        for ch in text:
            if self.st == 0:
                if ch == '\x1b':
                    self.st = 1
                elif ch == '\r':
                    self.c, self.last = 0, None
                elif ch == '\n':
                    self.r, self.last = min(self.r + 1, self.rows - 1), None
                elif ch >= ' ':
                    self.put(ch)
            elif self.st == 1:
                self.st, self.par = (2, '') if ch == '[' else (0, '')
            elif '@' <= ch <= '~':
                self.st = 0
                self.csi(self.par, ch)
            else:
                self.par += ch

    def row_text(self, r):
        return ''.join(' ' if c is None else c[0] for c in self.g[r]).rstrip()

    def text(self):
        return '\n'.join(self.row_text(r) for r in range(self.rows))


# ───────────────────────── secrets ─────────────────────────
WINDOW = 6
ESCAPES = re.compile(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|.)')


def flatten(raw):
    """The stream without escape sequences and white space, so a secret wrapped over two rows is still one string."""
    return re.sub(r'\s', '', ESCAPES.sub('', bytes(raw).decode('utf-8', 'replace') if isinstance(raw, (bytes, bytearray)) else raw))


def leaked(secrets, *streams):
    """Labels of secrets of which any WINDOW characters in a row appear in any stream."""
    hits = {}
    texts = [t for s in streams for t in (flatten(s), bytes(s).decode('utf-8', 'replace') if isinstance(s, (bytes, bytearray)) else s)]
    grams = {t[i:i + WINDOW] for t in texts for i in range(len(t) - WINDOW + 1)}
    for label, value in secrets.items():
        n = sum(value[i:i + WINDOW] in grams for i in range(len(value) - WINDOW + 1))
        if n:
            hits[label] = n
    return hits


def real_secrets():
    """Credential values on this Mac, kept in memory for comparison only and never printed."""
    out, name = {}, re.compile(r'KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE', re.I)

    def walk(v, key):  # only values whose own name says credential: scopes, dates and plan names sit next to them
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, str) and name.search(key) and len(v) >= 16 and not re.search(r'[\s/]', v):
            out[f'real:{key}:{len(out)}'] = v
    for rel, whole in (('.claude/settings.json', False), ('.claude/.credentials.json', True), ('.codex/auth.json', True), ('.pi/agent/auth.json', True)):
        try:
            doc = json.loads(read(os.path.join(HOME, rel)))
        except ValueError:
            continue
        walk(doc if whole else doc.get('env', {}), '')
    return out


# ───────────────────────── session ─────────────────────────
LOOKS = {  # what each theme draws: corners, wall, rules (one cell wide, unknown or two), cursor, and the marks on / linked / off
    'bean': ('╭╮╰╯', '│', '─╌', '>', '●◇○'), 'retro': ('╔╗╚╝', '║', '═=', '►', '★☆○'),
    'pastel': ('╭╮╰╯', '╎', '╌╌', '›', '✿◇○'), 'toy': ('┏┓┗┛', '┃', '━╍', '▸', '■◇□')}
ASCII_LOOKS = {t: ('++++', ':' if t == 'pastel' else '|', '==' if t == 'retro' else '--', '>', '*~o') for t in LOOKS}
SANDBOX = f'(version 1)(allow default)(deny file-write* (subpath "{HOME}"))'


class App:
    def __init__(self, cols, rows, args=(), env=None, home=None, tmpdir=None, secrets=None, cwd=None, command=('tui',), stdin=None, ambiguous=None):
        """ambiguous: 1 or 2 answers the app's question how wide "─" is, as a real terminal does. None never answers, like a terminal that cannot."""
        self.m, self.s = pty.openpty()
        self.winsize(cols, rows)
        self.base = termios.tcgetattr(self.s)
        self.sr, sw = os.pipe()
        os.set_blocking(self.sr, False)
        self.raw, self.dec, self.sbuf = bytearray(), codecs.getincrementaldecoder('utf-8')('replace'), b''
        self.scr = {n: Screen(rows, cols, a, mo) for n, (a, mo) in PROFILES.items()}
        if ambiguous:
            self.scr = {n: sc for n, sc in self.scr.items() if sc.amb == ambiguous}
        self.P = next(iter(self.scr.values()))
        self.st, self.first_ms, self.lat = {}, None, []
        self.bad, self.screens, self.summaries = {}, {}, {}
        self.states = bytearray()  # all the app ever told the tests about itself
        self.secrets = secrets if secrets is not None else REAL
        e = dict(CLEAN_ENV, TERM='xterm-256color', PATH=SHIM + ':' + os.environ['PATH'], TMPDIR=tmpdir or REAL_TMP, MAMEMOP_TUI_STATE_FD=str(sw), **(env or {}))
        cmd = ['node', CLI, *command, *args]
        if home:
            e['HOME'] = home
        else:
            e.setdefault('XDG_CONFIG_HOME', os.path.join(TMP, 'no-config'))  # a theme saved on this Mac must not change what is tested
            if DARWIN:
                cmd = ['sandbox-exec', '-p', SANDBOX, *cmd]
        self.ascii = not re.search('utf-?8', e.get('LC_ALL') or e.get('LC_CTYPE') or e.get('LANG') or 'utf-8', re.I)
        self.t0 = time.perf_counter()
        self.p = subprocess.Popen(cmd, stdin=self.s if stdin is None else stdin, stdout=self.s, stderr=self.s, env=e, cwd=cwd or TMP, pass_fds=[sw], start_new_session=True)
        os.close(sw)
        if ambiguous:
            self.wait()
            assert b'\x1b[6n' in self.raw, 'the app did not ask'
            self.key(f'\x1b[1;{ambiguous + 1}R'.encode())

    def winsize(self, cols, rows):
        fcntl.ioctl(self.m, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

    def pump(self, timeout):
        r, _, _ = select.select([self.m], [], [], timeout)
        if r:
            data = os.read(self.m, 65536)
            self.raw += data
            if self.first_ms is None and b'\x1b[?2026l' in self.raw:
                self.first_ms = (time.perf_counter() - self.t0) * 1000
            t = self.dec.decode(data)
            for sc in self.scr.values():
                sc.feed(t)
        try:
            got = os.read(self.sr, 1 << 20)
            self.sbuf += got; self.states += got
        except OSError:
            pass
        *done, self.sbuf = self.sbuf.split(b'\n')
        for d in done:
            self.st = json.loads(d)
            if self.st['summary']:
                self.summaries[(self.st['summary']['full'], self.st['summary']['w'])] = self.st['summary']['lines']
        return bool(r)

    def wait(self, pred=lambda: True, timeout=20, what='a frame'):
        end = time.perf_counter() + timeout
        while time.perf_counter() < end:
            if self.st and self.P.fid == self.P.frames == self.st['f'] and pred():  # the simulator has drawn exactly what the app reports, and is not halfway into the next frame
                return self
            if self.p.poll() is not None and not self.pump(0.02):
                break
            self.pump(0.02)
        raise RuntimeError(f'timeout waiting for {what}; exit={self.p.poll()} page={self.st.get("page")} sel={self.st.get("sel")}')

    def ready(self):
        self.wait(lambda: self.st['ready'], what='background loading')
        self.check_frame()
        return self

    def key(self, k):
        f, t = self.st['f'], time.perf_counter()
        os.write(self.m, k)
        self.wait(lambda: self.st['f'] > f, 5, f'the frame after {k!r}')
        self.lat.append((time.perf_counter() - t) * 1000)
        self.check_frame()
        return self

    def keys(self, *ks):
        for k in ks:
            self.key(k)
        return self

    def type(self, s):
        return self.keys(*(ch.encode() for ch in s))

    def goto(self, want, first=DOWN):
        for k in (first, UP if first == DOWN else DOWN):
            last = None
            while self.st['sel'] != last:
                if (self.st['sel'] or '').startswith(want):
                    return self
                last = self.st['sel']
                self.key(k)
        raise RuntimeError(f'{want} not found on {self.st["frame"]}')

    def home(self):
        """The first row of the top screen, from any page."""
        while self.st['page'] != 'top':
            self.key(LEFT)
        last = None
        while self.st['sel'] != last:
            last = self.st['sel']
            self.key(UP)
        return self

    @property
    def look(self):
        return (ASCII_LOOKS if self.ascii else LOOKS)[self.st['theme']]

    def dots(self):
        on, linked, off = self.look[4]
        return '[-^.!%s]' % (on + linked + off) if self.ascii else '[▲△·!%s]' % (on + linked + off)

    def cells(self, r):
        """One row as the user reads it: without the walls of the frames, except the one between list and pane. The cursor of any theme reads ">"."""
        row = [' ' if c is None else c[0] for c in self.P.g[r]]
        for box in self.st['lists']:
            if box['y'] <= r < box['y'] + box['h'] and row[box['x']] == self.look[3]:
                row[box['x']:box['x'] + self.P.g[r][box['x']][1]] = '>' + ' ' * (self.P.g[r][box['x']][1] - 1)
        for f in self.st['frames']:
            if f['y'] < r < f['y'] + f['h'] - 1:
                for c in self.walls(f):
                    if c != self.st['div'] and row[c] == self.look[1]:
                        row[c:c + self.P.g[r][c][1]] = ' ' * self.P.g[r][c][1]
        return row

    @staticmethod
    def unruled(row):
        """A group heading without the line that runs from it to the edge."""
        return re.sub(r'^(  [^ >].*?) [─╌═=━╍-]{2,}$', r'\1', row)

    def walls(self, f):
        return f['x'], f['x'] + f['w'] - (1 if self.ascii else self.st['ambiguous'])

    def unmarked(self, row):
        """A row of a list without the dot in front of its name, which marks() reads."""
        return re.sub(r'^(  (?:> |  ))(?:%s) {1,2}(?=\S)' % self.dots(), r'\1', row)

    def text(self):
        return '\n'.join(self.unmarked(''.join(self.cells(r)).rstrip()) for r in range(self.st['rows']))

    def bean(self):
        """The rows with the bean and its mop: half blocks or colours behind the text, or the drawing made of letters."""
        drawn = [r for r in range(self.st['rows']) if any(c and (c[3] or c[0] in tuple('▀▄█')) for c in self.P.g[r])]
        top = next((r for r in range(self.st['rows']) if '.------.' in self.P.row_text(r)), None)
        return drawn or ([] if top is None else [top, top + 1, top + 2])

    def goto_first(self):
        while self.st['index'] > 0:
            self.key(PGUP)

    def region(self, box):
        """The rows of one list or pane, from 2 cells before it: there a list has its "> " in cell 2, wherever it is on the screen."""
        return [''.join(self.cells(r)[box['x'] - 2:box['x'] + box['w']]).rstrip() for r in range(box['y'], box['y'] + box['h'])]

    def pane_rows(self):
        return [self.unruled(l) for l in self.region(self.st['pane'])]

    def list_rows(self, marked=False):
        for box in self.st['lists']:
            for l in self.region(box):
                yield self.unruled(l if marked else self.unmarked(l))

    def marks(self):
        """What the rows of the lists say, by their dot: [(dot, text)]."""
        rows = [re.match(r'^  (?:> |  )(%s) {1,2}(\S.*)' % self.dots(), l) for l in self.list_rows(marked=True)]
        return [(m[1], re.sub(r'\s+', ' ', m[2])) for m in rows if m]

    def flag(self, rule, detail):
        self.bad.setdefault(rule, []).append(str(detail)[:160])

    def check_frame(self):
        """Rules that hold on every settled screen, not only on chosen ones."""
        if self.st['small'] != (self.st['cols'] < MIN_SIZE[0] or self.st['rows'] < MIN_SIZE[1]):
            self.flag('notice', f'small is {self.st["small"]} at {self.st["cols"]}x{self.st["rows"]}')
        if self.st['small']:
            return self.check_notice()
        st, text, d = self.st, self.text(), self.st['div']
        foot = self.P.row_text(st['rows'] - 1)
        listing = st['frame'] == st['page'] and st['items'] > 0
        self.screens[text] = (st['page'], st['sel'] or '')
        corners, wall, *_ = self.look
        if not st['frames'] or st['frames'][0]['x'] or max(f['x'] + f['w'] for f in st['frames']) != st['cols'] or len(st['frames']) != 2 + st['stacked']:
            self.flag('frames', st['frames'])
        for sc in self.scr.values():
            at = lambda r, c: '' if sc.g[r][c] is None else sc.g[r][c][0]
            for f in st['frames']:
                a, b = self.walls(f)
                for r in range(f['y'], f['y'] + f['h']):
                    want = corners[:2] if r == f['y'] else corners[2:] if r == f['y'] + f['h'] - 1 else wall * 2
                    after = [c for c in range(b + sc.amb, min(f['x'] + f['w'] + 1, st['cols'])) if at(r, c).strip()]
                    if at(r, a) + at(r, b) != want or after:
                        self.flag('frames', sc.row_text(r))
        for sc in self.scr.values():
            stray = [(r, c) for r, cells in enumerate(sc.g) for c, x in enumerate(cells) if x and x[3] and not (st['stacked'] and 2 <= c < 2 + BEAN_W and st['bodyTop'] <= r < st['bodyTop'] + BEAN_H)]
            if stray:
                self.flag('background only behind the bean', stray[:5])
        if st['page'] == 'top' and not st['typing'] and ('Tab all Mac' if st['scope'] == 'repo' else 'Tab this ') not in foot:
            self.flag('footer', 'no Tab hint on the top screen: ' + foot)
        if foot.count('Esc') > 1:
            self.flag('footer', 'Esc twice: ' + foot)
        if re.search(r'pg ?up|page', foot, re.I):
            self.flag('footer', 'names a silent key: ' + foot)
        if st['explain'] and 'Space or Esc close' not in foot:
            self.flag('footer', 'no close key: ' + foot)
        if st['filter'] and listing and not st['explain'] and not st['typing'] and 'Esc clear search' not in foot:
            self.flag('footer', 'no "Esc clear search": ' + foot)
        if st['view'] and st['items'] and st['page'] == st['frame'] != 'top' and not st['explain'] and not st['typing'] and 'v next view' not in foot:
            self.flag('footer', 'no "v next view": ' + foot)
        left = list(self.list_rows())
        last = left[-1] if left else ''
        heading = re.match(r'  [^ >]', last) and st['page'] == st['frame']
        if heading and (st['frame'].split(':')[0] in ('top', 'cat', 'list') and st['sel'] or last.strip() == 'Related'):
            self.flag('heading alone on the last row', last)

    def check_notice(self):
        """In a window that is too small there is the notice, whole, and nothing else."""
        st, text = self.st, self.P.text()
        cols, rows = st['cols'], st['rows']
        self.screens[text] = ('notice', '')
        said = [l.strip() for l in text.split('\n') if l.strip()]
        if cols < 42 or rows < 11:
            short = f'Needs 110 x 24, now {cols} x {rows}'
            good = len(said) == 2 and (said[0] == short if len(short) <= cols else said[0][-1] == '…' and short.startswith(said[0][:-1])) and said[1] == 'q quit'
        else:
            head = 'taller' if cols >= MIN_SIZE[0] else 'wider' if rows >= MIN_SIZE[1] else 'bigger'
            want = ['mamemop', f'Please make this window {head}.', rf'Now +{cols} x {rows}', 'Needed +110 x 24 or more', 'It opens by itself as soon as it fits.', 'No room[?] Run this for a short summary:', 'mamemop status', 'q quit']
            good = [next((i for i, w in enumerate(want) if re.search(rf'(?:^|  |\\ ){w}$', l)), None) for l in said]
            good = [i for i in good if i is not None] == list(range(len(want))) and self.P.row_text(rows - 1) == '  q quit'
        if not good or st['frames'] or re.search('tidy|check|Found|worth|spot|[0-9] (?:keys?|tools?)', text):
            self.flag('notice', text)
        for sc in self.scr.values():
            if any(x and x[3] and not 2 <= c < 2 + BEAN_W for cells in sc.g for c, x in enumerate(cells)):
                self.flag('background only behind the bean', text)

    def pane(self):
        """What the screen says about the selected item, as one line: the right side when there is one."""
        box = self.st['pane'] or {'x': 2, 'y': self.st['bodyTop'], 'w': self.st['cols'] - 2, 'h': self.st['bodyEnd'] - self.st['bodyTop']}
        return re.sub(r'\s+', ' ', ' '.join(self.region(box)))

    def says(self, words):
        """Whether a list or the pane says this, wherever its lines are broken."""
        glued = lambda t: re.sub(r'\s', '', t)
        return any(glued(words) in glued(''.join(self.region(box))) for box in [*self.st['lists'], *([self.st['pane']] if self.st['pane'] else [])])

    def explained(self):
        t = self.text()
        return self.st['explain'] and self.st['fits'] and all(h in t for h in HEADINGS)

    def roundtrip(self, close):
        before, sel = self.text(), self.st['sel']
        self.key(SPACE)
        shown = self.explained() and self.st['sel'] == sel
        self.key(close)
        return shown and not self.st['explain'] and self.st['sel'] == sel and self.text() == before

    def resize(self, cols, rows):
        for sc in self.scr.values():
            sc.resize(rows, cols)
        self.winsize(cols, rows)
        os.kill(self.p.pid, signal.SIGWINCH)
        self.wait(lambda: (self.st['cols'], self.st['rows']) == (cols, rows), what='resize')
        end = time.perf_counter() + 0.15
        while time.perf_counter() < end:
            self.pump(0.03)
        self.wait().check_frame()

    def finish(self, k=b'q', sig=None):
        os.kill(self.p.pid, sig) if sig else os.write(self.m, k) if k else None
        end = time.perf_counter() + 5
        while self.p.poll() is None and time.perf_counter() < end:
            self.pump(0.02)
        while self.pump(0.05):
            pass
        return self.p.returncode

    def verdicts(self, tag):
        """What must be true of the whole session, once it is over."""
        out = {f'{tag}: 0 overflows and 0 split characters in 3 width models ({self.P.frames} frames)': not any(s.overflow + s.split for s in self.scr.values())}
        for rule in ('frames', 'footer', 'background only behind the bean', 'heading alone on the last row', 'notice'):
            b = self.bad.get(rule, [])
            out[f'{tag}: rule "{rule}" holds on every screen{"  " + str(b[:3]) if b else ""}'] = not b
        hits = leaked(self.secrets, self.raw, self.states)
        out[f'{tag}: 0 characters of {len(self.secrets)} secrets in {len(self.raw)} bytes{"  LEAKED " + str(sorted(hits)) if hits else ""}'] = not hits
        return out

    def __enter__(self):
        return self

    def __exit__(self, *a):
        if self.p.poll() is None:
            self.p.kill()
            self.p.wait()
        for fd in (self.m, self.s, self.sr):
            os.close(fd)


# ───────────────────────── sessions on this Mac's own data ─────────────────────────
def skill_modes():
    auto, manual = set(), set()
    for d in ('.agents/skills', '.claude/skills', '.codex/skills', '.pi/agent/skills', '.config/opencode/skills', '.gemini/skills', '.gemini/config/skills'):
        root = os.path.join(HOME, d)
        for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
            text = read(os.path.join(root, name, 'SKILL.md'))
            if text:
                head = text.split('\n---', 1)[0]
                (manual if re.search(r'^disable-model-invocation:\s*true\s*$', head, re.M) else auto).add(name)
    return auto, manual - auto


def real_scenario(cols, rows):
    tag, out = f'{cols}x{rows}', {}
    ok = lambda name, v: out.__setitem__(f'{tag}: {name}', bool(v))
    with App(cols, rows) as a:
        a.ready()
        ok('top shows findings and starts on the first one', a.st['sel'].startswith('find:'))
        for want in ('find:secret', 'find:codex', 'find:hook'):
            if want == 'find:codex' or f"'{want}" in repr(finding_ids(a)):
                a.goto(want)
                ok(f'Space and Esc round-trips on {want}', a.roundtrip(SPACE) and a.roundtrip(ESC))
        a.goto('find:codex').key(ENTER)
        ok(f'the Codex finding opens its {MANUAL} skills', a.st['items'] == MANUAL)
        # 4 hops down, then back up
        trail = [(a.st['page'], a.st['sel'])]
        for step in (ENTER, 'agent:', 'cap:codex/skills'):
            a.key(step) if step == ENTER else a.goto(step).key(ENTER)
            trail.append((a.st['page'], a.st['sel']))
        a.key(ENTER)
        ok('5 pages deep', len({p for p, _ in trail}) == 4 and a.st['page'].startswith('skill:'))
        back = True
        for page, _ in reversed(trail):
            a.key(LEFT)
            back &= a.st['page'] == page
        a.key(BKSP)
        ok('Left and Backspace retrace every step to the same item', back and a.st['page'] == 'top' and a.st['sel'].startswith('find:codex'))
        before = a.text()
        a.type('jkhlgGbv123')
        ok('vim and layout keys do nothing', a.text() == before)

        # PageUp and PageDown on a long list
        a.goto('cat:skills').key(ENTER)
        total, start, i, steps = a.st['items'], a.st['sel'], a.st['index'], 0
        a.key(PGDN)
        jump, visible = a.st['index'] - i, sum(bool(re.match(r'  (  |> )\S', l)) for l in a.list_rows())
        ok(f'PageDown moves about one screen in Skills ({jump} rows, {visible} visible)', 5 < jump <= visible)
        while a.st['index'] < total - 1 and steps < total:
            a.key(PGDN); steps += 1
        a.key(PGDN)
        ok(f'PageDown reaches and stops at the last of {total} skills', a.st['index'] == total - 1 and steps < total / 5)
        for _ in range(steps + 2):
            a.key(PGUP)
        ok('PageUp returns to the first skill', a.st['sel'] == start)

        # a skill with a long SKILL.md (preferring one with non-ASCII prose if installed)
        long_skill = None
        for d in ('.agents/skills', '.claude/skills'):
            root_d = os.path.join(HOME, d)
            if not os.path.isdir(root_d):
                continue
            for n in sorted(os.listdir(root_d)):
                txt = read(os.path.join(root_d, n, 'SKILL.md'))
                if txt.count('\n') >= 50:
                    if JP.search(txt):
                        long_skill = (n, True); break
                    if not long_skill:
                        long_skill = (n, False)
            if long_skill and long_skill[1]:
                break
        if long_skill:
            sname, has_jp = long_skill
            a.type('/' + sname).key(ENTER)
            if a.st['items'] and a.st['sel'].endswith('/' + sname):
                ok('search shows the match count and "Esc clear search"', re.search(rf'\d+ of {total} match', a.text()) and 'Esc clear search' in a.text().split('\n')[-1])
                ok('Space and Esc round-trips on a skill', a.roundtrip(SPACE) and a.roundtrip(ESC))
                a.key(ENTER).goto('file:').key(ENTER)
                if has_jp:
                    ok('non-ASCII SKILL.md is shown', len(JP.findall(a.text())) > 20)
                first, n = a.text(), 0
                a.key(PGDN)
                ok('PageDown scrolls a long file', a.text() != first and 'Line 1 of' not in a.text())
                while n < 200:
                    seen = a.text(); a.key(PGDN); n += 1
                    if a.text() == seen:
                        break
                a.key(SPACE); ok('Explain works inside a file', a.explained()); a.key(ESC)
                for _ in range(n + 2):
                    a.key(PGUP)
                ok('PageUp returns to line 1 of the file', a.text() == first)
                a.keys(ESC, SPACE); page = a.st['page']; a.key(ESC); stay = a.st['page'] == page and not a.st['explain']
                a.keys(SPACE, LEFT)
                ok('with Explain open Esc closes it and Left leaves the page', stay and a.st['page'] == 'cat:skills' and not a.st['explain'])
            a.key(ESC); ok('Esc clears the search first', a.st['page'] == 'cat:skills' and not a.st['filter'])
        else:
            out[f'{tag}: SKIP long SKILL.md (none installed)'] = None
        a.key(ESC); ok('Esc then leaves the page', a.st['page'] == 'top')

        a.goto('cat:worktrees').key(ENTER)
        if WORKTREE_JP:
            jp_path, jp_name = WORKTREE_JP
            a.goto('wt:' + jp_path)
            ok('non-ASCII worktree label is whole', jp_name in a.text())
        else:
            out[f'{tag}: SKIP non-ASCII worktree (none on this machine)'] = None
        a.key(ESC)

        failed, opened = [], 0
        for c in ('agents', 'hooks', 'apps', 'plugins', 'mcp', 'files', 'worktrees', 'memory', 'skills'):
            a.goto('cat:' + c)
            a.key(SPACE); opened += 1; a.explained() or failed.append(c); a.keys(SPACE, ENTER)
            for i in range(a.st['items']):
                if c not in ('skills', 'memory') or i % 9 == 0:
                    a.key(SPACE); opened += 1; a.explained() or failed.append(a.st['sel']); a.key(ESC)
                    a.key(ENTER); a.key(LEFT)
                elif cols == SIZES[0][0]:  # every description is laid out at least once on its own page
                    a.key(ENTER); a.key(LEFT)
                a.key(DOWN)
            a.key(LEFT)
        ok(f'Explain fits on every item ({opened} opened){"  " + str(failed[:4]) if failed else ""}', not failed)
        ok('q exits 0', a.finish() == 0)
        reds = set(re.findall(rb'\x1b\[(?:38;5;210|31)m(?:\x1b\[\d*m)*([^\x1b]*)', bytes(a.raw)))
        ok('red is used only for keys in plain text', all(x in (b'!', b'Exposed key', b'key in plain text') or re.fullmatch(rb'\d+ keys?', x) for x in reds))
        out[f'{tag}: key to frame: median {statistics.median(a.lat):.0f} ms, slowest {max(a.lat):.0f} ms (under 500)'] = max(a.lat) < 500
        out.update(a.verdicts(tag))
        return out, a.screens, a.summaries


def days(ms):
    return max(0, (datetime.date.today() - datetime.date.fromtimestamp(ms / 1000)).days)


def git_truth(path):
    """Does this folder hold work that is not online? Asked of Git directly, in other words than the app uses."""
    def git(*a):
        r = subprocess.run(['git', '-c', 'core.fsmonitor=false', '-C', path, *a], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0'))
        return r.stdout.strip() if r.returncode == 0 else None
    trees = [b.split('\n') for b in (git('worktree', 'list', '--porcelain') or '').split('\n\n')]
    main = trees[0][0] == 'worktree ' + os.path.realpath(path)
    elsewhere = [l[len('branch refs/heads/'):] for t in trees[1:] for l in t if l.startswith('branch ')]
    known = [] if git('rev-parse', '-q', '--verify', 'HEAD') is None else ['HEAD']
    refs = known + ([f'--exclude={b}' for b in elsewhere] + ['--branches'] if main else [])
    commits = len((git('rev-list', *refs, '--not', '--remotes') or '').split()) if refs else 0
    return bool(git('status', '--porcelain')) or commits > 0, commits, bool(git('remote'))


def real_worktrees():
    """(folder, branch) of every worktree the app can find on this Mac: standard folders, projects recorded by Claude Code and Codex, and this repository."""
    try:
        found = list(json.loads(read(os.path.join(HOME, '.claude.json')) or '{}').get('projects', {}))
    except ValueError:
        found = []
    found += [REPO, *re.findall(r'^\[projects\."([^"]+)"\]', read(os.path.join(HOME, '.codex/config.toml')), re.M)]
    for d in ('Projects', 'Code', 'Developer', 'dev', 'src', 'repos', 'work', 'workspace', 'workspaces', 'git', 'GitHub'):
        found += [os.path.dirname(g) for deep in ('*', '*/*') for g in glob.glob(os.path.join(HOME, d, deep, '.git'))]
    out = set()
    for p in {os.path.realpath(p) for p in found if os.path.isdir(p)}:
        r = subprocess.run(['git', '-c', 'core.fsmonitor=false', '-C', p, 'worktree', 'list', '--porcelain', '-z'], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0'))
        for block in r.stdout.split('\0\0'):
            entry = dict(l.partition(' ')[::2] for l in block.split('\0') if l)
            if 'worktree' in entry:
                out.add((entry['worktree'], entry.get('branch', '').replace('refs/heads/', '', 1)))
    return sorted(out)


def snapshot(a, name):
    if SNAPSHOTS:
        write(os.path.join(SNAPSHOTS, f'{name}-{a.st["cols"]}x{a.st["rows"]}.txt'), a.text() + '\n')


def real_upgrades(cols, rows):
    """Scope, search over everything, work that is only on this Mac, and which tools can use a skill. Started inside this repository."""
    tag, out = f'this Mac, in a project, {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:300]}', bool(v))
    foot = lambda: a.P.row_text(rows - 1)
    name = os.path.basename(REPO)
    with App(cols, rows, cwd=REPO) as a:
        a.wait(); head = a.P.row_text(0)
        ok('starts on everything on this Mac', a.st['scope'] == 'global' and 'This project' not in head and 'Tab this project' in foot(), head)
        a.ready(); snapshot(a, '1-top-all-mac')
        before = a.text()

        # scope
        a.key(TAB); top = a.text()
        ok('Tab shows this project and says so', a.st['scope'] == 'repo' and re.match(rf'  mamemop .*  This project: {re.escape(name)}$', a.P.row_text(0)) and 'Tab all Mac' in foot(), top)
        ok('categories without anything of this project say so calmly', 'Uses global settings only' in top and len(re.findall(r'^\s+(?:> )?(?:AI Tools|Chat Memory|Skills|Hooks|Apps|Plugins|MCP Servers|Worktrees|Config Files)\b', top, re.M)) == 9, top)
        ok('findings about other places are gone', not re.search('Codex loads|deleted folder|see \\d+ skill', top))
        snapshot(a, '2-top-this-project')
        repo_cfgs = [p for p in ('CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.codex/config.toml') if os.path.exists(os.path.join(REPO, p))]
        a.goto('cat:files').key(ENTER)
        if repo_cfgs:
            ok('Config Files holds project configs only', any(p in a.text() for p in repo_cfgs) and '~/.claude/settings.json' not in a.text())
            a.key(ENTER)
            ok('a project file says where it comes from', any(a.st['page'].endswith('/' + p) for p in repo_cfgs) and f'This project ({name})' in a.text() and f'This project: {name}' in a.text())
        else:
            ok('Config Files excludes global settings in project scope', '~/.claude/settings.json' not in a.text())
        page = a.st['page']; a.key(TAB)
        ok('Tab from a subpage stays on it', a.st['scope'] == 'global' and a.st['page'] == page != 'top', a.st['page'])
        a.home(); ok('and Left leads back to the same first screen', a.text() == before, a.text())
        a.type('/' + name).key(TAB)
        ok('Tab while typing keeps the search', a.st['scope'] == 'repo' and a.st['filter'] == name and a.st['typing'] and a.st['page'] == 'top')
        a.key(ESC).goto('cat:worktrees').key(ENTER)
        ok('Worktrees holds only this project', a.st['items'] >= 1 and a.st['sel'].endswith('/' + name))
        a.key(TAB).home()

        # search over everything (using items discovered dynamically on this machine)
        a.type('/')
        queries = [(name, ['Worktrees'], name)]
        if glob.glob(HOME + '/.codex/*herdr*.sh'):
            queries.insert(0, ('herdr', ['Needs attention', 'Hooks'], ''))
        first_skill = next((n for n in sorted(os.listdir(os.path.join(HOME, '.agents/skills'))) if os.path.exists(os.path.join(HOME, '.agents/skills', n, 'SKILL.md'))), None) if os.path.isdir(os.path.join(HOME, '.agents/skills')) else None
        if first_skill:
            queries.append((first_skill[:10], ['Skills'], first_skill))
        for idx, (q, heads, want) in enumerate(queries):
            a.type(q)
            t = a.text()
            ok(f'searching everything for "{q}" finds {", ".join(heads)}', f'Search everything: {q}_' in t and re.search(r'\b(1 match|\d+ matches)\b', t) and all(re.search(rf'^  {h}\b', t, re.M) for h in heads) and want in t, t)
            if idx == 0:
                a.key(ENTER); snapshot(a, '3-search')
                results, good = a.text(), True
                for step in range(min(a.st['items'], 8)):
                    sel, seen = a.st['sel'], a.text()
                    a.key(ENTER); opened = a.st['page'] != 'top'
                    a.key(LEFT if step % 2 else ESC)
                    good = good and opened and a.text() == seen and a.st['sel'] == sel
                    a.key(DOWN)
                ok('every match opens, and Left or Esc returns to the same results', good)
                a.key(ESC)
                ok('Esc then clears the search', a.st['page'] == 'top' and not a.st['filter'] and a.text() == before, results)
                a.type('/')
            else:
                a.keys(*[BKSP] * len(q))
        a.type('zzqx').key(ENTER)
        ok('a search without matches says so', 'Nothing matches "zzqx"' in a.text() and '0 matches' in a.text())
        a.keys(ESC)

        # work that is only on this Mac
        a.goto('cat:worktrees').key(ENTER); snapshot(a, '4-worktrees')
        wrong, risky, whole, checked_unsent = [], set(), [], False
        for _ in range(a.st['items']):
            path = a.st['sel'][3:].replace('~', HOME, 1)
            truth, commits, remote = git_truth(path)
            a.key(SPACE); t = a.pane()
            if commits > 0 and remote and not checked_unsent:
                snapshot(a, '5-worktree-explain')
            a.key(SPACE)
            told = 'no copy on GitHub or another online server' in t
            count_ok = not commits or f'{commits} commit' in t
            if told != truth or not count_ok or (not truth and remote and 'had an online copy as of last contact' not in t):
                wrong.append((os.path.basename(path), truth, commits, t[:200]))
            if truth:
                risky.add(subprocess.run(['git', '-C', path, 'worktree', 'list', '--porcelain'], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0')).stdout.split('\n')[0])
            row = next((l for l in a.list_rows() if l.startswith('  > ')), '')
            whole.append(row)
            if commits > 0 and remote and not checked_unsent:
                checked_unsent = True
                ok(f'unsent remote repo agrees with Git ({commits} commits not online)', told == truth and f'{commits} not sent' in row, row)
            a.key(DOWN)
        ok(f'all {len(whole)} worktrees agree with Git about work that is only here', not wrong, wrong)
        tags = '\n'.join(whole)
        ok('row tags are short and plain', re.search(r'no online copy · \d+ commits?', tags) and re.search(r'\d+ not sent · (?:\d+ unsaved|today|\d+(?:d|w|mo) ago)', tags) and not any('…' in r for r in whole), tags)
        a.key(ESC)
        ok(f'the finding counts {len(risky)} projects', re.search(rf'Work in {len(risky)} projects? exists only here', a.text()), a.text())
        ok('there is one finding about worktrees', a.text().count('exists only here') + a.text().count('exists only on this Mac') == 1 and 'unsaved edits' not in a.text())

        # skills
        claude, shared = (set(os.listdir(os.path.join(HOME, d))) for d in ('.claude/skills', '.agents/skills'))
        missing = sorted(n for n in shared - claude if os.path.exists(os.path.join(HOME, '.agents/skills', n, 'SKILL.md')))
        if missing:
            ok(f'the finding counts {len(missing)} skills Claude Code cannot see', f"Claude Code can't see {len(missing)} skill" in a.text())
            a.goto('find:claude-missing').key(SPACE); t = a.pane(); snapshot(a, '6-missing-skills-explain')
            ok('its Explain names the cause and the command', a.explained() and 'without a shortcut for Claude Code' in t and 'mamemop fix --kind missing-link' in t, t)
            a.keys(SPACE, ENTER)
            listed = []
            for _ in range(a.st['items']):
                listed.append(a.st['sel'].split('/')[-1]); a.key(DOWN)
            ok('Enter lists exactly those skills', sorted(listed) == missing, listed)
            a.key(ENTER); snapshot(a, '7-skill-missing-in-claude')
            ok('a skill shows which tools can use it', re.search(r'Where it works', a.text()) and 'Claude Code: no link' in a.text() and re.search(r'(?:Antigravity|pi|opencode)[^:]*: linked', a.text()) and 'Codex: loads it' in a.text(), a.text())
            a.keys(ESC, ESC)
        else:
            out[f'{tag}: SKIP missing Claude Code shortcuts (none on this Mac)'] = None
        usage = {}
        for k, u in json.loads(read(HOME + '/.claude.json') or '{}').get('skillUsage', {}).items():
            n, last = usage.get(k.split(':')[-1], (0, 0)); usage[k.split(':')[-1]] = (n + u['usageCount'], max(last, u.get('lastUsedAt', 0)))
        known = [n for n in sorted(usage) if n in shared | claude and usage[n][1]]
        if known:
            n = max(known, key=lambda x: usage[x][0]); uses, last = usage[n]; d = days(last)
            when = 'today' if d < 1 else f'{d}d ago' if d < 14 else r'\d+(?:w|mo) ago'
            a.goto('cat:skills').key(ENTER).goto(next(f'skill:~/{d_}/{n}' for d_ in ('.agents/skills', '.claude/skills') if os.path.isdir(f'{HOME}/{d_}/{n}') and not os.path.islink(f'{HOME}/{d_}/{n}')))
            row = next(l for l in a.list_rows() if l.startswith('  > '))
            ok(f'the most used skill shows how often and when ({n}: {uses})', re.search(rf'\b{uses}×, {when}', row), row)
            ok('unused skills carry no tag', not re.search(r'never used|\b0×|no recorded', '\n'.join(a.list_rows())))
            snapshot(a, '8-skills-list'); a.keys(ESC)
        ok('q exits 0', a.finish() == 0)
        out[f'{tag}: slowest key {max(a.lat):.0f} ms (under 500)'] = max(a.lat) < 500
        out.update(a.verdicts(tag))
        return out, a.screens, a.summaries


def finding_ids(a):
    ids = []
    while a.st['sel'].startswith('find:'):
        ids.append(a.st['sel'])
        a.key(DOWN)
    a.goto(ids[0], UP)
    return ids


def real_sizes(cols, rows):
    with App(cols, rows) as a:
        a.ready().keys(SPACE, DOWN, ENTER, SPACE, PGDN, ESC, ESC).goto('cat:files').keys(ENTER, ENTER, PGDN, PGUP, SPACE)
        a.keys(ESC, ESC, ESC).goto('cat:memory').keys(ENTER, SPACE, SPACE, DOWN, SPACE, SPACE, ENTER, SPACE, SPACE, ENTER, ESC, ESC, PGDN)
        code = a.finish()
        v = a.verdicts(f'{cols}x{rows}')
        return {f'{cols}x{rows}: no width errors, layout rules hold, clean exit{"" if all(v.values()) else "  " + str([k for k in v if not v[k]])}': code == 0 and all(v.values())}, a.screens, a.summaries


def real_resize():
    with App(160, 45) as a:
        a.ready().goto('cat:worktrees').key(ENTER)
        a.goto('wt:' + (WORKTREE_JP[0] if WORKTREE_JP else '')).key(SPACE)
        big, sel = a.text(), a.st['sel']
        a.resize(80, 24)
        mid = a.st['small'] and a.st['sel'] == sel and a.st['explain'] and 'Please make this window bigger.' not in a.text() and 'Please make this window wider.' in a.text()
        a.resize(160, 45)
        same = a.text() == big and not a.st['small'] and a.st['sel'] == sel
        a.finish()
        return {'live resize 160x45 -> 80x24 -> 160x45 shows the notice, keeps the item and Explain, and returns to the same screen': mid and same, **a.verdicts('resize')}, a.screens, a.summaries


def too_small(cols, rows):
    """Below 110x24 there is only the notice: it fits, it is calm, and no key but q and Ctrl+C does anything."""
    tag, out = f'too small {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-small-{cols}-{rows}'))
    before, utf, bean = fingerprint(home), {'LC_ALL': 'en_US.UTF-8'}, cols >= 64 and rows >= 14
    first = []
    looks = [('one cell', {}, 1), ('two cells', {}, 2), ('width unknown', {}, None), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None), *((t, {'MAMEMOP_THEME': t}, 1) for t in LOOKS if t != 'bean')]
    for name, env, told in looks:
        t_, letters = name + ': ', name in ('NO_COLOR', 'outside UTF-8')
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), env={**utf, **env}, ambiguous=told) as a:
            a.ready(); t, was = a.text(), {k: v for k, v in a.st.items() if k != 'f'}; snapshot(a, 'small-' + name.replace(' ', '-'))
            first.append(a.first_ms)
            ok(t_ + 'the bean is there only when it fits', len(a.bean()) == (0 if not bean else 3 if letters else BEAN_H), t)
            for k in (DOWN, ENTER, SPACE, b'f', b'y', ENTER, b'u', b'y', ESC, b't', b'r', TAB, b'/', b'x', b'v', b'?', LEFT, RIGHT, UP, PGDN, PGUP, BKSP):
                a.key(k)
                if a.text() != t or {x: v for x, v in a.st.items() if x != 'f'} != was:
                    ok(f'{t_}{k!r} does nothing', False, a.st); break
            else:
                ok(t_ + 'no key does anything', True)
            stop, want = (b'\x03', 130) if name == 'two cells' else (b'q', 0)
            code, raw = a.finish(stop), bytes(a.raw)
            ok(f'{t_}{stop!r} exits {want} and restores the terminal', code == want and termios.tcgetattr(a.s)[3] == a.base[3] and raw.rfind(b'\x1b[?1049l') > raw.rfind(b'\x1b[?1049h') >= 0 and raw.rfind(b'\x1b[?25h') > raw.rfind(b'\x1b[?25l'), code)
            ok(t_ + 'colour only when allowed', not COLOR_SGR.search(raw) if name == 'NO_COLOR' else COLOR_SGR.search(raw) or cols < 42 or rows < 11)
            if name == 'outside UTF-8':
                ok(t_ + 'no line or block characters', not re.search('[\u2500-\u25ff]', raw.decode()))
            words = [b.pattern for x in a.screens for b in BANNED if b.search(x)]
            ok(t_ + '0 banned words', not words, words)
            out.update(a.verdicts(f'{tag}, {name}'))
    ok(f'first frame: median {statistics.median(first):.0f} ms, slowest {max(first):.0f} ms (median under 500)', statistics.median(first) < 500)
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def too_small_live():
    """Shrinking and widening a window: everything is where it was, and nothing that was not on screen can be confirmed."""
    tag, out = 'too small, live', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-small-live'))
    before, config, big = contents(home), os.path.join(home, '.codex/config.toml'), (160, 45)
    session = lambda size: App(*size, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1)
    state = lambda a: {k: v for k, v in a.st.items() if k != 'f'}
    KEPT = ('page', 'frame', 'sel', 'index', 'items', 'filter', 'typing', 'explain', 'view', 'theme', 'scope')

    with session(big) as a:
        a.ready(); fresh = a.text(); a.finish()
    with session((80, 24)) as a:
        a.ready().resize(*big); ok('what was loaded behind the notice is there once it fits', a.text() == fresh, a.text())

        def there_and_back(where, *sizes):
            t, was = a.text(), state(a)
            for size in sizes or ((109, 24), (110, 23), (40, 12)):
                a.resize(*size)
                kept = a.st['small'] and all(a.st[k] == was[k] for k in KEPT)
                a.keys(DOWN, b'x', ENTER, b'y', TAB, SPACE, BKSP, ESC, LEFT, b'?', b't', b'v')
                kept = kept and all(a.st[k] == was[k] for k in KEPT)
                a.resize(*big)
                ok(f'{where}: back from {size[0]}x{size[1]} on the same screen', kept and a.text() == t and state(a) == was, (a.st, a.text()))
        a.goto('cat:hooks'); there_and_back('the first screen', *SMALL_SIZES)
        a.key(SPACE); there_and_back('Explain'); a.key(SPACE)
        a.goto('cat:skills').key(ENTER).goto('skill:~/.agents/skills/manual-1'); there_and_back('a list')
        a.key(b'v'); there_and_back('a view'); a.type('/man').key(ENTER).key(DOWN); there_and_back('a finished search'); a.key(ESC)
        a.type('/man'); there_and_back('while typing a search'); a.keys(ESC, LEFT)
        a.goto('cat:files').key(ENTER).goto('file:~/.claude/CLAUDE.md').key(ENTER).keys(PGDN, DOWN)
        ok('a file is scrolled', 'Line 1 of' not in a.text() and 'Line ' in a.text(), a.text()); there_and_back('a scrolled file'); a.key(b'?'); there_and_back('the keys'); a.keys(ESC, ESC, ESC)

        a.goto('find:folders', UP).key(b'f'); shown = a.text()
        ok('a fix is about to be confirmed', a.st['page'] == 'change:preview' and a.st['seen'] and 'Press Enter or y to apply' in a.pane(), shown)
        there_and_back('a fix preview', *SMALL_SIZES)
        a.resize(80, 24); a.keys(b'y', ENTER)
        a.winsize(*big); a.keys(b'y', ENTER)  # wide again, but the app has not been told, so it has drawn nothing
        ok('Enter and y confirm nothing that is not on screen', a.st['small'] and not a.st['seen'] and a.st['page'] == 'change:preview' and contents(home) == before, a.st)
        a.resize(*big); ok('the preview comes back unconfirmed', a.st['seen'] and a.text() == shown and contents(home) == before, a.st)
        a.key(b'y'); a.wait(lambda: a.st['ready'], what='the result')
        ok('and once it is on screen again, y applies it', a.st['page'] == 'change:result' and '/no/such' not in read(config), a.text())
        there_and_back('a result'); a.key(ESC)
        a.type('/man'); a.resize(80, 24); ok('q quits from the notice, whatever is below it', a.finish() == 0)
        out.update(a.verdicts(tag))
    with session(big) as a:  # a terminal that reports no size at all
        a.ready().winsize(0, 0); os.kill(a.p.pid, signal.SIGWINCH)
        a.wait(lambda: a.st['cols'] != big[0], what='a frame without a size')
        ok('a terminal that does not say how large it is gets 110x24, not the notice', (a.st['cols'], a.st['rows'], a.st['small']) == (*MIN_SIZE, False) and 'Worth a sweep' in a.text(), a.st)
        ok('and works', a.key(DOWN).st['index'] == 1); a.finish()
    return out, {}, {}


def restore(how, want, command=('tui',), cols=MIN_SIZE[0], rows=MIN_SIZE[1]):
    with App(cols, rows, command=command, env={'MAMEMOP_TUI_SIMULATE_CRASH': '1'} if how == 'crash' else None) as a:
        a.wait()
        raw_mode = not termios.tcgetattr(a.s)[3] & (termios.ECHO | termios.ICANON)
        code = a.finish(k={'q': b'q', 'Ctrl+C': b'\x03'}.get(how), sig=getattr(signal, how, None) if how.startswith('SIG') else None)
        raw = bytes(a.raw)
        undone = all(raw.rfind(on) > raw.rfind(off) >= 0 for on, off in ((b'\x1b[?1049l', b'\x1b[?1049h'), (b'\x1b[?25h', b'\x1b[?25l'), (b'\x1b[?7h', b'\x1b[?7l')))
        told = how != 'crash' or b'simulated crash' in raw[raw.rfind(b'\x1b[?1049l'):]
        tag = '' if (cols, rows) == MIN_SIZE else f' {cols}x{rows}'
        return {f'{" ".join(("mamemop", *command))}{tag}: terminal restored after {how} (exit {code})': raw_mode and undone and told and code == want and termios.tcgetattr(a.s)[3] == a.base[3]}, {}, {}


def colorless(cols, rows):
    out = {}
    for name, args, env in (('--no-color', ['--no-color'], None), ('NO_COLOR=1', [], {'NO_COLOR': '1'}), ('default', [], None)):
        with App(cols, rows, args=args, env=env) as a:
            a.ready().keys(SPACE, SPACE, ENTER, PGDN, LEFT).goto('cat:skills').keys(ENTER, ENTER, ENTER, LEFT, LEFT)
            code, n = a.finish(), len(COLOR_SGR.findall(bytes(a.raw)))
            good = n > 0 if name == 'default' else n == 0 and b'\x1b[7m' in a.raw  # the selection stays visible without colour
            out[f'{cols}x{rows} {name}: {n} colour codes'] = good and code == 0
    return out, {}, {}


# ───────────────────────── a HOME full of made-up secrets ─────────────────────────
MARKER = 'PLAINVISIBLE' + 'WXYZ' * 40  # an ordinary long word: proves that wrapped text is found in the stream


def _build_mock(root):
    rng, secrets = random.Random(20261223), {}

    def c(label, prefix=''):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return prefix + secrets[label]
    home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    f = lambda rel, text, mode=0o644: write(os.path.join(home, rel), text, mode)
    J = lambda v: json.dumps(v, indent=2)
    hook = lambda cmd: [{'hooks': [{'type': 'command', 'command': cmd}]}]
    f('.claude/settings.json', J({
        'skillOverrides': {'manual-2': 'off'}, 'model': 'opus', 'apiKeyHelper': f'echo {c("settings apiKeyHelper")}',
        'env': {'OPENCODE_API_KEY': c('settings env key'), 'SOME_TOKEN': c('settings env token', 'sk-ant-api03-'), 'PLAIN_NAME': c('settings env plain name')},
        'permissions': {'allow': [f'Bash(X_SECRET={c("settings permission")} ./deploy.sh)']},
        'mcpServers': {'m': {'url': f'https://u:{c("settings url")}@example.com', 'headers': {'X-Custom': c('settings header')}, 'args': ['--api-key', c('settings args')]}},
        'hooks': {'SessionStart': hook(f'HOOK_API_KEY={c("claude hook env prefix")} {home}/.claude/start-hook.sh --token {c("claude hook flag")}'),
                  'PreToolUse': hook(f'AUTH_TOKEN={c("claude hook without script")}'),
                  'SessionEnd': hook(f'"/Applications/Acme Helper.app/Contents/Resources/bye.sh" --token {c("claude hook app bundle")}'),
                  'Stop': hook(f'curl -H "Authorization: Bearer {c("claude hook header")}" https://me:{c("claude hook url")}@example.com/stop.sh?token={c("claude hook query")}')},
        'enabledPlugins': {'offplugin@market': False, 'onplugin@market': True}}))
    f('.claude/settings.local.json', J({'env': {'LOCAL': c('local settings env')}, 'hooks': {'Notification': hook(f'node notify.js --password={c("local hook flag")}')}}))
    f('.claude/.credentials.json', J({'claudeAiOauth': {'accessToken': c('claude credentials'), 'refreshToken': c('claude refresh')}}))
    f('.claude/CLAUDE.md', f'# Notes\n\npassword: {c("claude md password")}\nghp token {c("claude md github", "ghp_")}\n' + 'plain line\n' * 80 + f'API_KEY={c("claude md last line")}\n')
    f('.codex/auth.json', J({'OPENAI_API_KEY': c('codex auth key'), 'tokens': {'id_token': c('codex auth token')}}))
    f('.codex/AGENTS.md', f'Use `--api-key {c("codex agents md")}`.\n')
    f('.codex/config.toml', f'''model = "gpt"
api_token = "{c('toml top level')}"
[mcp_servers.local]
command = "/usr/bin/run --api-key {c('toml mcp command')}"
args = ["--token", "{c('toml args')}"]
env = {{ PLAIN = "{c('toml inline env')}" }}
[mcp_servers.remote]
url = "https://user:{c('toml url password')}@mcp.example.com/sse?api_key={c('toml url query')}"
[mcp_servers.remote.http_headers]
X-Custom = "{c('toml header')}"
[mcp_servers.local.env]
PLAIN_NAME = "{c('toml env')}"
CERT = """
{c('toml multi-line')}
"""
[plugins."codexoff@market"]
enabled = false
[projects."/no/such/folder/one"]
trust_level = "trusted"
[projects."/no/such/folder/two"]
trust_level = "trusted"
''')
    f('.codex/hooks.json', J({'hooks': {'SessionStart': hook(f'/bin/sh {home}/.codex/run.sh --secret {c("codex hook flag")}'), 'Stop': hook(f'GH_TOKEN={c("codex hook env")} notify')}}))
    f('.codex/herdr-helper.sh', f'#!/bin/sh\nexport HERDR_TOKEN="{c("script export")}"\ncurl -u me:{c("script basic auth")} https://example.com\n-----BEGIN RSA PRIVATE KEY-----\n{c("script private key")}\n-----END RSA PRIVATE KEY-----\n')
    f('.pi/agent/auth.json', J({'opencode-go': {'type': 'api_key', 'key': c('pi auth')}}))
    f('.pi/agent/extensions/ext.ts', f'const apiKey: string = "{c("pi extension literal")}"\nconst token = process.env.X_TOKEN ?? "{c("pi extension fallback")}"\n')
    os.symlink('../auth.json', os.path.join(home, '.pi/agent/extensions/innocent.json'))
    f('.config/opencode/plugins/plug.js', f'const init = {{\n  headers: {{\n    "X-Custom": "{c("opencode plugin header")}",\n  }},\n}}\n')
    f('.pi/agent/extensions/broken.json', f'{{ "roles": {{ "note": "{c("broken json")}" }}, oops {c("broken json bare")}')
    f('.orca/state.json', '{}')  # an app known only from its folder
    f('.mytool/api-key.enc', c('encrypted key'))
    os.symlink('../../../.mytool/api-key.enc', os.path.join(home, '.pi/agent/extensions/linked.enc'))
    f('.agents/.skill-lock.json', J({'skills': {'demo': {'source': f'https://x-access-token:{c("skill source url")}@github.com/a/b', 'installedAt': '2026-12-01T00:00:00Z'}}}))
    f('.gemini/GEMINI.md', f'eyJhbGciOiJIUzI1NiJ9.{c("jwt body")}.{c("jwt signature")}\n')
    f('.agents/skills/demo/SKILL.md', f'---\nname: demo\ndescription: 日本語の説明。 Run with DEMO_API_KEY={c("skill description")} or --token {c("skill description flag")}.\ndisable-model-invocation: true\n---\n# 見出し\n\nMarker: see {MARKER} here\n'
      + f'token: {c("skill body")}\nBearer {c("skill bearer")}\n{c("skill openai key", "sk-proj-")}\n' + '本文です。\n' * 60 + f'last_password = "{c("skill last line")}"\n')
    for i in range(3):
        f(f'.agents/skills/manual-{i}/SKILL.md', f'---\nname: manual-{i}\ndescription: Manual skill {i}.\ndisable-model-invocation: true\n---\nBody.\n')
    f('.agents/skills/auto-one/SKILL.md', '---\nname: auto-one\ndescription: Automatic.\n---\nBody.\n')
    os.makedirs(os.path.join(home, '.claude/skills'))
    for n in ('auto-one', 'manual-1'):
        os.symlink(f'../../.agents/skills/{n}', os.path.join(home, '.claude/skills', n))
    f('.claude.json', J({
        'numStartups': 3, 'projects': {os.path.join(home, 'recorded/by-claude'): {'history': [c('claude.json project history')]}}, 'machineNote': c('claude.json plain field'), 'customApiKeyResponses': {'approved': [c('claude.json approved key')]},
        'oauthAccount': {'emailAddress': c('claude.json oauth email'), 'accountUuid': c('claude.json oauth id')}, 'primaryApiKey': c('claude.json api key'),
        'skillUsage': {'pack:manual-0': {'usageCount': 5, 'lastUsedAt': int(time.time() * 1000) - 2 * 86400_000}, 'nobody': {'usageCount': 1, 'note': c('claude.json skill usage')}},
        'mcpServers': {'home-web': {'type': 'http', 'url': f'https://me:{c("claude.json url login")}@mcp.example.com/{c("claude.json url path")}/mcp?key={c("claude.json url query")}', 'headers': {'X-Custom': c('claude.json header')}},
                       'home-tool': {'command': f'run --token {c("claude.json command")}', 'args': ['--api-key', c('claude.json args')], 'env': {'HOME_TOOL_KEY': c('claude.json env'), 'PLAIN': c('claude.json plain env')}}},
        'padding': ['x' * 100] * 3000}))  # as big as the real one: over the preview limit
    p = 'projects/app/'
    f(p + '.mcp.json', J({'mcpServers': {'repo-web': {'url': f'https://mcp.example.com/s/{c("repo mcp url path")}/sse', 'headers': {'Authorization': f'Bearer {c("repo mcp header")}'}}, 'home-tool': {'command': 'npx', 'args': ['-y', 'server', f'--token={c("repo mcp args")}'], 'env': {'REPO_TOOL_KEY': c('repo mcp env')}}}}))
    f(p + '.claude/settings.json', J({'env': {'SHARED_API_KEY': c('repo settings env')}, 'hooks': {'Stop': hook(f'TOKEN={c("repo hook env")} ./done.sh --secret {c("repo hook flag")}')}, 'enabledPlugins': {'repoplugin@market': True}, 'mcpServers': {'repo-settings': {'command': 'x', 'env': {'A': c('repo settings mcp env')}}}}))
    f(p + '.claude/settings.local.json', J({'env': {'LOCAL_TOKEN': c('repo local env'), 'PLAIN': c('repo local plain env')}, 'permissions': {'allow': [f'Bash(API_KEY={c("repo local permission")} ./x)']}, 'hooks': {'PreToolUse': hook(f'node herdr-hook.js --password {c("repo local hook")}')}, 'disabledMcpjsonServers': ['home-tool']}))
    f(p + 'CLAUDE.md', f'Use password: {c("repo claude md")}\n')
    f(p + '.codex/config.toml', f'[mcp_servers.repo-codex]\nurl = "https://x/?token={c("repo codex url")}"\n[mcp_servers.repo-codex.env]\nA = "{c("repo codex env")}"\n')
    f(p + '.claude/skills/app-skill/SKILL.md', f'---\nname: app-skill\ndescription: Only for this app. API_KEY={c("repo skill description")}\n---\npassword: {c("repo skill body")}\n')
    # skills that live elsewhere and are linked in: one per way of finding out where a skill came from
    skill = lambda d, n: (f(f'{d}/SKILL.md', f'---\nname: {n}\ndescription: Linked skill {n}.\n---\nBody.\n'), os.symlink(os.path.join(home, d), os.path.join(home, '.claude/skills', n)))
    f('tools/pack/package.json', J({'name': '@acme/pack', 'version': '1.2.0', 'repository': f'https://me:{c("package url")}@example.com/pack.git', 'config': {'api_key': c('package config')}}))
    skill('tools/pack/skills/from-package', 'from-package')
    skill('tools/checkout/skills/from-git', 'from-git')
    skill('tools/loose/from-nowhere', 'from-nowhere')
    f('.codex/plain.sh', f'#!/bin/sh\nexport PLAIN_TOKEN={c("plain script export")}\n')
    os.symlink(f'/no/such/skill?token={c("broken link target")}', os.path.join(home, '.claude/skills/ghost'))
    git = lambda d, *a: subprocess.run(['git', '-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', *a], check=True, capture_output=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    checkout = os.path.join(home, 'tools/checkout')
    git(checkout, 'init', '-q', '-b', 'main'); git(checkout, 'remote', 'add', 'origin', f'https://me:{c("skill remote login")}@github.com/acme/checkout.git?token={c("skill remote query")}')
    for d in ('recorded/by-claude', 'elsewhere/by-env'):  # outside every standard folder
        os.makedirs(os.path.join(home, d)); git(os.path.join(home, d), 'init', '-q', '-b', 'main')
    repo = os.path.join(home, 'projects/app')
    f('projects/app/a.txt', 'one\n')
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x')
    git(repo, 'remote', 'add', 'origin', f'https://t:{c("git remote")}@example.com/a.git')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/日本語', os.path.join(home, 'projects/app-feature'))
    f('projects/app/a.txt', f'API_KEY={c("changed file")}\n')

    # one repository for every way work can be online or not
    def make(name, commits=1, push=True):
        d = os.path.join(home, 'projects', name)
        os.makedirs(d); git(d, 'init', '-q', '-b', 'main')
        for i in range(commits):
            git(d, 'commit', '-q', '--allow-empty', '-m', str(i))
        if push:
            bare = os.path.join(root, name + '.git')
            subprocess.run(['git', 'init', '-q', '--bare', bare], check=True, env=dict(CLEAN_ENV, HOME=home))
            git(d, 'remote', 'add', 'origin', bare); git(d, 'push', '-q', '-u', 'origin', 'main')
        return d
    make('synced'); make('solo', 3, push=False); make('playground', 9, push=False); make('empty', 0, push=False)
    side = make('side')
    git(side, 'checkout', '-q', '-b', 'idea'); [git(side, 'commit', '-q', '--allow-empty', '-m', 'x') for _ in range(2)]; git(side, 'checkout', '-q', 'main')
    old = time.time() - 4 * 86400
    aged = make('aged', 0, push=False)
    for i in range(2):
        subprocess.run(['git', '-C', aged, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x'], check=True, env=dict(CLEAN_ENV, HOME=home, GIT_COMMITTER_DATE=f'{int(old)} +0000'))
        if i == 0:
            subprocess.run(['git', 'init', '-q', '--bare', os.path.join(root, 'aged.git')], check=True, env=dict(CLEAN_ENV, HOME=home))
            git(aged, 'remote', 'add', 'origin', os.path.join(root, 'aged.git')); git(aged, 'push', '-q', '-u', 'origin', 'main')
    os.path.exists(os.path.join(aged, '.git/index')) and os.utime(os.path.join(aged, '.git/index'), (old, old))
    local = make('follows')  # a branch that follows a local branch, not one online
    git(local, 'worktree', 'add', '-q', '--track', '-b', 'topic', os.path.join(home, 'projects/follows-topic'), 'main')
    git(os.path.join(home, 'projects/follows-topic'), 'commit', '-q', '--allow-empty', '-m', 'x'); git(local, 'merge', '-q', '--ff-only', 'topic'); git(local, 'reset', '-q', '--soft', 'HEAD~1')
    git(os.path.join(home, 'projects/follows-topic'), 'branch', '-q', '-f', 'base', 'topic'); git(os.path.join(home, 'projects/follows-topic'), 'branch', '-q', '-u', 'base')
    broken = make('broken')
    write(os.path.join(broken, '.git/index'), 'not an index')
    cache = os.path.join(tmp, 'mamemop-cache')
    write(os.path.join(cache, 'codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': ['auto-one', 'demo', 'manual-0', 'manual-1']}))
    write(os.path.join(cache, 'ask.json'), json.dumps({'Claude Code': {'at': '2026-12-23', 'skills': ['auto-one']}}))
    write(os.path.join(cache, 'usage.json'), json.dumps({'demo': 4}))
    return home, tmp, secrets


MOCK_TEMPLATE = None
MOCK_SECRETS = None


def _mock_template():
    """Build the mock fixture tree once per process and reuse it as a read-only template."""
    global MOCK_TEMPLATE, MOCK_SECRETS
    if MOCK_TEMPLATE is None:
        root = tempfile.mkdtemp(prefix='mock-template-', dir=TMP)
        atexit.register(shutil.rmtree, root, True)
        _, _, secrets = _build_mock(root)
        MOCK_TEMPLATE, MOCK_SECRETS = root, secrets
    return MOCK_TEMPLATE, MOCK_SECRETS


def build_mock(root):
    """Clone the cached mock template into root, relocating the template paths embedded in it."""
    template, secrets = _mock_template()
    if os.path.exists(root):
        raise RuntimeError(f'build_mock root already exists: {root}')
    shutil.copytree(template, root, symlinks=True)
    src, dst = template.encode(), root.encode()
    for d, dirs, files in os.walk(root):
        for n in dirs:
            p = os.path.join(d, n)
            if os.path.islink(p):
                target = os.readlink(p)
                if template in target:
                    os.unlink(p)
                    os.symlink(target.replace(template, root), p)
        for n in files:
            p = os.path.join(d, n)
            if os.path.islink(p):
                target = os.readlink(p)
                if template in target:
                    os.unlink(p)
                    os.symlink(target.replace(template, root), p)
                continue
            with open(p, 'rb') as f:
                data = f.read()
            if src in data:
                st = os.stat(p)
                with open(p, 'wb') as f:
                    f.write(data.replace(src, dst))
                os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))
    return os.path.join(root, 'home'), os.path.join(root, 'tmp'), dict(secrets)


def fingerprint(root):
    out = {}
    for d, dirs, files in os.walk(root):
        for n in dirs + files:
            p = os.path.join(d, n)
            st = os.lstat(p)
            out[p] = (st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino)
        st = os.lstat(d)
        out[d] = (st.st_mode, st.st_mtime_ns, st.st_ctime_ns)
    return out


PAGE_KINDS = {'top', 'cat', 'list', 'agent', 'cap', 'skill', 'hook', 'app', 'plugin', 'mcp', 'wt', 'file', 'memory'}
FINDING_KINDS = {'secret', 'codex', 'changes', 'claude-missing', 'hook', 'folders', 'plugins', 'shortcut'}
CATEGORIES = {'agents', 'memory', 'skills', 'hooks', 'apps', 'plugins', 'mcp', 'worktrees', 'files'}


def shell(cols, rows):
    """Header, frames, footer and the bean, on terminals that draw "─" one or two cells wide, with colour, without, and outside UTF-8."""
    tag, out = f'shell {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-shell-{cols}-{rows}'))
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    clean = os.path.join(TMP, f'clean-home-{cols}-{rows}'); os.makedirs(clean, exist_ok=True)
    utf, ansi, plain = {'LC_ALL': 'en_US.UTF-8'}, {'LC_ALL': 'C'}, {'NO_COLOR': '1', 'LC_ALL': 'en_US.UTF-8'}
    for name, env, told in (('width unknown', utf, None), ('one cell', utf, 1), ('two cells', utf, 2), ('NO_COLOR', plain, 1), ('outside UTF-8', ansi, None)):
        t_, solid = f'{name}: ', '-' if env is ansi else '─' if told == 1 else '╌'
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready(); t = a.text(); snapshot(a, 'shell-' + name.replace(' ', '-'))
            head = a.P.row_text(0)
            ok(t_ + 'the header has the brand, the numbers and the scope', re.match(r'  mamemop  bean +4 keys(?: · |, )\d+ to check(?: · |, )5 tools +This Mac$', re.sub('·  +', '· ', head)), head)
            ok(t_ + 'the first frame is titled, and gives its room to the list', 'Worth a sweep' in a.P.row_text(a.st['bodyTop'] - 1), t)
            ok(t_ + 'the bean says what it found, inside that frame and beside the rows', len(a.bean()) == (3 if name in ('NO_COLOR', 'outside UTF-8') else 8) and all(a.st['frames'][0]['y'] < r < a.st['frames'][1]['y'] - 1 for r in a.bean()) and '4 keys sitting out' in t.split('Overview')[0], t)
            lines = [a.P.row_text(r) for r in (1, rows - 2)] if rows >= 30 else []
            ok(t_ + 'lines run from edge to edge under the header and over the footer', all(l == solid * cols for l in lines), lines)
            a.goto('cat:skills').key(ENTER); t = a.text()
            ok(t_ + 'a page has its name in the header and the frame, and where you are below', a.P.row_text(0).startswith('  mamemop > Skills ') and ' Skills ' in a.P.row_text(a.st['bodyTop'] - 1) and f' 1 of {a.st["items"]} ' in a.P.row_text(a.st['bodyEnd']) and 'sitting out' not in t, t)
            a.keys(b'v', b'v', b'v', b'v', SPACE, ESC, b'/', b'a', ESC, ENTER).goto('file:').key(ENTER)
            for n in (1, 2):
                ok(t_ + f'the frame of a file says it starts at line {n}', f' Line {n} of ' in a.P.row_text(a.st['bodyEnd']) or n > 1, a.text()); a.key(DOWN)
            a.home().key(TAB).goto('cat:memory').key(ENTER); a.home(); a.key(TAB)
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0', code == 0)
            ok(t_ + 'the bean has its own colours, and none when they are not allowed', (b'48;5;113' in raw) == (name not in ('NO_COLOR', 'outside UTF-8')), raw[:300])
            ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == ('NO_COLOR' not in env))
            ok(t_ + 'the brand is green and plain', ('NO_COLOR' in env) != (b'\x1b[1m\x1b[38;5;113mmame\x1b[39mmop' in raw))
            ok(t_ + 'what is only linked is never green', not re.search(rb'38;5;113m[^\x1b]*linked', raw))
            if env is ansi:
                ok(t_ + 'no line or block characters', not re.search('[\u2500-\u25ff]', raw.decode()))
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(cols, rows, home=clean, tmpdir=os.path.join(TMP, f'clean-tmp-{cols}-{rows}'), secrets={}, env=utf, cwd=clean) as a:
        a.ready(); t = a.text(); snapshot(a, 'shell-tidy')
        ok('with nothing to do the bean is happy', 'All tidy on this Mac.' in t and 'Housekeeping' in t and 'Worth a sweep' not in t and 'to check' not in a.P.row_text(0) and len(a.bean()) == 8, t)
        a.finish(); out.update(a.verdicts(tag + ', tidy'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def list_design(cols, rows):
    """The first screen with its bean, and one shape for the rows of every list: a dot, the name, a short fact."""
    tag, out = f'list design {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-design-{cols}-{rows}'))
    small = [f'tiny-{i:02}' for i in range(14)]
    for i, n in enumerate(small):
        write(os.path.join(home, f'.agents/skills/{n}/SKILL.md'), f'---\nname: {n}\ndescription: {"x" * (20 - i)}\n---\nBody.\n')
    write(os.path.join(tmp, 'mamemop-cache/codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': ['auto-one', 'demo', 'manual-0', 'manual-1', *small]}))
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    utf = {'LC_ALL': 'en_US.UTF-8'}
    ASCII = dict(zip('●▲△◇○·!', '*^-~o.!'))
    for name, env, told in (('one cell', utf, 1), ('two cells', utf, 2), ('NO_COLOR', {**utf, 'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_, dot = f'{name}: ', (lambda d: ASCII[d]) if env.get('LC_ALL') == 'C' else (lambda d: d)
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready(); t = a.text(); snapshot(a, 'design-top-' + name.replace(' ', '-'))
            boxes = a.st['frames']; title = lambda f: a.P.row_text(f['y'])[f['x']:f['x'] + f['w']]
            ok(t_ + 'the first screen is what is worth a sweep, then the overview and the selected row', a.st['stacked'] and ' Worth a sweep ' in title(boxes[0]) and boxes[0]['w'] == cols and ' Overview ' in title(boxes[1]) and boxes[1]['y'] == boxes[0]['y'] + boxes[0]['h'], t)
            at = a.bean()
            ok(t_ + 'the bean is inside the first frame', at and all(boxes[0]['y'] < r < boxes[0]['y'] + boxes[0]['h'] - 1 for r in at), t)
            shown = [l for l in a.list_rows() if re.match(r'  [ >] (AI Tools|Chat Memory|Skills|Hooks|Apps|Plugins|MCP Servers|Worktrees|Config Files) ', l)]
            ok(t_ + 'all 9 categories are in view, without a filter for tools', len(shown) == 9 and not re.search(r'All +Claude Code +Codex', t), shown)
            want = {'secret': '!', 'codex': '▲', 'changes': '▲', 'claude-missing': '△', 'hook': '△', 'folders': '△', 'plugins': '△', 'shortcut': '△'}
            seen, last = {}, None
            while a.st['sel'].startswith('find:') and a.st['sel'] != last:
                last = a.st['sel']; row = next((l for l in a.list_rows(marked=True) if l.startswith('  > ')), '')
                seen[last] = (row[4:5], ' f fix' in a.text() or 'f preview fix' in a.text()); a.key(DOWN)
            ok(t_ + 'every finding can be selected, in view, with the mark of its kind', len(seen) == 12 and {i.split(':')[1] for i in seen} == set(want) and all(m == dot(want[i.split(':')[1]]) for i, (m, _) in seen.items()), seen)
            ok(t_ + 'and f is offered on all that can be fixed', {i for i, (_, f) in seen.items() if f} >= {'find:claude-missing', 'find:folders', 'find:plugins'} and any(f for i, (_, f) in seen.items() if i.startswith('find:shortcut')), seen)
            ok(t_ + 'no shouted labels and no brackets around a state', not re.search(r'\b(SECURITY|WASTE|CHANGES|CLEANUP|FACTS)\b|\[(ON|OFF|SECRET)\]', '\n'.join(a.screens)))
            a.home().key(SPACE); ok(t_ + 'Explain opens below, and the row stays in view', a.explained() and any(l.startswith('  > ') for l in a.list_rows()), a.text()); a.key(SPACE)

            pages, rows_of = {}, {}
            for c in sorted(CATEGORIES):
                a.home().goto('cat:' + c).key(ENTER); snapshot(a, f'design-{c}-{name.replace(" ", "-")}')
                got, bad, last = {}, [], None
                while a.st['sel'] != last:
                    last = a.st['sel']
                    row = next((l for l in a.list_rows(marked=True) if l.startswith('  > ')), '')
                    m = re.match(r'  > (\S)( +)(\S.*)', row)
                    if not m or m[1] not in [dot(d) for d in ASCII] or cp_width(m[1], a.P.amb) + len(m[2]) != (3 if name == 'two cells' else 2):
                        bad.append(row)
                    got[last] = (m[1], re.sub(r'\s+', ' ', m[3])) if m else ('', row)
                    if a.bean():
                        bad.append('bean')
                    a.key(DOWN)
                pages[c] = bad; rows_of[c] = got
            ok(t_ + 'every row of every list has a dot, its name in one column, and no bean beside it', not any(pages.values()), pages)
            says = lambda c, id_: next(((m, x) for i, (m, x) in rows_of[c].items() if i.startswith(id_)), None)
            for c, id_, want in (('hooks', 'hook:claude-code:SessionStart', ('●', 'start-hook.sh Claude Code, SessionStart')), ('mcp', 'mcp:~/.claude.json#home-web', ('●', 'home-web on')), ('mcp', 'mcp:~/.claude.json#home-tool', ('▲', 'home-tool on differs')),
                                ('mcp', 'mcp:~/projects/app/.mcp.json#home-tool', ('○', 'home-tool off for app, differs')), ('skills', 'skill:~/.agents/skills/auto-one', ('●', 'auto-one')), ('skills', 'skill:~/.agents/skills/manual-1', ('▲', 'manual-1 early')),
                                ('skills', 'skill:~/.agents/skills/manual-2', ('◇', 'manual-2')), ('skills', 'skill:~/.agents/skills/demo', ('△', 'demo used 4×, not in Claude Code')), ('plugins', 'plugin:claude-code:offplugin', ('○', 'offplugin off')), ('plugins', 'plugin:claude-code:onplugin', ('●', 'onplugin on')),
                                ('agents', 'agent:claude-code', ('●', 'Claude Code 1 skill loaded')), ('agents', 'agent:codex', ('▲', 'Codex loads 3 manual-only skills')), ('agents', 'agent:pi', ('◇', 'pi 19 linked')), ('files', 'file:~/.claude/settings.json', ('!', '~/.claude/settings.json key in plain text')), ('files', 'file:~/.codex/hooks.json', ('·', '~/.codex/hooks.json hooks'))):
                ok(t_ + f'{id_} reads "{" ".join(want)}"', says(c, id_) == (dot(want[0]), want[1]), says(c, id_))
            heads = [l for l in re.findall(r'^  (?! )(?!> )\S.*', '\n'.join(t for t, (p, _) in a.screens.items() if p == 'cat:hooks'), re.M) if '.sh' in l or '.js' in l]
            ok(t_ + 'no script is the heading of its own group', not heads, heads)

            # many small skills share a row in Chat Memory, and are still found and opened
            a.home().goto('cat:memory').key(ENTER).goto('memory:skill/small'); row = next(l for l in a.list_rows() if l.startswith('  > ')); n = int(re.search(r'(\d+) smaller skills', row)[1])
            ok(t_ + 'small skills share one row with a size and a bar', n >= 5 and re.search(r'smaller skills +\d+ bytes +[●=]', row), row)
            a.key(ENTER); ok(t_ + 'which opens all of them', a.st['page'] == 'memory:skill/small' and a.st['items'] == n, a.text()); a.key(LEFT)
            a.type('/tiny-13').key(ENTER); ok(t_ + 'searching the page finds a skill inside that row', a.st['items'] == 1 and a.st['sel'].endswith('/tiny-13'), a.text()); a.key(ESC)
            a.home(); code, raw = a.finish(), bytes(a.raw).decode()
            ok(t_ + 'q exits 0', code == 0)
            if name in ('one cell', 'two cells'):
                ok(t_ + 'each dot has its own colour, and unconfirmed is never green', all(x in raw for x in ('38;5;113m●', '38;5;215m▲', '38;5;173m△', '38;5;210m!', '\x1b[2m○', '\x1b[2m◇')) and '38;5;113m◇' not in raw)
            bars = re.findall(r'\x1b\[7m(.*?)\x1b\[0m', re.sub(r'\x1b\[7m[^\x1b]*\x1b\[27m', '', raw))  # without the blocks of the bean
            ok(t_ + 'the selected row is plain reverse video, without colour', bars and not any(re.search(r'\x1b\[[34][\d;]*m', b) for b in bars), bars[:2])
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def scope_toggle(cols, rows):
    """Tab changes the scope of the page that is open: the page, the selected item and the search stay when they can."""
    tag, out = f'scope toggle {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-scope-{cols}'))
    before, skill = fingerprint(home), 'skill:~/projects/app/.claude/skills/app-skill'
    session = lambda cwd: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=cwd)
    at = lambda a: (a.st['scope'], a.st['page'], a.st['sel'])
    says = lambda a, words: words in re.sub(r'\s+', ' ', ' '.join(a.list_rows()))
    EMPTY = 'Nothing here belongs to this project alone. Your global settings still apply.'
    with session(os.path.join(home, 'projects/app')) as a:
        a.ready()
        for c in sorted(CATEGORIES):
            a.home().goto('cat:' + c).key(ENTER).key(TAB); there = at(a)[:2]; a.key(TAB)
            ok(f'{c}: Tab stays on the page, both ways', there == ('repo', 'cat:' + c) and at(a)[:2] == ('global', 'cat:' + c), (there, at(a)))
        a.home().goto('cat:mcp'); a.key(TAB); ok('the first screen keeps its selection', at(a) == ('repo', 'top', 'cat:mcp'), at(a)); a.key(TAB)

        # the selected item
        a.home().goto('cat:skills').key(ENTER).goto(skill); was = a.text(); a.key(TAB)
        ok('an item in both scopes stays selected', at(a) == ('repo', 'cat:skills', skill) and a.st['items'] == 1 and re.match(r'  mamemop > Skills .*  This project: app$', a.P.row_text(0)), a.text()); snapshot(a, 'scope-skills')
        a.key(TAB); ok('and back again the screen is the same', a.text() == was, a.text())
        a.goto('skill:~/.agents/skills/auto-one', UP).key(TAB)
        ok('an item of the other scope only gives way to the first row', at(a) == ('repo', 'cat:skills', skill), at(a))
        a.key(SPACE).key(TAB); ok('Explain stays open with its item', a.explained() and at(a) == ('global', 'cat:skills', skill), a.text())
        a.key(SPACE).type('/app-sk').key(TAB)
        ok('a search inside a list stays', at(a) == ('repo', 'cat:skills', skill) and a.st['filter'] == 'app-sk' and a.st['typing'], a.st); a.keys(ESC, TAB)

        # pages of one item
        a.key(ENTER).key(TAB); ok('the page of an item in both scopes stays', at(a)[:2] == ('repo', skill), at(a))
        a.goto('file:').key(ENTER); page = a.st['page']; a.key(TAB)
        ok('so does a file opened from it', page.endswith('/SKILL.md') and at(a)[:2] == ('global', page), at(a))
        a.key(LEFT); one = a.st['page']; a.key(LEFT); two = a.st['page']; a.key(LEFT)
        ok('Left then goes back one page at a time', (one, two, a.st['page']) == (skill, 'cat:skills', 'top'), (one, two))
        a.goto('cat:skills').key(ENTER).goto('skill:~/.agents/skills/auto-one').key(ENTER).key(SPACE).key(TAB)
        ok('the page of a global item closes to its list', at(a) == ('repo', 'cat:skills', skill) and not a.st['explain'], (at(a), a.text()))
        a.key(LEFT); ok('and Left leaves that list', a.st['page'] == 'top'); a.key(TAB)
        a.goto('cat:skills').key(ENTER).goto('skill:~/.agents/skills/auto-one').key(ENTER).goto('file:').key(ENTER).key(TAB)
        ok('a file opened from a global item closes with it', at(a) == ('repo', 'cat:skills', skill), at(a)); a.key(TAB)
        a.home().goto('cat:files').key(ENTER).goto('file:~/.codex/config.toml').key(ENTER).key(TAB)
        ok('a global file closes to Config Files', at(a)[:2] == ('repo', 'cat:files') and a.st['items'] > 0, at(a)); a.key(TAB)
        a.home().goto('find:folders').key(ENTER).key(TAB)
        ok('a list with nothing in the project stays, and says so', at(a) == ('repo', 'list:codex/folders', None) and says(a, EMPTY), a.text())
        a.key(LEFT); ok('and Left leaves it', a.st['page'] == 'top'); a.key(TAB)
        a.home().goto('find:codex').key(ENTER).key(TAB)
        ok('what Codex loads elsewhere is not claimed for the project', at(a) == ('repo', 'list:codex/manual', None) and says(a, EMPTY), a.text()); a.key(TAB)

        # AI Tools and what is below them
        a.home().goto('cat:agents').key(ENTER).goto('agent:claude-code').key(ENTER).key(TAB)
        ok('the page of a tool stays', at(a)[:2] == ('repo', 'agent:claude-code') and a.st['items'] > 0, at(a))
        a.goto('memory:tool/').key(ENTER).key(TAB); ok('so does its Chat Memory', at(a)[:2] == ('global', 'memory:tool/claude-code'), at(a))

        # searching everything
        a.home().type('/manual').key(TAB)
        ok('a search without matches in the project says so', a.st['scope'] == 'repo' and a.st['typing'] and a.st['items'] == 0 and 'Nothing matches "manual"' in a.text(), a.text())
        a.key(TAB); ok('and has its matches back', a.st['items'] > 0 and a.st['filter'] == 'manual', a.text())
        a.key(ENTER).goto('skill:').key(ENTER).key(TAB)
        ok('a global item found by searching closes to the search', a.st['page'] == 'top' and a.st['filter'] == 'manual' and a.st['items'] == 0, a.text())
        a.keys(LEFT, TAB); ok('and Left ends it', a.st['page'] == 'top' and not a.st['filter'])
        ok('q exits 0', a.finish() == 0)
        out.update(a.verdicts(tag))
    with session(TMP) as a:  # a folder with nothing of its own: every page is empty
        a.ready()
        for c in sorted(CATEGORIES):
            a.home().goto('cat:' + c).key(ENTER).key(TAB); whole = says(a, EMPTY); snapshot(a, 'scope-empty-' + c)
            ok(f'{c}: an empty page stays and says why in full', at(a) == ('repo', 'cat:' + c, None) and whole and '…' not in '\n'.join(a.list_rows()), a.text())
            a.key(SPACE); ok(f'{c}: Explain still works there', a.st['explain'] and a.st['page'] == 'cat:' + c and HEADINGS[0] in a.text(), a.text())
            a.keys(SPACE, ENTER, DOWN, LEFT); ok(f'{c}: Left leaves it', at(a) == ('repo', 'top', 'cat:' + c), at(a)); a.key(TAB)
        a.home().goto('cat:agents').key(ENTER).goto('agent:codex').key(ENTER).key(TAB)
        ok('a tool without anything of the project stays and says so', at(a)[:2] == ('repo', 'agent:codex') and says(a, 'Not set up in this project') and not says(a, 'Not set up yet'), a.text()); snapshot(a, 'scope-empty-codex')
        a.key(LEFT); ok('and Left leads to AI Tools', at(a) == ('repo', 'cat:agents', None), at(a))
        ok('q exits 0', a.finish() == 0)
        out.update(a.verdicts(tag + ', empty'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def mock_walk(cols, rows):
    """Open every page that can be reached, and Explain on every row of every page."""
    tag = f'mock HOME {cols}x{rows}'
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-{cols}'))
    before = fingerprint(home)
    pages, sels = set(), set()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app')) as a:
        a.ready()

        def visit():
            page = a.st['page']
            pages.add(page)
            if page.startswith('file:'):
                a.keys(SPACE, ESC)
                for _ in range(200):  # to the last line
                    seen = a.text()
                    if a.key(PGDN).text() == seen:
                        break
                return
            last = None
            while a.st['sel'] != last:
                last = a.st['sel']
                sels.add(last)
                a.keys(SPACE, SPACE, ENTER)
                if a.st['page'] != page:
                    if a.st['page'] not in pages:
                        visit()
                    a.key(LEFT)
                if (a.st['page'], a.st['sel']) != (page, last):
                    raise RuntimeError(f'going back from below {page} landed on {a.st["page"]} {a.st["sel"]}, not {last}')
                a.key(DOWN)
        visit()
        a.key(TAB).home(); all_pages, all_sels, pages, sels = pages, sels, set(), set()
        visit(); repo_pages, repo_sels = set(pages), set(sels)
        for q in ('e', 'mcp'):  # nearly everything, in both scopes: Explain and open each result
            for _ in range(2):
                a.key(TAB).type('/' + q).key(ENTER); visit(); a.key(ESC)
        pages, sels = all_pages, all_sels
        a.goto('cat:skills', UP).key(ENTER).type('/demo').keys(ENTER, ESC, LEFT)
        everything = '\n'.join(a.screens)
        code = a.finish()
        out = a.verdicts(tag)
        kinds = {p.split(':')[0] for p in pages}
        found = {s.split(':')[1] for s in sels if s.startswith('find:')}
        cats = {s.split(':')[1] for s in sels if s.startswith('cat:')}
        files = {p for p in pages if p.startswith('file:')}
        out[f'{tag}: opened {len(pages)} pages ({len(files)} files) and explained {len(sels)} items, covering every kind of page, finding and category'] = code == 0 and kinds == PAGE_KINDS and found == FINDING_KINDS and cats == CATEGORIES
        listed = ['.claude/settings.json', '.claude/settings.local.json', '.claude/CLAUDE.md', '.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md', '.codex/herdr-helper.sh', '.codex/plain.sh', '.agents/.skill-lock.json', '.pi/agent/extensions/broken.json', 'tools/pack/package.json',
                  '.gemini/GEMINI.md', '.agents/skills/demo/SKILL.md', '.pi/agent/extensions/ext.ts', '.pi/agent/extensions/innocent.json', '.config/opencode/plugins/plug.js']
        missing = [p for p in listed if f'file:~/{p}' not in files]
        out[f'{tag}: every file that holds a secret and can be listed was read to its last line{"  not opened: " + str(missing) if missing else ""}'] = not missing
        out[f'{tag}: names stay readable and values say <REDACTED>'] = '"OPENCODE_API_KEY": "<REDACTED>"' in everything and not re.search(r'\b(?:SECURITY|WASTE|CHANGES|CLEANUP)\b', everything)
        want = {f'file:~/projects/app/{p}' for p in ('.mcp.json', '.claude/settings.json', '.claude/settings.local.json', 'CLAUDE.md', '.codex/config.toml', '.claude/skills/app-skill/SKILL.md')} | {'cat:' + x for x in CATEGORIES}
        out[f'{tag}: This project opened {len(repo_pages)} pages, with every file of the project{"  not opened: " + str(want - repo_pages) if want - repo_pages else ""}'] = want <= repo_pages
        out[f'{tag}: the part of ~/.claude.json that lists services was read, and nothing else of it'] = 'file:~/.claude.json#mcpServers' in pages and 'file:~/.claude.json' not in pages and '"home-web"' in everything and not re.search('numStartups|machineNote|oauthAccount|skillUsage', everything)
        stray = sorted(s for s in repo_sels if s.startswith('find:') and s not in ('find:changes', 'find:hook:herdr') and 'projects/app' not in s)
        out[f'{tag}: This project has only its own findings{"  " + str(stray) if stray else ""}'] = not stray and {'find:changes', 'find:secret:~/projects/app/.claude/settings.json:SHARED_API_KEY', 'find:secret:~/projects/app/.claude/settings.local.json:LOCAL_TOKEN'} <= repo_sels
        out[f'{tag}: linked credential files are refused'] = all(any(p == f'file:~/.pi/agent/extensions/{n}' and 'never opened here' in t for t, (p, _) in a.screens.items()) for n in ('innocent.json', 'linked.enc'))
        out[f'{tag}: the detector works (a wrapped ordinary word is found, a planted secret too)'] = MARKER in flatten(a.raw) and bool(leaked(secrets, a.raw + list(secrets.values())[0][9:15].encode()))
        out[f'{tag}: 0 changes under HOME, including .git'] = fingerprint(home) == before
        grams = sum(len(v) - WINDOW + 1 for v in secrets.values())
        return out, {}, {}, {'secrets': len(secrets), 'grams': grams, 'bytes': len(a.raw), 'frames': a.P.frames}


def mock_upgrades(cols, rows):
    tag, out = f'mock project {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-up-{cols}'))
    app, row = os.path.join(home, 'projects/app'), lambda: next((l for l in a.list_rows() if l.startswith('  > ')), '')
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready().goto('cat:worktrees').key(ENTER)
        got = {}
        for _ in range(a.st['items']):
            a.key(SPACE); got[a.st['sel'][5:]] = (row(), a.pane()); a.keys(SPACE, DOWN)
        order = [p.split('/')[-1] for p in got]
        tags = {'solo': r'no online copy · 3 commits', 'side': r'2 not sent · today', 'aged': r'1 not sent · 4d ago', 'app': r'1 not sent · \d+ unsaved', 'playground': r'no online copy · 9 commits', 'follows-topic': r'1 not sent · today', 'synced': r'synced +today', 'empty': r'empty +nothing saved yet', 'by-claude': r'by-claude +nothing saved yet'}
        for n, rx in tags.items():
            r, t = next(v for k, v in got.items() if k.endswith('/' + n))
            ok(f'worktree "{n}" is tagged right', re.search(rx, r) and ('no copy on GitHub or another online server' in t) == (n not in ('synced', 'empty', 'by-claude')), r + t)
        ok('every folder is listed once, and none from outside the folders searched', len(order) == len(set(order)) == 12 and 'by-env' not in order, order)
        ok('real projects come before throwaway ones, synced ones after', order.index('app') < order.index('playground') < order.index('synced') and order.index('solo') < order.index('playground'), order)
        ok('a folder Git cannot read is never called safe', 'could not check whether everything here is online' in next(v for k, v in got.items() if k.endswith('/broken'))[1])
        a.key(ESC)
        ok('the finding counts projects, not folders, and leaves out empty ones', re.search('Work in 6 projects exists only here', a.text()), a.text())
        a.goto('cat:skills').key(ENTER)
        ok('uses with and without a date', re.search(r'manual-0 +5×, 2d ago', a.text()) and re.search(r'demo +used 4×', a.text()), a.text())
        for n, rx in (('manual-1', 'Claude Code[^:]*: linked'), ('auto-one', 'Claude Code[^:]*: loads it'), ('manual-2', 'Claude Code: turned off in settings'), ('demo', 'Claude Code[^:]*: no link')):
            a.goto(f'skill:~/.agents/skills/{n}').key(ENTER)
            t = re.sub(r'\s+', ' ', a.text())
            left = re.sub(r'\s+', ' ', ' '.join(a.list_rows()))  # the list of tools can wrap
            ok(f'skill "{n}" says {rx.split(": ")[1]}', re.search(rx, left) and 'Scope' not in t, a.text())
            a.key(ESC)
        for n, want in (('.agents/skills/demo', 'skills command ('), ('.agents/skills/auto-one', 'added directly'), ('tools/pack/skills/from-package', 'package (@acme/pack@1.2.0)'), ('tools/checkout/skills/from-git', 'Git (https://github.com/acme/checkout.git)'), ('tools/loose/from-nowhere', 'unknown')):
            a.goto('skill:~/' + n).key(ENTER)
            ok(f'the source of {n} is "{want}"', a.says('Source ' + want), a.text()); a.key(ESC)
        a.goto('skill:~/projects/app/').key(ENTER); ok('a project skill says so', 'This project (app)' in a.text()); a.keys(ESC, ESC)
        a.goto('cat:apps').key(ENTER).goto('app:Orca').key(ENTER)
        ok('an app with a folder shows it', re.search(r'Folder +~/\.orca\b', a.text()) and 'None found' not in a.text(), a.text()); a.key(ESC)
        a.goto('app:Acme Helper', UP).key(SPACE)
        ok('Explain for an app known only from its hook talks about hooks, not files', a.explained() and 'some of its hooks are still here' in a.pane(), a.pane()); a.keys(SPACE, ENTER)
        ok('an app known only from its hook has no folder and opens', re.search(r'Folder +None found', a.text()) and a.st['items'] == 1, a.text()); a.keys(ESC, ESC)
        a.goto('cat:files').key(ENTER).goto('file:~/.codex/plain.sh').key(SPACE)
        ok('any script in the Codex folder is listed and explained', "A shell script in Codex's settings folder." in a.pane(), a.pane()); a.keys(ESC, ESC)
        ok('a skill turned off on purpose is not counted as missing', "Claude Code can't see 2 skills" in a.text())
        a.key(TAB).goto('cat:mcp').key(ENTER)
        ok('MCP Servers of this project, one of them off', a.st['items'] == 4 and re.search(r'home-tool +off', a.text()), a.text())
        a.key(ESC).goto('cat:skills'); a.key(ENTER); ok('Skills of this project', a.st['items'] == 1); a.key(TAB)
        a.finish(); out.update(a.verdicts(tag))
    with App(cols, rows, home=home, tmpdir=tmp, secrets={}, cwd=TMP) as a:  # typed secrets are on screen here, so only matches count
        a.ready()
        found = []
        for label, s in secrets.items():
            a.type('/' + s[:7])
            if a.st['items']:
                found.append(label)
            a.key(ESC)
        ok(f'searching for the start of any of {len(secrets)} hidden values finds nothing', not found, found)
        a.key(TAB); ok('outside a Git project it says "This folder"', f'This folder: {os.path.basename(TMP)}' in a.text() and 'Not a Git project' in a.text(), a.text())
        a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, env={'MAMEMOP_REPO_ROOTS': f'/no/such/folder:~/elsewhere:{home}/projects'}) as a:
        a.ready().goto('cat:worktrees').key(ENTER).goto('wt:~/elsewhere/by-env')
        ok('MAMEMOP_REPO_ROOTS adds folders and lists nothing twice', a.st['items'] == 13, a.text()); a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=home) as a:
        a.ready().key(TAB).goto('cat:files').key(ENTER)
        ok('started in the home folder, global files are not claimed by a project', a.st['items'] == 0 and 'Nothing here belongs' in a.text(), a.text()); a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app-feature')) as a:
        a.ready().key(TAB)
        ok('a linked worktree belongs to its main project', 'This project: app' in a.text())
        a.goto('cat:worktrees').key(ENTER); ok('and shows all folders of it', a.st['items'] == 2); a.finish()
    out[f'{tag}: 0 changes under HOME, including .git'] = fingerprint(home) == before
    return out, {}, {}


def linked_skills(cols, rows):
    """AI Tools before and after a tool was asked: what is only linked on disk is never shown as loaded."""
    tag, out = f'linked skills {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-linked-{cols}'))
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'))
    flat = lambda: re.sub(r'\s+', ' ', a.text())
    row = lambda: re.sub(r'\s+', ' ', next((l for l in a.list_rows() if l.startswith('  > ')), '')).strip()

    def names():
        got = []
        for _ in range(a.st['items']):
            got.append(a.st['sel'].split('/')[-1]); a.key(DOWN)
        return sorted(got)
    shared = ['auto-one', 'demo', 'manual-0', 'manual-1', 'manual-2']
    claude = ['auto-one', 'from-git', 'from-nowhere', 'from-package', 'manual-1']

    with session() as a:
        a.ready().goto('cat:agents').key(ENTER)
        for tool, name, want in (('pi', 'pi', shared), ('opencode', 'opencode', sorted({*shared, *claude, 'app-skill'})), ('antigravity', 'Antigravity', shared)):
            a.goto(f'agent:{tool}', UP)
            ok(f'{tool} is tagged with its count on disk', row() == f'> {name}' + (f' {len(want)} linked' if want else ''), row())
            ok(f'{tool} says so beside the list too', f'{len(want)} linked (not confirmed)' in a.pane(), a.pane())
            a.key(SPACE)
            ok(f'Explain for {tool} counts, claims nothing about chats and names the command', a.explained() and f'{len(want)} linked skill' in a.pane() and 'does not confirm which skills load' in a.pane() and 'mamemop skills --ask' in a.pane(), a.pane())
            a.keys(SPACE, ENTER)
            ok(f'the {tool} page says {len(want)} linked', re.search(rf'Skills +{len(want)} linked\b', a.text()) and 'loaded' not in a.text(), a.text())
            if want:
                a.goto(f'cap:{tool}/skills').key(SPACE)
                ok(f'Explain for the skills of {tool}', a.explained() and 'A skill is a set of written instructions' in a.pane(), a.pane())
                a.keys(SPACE, ENTER)
                ok(f'the skills of {tool} do not point to r', 'not checked' not in flat() and 'Press r' not in flat(), a.text())
                ok(f'the linked skills of {tool} are listed', 'Linked skills (not confirmed)' in a.text() and names() == want, a.text())
                a.goto('skill:~/.agents/skills/manual-1').key(ENTER)
                ok(f'a skill opened from there is linked to {tool}, not loaded by it', re.search(rf'^    {name} +linked\b', a.text(), re.M) and not re.search(rf'^    {name} +loads it', a.text(), re.M), a.text())
                a.keys(ESC, ESC)
            a.key(ESC)
        for tool, fact, listed in (('codex', '4 loaded, 3 manual-only', ['auto-one', 'demo', 'manual-0', 'manual-1']), ('claude-code', '1 loaded', ['auto-one'])):
            a.goto(f'agent:{tool}', UP)
            ok(f'{tool} was asked, so its tag never says linked', 'linked' not in row(), row())
            a.key(ENTER)
            ok(f'{tool} still says what it loads', re.search(rf'Skills +{fact}', a.text()) and 'linked' not in flat(), a.text())
            a.goto(f'cap:{tool}/skills').key(ENTER); t = a.text(); got = [n for n in names() if n != 'missing']
            ok(f'{tool} still lists the skills it loads', ('All skills it loads' in t) == (tool != 'codex') and ('Manual-only skills it loads' in t) == (tool == 'codex') and 'not confirmed' not in t and set(listed) < set(got) and all(n in t.split('Linked, but not loaded')[0] for n in listed), (t, got))
            a.goto('skill:~/.agents/skills/auto-one').key(ENTER)
            ok(f'a skill {tool} loads says so', re.search(r'Claude Code, Codex: loads it|Codex, Claude Code: loads it', flat()), a.text())
            a.keys(ESC, ESC, ESC)
        a.home().key(TAB).goto('cat:agents').key(ENTER).goto('agent:claude-code').key(ENTER)
        ok('in a project, an answer from outside it confirms nothing', re.search(r'Skills +1 linked', a.text()) and ' loaded' not in flat(), a.text())
        a.goto('cap:claude-code/skills').key(ENTER)
        ok('in a project, only its own skills are listed', names() == ['app-skill'], a.text())
        a.keys(ESC, ESC).goto('agent:codex').key(SPACE)
        ok('in a project, Explain counts only its own skills and does not blame this Mac', a.explained() and 'Codex has 0 linked skills.' in a.pane() and 'on this Mac' not in a.pane() and 'Terminal check' not in a.pane() and 'skills --ask' not in a.pane(), a.pane())
        a.keys(SPACE, ENTER)
        ok('in a project, Codex is not confirmed, and r is not offered as the way to do it', re.search(r'Skills +set for all projects', a.text()) and 'loaded' not in flat() and 'Checked' not in flat() and 'Press r' not in flat(), a.text())
        a.finish(); out.update(a.verdicts(tag))

    os.symlink('../../.agents/skills/manual-2', os.path.join(home, '.claude/skills/manual-2'))  # linked, and turned off in settings.json
    write(os.path.join(tmp, 'mamemop-cache/ask.json'), '{}')
    with session() as a:
        a.ready().goto('cat:agents').key(ENTER).goto('agent:claude-code')
        ok('the tag leaves out what is turned off', row() == '> Claude Code 6 linked', row())
        a.key(SPACE); ok('Explain mentions the skill that is turned off', a.explained() and '6 linked skills, and 1 more turned off' in a.pane(), a.pane())
        a.keys(SPACE, ENTER)
        ok('Claude Code says 6 linked, 1 off', '6 linked, 1 off' in flat(), a.text())
        a.goto('cap:claude-code/skills').key(ENTER)
        t, got = a.text(), names()
        ok('the skill that is off is listed last, under a heading of its own', t.index('Linked skills (not confirmed)') < t.index('Linked skills turned off') < t.rindex('manual-2') and got == sorted(['missing', 'manual-2', *claude, 'app-skill']) and a.st['sel'].endswith('/manual-2'), (t, got))
        a.key(ENTER); ok('and the skill agrees', 'Claude Code: turned off in settings' in flat(), a.text())
        a.finish(); out.update(a.verdicts(tag + ', one off'))

    # two global skills linked into the project as well: one Claude Code only gets here, one this project turns off
    app = os.path.join(home, 'projects/app')
    for n in ('demo', 'auto-one'):
        os.symlink(f'../../../../.agents/skills/{n}', os.path.join(app, '.claude/skills', n))
    settings = os.path.join(app, '.claude/settings.json')
    write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {'auto-one': False}}))
    with session() as a:
        a.ready()
        a.goto('find:codex').key(ENTER).key(TAB)
        ok('Tab on what Codex loads does not claim a global skill linked into the project', a.st['page'] == 'list:codex/manual' and a.st['items'] == 0, a.text())
        a.key(TAB).home()
        ok('a link inside one project does not hide that Claude Code misses the skill elsewhere', "Claude Code can't see 2 skills" in a.text(), a.text())
        a.goto('cat:agents').key(ENTER).goto('agent:claude-code')
        ok('links and settings of a project leave the global count alone', row() == '> Claude Code 6 linked', row())
        a.key(ENTER); ok('and the global number of skills turned off', '6 linked, 1 off' in flat(), a.text())
        a.goto('cap:claude-code/skills').key(ENTER).goto('skill:~/.agents/skills/auto-one').key(ENTER)
        ok('a skill only this project turns off is still linked globally', re.search(r'^    Claude Code +linked\b', a.text(), re.M), a.text())
        a.home().key(TAB).goto('cat:agents').key(ENTER)
        ok('in a project, tools without a link there are not listed', not re.search(r'^  (?:  |> )(?:pi|Antigravity)\b', a.text(), re.M), a.text())
        a.goto('agent:codex', UP); ok('in a project, Codex does not claim links from outside it', row() == '> Codex', row())
        a.goto('agent:opencode'); ok('in a project, opencode counts what it reads there', row() == '> opencode 3 linked', row())
        a.goto('agent:claude-code', UP).key(SPACE)
        ok('in a project, Explain counts its links and names no command that only checks outside it', a.explained() and '2 linked skills, and 1 more turned off' in a.pane() and 'Terminal check' not in a.pane(), a.pane())
        a.keys(SPACE, ENTER)
        ok('in a project, Claude Code says 2 linked, 1 off', '2 linked, 1 off' in flat(), a.text())
        a.goto('cap:claude-code/skills').key(ENTER)
        ok('a global skill linked into the project is listed there, and one the project turns off as off', names() == ['app-skill', 'auto-one', 'demo'] and 'Linked skills turned off' in a.text() and a.st['sel'].endswith('/auto-one'), a.text())
        a.goto('skill:~/.agents/skills/demo', UP).key(SPACE)
        ok('Explain does not say Claude Code misses a skill this project links', a.explained() and "can't see" not in a.pane(), a.pane())
        a.keys(SPACE, ENTER)
        ok('and its page agrees, without losing what is known globally', re.search(r'^    Claude Code +linked\b', a.text(), re.M) and re.search(r'^    Codex +loads it\b', a.text(), re.M), a.text())
        a.key(ESC).goto('skill:~/.agents/skills/auto-one').key(ENTER); ok('and the page of the other one agrees', 'Claude Code: turned off in settings' in flat(), a.text())
        a.finish(); out.update(a.verdicts(tag + ', linked into a project'))
    return out, {}, {}


def chat_memory(cols, rows):
    """What fills a chat at its start: sizes looked up on disk and in `mamemop bloat`, not asked of the screen."""
    tag, out = f'chat memory {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-memory-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    for i, n in ((1, 'big'), (2, 'small')):
        write(at(f'.agents/skills/{n}/SKILL.md'), f'---\nname: {n}\ndescription: {"word " * (900 // i)}end.\n---\nBody.\n')
    write(os.path.join(tmp, 'mamemop-cache/codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': ['auto-one', 'big', 'demo', 'manual-0', 'manual-1']}))
    write(at('projects/app/AGENTS.md'), 'Read the notes.\n' * 150)
    os.makedirs(at('.agents/skills/locked')); os.symlink('../../../.codex/auth.json', at('.agents/skills/locked/SKILL.md'))
    app, before, calls = at('projects/app'), fingerprint(home), codex_calls()
    size = lambda b: f'{b / 1000:.1f} KB' if b >= 1000 else f'{b} byte' + 's' * (b != 1)
    listing = lambda: [re.sub(r'\s+', ' ', l).strip().removeprefix('> ') for l in a.list_rows() if l.strip()]
    bar = lambda l: len(re.findall('[●=]', l))

    # the command, with a Codex of its own that gives the same answer
    stub = os.path.join(TMP, 'memory-bin'); write(os.path.join(stub, 'codex'), '#!/bin/sh\n' + ''.join(f"echo '- {n}: x (file: r0/a) '\n" for n in ('auto-one', 'big', 'demo', 'manual-0', 'manual-1')), 0o755)
    rows_ = json.loads(subprocess.run(['node', CLI, 'bloat', '--json'], capture_output=True, text=True, check=True, cwd=app, env=dict(CLEAN_ENV, HOME=home, TMPDIR=tmp, PATH=stub + ':' + os.environ['PATH'])).stdout)
    told = {r['path']: r['bytes'] for r in rows_ if r['bytes']}
    real = {k: v for k, v in told.items() if k.endswith('.md')}
    ok('the command measured what is on disk', real and all(os.path.getsize(p.replace('~', home, 1)) == b for p, b in real.items()), real)

    def walk_rows():
        got, last = [], None
        while a.st['sel'] != last:
            last = a.st['sel']
            got.append((last, re.sub(r'\s+', ' ', next(l for l in a.list_rows() if l.startswith('  > '))).strip()[2:])); a.key(DOWN)
        return got

    # what each tool reads, by the heading it belongs under: paths named here from the fixtures, sizes from the command
    names = {'claude-code': 'Claude Code', 'codex': 'Codex', 'pi': 'pi', 'opencode': 'opencode', 'antigravity': 'Antigravity'}
    by_tool = {t: {r['path']: r['bytes'] for r in rows_ if r['agent'] == t and r['bytes']} for t in names}
    G, own = '~/.agents/skills/', '~/projects/app/.claude/skills/app-skill'
    sections = {False: {t: {'Biggest first': set(by_tool[t]), 'Linked, not confirmed to load': set(), 'Size not measured': set()} for t in names}, True: {}}
    sections[False]['claude-code']['Linked, not confirmed to load'] = {own}
    sections[False]['pi']['Linked, not confirmed to load'] = sections[False]['antigravity']['Linked, not confirmed to load'] = {G + n for n in ('auto-one', 'big', 'small')}
    sections[False]['opencode']['Linked, not confirmed to load'] = {G + n for n in ('auto-one', 'big', 'small')} | {'~/tools/pack/skills/from-package', '~/tools/checkout/skills/from-git', '~/tools/loose/from-nowhere', own}
    sections[False]['claude-code']['Size not measured'] = {'~/.claude.json#home-web', '~/.claude.json#home-tool', '~/.claude/settings.json#m', '~/projects/app/.mcp.json#repo-web', '~/projects/app/.claude/settings.json#repo-settings'}
    sections[False]['codex']['Size not measured'] = {'~/.codex/config.toml#local', '~/.codex/config.toml#remote', '~/projects/app/.codex/config.toml#repo-codex'}
    for t in ('claude-code', 'codex', 'pi', 'opencode'):
        sections[True][t] = {h: {p for p in ps if p.startswith('~/projects/app/')} for h, ps in sections[False][t].items()}
    ok('the command tells the tools apart', set(by_tool['claude-code']) == {'~/.claude/CLAUDE.md', '~/projects/app/CLAUDE.md', G + 'auto-one'} and set(by_tool['codex']) == {'~/.codex/AGENTS.md', '~/projects/app/AGENTS.md', *(G + n for n in ('auto-one', 'big', 'demo', 'manual-0', 'manual-1'))} and set(by_tool['antigravity']) == {'~/.gemini/GEMINI.md'} and set(by_tool['pi']) == {'~/projects/app/AGENTS.md'} and set(by_tool['opencode']) == {'~/.claude/CLAUDE.md', '~/projects/app/AGENTS.md'}, by_tool)

    def weigh(l):  # the bytes a row shows, to within 50 when it is in KB
        n, unit = re.search(r'([\d.]+) (KB|bytes?) [●=]', l).groups()
        return float(n) * (1000 if unit == 'KB' else 1)

    def tool_pages(a, color, text, project):
        """Every tool under By tool: what its page lists, and that AI Tools leads to the same page."""
        where = f'{color}, {"this project" if project else "all"}'
        seen = {}
        for t, want in sections[project].items():
            a.goto('memory:tool/' + t, UP).key(SPACE); why = a.pane()
            ok(f'{where}: Explain for {names[t]} says whose memory it is', a.explained() and f'This is what {names[t]} reads when a chat starts. Other tools are not counted.' in why and ('only what belongs to this project' in why) == project and ('Some skills may not load' in why) == bool(want['Linked, not confirmed to load']) and ('MCP servers add more' in why) == bool(want['Size not measured']), why)
            a.keys(SPACE, ENTER); snapshot(a, f'memory-tool-{t}-{where.replace(", ", "-")}')
            page, lines, order = a.st['page'], listing(), [(i.split(':', 1)[1], x) for i, x in walk_rows()]
            texts, got, at_ = dict(order), {}, 0
            ok(f'{where}: no row of {names[t]} is cut off', not any('…' in l for l in [*lines, *texts.values(), text['memory:tool/' + t]]), lines)
            for h in want:  # the page has its groups in this order
                got[h] = {p for p, _ in order[at_:at_ + len(want[h])]}; at_ += len(want[h])
            sure = [p for p, _ in order[:len(want['Biggest first'])]]
            ok(f'{where}: {names[t]} lists its own items and nothing else', page == 'memory:tool/' + t and got == want and len(order) == at_ and [l for l in lines if l in want] == [h for h in want if want[h]], (texts, want))
            ok(f'{where}: {names[t]} is ranked, with bars and the sizes of the command', [by_tool[t][p] for p in sure] == sorted((by_tool[t][p] for p in sure), reverse=True) and all(re.search(f' {re.escape(size(by_tool[t][p]))} [●=]', texts[p]) for p in sure) and all((bar(x) > 0) == (p not in want['Size not measured']) for p, x in texts.items()), texts)
            total = re.sub(r'\s*[●=]+[○-]*$', '', text['memory:tool/' + t]).removeprefix(names[t]).strip()
            rows_sum, sum_ = [weigh(x) for x in texts.values() if bar(x)], weigh(text['memory:tool/' + t])
            ok(f'{where}: the size of {names[t]} is the sum of its rows', abs(sum_ - sum(rows_sum)) <= 50 * (len(rows_sum) + 1) and total.startswith('up to ') == bool(want['Linked, not confirmed to load']), (total, rows_sum))
            a.key(ENTER); ok(f'{where}: a row of {names[t]} opens', a.st['page'] != page); a.key(LEFT)
            a.key(LEFT); ok(f'{where}: and Left comes back to {names[t]}', a.st['page'] == 'cat:memory' and a.st['sel'] == 'memory:tool/' + t)
            seen[t] = (lines, total)
        a.key(LEFT).goto('cat:agents').key(ENTER)
        for t, name in names.items():
            if project and t in ('pi', 'antigravity'):  # AGENTS.md is no tool's own, so it alone does not list pi there
                continue
            a.goto('agent:' + t, UP).key(ENTER); snapshot(a, f'agent-{t}-{where.replace(", ", "-")}')
            flat = re.sub(r'\s+', ' ', a.text())
            ok(f'{where}: AI Tools gives the same size for {name}', f'Chat memory {seen[t][1]} ' in flat, flat)
            a.goto('memory:tool/' + t, UP); ok(f'{where}: Explain works there for {name}', a.roundtrip(SPACE)); a.key(ENTER)
            ok(f'{where}: AI Tools leads to the same page of {name}', a.st['page'] == 'memory:tool/' + t and listing() == seen[t][0], a.text())
            a.keys(LEFT, LEFT)
        a.key(LEFT).goto('cat:memory').key(ENTER)

    for color, env in (('colour', None), ('NO_COLOR', {'NO_COLOR': '1'})):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
            a.ready().goto('cat:memory')
            ok(f'{color}: the first screen gives the total', re.search(r'Chat Memory +up to \d+\.\d KB', a.text()), a.text())
            a.key(ENTER); snapshot(a, f'memory-{color}'); first = listing()
            heads = [h for h in ('By tool', 'By kind, all tools together', 'Biggest first', 'Linked, not confirmed to load', 'Size not measured') if any(l.startswith(h) for l in first)]
            ok(f'{color}: tools first, then kinds, then the biggest', heads[:3] == ['By tool', 'By kind, all tools together', 'Biggest first'], first)
            got = walk_rows(); ids = [i for i, _ in got]; text = dict(got)
            ok(f'{color}: every row is listed once', len(ids) == len(set(ids)), ids)
            tools, kinds, items = [i for i in ids if i.startswith('memory:tool/')], [i for i in ids if i.startswith('memory:') and '/' not in i], [i for i in ids if not i.startswith('memory:')]
            ok(f'{color}: the 3 kinds', sorted(kinds) == ['memory:instruction', 'memory:mcp', 'memory:skill'] and 'not measured' in text['memory:mcp'] and not bar(text['memory:mcp']), kinds)
            shown = {i.split(':', 1)[1]: t for i, t in got if i in items and not i.startswith('mcp:')}
            ok(f'{color}: each size is the one of "mamemop bloat"', set(told) <= set(shown) and all(re.search(f' {re.escape(size(b))} [●=]', shown[p]) for p, b in told.items()), (told, shown))
            sure = [i.split(':', 1)[1] for i in items if i.split(':', 1)[1] in told]
            ok(f'{color}: ranked, biggest first, and bars never grow down the list', [told[p] for p in sure] == sorted(told.values(), reverse=True) and items[0] == 'skill:~/.agents/skills/big' and [bar(shown[p]) for p in sure] == sorted((bar(shown[p]) for p in sure), reverse=True) and bar(shown[sure[0]]) > 1 and abs(bar(shown['~/projects/app/AGENTS.md']) - bar(shown[sure[0]]) * told['~/projects/app/AGENTS.md'] / told[sure[0]]) <= 0.5, [text[i] for i in items])
            rest = [i for i in items if not i.startswith('mcp:') and i.split(':', 1)[1] not in told]
            ok(f'{color}: skills no tool has confirmed come after those, and manual-only ones are left out', items.index(rest[0]) == len(sure) and rest[0] == 'skill:~/.agents/skills/small' and not any(n in ' '.join(rest) for n in ('manual-2', 'locked')), rest)
            ok(f'{color}: MCP servers come last, without a bar, and only those that are on', all(i.startswith('mcp:') for i in items[len(sure) + len(rest):]) and any(i.endswith('#home-web') for i in items) and not any(i.endswith('.mcp.json#home-tool') for i in items) and not any(bar(text[i]) for i in items if i.startswith('mcp:')), items)

            ok(f'{color}: every tool that reads something, biggest first', ids[:5] == tools and set(tools) == {f'memory:tool/{t}' for t in names} and [bar(text[t]) for t in tools] == sorted((bar(text[t]) for t in tools), reverse=True) and bar(text[tools[0]]) > 1, [text[t] for t in tools])
            tool_pages(a, color, text, False)
            a.goto('memory:', UP).goto('memory:instruction', UP)
            for kind, words, below in (('instruction', 'files of notes for your AI tools', 'file:~/.claude/CLAUDE.md'), ('skill', 'Only the name and description', 'skill:~/.agents/skills/big'), ('mcp', 'what it offers', 'mcp:~/.claude.json#home-web')):
                a.goto('memory:' + kind, UP).key(SPACE); t = a.pane()
                ok(f'{color}: Explain for {kind}', a.explained() and words in t and 'mamemop ' in t, t)
                a.keys(SPACE, ENTER); page = a.st['page']
                ok(f'{color}: {kind} opens its own list', page == 'memory:' + kind and {r.split(':')[0] for r, _ in walk_rows()} == {below.split(':')[0]}, a.text())
                a.goto(below, UP).key(SPACE); ok(f'{color}: Explain for {below}', a.explained(), a.pane()); a.keys(SPACE, ENTER)
                flat = re.sub(r'\s+', ' ', a.text())
                ok(f'{color}: Enter opens the real {kind}', a.st['page'] == below and {'instruction': 'password: <REDACTED>', 'skill': f'Chat memory {size(told["~/.agents/skills/big"])} when a chat starts', 'mcp': 'Connects to https://<REDACTED>@mcp.example.com'}[kind] in flat, a.text())
                a.key(LEFT); ok(f'{color}: and Left comes back to it', a.st['page'] == page and a.st['sel'] == below); a.key(LEFT)
            a.type('/big').key(ENTER); ok(f'{color}: the list can be searched', a.st['sel'] == 'skill:~/.agents/skills/big' and a.st['items'] == 1, a.text()); a.keys(ESC, ESC)

            a.key(TAB).goto('cat:memory').key(SPACE); ok(f'{color}: Explain for the page', a.explained() and 'counted once' in a.pane(), a.pane()); a.keys(SPACE, ENTER)
            here = dict(walk_rows()); mine = list(here)
            ok(f'{color}: This project holds only what is its own', mine[4:] == ['memory:instruction', 'memory:skill', 'memory:mcp', 'file:~/projects/app/AGENTS.md', 'file:~/projects/app/CLAUDE.md', 'skill:~/projects/app/.claude/skills/app-skill', *[i for i in mine if i.startswith('mcp:~/projects/app/')]] and len(mine) == 13, mine)
            ok(f'{color}: This project lists only the tools it has something for', sorted(mine[:4]) == ['memory:tool/claude-code', 'memory:tool/codex', 'memory:tool/opencode', 'memory:tool/pi'], mine)
            tool_pages(a, color, here, True)
            code = a.finish(); n = len(COLOR_SGR.findall(bytes(a.raw)))
            ok(f'{color}: exits 0, and colour is used only when allowed', code == 0 and (n > 0) == (env is None))
            words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
            ok(f'{color}: 0 banned words', not words, words)
            out.update(a.verdicts(f'{tag}, {color}'))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().key(TAB).goto('cat:memory'); ok('a folder without anything of its own says so', re.search('Chat Memory +Uses global settings only', a.text()), a.text())
        a.key(ENTER); ok('and so does its page', a.st['items'] == 0 and 'Nothing here belongs to this project alone' in a.text(), a.text()); a.finish()
    notes = os.path.join(TMP, f'only-notes-{cols}'); write(os.path.join(notes, 'AGENTS.md'), 'Read the notes.\n')
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=notes) as a:
        a.ready().key(TAB).goto('cat:memory').key(ENTER)
        ok('a folder with nothing but AGENTS.md has the 3 tools that read it under By tool', sorted(i for i, _ in walk_rows() if i.startswith('memory:tool/')) == ['memory:tool/codex', 'memory:tool/opencode', 'memory:tool/pi'], a.text())
        a.goto('memory:tool/codex', UP).key(ENTER); ok('and its page holds that file', a.st['page'] == 'memory:tool/codex' and a.st['items'] == 1 and a.st['sel'].endswith('/AGENTS.md'), a.text()); a.finish()
    os.rename(at('.gemini/GEMINI.md'), os.path.join(tmp, 'GEMINI.md')); os.rename(at('.agents/skills'), os.path.join(tmp, 'skills'))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().goto('cat:memory').key(ENTER)
        ok('a tool that reads nothing is not under By tool', [i for i, _ in walk_rows() if i == 'memory:tool/antigravity'] == [], a.text())
        a.key(LEFT).goto('cat:agents').key(ENTER).goto('agent:antigravity').key(ENTER)
        ok('its own page offers no empty list either', 'Chat memory' not in a.text() and 'Nothing here' not in a.text() and 'Not set up yet' in a.text(), a.text())
        a.finish(); out.update(a.verdicts(f'{tag}, nothing read'))
    os.rename(os.path.join(tmp, 'GEMINI.md'), at('.gemini/GEMINI.md')); os.rename(os.path.join(tmp, 'skills'), at('.agents/skills'))
    ok('codex was not started', codex_calls() == calls)
    after = fingerprint(home); moved = {at('.gemini'), at('.gemini/GEMINI.md'), at('.agents'), at('.agents/skills')}  # by this test, just above
    ok('0 changes under HOME', {p: v for p, v in after.items() if p not in moved} == {p: v for p, v in before.items() if p not in moved})
    return out, {}, {}


def contents(root):
    """What is in every file and link, and its mode. Unlike fingerprint(), equal again after a change was undone."""
    return {p: (oct(os.lstat(p).st_mode), os.readlink(p) if os.path.islink(p) else None if os.path.isdir(p) else open(p, 'rb').read()) for d, dirs, files in os.walk(root) for p in (os.path.join(d, n) for n in dirs + files)}


def changes(cols, rows):
    """f previews a fix, Enter or y applies it, u undoes it. Nothing else ever writes."""
    tag, out = f'changes {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-changes-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    write(at('.codex/takt-notify.sh'), f'#!/bin/sh\nexport TAKT_TOKEN={secrets["script export"]}\n', 0o755)  # its app was removed
    takt = glob.glob('/Applications/*[tT]akt*') or subprocess.run(['pgrep', '-f', r'/\.takt/'], capture_output=True).stdout
    backups = at('.mamemop-backups')
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app'))
    head = lambda: a.text().split('Overview')[0]
    seen = []

    def do(*ks):  # each change starts loading again, so let that settle: its frames must not be taken for the answer to a key
        for k in ks:
            a.ready().key(k)
        return a

    def end(name):
        code = a.finish()
        ok(f'{name}: exits 0', code == 0)
        out.update(a.verdicts(f'{tag}, {name}'))
        seen.extend(t for t, (page, _) in a.screens.items() if page.startswith('change:'))

    def page_of(*path):  # from the top screen down to one row
        while a.st['page'] != 'top' or a.st['filter'] or a.st['explain']:
            do(ESC)
        for i, step in enumerate(path):
            a.ready().goto(step, UP)
            i < len(path) - 1 and a.key(ENTER)

    # what to select, what the preview says, what is true on disk once it is applied, what the first screen says then
    settings, config, skills = at('.claude/settings.json'), at('.codex/config.toml'), at('.claude/skills')
    linked = lambda n: os.path.islink(f'{skills}/{n}') and os.path.samefile(f'{skills}/{n}', at(f'.agents/skills/{n}'))
    off = lambda: json.loads(read(settings))['enabledPlugins']
    gone = lambda text: lambda t: text not in t
    TARGETS = [
        ('missing skill shortcuts', ['find:claude-missing'], ['Add 2 shortcuts for Claude Code', '~/.claude/skills/demo', '~/.claude/skills/manual-0'], lambda: linked('demo') and linked('manual-0') and not os.path.lexists(f'{skills}/manual-2') and not os.path.lexists(at('.gemini/config/skills')), gone("Claude Code can't see"), False),
        ('one missing skill shortcut', ['cat:skills', 'skill:~/.agents/skills/demo'], ['Add 1 shortcut for Claude Code', '~/.claude/skills/demo'], lambda: linked('demo') and not os.path.lexists(f'{skills}/manual-0'), lambda t: "Claude Code can't see 1 skill" in t, False),
        ('deleted Codex folders', ['find:folders'], ['Remove 2 deleted folders from Codex config', '/no/such/folder/one', '/no/such/folder/two', '~/.codex/config.toml'], lambda: '/no/such' not in read(config) and 'enabled = false' in read(config) and secrets['toml args'] in read(config), gone('deleted folder'), True),
        ('one deleted Codex folder', ['cat:agents', 'agent:codex', 'cap:codex/files', 'list:codex/folders', 'folder:/no/such/folder/two'], ['Remove 1 deleted folder from Codex config', '/no/such/folder/two'], lambda: 'folder/two' not in read(config) and 'folder/one' in read(config), lambda t: '1 deleted folder in' in t, True),
        ('disabled plugin', ['find:plugins'], ['Remove 1 disabled plugin from settings', 'offplugin@market', '1 other item here cannot be fixed'], lambda: off() == {'onplugin@market': True} and json.loads(read(settings))['env']['OPENCODE_API_KEY'] == secrets['settings env key'], lambda t: '1 disabled plugin still' in t, True),
        ('broken shortcut', ['find:shortcut'], ['Delete 1 broken shortcut', '~/.claude/skills/ghost', 'Claude Code, opencode'], lambda: not os.path.lexists(f'{skills}/ghost'), gone('Broken skill shortcut'), False),
        ('leftover script', ['cat:hooks', 'hook:codex:script:plain.sh'], ['Delete 1 leftover script', '~/.codex/plain.sh', 'No Codex setting uses this'], lambda: not os.path.exists(at('.codex/plain.sh')) and os.path.exists(at('.codex/herdr-helper.sh')), lambda t: True, True),
    ] + ([] if takt else [('hook of a removed app', ['find:hook:takt'], ['Delete 1 leftover script', '~/.codex/takt-notify.sh'], lambda: not os.path.exists(at('.codex/takt-notify.sh')), gone('(takt)'), True)])
    if takt:
        out[f'{tag}: SKIP hook of a removed app (takt is on this Mac)'] = None

    before, calls = fingerprint(home), codex_calls()
    with session() as a:
        a.ready()
        for name, path, words, *_, private in TARGETS:
            page_of(*path)
            was = a.text()
            ok(f'{name}: the footer offers f', ' f fix' in was or 'f preview fix' in was, was)
            a.key(b'f'); t = a.pane(); shown = a.text()
            ok(f'{name}: f says what would change', a.st['page'] == 'change:preview' and a.st['fits'] and 'Nothing has changed yet' in t and all(w in t for w in words) and 'Undo copy ~/.mamemop-backups' in t, a.text())
            ok(f'{name}: it asks, and names both answers', 'Press Enter or y to apply. Press Esc to cancel.' in t and re.search(r'Enter or y apply +Esc cancel', a.P.row_text(rows - 1)), a.text())
            ok(f'{name}: it warns about private values only when there are some', ('holds private values' in t) == private, t)
            a.type('jkhlgGbv123?furn/').keys(SPACE, TAB, RIGHT, UP, DOWN)
            ok(f'{name}: no other key does anything', a.text() == shown)
            for close in (ESC, LEFT, BKSP):
                a.key(close); back = a.text() == was; a.key(b'f')
                ok(f'{name}: {close!r} cancels, back to the same screen', back and a.text() == shown, was)
            a.key(ESC)
        page_of('find:folders'); a.key(b'f\r')
        ok('Enter that arrives together with f, before the preview was seen, applies nothing', a.st['page'] == 'change:preview'); a.key(ESC)
        a.key(SPACE); ok('Explain says what f does', a.explained() and 'or f to preview removing them. Nothing changes until you confirm.' in a.pane(), a.pane()); was = a.text()
        a.keys(b'f', ESC); ok('cancelling leaves Explain open', a.text() == was); a.key(ESC)
        for sel in ('find:secret', 'find:codex', 'find:changes', 'find:hook:Acme Helper', 'cat:skills'):
            page_of(sel); was = a.text(); a.type('fyu')
            ok(f'f, y and u do nothing on {sel}', a.text() == was and ' f fix' not in was and 'preview fix' not in was)
        page_of('cat:files', 'file:~/.codex/config.toml'); a.key(ENTER); was = a.text(); a.type('fyu')
        ok('f, y and u do nothing inside a file', a.text() == was); a.keys(ESC, ESC)
        a.type('/fuy'); ok('f, u and y are letters while searching', a.st['filter'] == 'fuy' and a.st['typing'], a.text()); a.key(ESC)
        ok('previews and cancelling: 0 changes under HOME', fingerprint(home) == before)
        end('previews')

    original = contents(home)
    with session() as a:
        a.ready()
        for i, (name, path, words, applied, screen, private) in enumerate(TARGETS):
            page_of(*path)
            sel = a.st['sel']
            do(b'f', b'y' if i % 2 else ENTER); t = a.pane()
            ok(f'{name}: applied on disk', a.st['page'] == 'change:result' and 'Press u to undo' in t and applied(), a.text())
            ok(f'{name}: the result warns about a private copy only when there is one', ('undo copy holds private values' in t) == private, t)
            saved = [os.path.join(d, n) for d, dirs, files in os.walk(backups) for n in dirs + files]
            ok(f'{name}: one undo copy, for this user only', len(os.listdir(backups)) == 1 and all(os.lstat(p).st_mode & 0o077 == 0 for p in [backups, *saved]), saved)
            do(ENTER); page_of('find:'); top = head()
            ok(f'{name}: the first screen shows it at once', screen(top), top)
            do(b'u'); t = a.pane()
            ok(f'{name}: u later asks first', a.st['page'] == 'change:preview' and 'Undo the last change' in t and 'edited after' not in t, a.text())
            do(ESC); ok(f'{name}: and can be cancelled', applied() and a.st['page'] == 'top')
            do(b'u', ENTER)
            ok(f'{name}: undone on disk to the last byte, no copy left', contents(home) == original and 'Everything is back as it was' in a.pane() and 'undo copy was deleted' in a.pane(), a.text())
            # and again, with the one key
            do(ESC).ready(); page_of(*path); do(b'f', ENTER); done = applied(); do(b'u')
            ok(f'{name}: u on the result undoes it with one key', done and contents(home) == original and 'Undone.' in a.pane(), a.text())
            do(ENTER)
            ok(f'{name}: the same row is back and selected', a.st['sel'] == sel or a.st['page'] == 'top', (sel, a.st['sel']))
        ok('nothing is left to undo', do(*[ESC] * 6, b'u').st['page'] == 'top')
        ok('codex was not started', codex_calls() == calls)
        end('apply and undo')

    with session() as a:  # two changes to one file, undone in turn; then edits made elsewhere
        a.ready(); page_of('cat:agents', 'agent:codex', 'cap:codex/files', 'list:codex/folders', 'folder:/no/such/folder/one')
        do(b'f', ENTER, ENTER); ok('the cursor stays in the list, on the row that is left', a.st['page'] == 'list:codex/folders' and a.st['sel'] == 'folder:/no/such/folder/two', a.text())
        do(b'f', ENTER, ENTER); ok('an emptied list says so', 'Nothing here' in a.text(), a.text())
        do(b'u', ENTER, ENTER); half = read(config)
        do(b'u', ENTER, ENTER); ok('two changes are undone one by one, latest first', 'folder/two' in half and 'folder/one' not in half and contents(home) == original)
        a.ready(); page_of('find:folders'); do(b'f', ENTER)
        write(config, read(config) + '# added by hand\n')
        do(b'u'); t = a.pane()
        ok('u warns when the file was edited since, instead of undoing', a.st['page'] == 'change:preview' and '~/.codex/config.toml was edited after this change' in t and 'added by hand' in read(config), a.text())
        do(ENTER, ESC); ok('and does it once confirmed', contents(home) == original)
        a.ready(); page_of('find:folders'); do(b'f')
        write(config, read(config).replace('/no/such/folder/one', home)); mine = read(config)
        do(ENTER); ok('files that changed under an open preview are shown again, not written', a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane() and 'Remove 1 deleted folder' in a.pane() and 'cannot be fixed' not in a.pane() and read(config) == mine, a.text())
        do(ESC); write(config, mine.replace(home, '/no/such/folder/one'))
        page_of('find:shortcut'); os.chmod(skills, 0o555)
        do(b'f', ENTER); t = a.pane(); os.chmod(skills, 0o755)
        ok('a change that fails says so and leaves nothing behind', 'Nothing was changed' in t and 'could not write' in t and not os.path.exists(backups) and contents(home) == original, a.text())
        do(ESC); end('edits made elsewhere')

    # something else writes while a preview is open, or between a change and its undo
    demo, asks = f'{skills}/demo', lambda: a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane()
    kept = lambda: len(os.listdir(backups)) == 1 if os.path.isdir(backups) else False
    with session() as a:
        a.ready(); page_of('cat:skills', 'skill:~/.agents/skills/demo'); do(b'f', ENTER, ENTER, b'u')
        os.unlink(demo); write(f'{demo}/SKILL.md', 'mine')
        do(ENTER); t = a.pane()
        ok('race: a folder put in place of the shortcut stops the undo and is shown', asks() and '~/.claude/skills/demo was edited after this change' in t and read(f'{demo}/SKILL.md') == 'mine' and kept(), a.text())
        do(ESC); shutil.rmtree(demo); os.symlink('../../.agents/skills/manual-2', demo)
        do(b'u'); ok('race: a shortcut that now leads elsewhere is a reason to ask', '~/.claude/skills/demo was edited after this change' in a.pane() and os.path.islink(demo), a.text())
        do(ENTER); ok('race: and is removed once confirmed', 'Undone.' in a.pane() and not os.path.lexists(demo), a.text())
        do(ESC); ok('race: undone in the end', contents(home) == original, a.text())

        page_of('find:folders'); do(b'f', ENTER, ENTER, b'u')
        write(config, read(config) + '# new work\n'); do(ENTER)
        ok('later: an edit made while the undo preview is open stops it', asks() and 'config.toml was edited after this change' in a.pane() and '# new work' in read(config) and kept(), a.text())
        do(ENTER); ok('later: confirming what is now shown undoes it', 'Undone.' in a.pane() and contents(home) == original, a.text()); do(ESC)

        page_of('find:folders'); do(b'f', ENTER); os.chmod(config, 0o600); do(b'u')
        ok('mode: changed permissions are a reason to ask', a.st['page'] == 'change:preview' and 'permissions' in a.pane() and os.stat(config).st_mode & 0o777 == 0o600 and kept(), a.text())
        do(ENTER); ok('mode: put back once confirmed', contents(home) == original); do(ESC)

        page_of('cat:skills', 'skill:~/.agents/skills/demo'); do(b'f', ENTER); os.chmod(skills, 0o555)
        for how, ks in (('at once', [b'u']), ('later', [ESC, b'u', ENTER])):
            do(*ks); t = a.pane()
            ok(f'deny: an undo {how} that cannot remove the shortcut says so and keeps the copy', 'Could not undo everything' in t and 'press u to try again' in t and 'Everything is back' not in t and os.path.islink(demo) and kept(), a.text())
        os.chmod(skills, 0o755); do(ESC, b'u', ENTER)
        ok('deny: trying again works', 'Undone.' in a.pane() and contents(home) == original, a.text()); do(ESC)

        # A folder that cannot be opened hides what is in it. Look at the disk only once it is open again.
        for how, first, ks in (('at once', [], [b'u']), ('later', [ESC], [b'u']), ('from an open preview', [ESC, b'u'], [ENTER])):
            page_of('cat:skills', 'skill:~/.agents/skills/demo'); do(b'f', ENTER, *first)
            try:
                os.chmod(skills, 0); do(*ks); t = a.pane(); full = a.text(); copy = kept()
                again = do(ESC, b'u').pane()
            finally:
                os.chmod(skills, 0o755)
            ok(f'locked: an undo {how} in a folder it cannot open says so', all('Could not undo everything' in x and 'press u to try again' in x and not re.search(r'Undone\.|was deleted|missing or damaged|was edited', x) for x in (t, again)), full)
            ok(f'locked: an undo {how} keeps the shortcut and the copy', copy and kept() and os.path.islink(demo), full)
            do(ESC, b'u', ENTER)
            ok(f'locked: after an undo {how}, trying again works and deletes the copy', 'Undone.' in a.pane() and 'undo copy was deleted' in a.pane() and contents(home) == original and not os.path.exists(backups), a.text()); do(ESC)

        for how in ('before u', 'after u'):
            page_of('find:folders'); do(b'f', ENTER); applied_config = read(config)
            if how == 'after u':
                do(ESC, b'u')
            shutil.rmtree(os.path.join(backups, os.listdir(backups)[0], 'data')); do(ENTER if how == 'after u' else b'u'); t = a.pane()
            ok(f'missingcopy, {how}: it says the copy is unusable and promises nothing', 'is missing or damaged' in t and 'cannot be undone here' in t and not re.search(r'safe|try again|Press Enter|Undone\.', t) and read(config) == applied_config, a.text())
            was = do(ESC).text(); ok(f'missingcopy, {how}: u is no longer offered', 'u undo' not in was)
            shutil.rmtree(backups); write(config, original[config][1].decode())
            page_of('find:shortcut'); do(b'f', ENTER, b'u', ESC)  # reads everything again

        page_of('find:plugins'); do(b'f'); assert_off = 'offplugin@market' in a.pane()
        installed = write(at('.claude/plugins/installed_plugins.json'), json.dumps({'plugins': {'offplugin@market': [{'version': '1'}]}})); held = read(settings)
        do(ENTER); t = a.pane()
        ok('newinstall: a plugin installed meanwhile stays in the settings', assert_off and asks() and 'Nothing here can be fixed automatically' in t and 'Press Enter' not in t and read(settings) == held and not os.path.exists(backups), a.text())
        do(ENTER, b'y'); ok('newinstall: and cannot be confirmed any more', read(settings) == held and not os.path.exists(backups)); do(ESC)
        shutil.rmtree(os.path.dirname(installed))

        write(config, '[projects."/no/such/folder/one"]\ntrust_level = "trusted"\n'); page_of('find:shortcut'); do(b'f', ENTER, b'u', ESC)
        page_of('find:folders'); do(b'f'); calm = 'private values' not in a.pane()
        write(config, read(config) + f'[mcp_servers.demo.env]\nDEMO_API_KEY = "{secrets["toml env"]}"\n'); held = read(config)
        do(ENTER); ok('private: a key added meanwhile is warned about before anything is copied', calm and asks() and 'config.toml holds private values' in a.pane() and read(config) == held and not os.path.exists(backups), a.text())
        do(ENTER); ok('private: confirming the warning applies it', '/no/such' not in read(config) and 'undo copy holds private values' in a.pane())
        do(b'u'); ok('private: and undo deletes the copy', read(config) == held and not os.path.exists(backups))
        write(config, original[config][1].decode())
        end('writes from elsewhere')

    # settings kept in a Git folder of their own, with work that is only on this Mac
    os.makedirs(at('dotfiles')); os.rename(config, at('dotfiles/config.toml')); os.symlink('../dotfiles/config.toml', config)
    for args in (['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x']):
        subprocess.run(['git', '-C', at('dotfiles'), *args], check=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    write(at('dotfiles/draft.txt'), 'x')
    original = contents(home)
    with session() as a:
        a.ready(); page_of('find:folders'); do(b'f'); t = a.pane()
        ok('it warns about a Git folder with work that is only here', a.st['fits'] and '~/dotfiles is a Git folder with no online copy, 1 unsaved edit.' in t, a.text())
        do(ESC); ok('and cancelling changes nothing', contents(home) == original)
        do(b'f', ENTER); ok('the shortcut to the settings file survives', os.path.islink(config) and '/no/such' not in read(config))
        do(b'u'); ok('and undo restores the file behind it', contents(home) == original, a.text())
        end('settings in a Git folder')
    ban = sorted({b.pattern for t in seen for b in BANNED if b.search(t)})
    ok(f'0 banned words on {len(seen)} preview and result screens', len(seen) > 20 and not ban, ban)
    return out, {}, {}


def inspector(cols, rows):
    """What stands beside a list about any kind of item: the same parts in the same order, built from redacted text."""
    tag, out = f'inspector {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:1200]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-inspector-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)

    def c(label):
        secrets['inspector ' + label] = hashlib.sha256(('inspector ' + label).encode()).hexdigest()[:32]
        return secrets['inspector ' + label]
    write(at('.claude/start-hook.sh'), f'#!/bin/sh\n# Says hello. password: {c("script remark")}\n\nexport API_KEY={c("script export")}\nsay_hello() {{\n  curl -H "Authorization: Bearer {c("script header")}" https://me:{c("script login")}@example.com\n}}\nlater() {{\n  run --token {c("script flag")}\n}}\nsay_hello\n')
    write(at('.codex/plain.sh'), f'#!/bin/sh\nexport PLAIN_TOKEN={c("plain export")}\necho ready\n')
    write(at('.pi/agent/extensions/tidy.ts'), f'// Keeps notes tidy.\nconst apiKey: string = "{c("extension literal")}"\nexport default function tidyNotes(pi) {{}}\n')
    write(at('.agents/skills/guide/SKILL.md'), f'---\nname: guide\ndescription: Helps with guides.\n---\n# Guide title\n\n## api_key={c("skill heading")}\n\npassword: {c("skill body")}\n')
    write(at('projects/app/opencode.jsonc'), f'// token: {c("jsonc comment")}\n{{ "theme": "dark", "mcp": {{ "own": {{ "type": "remote", "url": "https://x:{c("jsonc url")}@example.com" }} }} }}\n')
    long_ = '\n'.join(f'[projects."/no/such/{i}"]\ntrust_level = "trusted"' for i in range(300))
    write(at('.codex/config.toml'), read(at('.codex/config.toml')) + long_ + f'\n[late]\nlate_token = "{c("late toml")}"\n')
    before, app = fingerprint(home), at('projects/app')
    RULE = '[\u2500\u254c-]{3,}'
    want = {  # row: (what it says first, its facts, what is in it, its path)
        ('skills', 'skill:~/.agents/skills/guide'): (r"Claude Code can't see it Codex|. Claude Code can't see it", ['Starts when you ask or the AI decides', 'Where it works'], ('In this file', r'5 Guide title 2 lines', r'7 api_key=<REDACTED> 4 lines'), '~/.agents/skills/guide'),
        ('mcp', 'mcp:~/.claude.json#home-tool'): (r'On, differs elsewhere Claude\b', ['Connects to run', 'Setting names HOME_TOOL_KEY, PLAIN'], ('Set up in', r'Claude Code \.claude\.json, all projects', r'Claude Code \.mcp\.json, this project', 'different program, arguments, settings, status'), '~/.claude.json'),
        ('mcp', 'mcp:~/.codex/config.toml#remote'): (r'On Codex\b', ['Connects to https://<REDACTED>@mcp.example.com'], ('Set up in', r'Codex config\.toml, all projects'), '~/.codex/config.toml'),
        ('files', 'file:~/.claude/settings.json'): (r'Exposed key Claude\b', [r'Length 75 lines, 15 values hidden'], ('Sections inside', r'7 env 3 entries', r'hooks 4 entries', r'Single settings: model, apiKeyHelper'), '~/.claude/settings.json'),
        ('files', 'file:~/.codex/config.toml'): (r'Settings Codex\b', ['values hidden'], ('Sections inside', r'mcp_servers 2 entries', r'projects 302 entries', r'late 1 entry', r'Single settings: model, api_token'), '~/.codex/config.toml'),
        ('files', 'file:~/projects/app/.codex/config.toml'): (r'Settings Codex\b', ['Scope This project (app)'], ('Sections inside', r'1 mcp_servers 1 entry'), '~/projects/app/.codex/config.toml'),
        ('mcp', 'mcp:~/projects/app/opencode.jsonc#own'): (r'On opencode\b', ['Connects to https://<REDACTED>@example.com', 'Scope This project (app)'], ('Set up in', r'opencode opencode\.jsonc, this project'), '~/projects/app/opencode.jsonc'),
        ('hooks', 'hook:claude-code:SessionStart'): (r'On Claude\b', ['Runs when a chat starts', 'Script ~/.claude/start-hook.sh'], ('In this file', r'Says hello\. password: <REDACTED>', r'5 say_hello 3 lines', r'8 later 5 lines'), '~/.claude/settings.json'),
        ('hooks', 'hook:codex:script:plain.sh'): (r'Not used Codex\b', ['Runs no setting uses it'], ('In this file', r'2 export PLAIN_TOKEN=<REDACTED>', r'3 echo ready'), '~/.codex/plain.sh'),
        ('plugins', 'plugin:pi:tidy.ts'): (r'On pi\b', [], ('In this file', r'Keeps notes tidy\.', r'3 tidyNotes 2 lines'), '~/.pi/agent/extensions/tidy.ts'),
        ('plugins', 'plugin:claude-code:offplugin'): (r'Off Claude\b', ['Source market'], (), '~/.claude/settings.json'),
        ('agents', 'agent:codex'): (r'Loads 3 manual-only skills', ['Skills 4 loaded, 3 of them manual-only', 'Chat memory'], ('Set up in', r'~/\.codex/config\.toml', 'Biggest first'), None),
        ('memory', 'memory:tool/codex'): (r'(?:Confirmed|Some of it may not load)', ['Chat memory', 'Instructions'], ('Biggest first', r'~/\.codex/AGENTS\.md \d+ bytes'), None),
    }
    flat = lambda t: re.sub(r'\s+', ' ', t)
    for name, env, told in (('one cell', None, 1), ('two cells', None, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1)):
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready()
            for (cat, id_), (first, facts, inside, path) in want.items():
                a.home().goto('cat:' + cat).key(ENTER).goto(id_)
                box = a.st['pane']
                shown = [a.unruled(l).rstrip() for l in a.region(box)]; snapshot(a, f'inspector-{name.replace(" ", "-")}-' + re.sub(r'\W+', '-', id_))
                filled = [l for l in shown if l.strip()]; t = flat(' '.join(shown))
                ok(f'{t_}{id_} starts with its state and its tools', re.search(first, flat(' '.join(filled[:2]))), shown)
                ok(f'{t_}{id_} has its facts', all(f.replace(' ', '') in t.replace(' ', '') for f in facts), t)
                ok(f'{t_}{id_} leaves out what goes without saying', 'All projects (global)' not in t and '\u2026' not in t and not re.search(r'\b0 (?:values|secrets)|Nothing needed', t), t)
                ok(f'{t_}{id_} is whole, without shouting or brackets', not re.search(r'\b(?:FACTS|INSIDE|SAFETY|KEY SETTINGS|PREVIEW)\b|\[(?:ON|OFF|SECRET)\]', t), t)
                ok(f'{t_}{id_} says what is in it, under a heading with a line', all(re.search(p if i else re.escape(p), t) for i, p in enumerate(inside)) and (not inside or re.search(rf'^ +{inside[0]} {RULE}', '\n'.join(a.region(box)), re.M)), shown)
                if path:
                    ok(f'{t_}{id_} ends with its path, on the last row', shown[-1].strip() == path, shown)
                if cat not in ('files', 'memory', 'agents'):  # the page of a file is its text, and these two are lists
                    own = [a.unruled(l).rstrip() for l in a.key(ENTER).region(a.st['lists'][0])]; t = flat(' '.join(own))
                    ok(f'{t_}{id_} says the same on its own page', a.st['page'].startswith(id_) and re.search(first, flat(' '.join([l for l in own if l.strip()][:2]))) and all(f.replace(' ', '') in t.replace(' ', '') for f in facts), own)
                    ok(f'{t_}{id_} has its path on one row there', any(l.strip() == path for l in own), own)
            for cat, id_ in (('files', 'file:~/.codex/config.toml'), ('hooks', 'hook:codex:script:plain.sh'), ('skills', 'skill:~/.agents/skills/guide'), ('mcp', 'mcp:~/.codex/config.toml#remote')):
                a.home().goto('cat:' + cat).key(ENTER)
                while a.st['view'] != 'read':
                    a.key(b'v')
                t = a.goto(id_, UP if a.st['index'] else DOWN).pane()
                ok(f'{t_}{id_}: Read says what is in it, beside the list', ('In this file' in t if cat == 'skills' else 'PLAIN_TOKEN=<REDACTED>' in t if cat == 'hooks' else 'Sections inside' in t) and '\u2026' not in t, t)
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0, and colour is used only when allowed', code == 0 and bool(COLOR_SGR.search(raw)) == (env is None))
            words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
            ok(t_ + '0 banned words', not words, words)
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def key_help(cols, rows):
    """? opens every key and mark over the page, ? Esc and Left close it, and while searching ? is a character."""
    tag, out = f'key help {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-help-{cols}-{rows}'))
    before = fingerprint(home)
    KEYS = ['Move, or scroll a file', 'Open', 'Back to the page before', 'Close, clear the search, or go back', 'Explain the selected row', 'Next view of a list', 'Search', 'Only this project, or all of this Mac', 'Preview a fix. Nothing changes until you confirm', 'Undo the last fix', 'Next theme, saved for next time', 'Refresh, and ask Codex', 'Quit',
            'On, or confirmed', 'Worth a look', 'Linked, not confirmed', 'Can be tidied up', 'Off, or not in use', 'Key in plain text']
    for name, env, told in (('one cell', None, 1), ('two cells', None, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), env=env, ambiguous=told) as a:
            a.ready(); foot = lambda: a.P.row_text(rows - 1)

            def over(where):
                was, spot = a.text(), (a.st['page'], a.st['sel'], a.st['explain'], a.st['view'], a.st['filter'])
                ok(f'{t_}{where}: the footer names ?, whole', re.search(r'\? (?:all )?keys +q quit$', foot()) and '\u2026' not in foot(), foot())
                for close in (b'?', ESC, LEFT):
                    a.key(b'?'); t = a.pane()
                    ok(f'{t_}{where}: every key and mark is there, whole', a.st['page'] == 'help' and a.st['fits'] and all(k in t for k in KEYS) and '? or Esc close' in foot(), a.text())
                    a.keys(SPACE, b'v', TAB, b'f', b'r', DOWN)
                    ok(f'{t_}{where}: no other key acts below it', a.st['page'] == 'help' and a.pane() == t, a.text())
                    a.key(close)
                    ok(f'{t_}{where}: {close!r} closes it, and nothing else', a.text() == was and (a.st['page'], a.st['sel'], a.st['explain'], a.st['view'], a.st['filter']) == spot, a.text())
            over('the first screen'); snapshot(a.key(b'?'), 'help-' + name.replace(' ', '-')); a.key(b'?')
            a.goto('cat:skills').key(ENTER).key(DOWN); over('a list')
            a.key(SPACE); over('Explain'); a.key(SPACE)
            a.key(b'v'); over('a view'); a.keys(b'v', b'v', b'v', ENTER); over('the page of an item')
            a.goto('file:').key(ENTER); over('a file'); a.keys(LEFT, LEFT)
            a.type('/man'); a.key(b'?')
            ok(t_ + 'while searching, ? is typed', a.st['typing'] and a.st['filter'] == 'man?' and a.st['page'] == 'cat:skills', a.st)
            a.keys(BKSP, ENTER); over('a finished search'); a.keys(ESC, LEFT)
            a.type('/?'); ok(t_ + 'and also while searching everything', a.st['filter'] == '?' and a.st['page'] == 'top', a.st); a.key(ESC)
            ok(t_ + 'Left still leads back from there', a.st['page'] == 'top' and not a.st['filter'])
            a.key(b'?'); code = a.finish(); raw = bytes(a.raw)
            ok(t_ + 'q quits from the help', code == 0)
            ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == ('NO_COLOR' not in (env or {})))
            words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
            ok(t_ + '0 banned words', not words, words)
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().key(b'?'); more = not a.st['fits']; seen = a.text()
        for _ in range(40):
            a.key(DOWN); seen += a.text()
        ok('in the smallest window it scrolls to its end', more and 'scroll' in seen and 'Key in plain text' in seen and a.key(b'?').st['page'] == 'top', a.text()); a.finish()
        out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def themes(cols, rows):
    """t goes through the 4 themes in the same layout and saves the last one, --theme and MAMEMOP_THEME only pick one, and nothing else is ever written."""
    tag, out, names = f'themes {cols}x{rows}', {}, list(LOOKS)
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-themes-{cols}-{rows}'))
    app, saved, before = os.path.join(home, 'projects/app'), os.path.join(home, '.config/mamemop/theme'), fingerprint(home)
    utf = {'LC_ALL': 'en_US.UTF-8'}
    session = lambda env=None, args=(), told=1, **more: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env={**utf, **(env or {})}, args=args, ambiguous=told, **more)

    def starts(name, want, **how):
        with session(**how) as a:
            a.ready().keys(DOWN, ENTER, LEFT, b'?', b'?'); got = a.st['theme']; code = a.finish()
            ok(f'{name} starts in {want}', got == want and code == 0, (got, code))
            out.update(a.verdicts(f'{tag}, {name}'))
    for t in names:
        starts(f'--theme {t}', t, args=['--theme', t], env={'MAMEMOP_THEME': 'toy' if t != 'toy' else 'bean'}, told=2)
    starts('MAMEMOP_THEME=pastel', 'pastel', env={'MAMEMOP_THEME': 'pastel'})
    starts('MAMEMOP_THEME=constructor', 'bean', env={'MAMEMOP_THEME': 'constructor'})
    starts('mamemop --theme retro, without a command', 'retro', args=['--theme', 'retro'], command=())
    starts('nothing asked for', 'bean')
    ok('starting in any theme and moving around changes nothing under HOME', fingerprint(home) == before)

    for name, env, told in (('width unknown', None, None), ('one cell', None, 1), ('two cells', None, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('NO_COLOR, two cells', {'NO_COLOR': '1'}, 2), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_, config = name + ': ', os.path.join(TMP, f'config-{cols}-{name.replace(" ", "-")}')
        with session({**(env or {}), 'XDG_CONFIG_HOME': config}, told=told) as a:
            a.ready(); colour, theme_of, screen_of = 'NO_COLOR' not in (env or {}), {}, {}

            def cycle(where):
                """t, 4 times: every theme once, each in its own glyphs and the same places, and back to the same screen."""
                was, start = a.text(), a.st['theme']
                shape = lambda: {k: v for k, v in a.st.items() if k not in ('f', 'theme', 'summary')}
                spot, seen, same, held = shape(), [], [], []
                for _ in names:
                    mark = len(a.raw); a.key(b't'); now = a.st['theme']; seen.append(now); same.append(shape() == spot)
                    held.append(read(os.path.join(config, 'mamemop/theme')) == now + '\n')
                    theme_of.setdefault(now, bytearray()).extend(a.raw[mark:]); screen_of[(where, now)] = a.P.text()
                    snapshot(a, f'theme-{now}-{where.replace(" ", "-")}-{name.replace(" ", "-")}')
                    if SNAPSHOTS:
                        write(os.path.join(SNAPSHOTS, f'raw-{now}-{where.replace(" ", "-")}-{name.replace(" ", "-")}-{cols}x{rows}.ansi'), a.raw[mark:].decode())
                    if a.st['page'] not in ('top', 'help'):
                        ok(f'{t_}{where}: the header says that it is {now} now', f'Theme: {now}' in a.P.row_text(0) or '\u2026' in a.P.row_text(0), a.P.row_text(0))
                ok(f'{t_}{where}: t goes through all 4 themes', seen == [names[(names.index(start) + i) % 4] for i in range(1, 5)], seen)
                ok(f'{t_}{where}: in the very same layout', all(same), a.st)
                ok(f'{t_}{where}: each one is saved at once', all(held), held)
                ok(f'{t_}{where}: and ends where it began', a.text().split('\n')[1:] == was.split('\n')[1:], a.text())  # but for the header, which names the theme
            ok(t_ + 'nothing is saved before t', not os.path.exists(config))
            ok(t_ + 'the first screen names the theme', re.match('  mamemop  bean ', a.P.row_text(0)), a.P.row_text(0))
            cycle('the first screen'); a.key(SPACE); cycle('Explain'); a.key(SPACE)
            a.goto('cat:memory').key(ENTER); cycle('bars')
            a.key(LEFT); a.goto('cat:skills').key(ENTER); cycle('a list'); a.keys(b'v', b'v'); cycle('a view'); a.keys(b'v', b'v', ENTER); cycle('an item')
            a.goto('file:').key(ENTER); cycle('a file'); a.key(b'?'); cycle('the help'); a.keys(ESC, LEFT, LEFT)
            a.type('/t'); ok(t_ + 'while searching, t is typed', a.st['theme'] == 'bean' and a.st['filter'] == 't' and a.st['typing'], a.st)
            a.keys(ESC, LEFT); a.goto('find:folders', UP).key(b'f').key(b't'); ok(t_ + 'over a fix preview, t does nothing', a.st['theme'] == 'bean' and a.st['page'] == 'change:preview', a.st)
            a.keys(ESC, b't'); code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0, and the theme is all that was saved', code == 0 and {os.path.relpath(os.path.join(d, f), config): read(os.path.join(d, f)) for d, _, fs in os.walk(config) for f in fs} == {'mamemop/theme': 'retro\n'})
            ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == colour)
            looks = {t: {w: x for (w, n), x in screen_of.items() if n == t} for t in names}
            corners = ASCII_LOOKS if a.ascii else LOOKS
            ok(t_ + 'every theme draws its own frames, cursor and marks', all(all(corners[t][0][0] in x for x in looks[t].values()) and corners[t][3] in looks[t]['a list'] and all(m in looks[t]['the help'] for m in corners[t][4]) for t in names))
            for t, stream in theme_of.items():
                stream, linked = stream.decode(), corners[t][4][1]
                reds = {re.sub(ESCAPES, '', x) for x in re.findall('\x1b\\[38;5;210m(.*?)\x1b\\[(?:39|0)m', stream)}
                ok(f'{t_}{t}: red only for keys in plain text', (bool(reds) == colour) and all(re.fullmatch(r'!|\d+ keys?|key in plain text|Exposed key|Key in plain text', x) for x in reds), reds)
                greens = {'pastel': '115'}.get(t, '113')
                ok(f'{t_}{t}: what is only linked is never green', linked in stream and not re.search(f'38;5;{greens}m(?:\x1b\\[\\d*m)*(?:{re.escape(linked)}|[Ll]inked)', stream))
                ok(f'{t_}{t}: no background but in the bean', all(re.fullmatch('(?:[ ▀▄█]|\x1b\\[[\\d;]*m)*', x) for x in re.findall('\x1b\\[(?:[\\d;]*;)?48;5;\\d+m([^\x1b]*)', stream)))
            out.update(a.verdicts(f'{tag}, {name}'))
        with session({'XDG_CONFIG_HOME': config}, told=told) as a:
            a.ready(); ok(t_ + 'the next start uses it', a.st['theme'] == 'retro', a.st['theme']); a.finish()
        starts(f'{name}, --theme over the saved one', 'toy', env={'XDG_CONFIG_HOME': config}, args=['--theme=toy']) if name == 'one cell' else None
        starts(f'{name}, MAMEMOP_THEME over the saved one', 'pastel', env={'XDG_CONFIG_HOME': config, 'MAMEMOP_THEME': 'pastel'}) if name == 'one cell' else None
    ok('0 changes under HOME while XDG_CONFIG_HOME is elsewhere', fingerprint(home) == before)

    locked = os.path.join(TMP, f'locked-{cols}'); os.makedirs(locked, 0o555)
    with session({'XDG_CONFIG_HOME': locked}) as a:
        a.ready().keys(b't', b't'); got = a.st['theme']; code = a.finish()
        ok('where nothing can be saved, t still works and says nothing', got == 'pastel' and code == 0 and not os.listdir(locked) and b'EACCES' not in a.raw, got)
    for want in ('retro', 'pastel'):  # XDG_CONFIG_HOME must be absolute, or it does not count
        with session({'XDG_CONFIG_HOME': 'not/absolute'}) as a:
            a.ready().key(b't'); a.finish()
        ok(f'without XDG_CONFIG_HOME, {want} is saved in ~/.config', read(saved) == want + '\n')
    after = fingerprint(home)
    new, changed = set(after) - set(before), {p for p in before if after.get(p) != before[p]}
    ok('the only new file under HOME is the theme', new == {os.path.dirname(saved), saved} and changed <= {os.path.dirname(os.path.dirname(saved))}, (new, changed))
    return out, {}, {}


def finding_titles(cols, rows):
    """Several plaintext keys and broken shortcuts: every row names its own, on the list and in search."""
    tag, out = f'finding titles {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    root = os.path.join(TMP, f'titles-{cols}')
    home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    app, skills = os.path.join(home, 'projects/app'), os.path.join(home, '.claude/skills')
    rng = random.Random(45)
    keys, names, project_keys = ['EXAMPLE_API_KEY', 'OTHER_TOKEN'], ['old-lint', 'old-review', 'old-deploy'], ['GITHUB_PERSONAL_ACCESS_TOKEN', 'LOCAL_API_KEY']
    secrets = {k: ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32)) for k in keys + project_keys}
    write(os.path.join(home, '.claude/settings.json'), json.dumps({'env': {k: secrets[k] for k in keys}}))
    write(os.path.join(app, '.claude/settings.local.json'), json.dumps({'env': {k: secrets[k] for k in project_keys}}))
    os.makedirs(skills); os.makedirs(tmp)
    for n in names:
        os.symlink(f'../../.agents/skills/{n}', os.path.join(skills, n))
    subprocess.run(['git', 'init', '-q', '-b', 'main', app], check=True, capture_output=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()
        selected_row = lambda: next((l for l in a.list_rows() if l.startswith('  > ')), '')

        def titles(kind):
            rows_, last = [], None
            a.goto(kind, UP)
            while a.st['sel'].startswith(kind) and a.st['sel'] != last:
                last = a.st['sel']
                rows_.append(re.sub(r'^  > ', '', selected_row()))
                a.key(DOWN)
            return rows_

        def named(shown):  # project keys, in order: the whole name, then as much of the file name as fits
            wholes = [f'{k} is plaintext in settings.local.json' for k in project_keys]
            return len(shown) == len(wholes) and all(t == w or t.endswith('…') and w.startswith(t[:-1]) and ' is plaintext in s' in t for t, w in zip(shown, wholes))
        got = titles('find:secret:')
        ok('each plaintext key has a row that names it', got[:2] == [f'{k} is plaintext in settings.json' for k in keys] and named(got[2:]), got)
        got = titles('find:shortcut:')
        ok('each broken shortcut has a row that names it', sorted(got) == sorted(f'Broken skill shortcut: {n}' for n in names), got)
        for name, title in ((keys[1], f'{keys[1]} is plaintext in settings.json'), (names[1], f'Broken skill shortcut: {names[1]}')):
            a.type('/' + name.lower()).key(ENTER)
            ok(f'search finds the finding for {name} and shows its name', a.st['sel'].startswith('find:') and title in selected_row(), a.text())
            a.key(ESC)
        a.key(TAB)
        got = titles('find:secret:')
        ok('a long key name stays whole; only the file name may be cut', named(got), got)
        ok('q exits 0', a.finish() == 0)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def redaction_smoke(cols, rows):
    """Fast smoke check: secrets in an isolated HOME stay off the terminal while moving around."""
    tag, out = f'redaction smoke {cols}x{rows}', {}
    ok = lambda name, v: out.__setitem__(f'{tag}: {name}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-smoke-{cols}'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app')) as a:
        a.ready().goto('cat:files').key(ENTER).goto('file:~/.codex/config.toml').key(ENTER)
        ok('a file holding secrets opens with values redacted', 'api_token = "<REDACTED>"' in a.text() and 'values hidden for safety' in a.text())
        a.keys(ESC, ESC)
        a.type('/codex').key(ENTER)
        ok('search works without leaking a secret', a.st['items'] > 0 and not leaked(secrets, a.raw))
        a.key(ESC)
        code = a.finish()
        ok('q exits 0', code == 0)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, a.screens, a.summaries


def config_roots(cols, rows):
    """Custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR paths are read, and credential stores stay closed."""
    tag, out = f'config roots {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    root = os.path.join(TMP, f'config-roots-{cols}-{rows}')
    home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    secrets, rng = {}, random.Random(7919)

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    J = lambda v: json.dumps(v, indent=2)
    hook = lambda cmd: [{'hooks': [{'type': 'command', 'command': cmd}]}]
    f = lambda rel, text: write(os.path.join(home, rel), text)
    custom_claude, custom_codex, custom_pi = 'custom-claude', 'custom-codex', 'custom-pi'  # custom-pi has no .pi segment
    app = os.path.join(home, 'projects/app')
    os.makedirs(tmp, exist_ok=True)
    os.makedirs(app, exist_ok=True)
    f(f'{custom_claude}/settings.json', J({
        'model': 'opus-custom',
        'env': {'CUSTOM_API_KEY': c('claude env')},
        'hooks': {'Stop': hook(f'{home}/{custom_claude}/alt-claude-hook.sh --token {c("claude hook")}')},
        'mcpServers': {'custom-claude-mcp': {'url': f'https://me:{c("claude mcp login")}@claude.example.com/mcp?token={c("claude mcp query")}', 'env': {'CLAUDE_MCP_KEY': c('claude mcp env')}}},
        'enabledPlugins': {'custom-off@m': False, 'custom-on@m': True},
    }))
    f(f'{custom_claude}/CLAUDE.md', f'# Custom Claude\npassword: {c("claude md")}\n')
    f(f'{custom_claude}/skills/custom-skill/SKILL.md', '---\nname: custom-skill\ndescription: Custom skill for env check.\n---\nBody.\n')
    f(f'{custom_claude}/plugins/installed_plugins.json', J({'plugins': {'custom-on@m': [{'version': '1.0.0'}]}}))
    f(f'{custom_codex}/config.toml', f'model = "gpt-custom"\napi_token = "{c("codex toml")}"\n[mcp_servers.custom-codex-mcp]\ncommand = "npx"\nargs = ["--token", "{c("codex mcp arg")}"]\n[projects."/no/such/custom-dead-folder"]\ntrust_level = "trusted"\n')
    f(f'{custom_codex}/hooks.json', J({'hooks': {'Stop': hook(f'{home}/{custom_codex}/alt-codex-hook.sh --secret {c("codex hook")}')}}))
    f(f'{custom_codex}/AGENTS.md', f'# Custom Codex\ntoken {c("codex agents")}\n')
    f(f'{custom_pi}/settings.json', J({'defaultProvider': 'custom', 'defaultModel': 'custom-model', 'defaultThinkingLevel': 'high'}))
    f(f'{custom_pi}/mcp.json', J({'mcpServers': {'custom-pi-mcp': {'url': f'https://u:{c("pi mcp login")}@pi.example.com/mcp', 'env': {'PI_MCP_KEY': c('pi mcp env')}}}}))
    f(f'{custom_pi}/extensions/ext.ts', f'const apiKey: string = "{c("pi extension")}"\n')
    f('store.json', J({'defaultModel': 'hidden-model', 'apiKey': c('pi models store')}))
    os.symlink('../store.json', os.path.join(home, custom_pi, 'models.json'))
    os.symlink('models.json', os.path.join(home, custom_pi, 'AGENTS.md'))  # two hops through models.json to the credential store
    f('.claude/settings.json', J({'model': 'old-claude', 'hooks': {'Stop': hook('sh old-claude-hook.sh')}, 'mcpServers': {'old-claude-mcp': {'command': 'old'}}}))
    f('.claude/CLAUDE.md', '# Old Claude\n')
    f('.codex/config.toml', 'model = "old-codex"\n[mcp_servers.old-codex-mcp]\ncommand = "old"\n')
    f('.codex/hooks.json', J({'hooks': {'Stop': hook('sh old-codex-hook.sh')}}))
    f('.codex/AGENTS.md', '# Old Codex\n')
    f('.pi/agent/settings.json', J({'defaultProvider': 'old', 'defaultModel': 'old-model'}))
    f('.pi/agent/AGENTS.md', '# Old pi\n')
    f('.pi/agent/mcp.json', J({'mcpServers': {'old-pi-mcp': {'command': 'old'}}}))
    f('.pi/agent/extensions/old.ts', 'export default 1\n')
    env = {'CLAUDE_CONFIG_DIR': f'~/{custom_claude}', 'CODEX_HOME': f'~/{custom_codex}', 'PI_CODING_AGENT_DIR': f'~/{custom_pi}'}
    before = fingerprint(home)
    flat = lambda a: re.sub(r'\s+', ' ', a.text()).replace('/ ', '/')
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        a.goto('cat:files').key(ENTER)
        files_text = flat(a)
        ok('config files list custom roots only', all(x in files_text for x in (f'~/{custom_claude}/settings.json', f'~/{custom_claude}/CLAUDE.md', f'~/{custom_codex}/config.toml', f'~/{custom_codex}/AGENTS.md', f'~/{custom_pi}/AGENTS.md')) and not any(x in files_text for x in ('~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md')), files_text)
        a.goto(f'file:~/{custom_claude}/settings.json').key(ENTER)
        t = flat(a)
        ok('custom Claude settings open with secrets redacted', a.st['page'] == f'file:~/{custom_claude}/settings.json' and 'values hidden for safety' in t and 'CUSTOM_API_KEY' in t, t)
        a.keys(ESC, ESC)
        a.goto('cat:files').key(ENTER).goto(f'file:~/{custom_pi}/AGENTS.md').key(ENTER)
        ok('a link to custom PI models.json is never opened', 'never opened here' in a.text() and 'hidden-model' not in flat(a), a.text())
        a.keys(ESC, ESC)
        a.goto('cat:hooks').key(ENTER); hooks_text = flat(a)
        ok('hooks come from custom roots', 'alt-claude-hook.sh' in hooks_text and 'alt-codex-hook.sh' in hooks_text and 'old-claude-hook.sh' not in hooks_text and 'old-codex-hook.sh' not in hooks_text, hooks_text)
        a.keys(ESC, ESC)
        a.goto('cat:plugins').key(ENTER); plugins_text = flat(a)
        ok('plugins and extensions come from custom roots', 'custom-on' in plugins_text and 'ext.ts' in plugins_text and 'old.ts' not in plugins_text, plugins_text)
        a.keys(ESC, ESC)
        a.goto('cat:mcp').key(ENTER); mcp_text = flat(a)
        ok('MCP servers come from custom roots', 'custom-claude-mcp' in mcp_text and 'custom-codex-mcp' in mcp_text and 'custom-pi-mcp' in mcp_text and not any(x in mcp_text for x in ('old-claude-mcp', 'old-codex-mcp', 'old-pi-mcp')), mcp_text)
        a.keys(ESC, ESC)
        a.home().goto('cat:agents').key(ENTER).goto('agent:codex', UP).key(ENTER)
        a.goto('cap:codex/files', UP).key(ENTER).goto('list:codex/folders', UP).key(ENTER)
        a.goto('folder:/no/such/custom-dead-folder', UP).key(ENTER).key(ENTER)
        ok('dead-project detail opens custom CODEX_HOME config.toml', a.st['page'] == f'file:~/{custom_codex}/config.toml' and '/no/such/custom-dead-folder' in flat(a) and 'api_token' in flat(a), a.text())
        a.home().goto('cat:agents').key(ENTER).goto('agent:pi', UP).key(ENTER)
        overview = re.sub(r'\s+', ' ', ' '.join(a.region(a.st['lists'][0]))).replace('/ ', '/')
        ok('pi key settings are read from PI_CODING_AGENT_DIR', 'Provider custom' in overview and 'Model custom-model' in overview and f'Written in ~/{custom_pi}/settings.json' in overview, overview)
        code = a.finish()
        ok('q exits 0', code == 0)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, a.screens, a.summaries


def mcp_servers(cols, rows):
    """MCP servers of all 6 tools: grouped by tool, each opens, and each leads only to pages that exist."""
    tag, out = f'MCP servers {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-mcp-{cols}'))
    rng, app = random.Random(46), os.path.join(home, 'projects/app')

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    f = lambda rel, doc, note='': write(os.path.join(home, rel), note + json.dumps(doc, indent=2))
    web = lambda name, key='url': {key: f'https://me:{c(name + " login")}@{name}.example.com/mcp?token={c(name + " query")}', 'headers': {'X-Custom': c(name + ' header')}, 'env': {name.upper().replace('-', '_') + '_KEY': c(name + ' env')}}
    tool = lambda name: {'type': 'local', 'command': ['npx', 'plain-argument', '--token', c(name + ' argument')], 'environment': {'PLAIN': c(name + ' env')}}
    f('.cursor/mcp.json', {'mcpServers': {'cursor-web': web('cursor-web'), 'cursor-tool': {'command': 'npx', 'args': ['plain-argument', '--api-key', c('cursor args')], 'disabled': True}}})
    f('projects/app/.cursor/mcp.json', {'mcpServers': {'cursor-own': web('cursor-own')}})
    f('.config/opencode/opencode.json', {'theme': 'opencode-theme', 'mcp': {'servers': {'open-tool': dict(tool('open-tool'), disabled=True)}}})
    f('projects/app/opencode.jsonc', {'mcp': {'open-own': web('open-own')}}, f'// see https://example.com {c("comment")}\n')
    f('.gemini/config/mcp_config.json', {'mcpServers': {'gravity-web': web('gravity-web', 'serverUrl')}})
    f('.pi/agent/mcp.json', {'mcpServers': {'pi-web': web('pi-web')}})
    f('projects/app/.pi/mcp.json', {'mcpServers': {'pi-web': {'enabled': False}}})
    doc = json.loads(read(os.path.join(home, '.claude.json')))
    doc['projects'][os.path.realpath(app)] = {'history': [c('own history')], 'mcpServers': {'claude-own': web('claude-own')}}
    f('.claude.json', doc)
    before = fingerprint(home)
    flat = lambda a: re.sub(r'\s+', ' ', a.text())

    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        a.goto('cat:mcp').key(ENTER); snapshot(a, 'mcp-all')
        heads, items, last = [], [], None
        while a.st['sel'] != last:
            last = a.st['sel']; items.append(last)
            for l in a.list_rows():
                m = re.match(r'^ *((?:Claude Code|Codex|Cursor|opencode|Antigravity|pi)(?:  \(This project: app\))?)$', l)
                if m and m[1] not in heads:
                    heads.append(m[1])
            a.key(DOWN)
        here = '  (This project: app)'
        ok('grouped by tool, with this project apart', heads == ['Claude Code', 'Claude Code' + here, 'Codex', 'Codex' + here, 'Cursor', 'Cursor' + here, 'opencode', 'opencode' + here, 'Antigravity', 'pi', 'pi' + here], heads)
        ok('every server is listed once', len(items) == len(set(items)) == a.st['items'] == 18, items)

        for id_, name, facts, below in (
                ('mcp:~/.cursor/mcp.json#cursor-web', 'Cursor', ['Connects to https://<REDACTED>@cursor-web.example.com', 'CURSOR_WEB_KEY', 'On Cursor'], ['file:~/.cursor/mcp.json#mcpServers']),
                ('mcp:~/.cursor/mcp.json#cursor-tool', 'Cursor', ['Off Cursor', 'Connects to npx'], ['file:~/.cursor/mcp.json#mcpServers']),
                ('mcp:~/projects/app/.cursor/mcp.json#cursor-own', 'Cursor', ['This project (app)'], ['file:~/projects/app/.cursor/mcp.json#mcpServers']),
                ('mcp:~/.config/opencode/opencode.json#open-tool', 'opencode', ['Off opencode', 'Connects to npx'], ['file:~/.config/opencode/opencode.json#mcp', 'agent:opencode']),
                ('mcp:~/projects/app/opencode.jsonc#open-own', 'opencode', ['On opencode', 'This project (app)'], ['file:~/projects/app/opencode.jsonc', 'agent:opencode']),
                ('mcp:~/.gemini/config/mcp_config.json#gravity-web', 'Antigravity', ['Connects to https://<REDACTED>@gravity-web.example.com'], ['file:~/.gemini/config/mcp_config.json#mcpServers', 'agent:antigravity']),
                ('mcp:~/projects/app/.pi/mcp.json#pi-web', 'pi', ['Off, differs elsewhere pi', 'Connects to https://<REDACTED>@pi-web.example.com', 'This project (app)'], ['file:~/projects/app/.pi/mcp.json#mcpServers', 'agent:pi', 'mcp:~/.pi/agent/mcp.json#pi-web']),
                ('mcp:~/.claude.json#claude-own', 'Claude Code', ['On Claude', '~/.claude.json', 'This project (app)'], ['agent:claude-code'])):
            a.goto(id_, UP).key(SPACE)
            ok(f'Explain for {id_}', a.explained() and f'lets {name} use' in a.pane(), a.pane())
            a.keys(SPACE, ENTER); snapshot(a, 'mcp-' + re.sub(r'\W+', '-', id_))
            t = flat(a)
            ok(f'{id_} opens with its facts', a.st['page'] == id_ and all(a.says(x) for x in facts) and 'plain-argument' not in t, t)
            got = []
            for _ in range(a.st['items']):
                got.append(a.st['sel']); a.key(ENTER)
                ok(f'{got[-1]} opens from {id_}', a.st['page'] == got[-1] and 'This item is no longer here' not in a.text() and 'cannot be read' not in a.text(), a.text())
                if got[-1].startswith('file:~/projects/app/'):
                    ok(f'{got[-1]} belongs to this project', 'All projects (global)' not in a.text(), a.text())
                if got[-1].endswith('#mcp'):
                    ok('the opencode settings file opens at its servers', '"open-tool"' in a.text() and 'opencode-theme' not in a.text() and 'Only the "mcp" part is shown.' in flat(a), a.text())
                a.key(LEFT).key(DOWN)
            ok(f'{id_} leads to its file, its tool and the other places it is set up in, and nowhere else', got == below, got)
            a.key(LEFT)
        a.home().key(TAB).goto('cat:mcp').key(ENTER); own = a.st['items']
        ok('This project shows only its own servers', own == 8 and 'Cursor' in a.text() and 'cursor-web' not in a.text(), (own, a.text()))
        code = a.finish()
        ok('q exits 0', code == 0)
        words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
        ok('0 banned words', not words, words)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def mcp_differs(cols, rows):
    """One MCP server set up in several places: tagged in the list, compared on its page, never an alarm."""
    tag, out = f'MCP differences {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-differs-{cols}'))
    rng, app = random.Random(47), os.path.join(home, 'projects/app')

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    f = lambda rel, doc: write(os.path.join(home, rel), json.dumps(doc, indent=2))
    f('.cursor/mcp.json', {'mcpServers': {
        'docs': {'command': 'npx', 'args': ['-y', 'plain-argument', '--token', c('cursor argument')]}, 'same': {'command': 'npx', 'args': ['-y', 'x']},
        'web': {'url': f'https://example.org/mcp?token={c("cursor query")}'}, 'elsewhere': {'command': 'npx'}, 'all': {'command': 'npx', 'args': [c('cursor all')], 'env': {'A': c('cursor env')}}}})
    f('.config/opencode/opencode.json', {'mcp': {
        'docs': {'type': 'local', 'command': ['npx', '-y', 'plain-argument', '--token', c('opencode argument')]}, 'same': {'type': 'local', 'command': ['npx', '-y', 'x']},
        'web': {'type': 'remote', 'url': f'https://example.org/mcp?token={c("opencode query")}'}, 'all': {'type': 'remote', 'url': f'https://{c("opencode host login")}@example.org/', 'enabled': False}}})
    f('projects/app/.cursor/mcp.json', {'mcpServers': {'docs': {'command': 'npx', 'args': ['-y', 'plain-argument'], 'disabled': True}}})
    doc = json.loads(read(os.path.join(home, '.claude.json')))
    doc['projects'][os.path.join(home, 'unrelated')] = {'mcpServers': {'elsewhere': {'command': 'other', 'args': [c('unrelated')]}}}
    f('.claude.json', doc)
    before = fingerprint(home)
    cursor, opencode, own = 'mcp:~/.cursor/mcp.json#', 'mcp:~/.config/opencode/opencode.json#', 'mcp:~/projects/app/.cursor/mcp.json#'

    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        calm = lambda: not re.search(r'differ|Set up in', a.text())
        ok('the first screen says nothing about it', calm(), a.text())

        a.goto('cat:mcp').key(ENTER); snapshot(a, 'differs-list')
        for id_, want in ((cursor + 'docs', '▲ on differs'), (cursor + 'same', '● on'), (cursor + 'web', '▲ on differs'), (cursor + 'elsewhere', '● on'), (cursor + 'all', '▲ on differs'),
                          (own + 'docs', '○ off for app, differs'), (opencode + 'docs', '▲ on differs'), (opencode + 'same', '● on'), (opencode + 'web', '▲ on differs'), (opencode + 'all', '○ off differs')):
            a.goto(id_, UP if a.st['index'] else DOWN)
            shown, (dot, says) = re.sub(r'\s+', ' ', next((l for l in a.list_rows(marked=True) if l.startswith('  > ')), '')), want.split(' ', 1)
            ok(f'{id_} is marked "{want}"', shown == f' > {dot} {id_.split("#")[1]} {says}', shown)

        a.goto(cursor + 'docs', UP).key(SPACE)
        ok('Explain says that it can be on purpose', a.explained() and 'can be on purpose' in a.pane() and 'compare the places' in a.pane(), a.text())
        a.key(SPACE)
        for id_, others in (
                (cursor + 'docs', [('Cursor', 'mcp.json, this project', 'different arguments, status', own + 'docs'), ('opencode', 'opencode.json, all projects', 'different arguments', opencode + 'docs')]),
                (cursor + 'same', [('opencode', 'opencode.json, all projects', 'same setup', opencode + 'same')]),
                (cursor + 'web', [('opencode', 'opencode.json, all projects', 'different address', opencode + 'web')]),
                (opencode + 'all', [('Cursor', 'mcp.json, all projects', 'different program, arguments, address, settings, status', cursor + 'all')]),
                (cursor + 'elsewhere', [])):
            a.goto(id_, UP).key(ENTER); snapshot(a, 'differs-' + re.sub(r'\W+', '-', id_))
            t = '\n'.join(a.list_rows())
            ok(f'{id_} has the section only when there is something to compare', ('Set up in' in t) == bool(others), t)
            for name, where, what, target in others:
                ok(f'{id_} names {target}', re.search(rf'{name} +{re.escape(where)}\s*\n\s*{re.escape(what)}\s*(?:\n|$)'.replace('\\ ', r'\s+'), t), t)
                a.goto(target)
                a.key(ENTER)
                ok(f'{target} opens from {id_}, and leads back', a.st['page'] == target and 'Set up in' in a.text() and 'no longer here' not in a.text(), a.text())
                a.key(LEFT)
                ok(f'back on {id_}', a.st['page'] == id_, a.st['page'])
            ok(f'{id_} shows no argument', 'plain-argument' not in a.text(), a.text())
            a.key(LEFT)
        a.goto(cursor + 'web', UP).key(ENTER)
        ok('only the hidden part of the address differs, and it stays hidden', a.says('Connects to https://example.org/mcp?token=<REDACTED>') and 'different address' in a.text(), a.text())
        a.key(LEFT)

        a.key(LEFT).key(b'/').type('differs').key(ENTER)
        found = a.text()
        ok('search finds them by the tag', a.st['filter'] == 'differs' and a.st['items'] >= 7 and re.search(r'docs +Cursor, differs', found) and not re.search(r'same +Cursor', found), found)
        a.key(ESC)
        a.key(TAB)
        ok('the first screen of this project says nothing about it either', calm(), a.text())
        a.goto('cat:mcp').key(ENTER)
        ok('This project still tells what differs from the global setup', re.search(r'docs +off +differs', a.text()), a.text())
        a.goto(own + 'docs').key(ENTER)
        ok('and its page lists the global places', a.text().count('mcp.json, all projects') == 1 and 'opencode.json, all projects' in a.text(), a.text())
        code = a.finish()
        ok('q exits 0', code == 0)
        words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
        ok('0 banned words', not words, words)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def same_names(cols, rows):
    """MCP servers and config files with the same name: no two rows under one tool may read the same."""
    tag, out = f'same names {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-names-{cols}'))
    app = os.path.join(home, 'projects/app')
    server, bars = {'command': 'npx'}, '●'

    def add(rel, change):
        doc = json.loads(read(os.path.join(home, rel))); change(doc)
        write(os.path.join(home, rel), json.dumps(doc, indent=2))
    for rel in ('.claude.json', '.claude/settings.json', 'projects/app/.mcp.json', 'projects/app/.claude/settings.json'):
        add(rel, lambda doc: doc['mcpServers'].update(docs=server))
    for rel in ('projects/app/.claude/settings.json', 'projects/app/.claude/settings.local.json'):
        add(rel, lambda doc: doc.setdefault('mcpServers', {}).update({'browser-devtools': server}))
    add('.claude.json', lambda doc: doc['projects'].update({os.path.realpath(app): {'mcpServers': {'docs': server}}}))
    for rel, more in (('.codex/config.toml', ''), ('projects/app/.codex/config.toml', '[mcp_servers.idle]\ncommand = "npx"\nenabled = false\n')):
        write(os.path.join(home, rel), read(os.path.join(home, rel)) + '[mcp_servers.docs]\ncommand = "npx"\n' + more)
    before = fingerprint(home)

    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)

        def listed():  # the text of every row, by id
            got, last = {}, None
            while a.st['sel'] != last:
                last = a.st['sel']
                rows_ = list(a.list_rows()); at = next((i for i, l in enumerate(rows_) if l.startswith('  > ')), len(rows_)); end = at + 1
                while end < len(rows_) and rows_[end].startswith('      '):  # what does not fit beside a name is below it
                    end += 1
                got[last] = re.sub(r'\s+', ' ', ' '.join(rows_[at:end])).strip()[2:]
                a.key(DOWN)
            return got

        def check(where, want, prefix='mcp:'):
            """`want`: the text of every row this is about."""
            got = {i: t for i, t in listed().items() if i.startswith(prefix)}
            ok(f'{where}: the rows say {sorted(want)}', sorted(t for t in got.values() if t.split(' ')[0] in ('docs', 'idle') or prefix != 'mcp:') == sorted(want), got)
            ok(f'{where}: nothing is cut off', not any('\u2026' in t for t in got.values()), got)
            return got

        # every tool, both scopes
        a.goto('cat:mcp').key(ENTER); snapshot(a, 'names-mcp')
        check('MCP Servers', ['docs on ~/.claude.json', 'docs on ~/.claude/settings.json', 'docs on for app, ~/.claude.json', 'docs on app/.mcp.json', 'docs on app/.claude/settings.json', 'docs on', 'docs on for app', 'idle off'])
        a.key(LEFT).goto('cat:memory').key(ENTER)
        every = ['docs Claude Code, ~/.claude.json', 'docs Claude Code, ~/.claude/settings.json', 'docs Claude Code, for app, ~/.claude.json', 'docs Claude Code, app/.mcp.json', 'docs Claude Code, app/.claude/settings.json', 'docs Codex', 'docs Codex, for app']
        got = check('Chat Memory', every); snapshot(a, 'names-memory')
        ok('Chat Memory: servers have no bar', not any(bars in t for t in got.values()), got)
        starts = {l.index(bars) for l in a.list_rows() if bars in l}
        a.goto('memory:tool/', UP); starts |= {l.index(bars) for l in a.list_rows() if bars in l}
        ok('Chat Memory: all bars start in one column', len(starts) == 1, starts)
        a.goto('memory:mcp').key(ENTER); check('Chat Memory, MCP servers', every); a.key(LEFT)
        a.goto('memory:tool/codex', UP).key(ENTER); check('Chat Memory, Codex', ['docs', 'docs for app']); a.key(LEFT)
        a.goto('memory:tool/claude-code', UP).key(ENTER); check('Chat Memory, Claude Code', [t.replace('Claude Code, ', '') for t in every if 'Claude' in t]); a.key(LEFT)
        a.key(LEFT).key(b'/').type('docs').key(ENTER); snapshot(a, 'names-search')
        check('Search', every)
        a.key(ESC).key(b'/').type('idle').key(ENTER); check('Search for one that is off', ['idle Codex, for app, off']); a.key(ESC)
        a.key(b'/').type('browser-dev').key(ENTER); snapshot(a, 'names-long'); t = re.sub(r'\s+', ' ', ' '.join(a.list_rows()))
        ok('a long name: both files can be read in full', all(f'browser-devtools Claude Code, app/.claude/{f}' in t for f in ('settings.json', 'settings.local.json')) and '\u2026' not in t, t); a.key(ESC)
        a.goto('cat:agents', UP).key(ENTER).goto('agent:codex').key(ENTER); snapshot(a, 'names-codex')
        a.goto('cap:codex/files').key(ENTER)
        check('AI Tools, Codex', ['~/.codex/config.toml', '~/.codex/hooks.json', '.codex/config.toml for app'], 'file:')
        a.goto('file:~/projects/app/.codex/config.toml', UP).key(ENTER)
        ok('AI Tools, Codex: the project file opens', a.st['page'] == 'file:~/projects/app/.codex/config.toml', a.st['page']); a.keys(LEFT, LEFT, LEFT, LEFT)

        # this project: its name goes without saying
        a.key(TAB).goto('cat:mcp', UP).key(ENTER)
        check('This project, MCP Servers', ['docs on ~/.claude.json', 'docs on .mcp.json', 'docs on .claude/settings.json', 'docs on', 'idle off'])
        a.key(LEFT).goto('cat:memory', UP).key(ENTER)
        own = ['docs Claude Code, ~/.claude.json', 'docs Claude Code, .mcp.json', 'docs Claude Code, .claude/settings.json', 'docs Codex']
        check('This project, Chat Memory', own)
        a.key(LEFT).key(b'/').type('docs').key(ENTER); check('This project, Search', own); a.key(ESC)
        a.goto('cat:agents', UP).key(ENTER).goto('agent:codex').key(ENTER).goto('cap:codex/files').key(ENTER)
        check('This project, AI Tools, Codex', ['.codex/config.toml'], 'file:')
        ok('q exits 0', a.finish() == 0)
        words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
        ok('0 banned words', not words, words)
        out.update(a.verdicts(tag))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=home) as a:  # every global file is inside this folder too
        a.ready().goto('cat:mcp').key(ENTER); t = a.text()
        ok('started in the home folder, global files keep their ~', re.search(r'docs +on +~/\.claude\.json', t) and re.search(r'docs +on +~/\.claude/settings\.json', t), t)
        a.finish(); out.update(a.verdicts(f'{tag}, home folder'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def names_in_column(cols, rows):
    """A longer name beside them moves the tags to the right: the files of same-named servers must still be readable."""
    tag, out = f'names in a column {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-column-{cols}'))
    app = os.path.join(home, 'projects/sample-app1'); os.makedirs(os.path.join(app, '.git'))
    for rel, name in (('.claude/settings.json', 'docs'), ('.claude/settings.local.json', 'docs'), ('.mcp.json', 'docs-abcdefgh')):
        write(os.path.join(app, rel), json.dumps({'mcpServers': {name: {'command': 'npx'}}}))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)

        def check(where):
            t = re.sub(r'\s+', ' ', ' '.join(a.list_rows())).replace('/ ', '/')  # a long path may go on below, after a /
            ok(f'{where}: both files can be read in full', all(f'docs Claude Code, sample-app1/.claude/{f}' in t for f in ('settings.json', 'settings.local.json')) and 'docs-abcdefgh Claude Code, for sample-app1' in t and '…' not in t, t)
        a.type('/docs').key(ENTER); snapshot(a, 'column-search'); check('Search'); a.key(ESC)
        a.goto('cat:memory').key(ENTER).goto('memory:mcp').key(ENTER); check('Chat Memory, MCP servers')
        ok('q exits 0', a.finish() == 0)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def tool_files(cols, rows):
    """What pi, OpenCode, Antigravity and Codex say in their own files: add-ons, shared skills, instructions, what is off."""
    tag, out = f'tool files {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-tools-{cols}'))
    rng, at = random.Random(53), lambda rel: os.path.join(home, rel)

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    write(at('.pi/agent/extensions/herdr-state.ts'), f'const token = "{c("app extension")}"\n')
    write(at('.pi/agent/AGENTS.md'), f'password: {c("pi agents md")}\n')
    write(at('.codex/config.toml'), read(at('.codex/config.toml')) + '[plugins."quiet@market"]\n[[skills.config]]\nname = "auto-one"\nenabled = false\n')
    flat = lambda: re.sub(r'\s+', ' ', a.text())
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app'))

    def ids():
        got, last = [], None
        while a.st['sel'] != last:
            last = a.st['sel']; got.append(last); a.key(DOWN)
        return got
    before = fingerprint(home)
    with session() as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        a.goto('find:plugins'); ok('a plugin that does not say is not counted as disabled', '2 disabled plugins still listed' in flat(), a.text())
        a.goto('cat:hooks'); shown = next(l for l in a.list_rows() if l.startswith('  > '))
        a.key(SPACE); ok('Explain says where the ones of pi and opencode are', a.explained() and 'pi and opencode use extensions or plugins for this' in a.pane(), a.text())
        a.keys(SPACE, ENTER); snapshot(a, 'tool-files-hooks'); hooks = ids()
        ok('Hooks holds hooks only, and its count agrees', {h.split(':')[1] for h in hooks} == {'claude-code', 'codex'} and re.search(rf'Hooks +{len(hooks)}\b', shown), (shown, hooks))
        a.key(LEFT).goto('cat:plugins').key(b'f'); ok('f does not take it for a disabled one', 'offplugin@market' in flat() and '1 other item here cannot be fixed' in flat(), a.text())
        a.key(ESC).goto('cat:plugins').key(ENTER); snapshot(a, 'tool-files-plugins'); plugins = ids()
        ok('Plugins holds each extension and plugin once', sum(p.startswith('plugin:pi:') for p in plugins) == 5 and [p.split('@')[0] for p in plugins if p.startswith('plugin:opencode:')] == ['plugin:opencode:plug.js'] and len(plugins) == len(set(plugins)), plugins)
        a.goto('plugin:codex:quiet', UP).key(SPACE); ok('Explain for a plugin that does not say', a.explained() and 'do not say whether it is on or off' in a.pane(), a.text())
        a.keys(SPACE, ENTER); ok('its page says so too', 'On or off not stated Codex' in flat() and 'Off Codex' not in flat(), a.text())
        a.key(LEFT); ok('and so does its row', re.search(r'quiet +on or off not stated', a.text()), a.text())
        a.goto('plugin:codex:codexoff', UP).key(ENTER); ok('one that says off is off', 'Off Codex' in flat(), a.text())
        a.keys(LEFT, LEFT).goto('cat:apps').key(ENTER).goto('app:herdr').key(SPACE)
        ok('Explain works for an app that added an extension', a.explained() and 'Press Enter to see what it added.' in a.pane(), a.text())
        a.keys(SPACE, ENTER); ok('an app still owns the extension it added', 'Plugins 1' in flat() and 'herdr-state.ts' in a.text(), a.text())
        a.goto('plugin:pi:herdr-state.ts').key(ENTER); ok('which opens as a plugin that says who added it', a.st['page'].startswith('plugin:pi:herdr-state.ts') and 'Added by herdr' in flat(), a.text())
        a.goto('app:herdr').keys(LEFT, LEFT, LEFT, LEFT).goto('cat:agents', UP).key(ENTER)

        a.goto('agent:pi', UP).key(ENTER); ok('pi has no hooks, but extensions', 'Extensions 5 files' in flat() and 'cap:pi/hooks' not in ids(), a.text())
        a.goto('memory:tool/pi', UP).key(ENTER); notes = [i for i in ids() if i.startswith('file:')]
        ok('pi reads its own instructions', notes == ['file:~/.pi/agent/AGENTS.md'], a.text())
        a.goto(notes[0], UP).key(SPACE); ok('which Explain names', a.explained() and 'Your standing instructions for pi.' in a.pane(), a.text())
        a.keys(SPACE, ENTER); ok('and which open without their secret', 'password: <REDACTED>' in a.text(), a.text())
        a.keys(LEFT, LEFT, LEFT).goto('agent:opencode').key(ENTER).goto('memory:tool/opencode', UP).key(ENTER); snapshot(a, 'tool-files-shared')
        ok('opencode reads the file of Claude Code, marked as shared', '~/.claude/CLAUDE.md (shared)' in a.text(), a.text())
        a.key(LEFT); a.goto('memory:tool/opencode', UP).key(SPACE); ok('and Explain says why', a.explained() and "shares Claude Code's CLAUDE.md" in a.pane(), a.text())
        a.keys(SPACE, LEFT).goto('agent:claude-code', UP).key(ENTER).goto('memory:tool/claude-code', UP).key(ENTER)
        ok('for Claude Code itself it is not marked', '~/.claude/CLAUDE.md' in a.text() and '(shared)' not in a.text(), a.text())
        a.keys(LEFT, LEFT).goto('agent:antigravity').key(ENTER).goto('cap:antigravity/skills').key(ENTER)
        ok('Antigravity reads the shared skills', [i.split('/')[-1] for i in ids()] == ['auto-one', 'demo', 'manual-0', 'manual-1', 'manual-2'], a.text())
        a.keys(LEFT, LEFT).goto('agent:codex', UP).key(ENTER)
        ok('Codex is not said to load a skill it was told to turn off', 'Skills 3 loaded, 3 manual-only' in flat(), a.text())
        a.goto('cap:codex/skills').key(ENTER); ok('it is listed as off', ids()[-1] == 'skill:~/.agents/skills/auto-one' and 'Linked skills turned off' in a.text(), a.text())
        a.key(ENTER); ok('and its page agrees', 'Codex: turned off in settings' in flat(), a.text())
        ok('q exits 0', a.finish() == 0)
        words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
        ok('0 banned words', not words, words)
        out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    write(at('.config/opencode/AGENTS.md'), 'Read the notes.\n')
    with session() as a:
        a.ready().goto('cat:memory').key(ENTER).goto('memory:tool/opencode').key(ENTER)
        ok('with a file of its own, opencode reads that one and shares nothing', [i for i in ids() if i.startswith('file:')] == ['file:~/.config/opencode/AGENTS.md'] and '(shared)' not in a.text(), a.text())
        a.finish(); out.update(a.verdicts(tag + ', own instructions'))
    return out, {}, {}


def build_tools(home, secrets, bare):
    """Settings of all 5 tools, with a made-up secret in every key that must never be shown, beside the few that may.
    bare: nothing about these secrets gives them away, so only the list of allowed keys keeps them off the pages of the tools."""
    rng = random.Random(56)

    def c(label, prefix=''):
        prefix = prefix or ('' if bare else 'sk-proj-')
        secrets['tools ' + label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return prefix + secrets['tools ' + label]
    f = lambda rel, text: write(os.path.join(home, rel), text)
    J = lambda v: json.dumps(v, indent=2)
    f('.claude/settings.json', J({'model': 'opus[1m]', 'permissions': {'defaultMode': 'acceptEdits', 'allow': [f'Bash(run {c("claude permission")})']}, 'env': {'PLAIN': c('claude env')}, 'apiKeyHelper': c('claude helper'),
                                  'httpProxy': c('claude proxy'), 'sandboxProxy': c('claude sandbox proxy'), 'statusLine': {'type': 'command', 'command': c('claude status line')}, 'somethingNew': c('claude unknown key'), 'enabledPlugins': {'helper@market': True, 'idle@market': False},
                                  'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': f'./done.sh --token {c("claude hook")}'}]}]}}))
    f('.claude/CLAUDE.md', 'Be brief.\n'); f('.claude/rules/style.md', 'Two spaces.\n'); f('.claude/rules/web/css.md', 'No floats.\n')
    f('.claude/agents/reviewer.md', f'---\nname: reviewer\n---\npassword: {c("claude agent file")}\n'); f('.claude/commands/old.md', 'Old.\n')
    f('.claude/skills/tidy/SKILL.md', '---\nname: tidy\ndescription: Tidies.\n---\nBody.\n')
    f('.claude.json', J({'mcpServers': {'docs': {'command': 'npx', 'env': {'A': c('claude server env')}}}, 'primaryApiKey': c('claude account key')}))
    f('.codex/config.toml', f"""model = "gpt-6"
model_reasoning_effort = "high"
sandbox_mode = "{c('codex wrong word')}"
experimental_bearer = "{c('codex top level')}"
notify = ["run", "{c('codex notify')}"]
[model_providers.own]
base_url = "https://x/{c('codex provider')}"
[mcp_servers.docs]
command = "npx"
[mcp_servers.docs.env]
A = "{c('codex server env')}"
[projects."/no/such/folder/one"]
trust_level = "trusted"
""")
    f('.codex/AGENTS.md', 'Be brief.\n'); f('.codex/agents/reviewer.toml', f'api_key = "{c("codex agent file")}"\n'); f('.codex/auth.json', J({'OPENAI_API_KEY': c('codex login')}))
    f('.gemini/antigravity-cli/settings.json', '{\n  // a note\n  "model": "Gemini Pro (High)", "agentMode": "plan", "enableTerminalSandbox": true, "colorScheme": "%s",\n  "trustedWorkspaces": ["%s"], "gcp": {"project": "%s"},\n}\n' % (c('antigravity theme'), c('antigravity workspace'), c('antigravity project')))
    f('.gemini/config/hooks.json', '{ "broken": "%s", ' % c('antigravity broken hooks')); f('.gemini/antigravity/mcp_oauth_tokens.json', J({'t': c('antigravity login')})); f('.gemini/GEMINI.md', 'Be brief.\n')
    f('.pi/agent/settings.json', J({'defaultProvider': 'example', 'defaultModel': f'arn:aws:bedrock:us-east-1:123456789012:{c("pi model address")}', 'defaultThinkingLevel': 'high', 'shellCommandPrefix': c('pi prefix'), 'npmCommand': [c('pi npm')], 'httpProxy': c('pi proxy'),
                                    'packages': ['npm:@acme/pi-notes@1.2.0', f'git:https://me:{c("pi package login")}@example.com/pack', {'source': 'npm:pi-web', 'note': c('pi package note')}]}))
    f('.pi/agent/AGENTS.md', 'Be brief.\n'); f('.pi/agent/extensions/hello.ts', 'export default function hello(pi) {}\n')
    for name in ('auth.json', 'mcp-auth.json', 'models.json'):
        f('.pi/agent/' + name, J({'x': c('pi ' + name)}))
    f('.config/opencode/opencode.json', J({'model': '{env:OPENCODE_MODEL}', 'default_agent': 'build', 'provider': {'own': {'options': {'apiKey': c('opencode key'), 'baseURL': c('opencode address')}}}, 'agents': {'writer': {'system': c('opencode agent text')}}, 'commands': {'audit': {'template': c('opencode command text')}}}))
    f('.config/opencode/cli.json', J({'theme': {'name': 'tokyonight', 'mode': 'dark'}, 'other': c('opencode cli')}))
    p = 'projects/app/'
    f(p + '.claude/settings.json', J({'model': 'sonnet', 'env': {'B': c('project env')}})); f(p + '.claude/settings.local.json', J({'permissions': {'defaultMode': 'plan'}, 'apiKeyHelper': c('project helper')}))
    f(p + 'AGENTS.md', 'Notes.\n'); f(p + '.pi/prompts/review.md', f'token: {c("project prompt file")}\n')


ODD_KEYS = ('top', 'sections', 'toString', 'model', 'permissions', 'sandbox', 'outputStyle', 'hooks', 'env', 'enabledPlugins', 'skillOverrides', 'skillUsage', 'mcpServers', 'mcp', 'projects', 'plugins', 'skills', 'packages', 'extensions', 'prompts', 'themes', 'theme', 'agents', 'commands', 'command', 'default_agent')


def tool_overview(cols, rows):
    """The page of each tool: its key settings, what is set up, what is not, and none of the values that are not on the list."""
    tag, out = f'tool overview {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:1200]}', bool(v))
    root = os.path.join(TMP, f'mock-overview-{cols}-{rows}'); home, tmp, secrets = os.path.join(root, 'home'), os.path.join(root, 'tmp'), {}
    build_tools(home, secrets, False); os.makedirs(tmp)
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    flat = lambda t: re.sub(r'\s+', ' ', t)
    N = 'Not set up yet'
    want = {  # tool: (its settings, what is set up, what is not, what could not be checked)
        'claude-code': (['Model opus[1m]', 'Starting mode acceptEdits', 'Sandbox not set here', 'Written in ~/.claude/settings.json'],
                        ['Instructions', 'Rule files 2', 'Skills 1 linked', 'Helper agents 1', 'Hooks 1', 'MCP servers 1', 'Plugins 2, 1 off', 'Commands 1', 'Chat memory', 'Settings files'], ['Output styles change how it writes to you', 'Themes use your own colors'], []),
        'codex': (['Model gpt-6', 'Reasoning high', 'Approvals not set here', 'Sandbox custom value set', 'Written in ~/.codex/config.toml'],
                  ['Instructions', 'Helper agents 1', 'MCP servers 1', 'Chat memory', 'Settings files 1, 1 deleted folder'], ['Skills', 'Hooks', 'Plugins'], []),
        'antigravity': (['Model Gemini Pro (High)', 'Starting mode plan', 'Sandbox true', 'Theme custom value set', 'Written in ~/.gemini/antigravity-cli/settings.json'],
                        ['Instructions', 'Chat memory', 'Settings files 2'], ['Rule files', 'Skills', 'Helper agents', 'MCP servers', 'Plugins', 'Themes'], ['Hooks']),
        'pi': (['Provider example', 'Model custom value set', 'Thinking high', 'Theme not set here', 'Written in ~/.pi/agent/settings.json'],
               ['Instructions', 'Extensions 1 file, 3 packages', 'Prompt templates 1', 'Chat memory', 'Settings files 1'], ['Skills', 'MCP servers', 'Themes'], []),
        'opencode': (['Model from an environment variable', 'Starting agent build', 'Theme tokyonight', 'Written in ~/.config/opencode/opencode.json ~/.config/opencode/cli.json'],
                     ['Instructions', 'Skills 1 linked', 'Helper agents 1', 'Commands 1', 'Chat memory', 'Settings files 2'], ['MCP servers', 'Plugins', 'Themes'], []),
    }

    def page_text(a):  # a long path may go on below, after a /
        return flat(' '.join(a.region(a.st['lists'][0]))).replace('/ ', '/')

    def walk(a):
        """Every row of a page from its first one, by the heading above it, and all the text that was seen on the way."""
        a.goto_first(); seen, got, last = a.text(), [], None
        while a.st['sel'] != last:
            last = a.st['sel']; got.append((last, flat(next(l for l in a.list_rows() if l.startswith('  > '))[4:]).strip())); a.key(DOWN); seen += '\n' + a.text()
        a.goto_first()
        return got, seen

    looks = [('bean', {}, 1), ('two cells', {}, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('retro', {'MAMEMOP_THEME': 'retro'}, 1), ('pastel', {'MAMEMOP_THEME': 'pastel'}, 2), ('toy', {'MAMEMOP_THEME': 'toy'}, None), ('outside UTF-8', {'LC_ALL': 'C'}, None)]
    for name, env, told in looks:
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env={**env, 'XDG_CONFIG_HOME': os.path.join(root, 'config-' + name.replace(' ', '-'))}, ambiguous=told) as a:
            a.ready(); ok(f'{t_}first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
            first = a.text(); a.goto('cat:agents').key(ENTER)
            for tool, (settings, done, todo, unsure) in want.items():
                a.goto('agent:' + tool, UP).key(ENTER); snapshot(a, f'overview-{tool}-{name.replace(" ", "-")}')
                shown = page_text(a)
                ok(f'{t_}{tool}: its settings are on top, as the files have them', shown.strip().startswith(' '.join(settings).replace('/ ', '/')), shown)
                got, seen = walk(a); texts = [t for _, t in got]
                ok(f'{t_}{tool}: what is set up, then what is not, in one order', len(got) == len(done) + len(todo) + len(unsure) and all(t.startswith(w) for t, w in zip(texts, [*done, *todo, *unsure])), texts)
                ok(f'{t_}{tool}: under their headings', 'Set up' in seen and N in seen and ('Could not check' in seen) == bool(unsure), seen[-900:])
                for id_, text in got:
                    a.goto(id_); page = a.st['page']
                    ok(f'{t_}{tool}: Space explains {text!r}, and closes again', a.roundtrip(SPACE), a.text())
                    a.key(ENTER); t = flat(a.text())
                    if text in texts[:len(done)]:
                        ok(f'{t_}{tool}: {text!r} opens what is there', a.st['page'] == id_ and a.st['items'] > 0 and 'cannot be read' not in t, a.text())
                        sel = a.st['sel']; a.key(ENTER)
                        ok(f'{t_}{tool}: and its first row opens too', a.st['page'] != id_ and 'cannot be read' not in a.text() and 'no longer here' not in a.text(), (sel, a.text())); a.key(LEFT)
                    else:
                        ok(f'{t_}{tool}: {text!r} opens a page that says what it is and where it goes', a.st['page'] == id_ and a.st['items'] == 0 and f'Status {N if text not in texts[len(done) + len(todo):] else "Could not check"}' in t and 'For all projects ~/' in t and 'cannot be read' not in t and 'Nothing here' not in t, a.text())
                        if name == 'bean':
                            snapshot(a, f'overview-{tool}-{id_.split("/")[-1]}')
                        ok(f'{t_}{tool}: f does nothing there, and Space explains it', a.key(b'f').st['page'] == id_ and 'f fix' not in a.P.row_text(rows - 1) and a.roundtrip(SPACE), a.text())
                    a.key(LEFT); ok(f'{t_}{tool}: Left comes back to {text!r}', a.st['page'] == page and a.st['sel'] == id_, (a.st['page'], a.st['sel']))
                a.key(LEFT)
            # items that only these pages list
            for tool, cap, item, says in (('claude-code', 'rules', 'file:~/.claude/rules/web/css.md', 'No floats.'), ('claude-code', 'agents', 'file:~/.claude/agents/reviewer.md', 'password: <REDACTED>'), ('codex', 'agents', 'file:~/.codex/agents/reviewer.toml', 'api_key = "<REDACTED>"'),
                                          ('pi', 'plugins', 'entry:pi/plugins/global/npm:@acme/pi-notes@1.2.0', 'packages'), ('opencode', 'agents', 'entry:opencode/agents/global/writer', 'default_agent')):
                a.goto('agent:' + tool, UP).key(ENTER).goto(f'cap:{tool}/{cap}').key(ENTER).goto(item).key(SPACE)
                ok(f'{t_}{item}: Space explains it', a.explained(), a.text()); a.keys(SPACE, ENTER)
                ok(f'{t_}{item}: opens its file with hidden values', a.st['page'].startswith('file:') and says in a.text(), a.text())
                a.keys(LEFT, LEFT, LEFT)
            # Tab, themes, help and search on such a page
            a.goto('agent:claude-code', UP).key(ENTER).key(TAB); t, (got, seen) = page_text(a), walk(a); snapshot(a, f'overview-project-{name.replace(" ", "-")}')
            ok(f'{t_}in a project: the settings of its own files', 'Model sonnet Starting mode plan Sandbox not set here Written in ~/projects/app/.claude/settings.json ~/projects/app/.claude/settings.local.json Set up' in re.sub(' [─╌═━╍-]+', '', t), t)
            ok(f'{t_}in a project: what is set up everywhere is not called missing', 'Not set up in this project' in seen and N not in seen and ('cap:claude-code/rules', 'Rule files set for all projects') in got and ('cap:claude-code/styles', 'Output styles change how it writes to you') in got and not any(i == 'cap:claude-code/themes' for i, _ in got), got)
            a.goto('cap:claude-code/rules').key(ENTER); t = page_text(a)
            ok(f'{t_}in a project: and its page says so', 'Status Set for all projects' in t and 'For one project .claude/rules/in the project folder' in t, a.text())
            a.key(TAB); ok(f'{t_}Tab keeps the page', a.st['page'] == 'cap:claude-code/rules' and a.st['items'] == 2, a.text()); a.key(LEFT)
            was = a.text().split('\n')[1:]
            for _ in range(4):
                a.key(b't')
            ok(f'{t_}t goes through the themes and back', a.text().split('\n')[1:] == was, a.text()); a.keys(b'?', b'?')
            a.key(b'/').type('style').key(ENTER); ok(f'{t_}/ finds a row of the page', a.st['sel'] == 'cap:claude-code/styles' and a.st['items'] == 1, a.text())
            a.key(ESC); a.home()
            ok(f'{t_}the first screen is as it was', a.goto_first() or a.text() == first, a.text())
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0, and colour is used only when allowed', code == 0 and bool(COLOR_SGR.search(raw)) == (name != 'NO_COLOR'))
            words = [b.pattern for t in a.screens for b in BANNED if b.search(t)]
            ok(t_ + '0 banned words', not words, words)
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)

    # Secrets that look like any other word: every page of every tool in both scopes, without opening the files themselves.
    plain, hidden = os.path.join(root, 'plain'), {}
    build_tools(plain, hidden, True)
    with App(cols, rows, home=plain, tmpdir=tmp, secrets=hidden, cwd=os.path.join(plain, 'projects/app')) as a:
        a.ready()
        a.goto('cat:agents').key(ENTER)
        for tool in want:
            a.goto('agent:' + tool, UP).key(ENTER)
            for _ in ('all of this Mac', 'this project'):
                for id_, _ in walk(a)[0]:
                    a.goto(id_).keys(SPACE, SPACE, ENTER)
                    for i, _ in walk(a)[0] if a.st['items'] else []:
                        a.goto(i).keys(SPACE, SPACE)
                    a.key(LEFT)
                a.key(TAB)
            a.key(LEFT)
        a.home()
        for label, value in hidden.items():  # what is hidden cannot be found by its start either
            a.key(b'/').type(value[:4]); ok(f'searching for {label} finds nothing', a.st['items'] == 0, a.text()); a.key(ESC)
        a.goto('cat:agents').key(ENTER)
        for tool in want:
            a.goto('agent:' + tool, UP).key(ENTER)
            for label, value in hidden.items():
                if label.split()[1] == tool.split('-')[0]:
                    a.key(b'/').type(value[:4]); ok(f'nor on the page of {tool}, for {label}', a.st['items'] == 0, a.text()); a.key(ESC)
            a.key(LEFT)
        a.finish()
        shown = [k for k, v in hidden.items() if any(v[i:i + 5] in json.dumps(json.loads(l)) for l in a.states.decode().split('\n') if l for i in range(28)) ]
        ok('none of them is in what the app tells the tests', not shown, shown)
        out.update(a.verdicts(tag + ', secrets that look like words'))
    clean = os.path.join(root, 'clean'); os.makedirs(os.path.join(clean, '.codex'))
    with App(cols, rows, home=clean, tmpdir=tmp, secrets={}, cwd=clean) as a:
        a.ready().goto('cat:agents').key(ENTER).goto('agent:pi').key(ENTER); t = a.text(); snapshot(a, 'overview-absent')
        ok('a tool that is not here says so in one line, without lists', 'Not found on this Mac' in t and 'Set up' not in t and N not in t and a.st['items'] == 0, t)
        a.key(LEFT).goto('agent:codex', UP).key(ENTER); t = flat(a.text())
        ok('one with an empty folder has everything still to set up', 'Model not set here' in t and '(not created yet)' in t and N in t and a.st['items'] == 6, t)
        a.finish(); out.update(a.verdicts(tag + ', nothing there'))
    proj = os.path.join(clean, 'proj'); os.makedirs(os.path.join(proj, '.git')); open(os.path.join(proj, 'CLAUDE.md'), 'w').write('# Notes\n')
    with App(cols, rows, home=clean, tmpdir=tmp, secrets={}, cwd=proj) as a:
        a.ready().goto('cat:agents').key(ENTER).goto('agent:pi').key(ENTER); t = a.text(); snapshot(a, 'overview-absent-in-project')
        ok('a tool that is not here, in a project with a file it reads, says so first and lists only that', 'Related' not in t and 0 < t.find('Not found on this Mac') < t.find('Set up') and N not in t and a.st['items'] == 1, t)
        a.finish(); out.update(a.verdicts(tag + ', a project file only'))
    return out, {}, {}


TOOL_IDS = ('claude-code', 'codex', 'antigravity', 'pi', 'opencode')


def tool_overview_edges(cols, rows):
    """The page of a tool that is not here but has shared skills, and of every tool when its files hold what nobody expects."""
    tag, out = f'tool overview edges {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:1200]}', bool(v))
    root = os.path.join(TMP, f'mock-overview-edges-{cols}-{rows}'); tmp = os.path.join(root, 'tmp'); os.makedirs(tmp)
    flat, N = lambda t: re.sub(r'\s+', ' ', t), 'Not set up yet'
    ready = os.path.join(root, 'ready'); write(os.path.join(ready, '.agents/skills/tidy/SKILL.md'), '---\nname: tidy\ndescription: Tidies.\n---\nBody.\n'); os.makedirs(os.path.join(ready, 'proj', '.git'))
    with App(cols, rows, home=ready, tmpdir=tmp, secrets={}, cwd=os.path.join(ready, 'proj')) as a:
        a.ready().goto('cat:agents').key(ENTER)
        for tool in ('codex', 'pi', 'opencode'):
            a.goto('agent:' + tool, UP).key(ENTER); t = a.text(); snapshot(a, 'overview-shared-skills-' + tool)
            ok(f'{tool} is not here, but the skills in the folder it shares are set up', 'Not found on this Mac' in t and 'Set up' in t and N not in t and a.st['sel'] == f'cap:{tool}/skills' and a.st['items'] == 1, t)
            a.key(TAB); ok(f'and {tool} still says so from the project', a.st['page'] == 'agent:' + tool and 'for all projects' in flat(a.text()), a.text()); a.key(TAB)
            a.goto(f'cap:{tool}/skills').key(ENTER); ok(f'and they open from {tool}', a.st['items'] == 1 and a.st['sel'].startswith('skill:'), a.text())
            a.key(ENTER); ok(f'down to the skill itself, from {tool}', a.st['page'].startswith('skill:') and 'tidy' in a.text(), a.text())
            a.keys(LEFT, LEFT, LEFT)
        a.finish(); out.update(a.verdicts(tag + ', shared skills only'))
    ODD = ('{"top": true}', '[7]', '{%s}' % ', '.join(f'"{k}": true' for k in ODD_KEYS), '{%s}' % ', '.join(f'"{k}": {{"a": [null, true, {{"hooks": [null, {{"command": {{"toString": 1}}}}]}}], "constructor": {{"command": true, "version": {{}}}}, "__proto__": {{"command": "x", "args": 7}}}}' for k in ODD_KEYS))
    for n, doc in enumerate(ODD):
        odd = os.path.join(root, f'odd{n}'); proj = os.path.join(odd, 'proj'); os.makedirs(os.path.join(proj, '.git'))
        for rel in ('.claude/settings.json', '.claude/settings.local.json', '.claude.json', '.claude/plugins/installed_plugins.json', '.codex/hooks.json', '.pi/agent/settings.json', '.pi/agent/mcp.json', '.gemini/settings.json', '.gemini/antigravity-cli/settings.json', '.gemini/config/hooks.json', '.gemini/config/mcp_config.json', '.config/opencode/opencode.json', '.config/opencode/cli.json', 'proj/opencode.json', 'proj/.mcp.json', 'proj/.claude/settings.json', 'proj/.codex/hooks.json', 'proj/.pi/settings.json'):
            write(os.path.join(odd, rel), doc)
        with App(cols, rows, home=odd, tmpdir=os.path.join(odd, 'tmp'), secrets={}, cwd=proj) as a:
            a.ready(); opened = 0
            a.goto('cat:agents').key(ENTER)
            for tool in TOOL_IDS:
                a.goto('agent:' + tool, UP).key(ENTER)
                for scope in ('all projects', 'this one'):
                    a.goto_first()
                    for i in range(a.st['items']):
                        a.keys(SPACE, SPACE, ENTER); opened += 1
                        if a.st['items']: a.keys(ENTER, LEFT)
                        a.keys(LEFT, DOWN)
                    a.key(TAB)
                a.key(LEFT)
            a.key(LEFT)
            ok(f'files with keys and values nobody expects ({n + 1} of {len(ODD)}): every page still opens', a.st['page'] == 'top' and opened > 20, (opened, a.st['page']))
            a.finish(); out.update(a.verdicts(tag + f', unexpected values {n + 1}'))
    return out, {}, {}


# ───────────────────────── words ─────────────────────────
DUMP = '''
const T = await import(process.argv[1])
const S = { n: 3, total: 9, key: 'KEY_NAME', app: 'app', name: 'name', tool: 'Tool', toolId: 'codex', script: 'run.sh', moment: 'when a chat starts', by: 'App', role: 'A file.', manual: 3, hooks: 2, changed: 2, commits: 4, other: 1, linked: 5, hasRemote: true, file: 'settings.json' }
const variants = [S, { ...S, linked: 1, off: 2, canOpen: true, differs: true }, { ...S, n: 1, manual: 0, changed: 0, hooks: 0, codex: true, unused: true, isMain: true, enabled: true, web: true, state: 'installed', skill: true },
  { ...S, checked: true, codex: true, state: 'missing', event: 'script', unused: true, appGone: true, secret: true, open: true }, { ...S, checked: true, manual: 1, state: 'checking', enabled: true }, { ...S, enabled: null, plugins: 1, shared: true, state: 'installed' }, { ...S, hooks: 0, plugins: 3, folders: 0, state: 'missing' }, { ...S, checked: true, manual: 0, state: 'running-no-app', codex: true, missing: true, project: true, commits: 0, unknown: true, changed: 0, standing: true }, { ...S, here: true, commits: 0, changed: 0, off: true, hasRemote: false, inRepo: true }]
const strings = new Set(), titles = new Set(), explains = []
const walk = v => {
  if (typeof v === 'string') strings.add(v)
  else if (typeof v === 'function') for (const a of [[3, 9], [1, 1], ['x', 'y']]) { const r = v(...a); if (typeof r === 'string') strings.add(r) }
  else if (v && typeof v === 'object') Object.values(v).forEach(walk)
}
const { FINDINGS, EXPLAIN, explain, fileRole, hookMoment, SCOPE, ...rest } = T
walk({ ...rest })
for (const p of [{ name: 'name', inRepo: true }, { name: 'name', inRepo: false }]) for (const s of [SCOPE.here(p), SCOPE.fact(true, p), SCOPE.fact(false, p)]) strings.add(s)
walk(Object.values(SCOPE).filter(v => typeof v === 'string'))
for (const [k, f] of Object.entries(FINDINGS)) for (const v of variants) { titles.add(f.title(v)); explains.push([k, f.explain(v)]) }
for (const k of Object.keys(EXPLAIN)) for (const v of variants) explains.push([k, explain(k, v)])
for (const [, e] of explains) walk(e)
for (const t of titles) strings.add(t)
console.log(JSON.stringify({ strings: [...strings], short: [...titles, ...Object.values(T.BADGE).map(b => b.text)], explains }))
'''


def views(cols, rows):
    """v on the lists: Overview, Read, Tools and Memory of the selected row, beside the list."""
    tag, out = f'views {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-views-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    for label in ('views description', 'views heading', 'views body', 'views code', 'views late', 'views big'):
        secrets[label] = hashlib.sha256(label.encode()).hexdigest()[:32]
    S = secrets
    write(at('.agents/skills/guide/SKILL.md'), f'---\nname: guide\ndescription: Helps with guides. DEMO_API_KEY={S["views description"]}\n---\n# Guide title\n\nOpening words with password: {S["views body"]}\n\n## First step\n\nDo this.\n\n'
          f'```sh\n# not a heading\nexport API_KEY={S["views code"]}\n```\n\n## Then api_key={S["views heading"]}\n\nDone.\n')
    write(at('.agents/skills/long/SKILL.md'), '---\nname: long\ndescription: A long one.\n---\n# Long title\n' + 'Some words.\n' * 500 + f'token: {S["views late"]}\n# After the cut\n')
    write(at('projects/app/AGENTS.md'), '# Project rules\n\nBe kind.\n\n## Style\n\nShort lines.\n')
    write(at('.codex/AGENTS.md'), '# Huge\n' + f'{"x " * 500}\n' * 300 + f'password: {S["views big"]}\n')
    before, app = fingerprint(home), at('projects/app')
    row = lambda text: next((l for l in a.pane_rows() if text in l), '')
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready(); first = a.text()
        a.key(b'v'); ok('v does nothing on the top screen', a.text() == first and a.st['view'] is None)
        a.goto('cat:skills').key(ENTER).goto('skill:~/.agents/skills/guide')
        plain_ = a.text()
        ok('a list opens in Overview, with no view names on it', a.st['view'] == 'overview' and 'Tools  Memory' not in plain_)
        seen = []
        for name in ('Read', 'Tools', 'Memory', 'Overview'):
            a.key(b'v'); t = a.text(); seen.append(a.st['view'])
            want = '  '.join(f'[{n}]' if n == name else n for n in ('Overview', 'Read', 'Tools', 'Memory'))
            ok(f'{name}: the bar marks it, and the layout is right', want in t and '…' not in a.pane(), t)
        ok('v goes through the four views and back to the first', seen == ['read', 'tools', 'memory', 'overview'], seen)
        ok('Overview after a full round is what it was, plus the bar', plain_.split('\n')[-1] == a.text().split('\n')[-1] and 'Where it works' in a.pane(), a.text())

        a.key(b'v'); t = a.pane()
        ok('Read: how the skill starts, its size, its headings with lines', all(w in t for w in ('Helps with guides. DEMO_API_KEY=<REDACTED>', 'Starts when you ask or the AI decides', 'when a chat starts', 'In this file', 'values hidden for safety')), t)
        ok('Read: every heading has its line and length', re.search(r'\b5 +Guide title +4 lines', row('  5  ')) and re.search(r'\b9 +First step +9 lines', row('First step')) and re.search(r'\b18 +Then api_key=<REDACTED>', row('Then api')), t)
        ok('Read: a comment in a code block is no heading, and text follows', not re.search(r'\d +not a heading', t) and t.count('Guide title') == 2, t)
        a.goto('skill:~/.agents/skills/long'); t = a.pane()
        ok('the view stays while moving, and a cut file says so', a.st['view'] == 'read' and 'only its first 400 lines are covered' in t and '396+ lines' in t and 'After the cut' not in t and 'Press Enter to read those lines.' in t, t)
        a.goto('skill:~/.agents/skills/manual-0'); t = a.pane()
        ok('a file without headings is shown with line numbers', 'In this file' not in t and re.search(r'\b1 ---', t) and 'only when you ask' in t, t)
        a.goto('skill:~/.agents/skills/long', UP); listed = a.text(); a.key(ENTER)
        ok('Enter in Read opens the whole file', a.st['page'] == 'file:~/.agents/skills/long/SKILL.md' and 'Line 1 of' in a.text(), a.text())
        a.keys(DOWN, DOWN); ok('and it scrolls', 'Line 3 of' in a.text(), a.text())
        a.key(b'v'); ok('v does nothing in a file', 'Line 3 of' in a.text())
        a.key(LEFT); ok('Left goes back to the same list, row and view', a.text() == listed, a.text())
        ok('Space explains over the view, and Esc brings it back', a.roundtrip(SPACE) and a.roundtrip(ESC))
        a.key(b'/'); a.type('v'); ok('while searching, v is a letter', a.st['filter'] == 'v' and a.st['view'] == 'read'); a.keys(ESC)

        a.key(b'v').goto('skill:~/.agents/skills/manual-2'); t = a.pane()
        ok('Tools: turned off', a.st['view'] == 'tools' and 'Claude Code turned off in settings' in t, t)
        a.goto('skill:~/.agents/skills/demo'); ok('Tools: no link', 'Claude Code no link' in a.pane(), a.pane())
        a.goto('skill:~/.agents/skills/auto-one'); t = a.pane()
        ok('Tools: loads it, linked, and what linked means', 'Claude Code loads it' in t and re.search(r'opencode linked', t) and 'Linked means' in t, t)
        a.key(ENTER); ok('Enter outside Read opens the item page, which has no views', a.st['page'].startswith('skill:') and a.st['view'] is None); a.key(LEFT)
        a.key(b'v'); t = a.pane(); m = re.search(r'Rank (\d+) of (\d+) measured in this list', t)
        ok('Memory: size, rank and share', 'when a chat starts' in t and m and int(m[1]) <= int(m[2]) and re.search(r'\d+% of what is measured', t), t)
        a.goto('skill:~/.agents/skills/manual-2'); ok('Memory: says why a skill has no size', 'No tool is known to read this skill before it runs' in a.pane(), a.pane())
        a.key(LEFT).goto('cat:files').key(ENTER).keys(b'v', b'v').goto('file:~/projects/app/AGENTS.md'); t = a.pane()
        ok('instructions: headings with lengths, then the text', re.search(r'1 Project rules 4 lines', t) and re.search(r'5 Style 4 lines', t) and 'Be kind.' in t, t)
        a.goto('file:~/.codex/AGENTS.md'); ok('a file over 256 KB says it was cut', re.search(r'Long file: only its first \d+ lines are covered', a.pane()), a.pane())
        a.key(ENTER); ok('Enter opens the instructions', a.st['page'] == 'file:~/.codex/AGENTS.md'); a.key(LEFT)
        a.goto('file:~/.codex/config.toml'); ok('settings are shown with line numbers and hidden values', '1 model = "gpt"' in a.pane() and 'api_token = "<REDACTED>"' in a.pane(), a.pane())
        a.key(LEFT).goto('cat:worktrees').key(ENTER); ok('an item without a file says so', 'There is no single file to read here' in a.pane(), a.pane())
        want = a.st['sel']; a.key(ENTER); ok('and Enter opens its page', a.st['page'] == want); a.keys(LEFT, LEFT)

        n, off = 0, []  # every row of every list, in every view and both scopes
        for scope in ('global', 'repo'):
            for c in sorted(CATEGORIES):
                a.goto('cat:' + c).key(ENTER)
                for _ in range(4):
                    a.goto_first()
                    for i in range(a.st['items']):
                        n += 1
                        if a.st['view'] != 'overview' and not a.pane().strip():
                            off.append((c, a.st['view'], a.st['sel']))
                        a.key(DOWN)
                    a.key(b'v') if a.st['items'] else None
                a.key(LEFT)
            a.key(TAB)
        ok(f'every row has something to show in every view ({n} looks)', n > 200 and not off, off[:5])
        a.type('/guide').key(ENTER); a.key(b'v'); ok('search results have views too, and clearing the search ends them', a.st['view'] and a.key(ESC).st['view'] is None, a.text())
        a.goto('cat:skills').key(ENTER)
        while a.st['view'] != 'read':
            a.key(b'v')
        for size in ((40, 12), (110, 24), (109, 30), (200, 60), (cols, rows)):
            a.resize(*size); ok(f'still in Read at {size[0]}x{size[1]}', a.st['view'] == 'read' and a.st['small'] == (size[0] < 110) and a.st['small'] != ('[Read]' in a.text()), a.text())
        slow = statistics.quantiles(a.lat, n=20)[-1]
        ok(f'95% of keys draw within 200 ms ({slow:.0f} ms)', slow < 200)
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def copy_checks(check):
    cat = json.loads(subprocess.run(['node', '--input-type=module', '-e', DUMP, os.path.join(REPO, 'src/tui-copy.mjs')], capture_output=True, text=True, check=True).stdout)
    strings, bad = cat['strings'], lambda rx: [s for s in cat['strings'] if rx.search(s)]
    check(f'copy: 0 Japanese in {len(strings)} strings', len(strings) > 200 and not bad(JP), bad(JP)[:3])
    ban = [s for s in strings if any(b.search(s) for b in BANNED)]
    check('copy: 0 banned words', not ban, ban[:3])
    jargon = bad(re.compile(r'\b(tokens?|context|redacted|jq|grep|git -C|upstream|remotes?|repo|repository|unpushed)\b', re.I))
    check('copy: 0 technical terms or raw shell commands', not jargon, jargon[:3])
    fixed = re.compile(r'^Work in \d+ projects? exists only here$')  # 7 words, chosen by the owner
    check('copy: badges and finding titles are 6 words or fewer', all(len(s.split()) <= 6 or fixed.match(s) for s in cat['short']), [s for s in cat['short'] if len(s.split()) > 6])
    check('copy: every Explain has its 3 parts', all(all(e.get(k) for k in ('means', 'matters', 'todo')) for _, e in cat['explains']))
    hints = sorted({e['hint'] for _, e in cat['explains'] if e.get('hint')})
    real = [subprocess.run(['node', CLI, h.split()[1], '--help'], capture_output=True).returncode == 0 for h in hints]
    check('copy: every Terminal check is a real command', hints and all(real), hints)
    for fn in ('tui.mjs', 'tui-loader.mjs', 'tui-copy.mjs', 'redact.mjs', 'mcp.mjs', 'tui-preview.mjs', 'tui-theme.mjs', 'capabilities.mjs'):
        src = read(os.path.join(REPO, 'src', fn))
        code = src.replace(next((l for l in src.split('\n') if l.startswith('const NO_START')), '\0'), '').replace(r'[\s,、]', '')
        check(f'{fn}: 0 Japanese and 0 personal paths in the source', src and not JP.search(code) and not re.search(r'/Users/|/home/', src))
    personal = re.compile('|'.join(('~/' + 'Devs', 'Devs' + '/app', 'orca/' + 'workspaces', 'p' + 'stack', 'herdr-' + 'agent-state', 'deepseek-' + 'api-key')))  # split, so that this file does not match itself
    sources = [CLI, *sorted(glob.glob(os.path.join(REPO, 'src/*.mjs')))]
    traces = [(os.path.basename(p), m) for p in sources for m in personal.findall(read(p))]
    check(f'0 traces of one person\'s setup in {len(sources)} source files', len(sources) > 5 and not traces, traces[:5])


def screen_checks(check, screens, summaries, single_size=False):
    """Japanese on screen must come from the user's own files and folders, looked up on disk rather than asked of the app."""
    min_screens, min_ours = (120, 60) if single_size else (400, 200)
    corpus = '\n'.join(x for w in WORKTREES for x in w)
    for d in ('.agents/skills', '.claude/skills', '.codex/skills', '.gemini/config/skills'):
        root = os.path.join(HOME, d)
        corpus += ''.join(read(os.path.join(root, n, 'SKILL.md')) for n in (os.listdir(root) if os.path.isdir(root) else []))
    corpus += ''.join(read(os.path.join(HOME, p)) for p in ('.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md', '.codex/config.toml', '.claude/settings.json'))
    foreign = [(p, run) for t, (p, _) in screens.items() for run in JP_RUN.findall(t) if run not in corpus]
    check(f'screens: 0 Japanese outside the user\'s own data ({len(screens)} different screens)', len(screens) > min_screens and not foreign, foreign[:3])
    ours = {t: p for t, (p, s) in screens.items() if not re.match(r'file:|skill:|cat:skills|cat:memory|memory:|list:', p) and not s.startswith('skill:')}  # screens without other people's prose
    hits = [(p, b.pattern) for t, p in ours.items() for b in BANNED if b.search(t)]
    check(f'screens: 0 banned words ({len(ours)} screens without file or skill text)', len(ours) > min_ours and not hits, hits[:3])
    touch = [l for t, (p, _) in screens.items() if not p.startswith('file:') for l in t.split('\n') if re.search(r'[^ ]│|[^ ] │', l)]
    check('screens: 0 rows closer than 2 blanks to the divider', not touch, touch[:3])
    cuts = []
    for (full, w), lines in summaries.items():
        joined, whole = re.sub(r'\s', '', ''.join(lines)), re.sub(r'\s', '', full)
        if joined.endswith('…') and joined != whole:
            good = len(lines) == 4 and whole.startswith(joined[:-1])  # the first sentence alone is longer than the space
        else:
            good = joined == whole or whole.startswith(joined) and re.search(r'[.!?。！？]["\'」）)]*$', joined)
        if not good:
            cuts.append(''.join(lines)[-60:])
    texts = len({k[0] for k in summaries})
    check(f'descriptions: 0 cut mid-sentence ({texts} descriptions in {len(summaries)} layouts, {sum(l[-1].endswith("…") for l in summaries.values())} end in an ellipsis)', texts >= min(100, 0.9 * SKILLS) and not cuts, cuts[:3])


# ───────────────────────── run ─────────────────────────
def startup_latency(command, cols, rows, runs=5):
    ms = []
    for _ in range(runs):
        with App(cols, rows, command=command) as a:
            a.wait(); ms.append(a.first_ms); a.finish()
    name = f'{" ".join(("mamemop", *command))}: first frame {cols}x{rows}: median {statistics.median(ms):.0f} ms, range {min(ms):.0f}-{max(ms):.0f} ms (under 500)'
    return {name: statistics.median(ms) < 500}, {}, {}


def invariants_check():
    out = {}
    out[f'{len(REAL)} real credential values were loaded for comparison'] = len(REAL) > 0
    out['nothing ever searched files with grep'] = not read(GREP_LOG)
    calls = codex_calls()
    expected = EXPECTED_CODEX_CALLS
    out[f'codex was never started by any launch or walk ({calls} calls' + (f', {expected} from the explicit r-refresh test' if expected else '') + ')'] = calls == expected
    if DARWIN:
        probe = subprocess.run(['sandbox-exec', '-p', SANDBOX, 'touch', os.path.join(HOME, '.mamemop-write-probe')], capture_output=True)
        out['the sandbox around every session on this Mac really denies writes to HOME'] = probe.returncode != 0 and not os.path.exists(os.path.join(HOME, '.mamemop-write-probe'))
    else:
        out['the real HOME is unchanged according to its fingerprint (sandbox-exec is bypassed off macOS)'] = REAL_HOME_BEFORE is not None and fingerprint(HOME) == REAL_HOME_BEFORE
    return out, {}, {}


def isolated(fn, *args):
    try:
        return fn(*args)
    except Exception as e:  # noqa: a session that dies is a failed check, not a crash of the suite
        return {f'{fn.__name__}{args} completed: {e!r}'[:400]: False}, {}, {}


def non_tty(check):
    env = dict(CLEAN_ENV, PATH=SHIM + ':' + os.environ['PATH'], TMPDIR=REAL_TMP)
    m, s = pty.openpty()
    for name, kw in (('nothing is a terminal', dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)), ('only stdin is', dict(stdin=s, stdout=subprocess.PIPE)), ('only stdout is', dict(stdin=subprocess.DEVNULL, stdout=s))):
        r = subprocess.run(['node', CLI, 'tui'], stderr=subprocess.PIPE, env=env, timeout=10, **kw)
        check(f'no TTY, {name}: exit {r.returncode}, one clear line', r.returncode == 1 and r.stderr == b'mamemop: tui needs an interactive terminal (TTY)\n' and not r.stdout, r.stderr[:200])
    r = subprocess.run(['node', CLI, 'tui', '--help'], stdin=s, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=10)
    check('tui --help prints help and exits 0', r.returncode == 0 and b'mamemop tui' in r.stdout and not re.search(rb'MAMEMOP_(?!THEME)|--explain|--width|crash|\x1b', r.stdout))
    for f in ('--explain', '--codex-fixture-count', '--render', '--width', '--ambiguous', '--simulate-crash', '--state-fd'):
        r = subprocess.run(['node', CLI, 'tui', f], stdin=subprocess.DEVNULL, capture_output=True, env=env, timeout=10)
        r.returncode == 1 and b'unknown option' in r.stderr or check(f'{f} is not a flag', False)
    os.close(m); os.close(s)


def bare_status(check):
    """`mamemop` on its own with a terminal on at least one side, where it must print what `mamemop status` prints and leave the terminal alone."""
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-bare'))
    secrets.pop('broken link target')  # `mamemop status` itself prints where a broken link points, unredacted
    def run(command, args, stdin):
        with App(*MIN_SIZE, command=command, args=args, stdin=stdin, home=home, tmpdir=tmp, secrets=secrets) as a:
            code = a.finish(k=None)
            same_tty = termios.tcgetattr(a.s) == a.base
            return code, bytes(a.raw), same_tty and not a.st and not re.search(rb'\x1b\[\?', a.raw) and not leaked(secrets, a.raw)
    run(('status',), [], None)  # the first run ever also says that it is counting transcripts
    for name, args, stdin in (('--json', ['--json'], None), ('--all', ['--all'], None), ('stdin is not a terminal', [], subprocess.DEVNULL)):
        code, raw, clean = run((), args, stdin)
        check(f'mamemop on its own, {name}: status, exit {code}, no terminal modes touched', code == 0 and raw and clean and raw == run(('status',), args, stdin)[1], raw[:300])
    m, s = pty.openpty()
    r = subprocess.run(['node', CLI], stdin=s, capture_output=True, env=dict(CLEAN_ENV, HOME=home, TMPDIR=tmp, PATH=SHIM + ':' + os.environ['PATH']), cwd=TMP, timeout=20)
    os.close(m); os.close(s)
    check(f'mamemop on its own, piped from a terminal: status, exit {r.returncode}, no escapes', r.returncode == 0 and r.stdout and b'\x1b' not in r.stdout + r.stderr, r.stderr[:300])


def codex_only_on_r(check):
    global EXPECTED_CODEX_CALLS
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-codex'))
    cache = os.path.join(tmp, 'mamemop-cache/codex-native.json')
    fresh, unchecked = 'Codex loads 3 manual-only skills', 'Codex skills not checked. Press r to check.'
    session = lambda: App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets)
    n0 = codex_calls()
    with session() as a:
        a.ready(); check('a cached Codex answer is shown without starting codex', fresh in a.text() and codex_calls() == n0); a.finish()
    old = time.time() - 25 * 3600
    os.utime(cache, (old, old))
    with session() as a:
        a.ready(); check('an answer older than 24 hours is not used, and codex is still not started', unchecked in a.text() and codex_calls() == n0)
        a.goto('cat:agents').key(ENTER).goto('agent:codex').key(SPACE)
        check('Explain for unchecked Codex counts linked skills and points to r', a.explained() and '5 linked skills' in a.pane() and 'Press r to check' in a.pane() and 'mamemop skills --ask' not in a.pane(), a.pane())
        a.keys(SPACE, ENTER)
        t = re.sub(r'\s+', ' ', a.text())
        a.goto('cap:codex/skills').key(ENTER); u = re.sub(r'\s+', ' ', a.text())
        check('its page says what is linked, and that r confirms it', 'Skills 5 linked' in t and 'loaded' not in t and 'Linked skills (not confirmed)' in u and unchecked in u, (t, u))
        a.keys(ESC, ESC, ESC)
        a.key(b'r').wait(lambda: a.st['ready'], what='refresh')
        check('r starts codex exactly once and the finding appears', codex_calls() == n0 + 1 and 'Codex loads 2 manual-only skills' in a.text())
        a.goto('cat:memory').key(ENTER).goto('skill:~/.agents/skills/manual-0')
        left = '\n'.join(a.list_rows())
        check('and Chat Memory counts the skills Codex named', 0 <= left.find('Biggest first') < left.find('manual-0') < left.find('Linked, not confirmed'), a.text())
        a.finish()
        check('r with secrets around: 0 characters leaked', not leaked(secrets, a.raw))
    for where in ('page', 'list'):  # r where the linked skills are shown: the selected row goes away when the answer comes
        os.utime(cache, (old, old))
        with session() as a:
            a.ready().goto('cat:agents').key(ENTER).goto('agent:codex').key(ENTER).goto('cap:codex/skills')
            if where == 'list':
                a.key(ENTER)
            a.key(b'r').wait(lambda: a.st['ready'], what='refresh')
            if where == 'list':
                check('r inside the list of skills keeps it usable', a.st['page'] == 'cap:codex/skills' and (a.st['sel'] or '').startswith('skill:') and 'Checked just now' in a.text(), a.text())
                a.key(ESC)
            t = re.sub(r'\s+', ' ', a.text())
            check(f'r from the Codex {where} turns linked into loaded, with a live row selected', a.st['page'] == 'agent:codex' and a.st['sel'] and '  > ' in a.text() and 'Skills 2 loaded, 2 manual-only' in t and 'linked' not in t, a.text())
            a.goto('cap:codex/skills', UP).key(ENTER)
            check(f'and the loaded list opens from there ({where})', a.st['page'] == 'cap:codex/skills' and a.st['items'] == 5 and 'Linked, but not loaded when it was asked' in a.text(), a.text())
            a.finish()
    saved = json.loads(read(cache))
    check('r saves the parsed answer in TMPDIR', saved['skills'] == ['manual-0', 'manual-1'] and time.time() * 1000 - saved['checkedAt'] < 60000)
    write(os.path.join(SHIM, 'codex'), f'#!/bin/sh\necho "$@" >> "{CODEX_LOG}"\nexit 1\n', 0o755)
    with session() as a:
        a.ready().key(b'r').wait(lambda: a.st['ready'], what='refresh')
        check('a failing codex is reported and the last answer is kept', 'Could not check Codex' in a.text() and read(cache) == json.dumps(saved, separators=(',', ':')))
        a.finish()
    EXPECTED_CODEX_CALLS += codex_calls() - n0


OTHER_SIZES = [MIN_SIZE, (200, 60)]
SMALL_SIZES = [(109, 24), (110, 23), (109, 60), (200, 23), (80, 24), (60, 16), (40, 12), (20, 6)]
SIZE_OPTIONS = {f'{c}x{r}': (c, r) for c, r in SIZES}
SMOKE_KEYS = ('startup', 'real_scenario', 'redaction_smoke', 'config_roots', 'restore')
SCENARIO_DOCS = {
    'tool_overview_edges': '110x30 and 160x45 (--size picks one): a tool that is not here but shares skills, and settings files with keys and values nobody expects',
    'tool_overview': '110x30 and 160x45 (--size picks one): key settings, Set up and Not set up yet of all 5 tools, in every theme and without colour, with 0 leaks',
    'list_design': '110x30 and 160x45 (--size picks one): the first screen with its bean, and the rows of every list',
    'startup': '110x30 and 160x45 (--size picks one): first-frame latency for tui and bare mamemop, and at 80x24 for the notice',
    'real_scenario': '110x30 and 160x45 (--size picks one): browse, navigation, search, Explain and 0 leaks on this Mac',
    'mock_walk': '110x30 and 160x45 (--size picks one): open every page and Explain in mock HOME',
    'real_upgrades': '110x30 and 160x45 (--size picks one): scope, search and work only on this Mac',
    'mock_upgrades': '110x30 and 160x45 (--size picks one): worktree, skill-use and source states in mock HOME',
    'linked_skills': '110x30 and 160x45 (--size picks one): linked vs loaded skills per tool',
    'shell': '110x30 and 160x45 (--size picks one): header, frames, footer and the bean, NO_COLOR and ASCII',
    'scope_toggle': '110x30 and 160x45 (--size picks one): Tab keeps the page, the selected item and the search; empty pages say so',
    'chat_memory': '110x30 and 160x45 (--size picks one): chat memory breakdown per tool',
    'mcp_servers': '110x30 and 160x45 (--size picks one): MCP servers of all 6 tools, grouped, opened and redacted',
    'mcp_differs': '110x30 and 160x45 (--size picks one): the same MCP server set up differently, compared and redacted',
    'same_names': '110x30 and 160x45 (--size picks one): MCP servers and config files with the same name never read the same',
    'names_in_column': '110x30 and 160x45 (--size picks one): files of same-named MCP servers stay readable beside a longer name',
    'tool_files': '110x30 and 160x45 (--size picks one): add-ons, shared skills, instructions and what is off, per tool',
    'changes': '110x30 and 160x45 (--size picks one): fix preview, apply, undo and backup safety',
    'views': '110x30 and 160x45 (--size picks one): v shows Overview, Read, Tools and Memory of a row, redacted, beside the list',
    'inspector': '110x30 and 160x45 (--size picks one): state, facts, structure and path of every kind of item, redacted, and NO_COLOR',
    'key_help': '110x30 and 160x45 (--size picks one): ? opens every key, ? Esc and Left close it, and searching can type it',
    'themes': '110x30 and 160x45 (--size picks one): t, --theme and MAMEMOP_THEME, one layout for all 4 themes, and nothing saved but on t',
    'finding_titles': '110x30 and 160x45 (--size picks one): plaintext keys and broken shortcuts are told apart by name',
    'real_sizes': '110x24 and 200x60 (--size runs only that size): layout checks',
    'real_resize': 'fixed 160x45 -> 80x24 -> 160x45 (ignores --size): live resize shows the notice, and keeps item and Explain',
    'too_small': 'fixed 8 sizes below 110x24 (ignores --size): only the notice, no key but q and Ctrl+C, NO_COLOR, ASCII, themes and 0 leaks',
    'too_small_live': 'fixed 160x45 and smaller (ignores --size): page, selection, search and open dialogs come back, and nothing unseen is confirmed',
    'restore': '--size (default 110x24): terminal restored after q, Ctrl+C, crash, SIGTERM, SIGHUP and bare q',
    'colorless': '110x30 and 160x45 (--size picks one): colour, --no-color and NO_COLOR output',
    'redaction_smoke': '110x30 and 160x45 (--size picks one): fast mock-HOME redaction and navigation (used by --smoke)',
    'config_roots': '110x30 and 160x45 (--size picks one): custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR paths, credential exclusion and navigation (used by --smoke)',
    'invariants': 'no PTY: credentials loaded, no grep, Codex never started, sandbox denies HOME writes',
    'copy_checks': 'no PTY: copy, source and personal-path hygiene checks',
    'non_tty': 'no PTY: non-TTY guard and tui --help checks',
    'bare_status': 'size-independent 110x24 PTY: bare mamemop prints status without terminal modes',
    'codex_only_on_r': 'size-independent 110x24 PTY: Codex refresh via r and cache handling',
    'repo_unchanged': 'no PTY: no new files created in the repository',
}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description='Drive mamemop CLI and TUI in real pseudo-terminals.',
        epilog='With no flags, runs the full PTY suite. Use --list to see scenario names and size notes. The aggregate screen_checks step runs with the full suite (or --size) and is not individually selectable.',
    )
    parser.add_argument('--smoke', action='store_true', help='run the fast smoke subset (startup, navigation and redaction, terminal restore)')
    parser.add_argument('--only', action='append', metavar='NAME[,NAME...]', help='run only matching scenario group or scenario key (case-insensitive substring; comma-separated or repeatable)')
    parser.add_argument('--size', metavar='COLSxROWS', help='restrict scenarios to one terminal size (110x30 or 160x45)')
    parser.add_argument('--shard', metavar='K/N', help='run only shard K of N (1 <= K <= N), balanced by runtime weight')
    parser.add_argument('--list', action='store_true', help='print available scenario names and exit')
    args = parser.parse_args(argv)
    raw_shard = args.shard
    args.shard = None
    if raw_shard is not None:
        match = re.fullmatch(r'([1-9][0-9]*)/([1-9][0-9]*)', raw_shard)
        if not match:
            parser.error(f'--shard must be K/N with positive integers, got {raw_shard!r}')
        k, n = int(match.group(1)), int(match.group(2))
        if k > n:
            parser.error(f'--shard must have 1 <= K <= N, got {raw_shard!r}')
        args.shard = (k, n)
    if args.size is not None:
        key = args.size.strip().lower()
        if key not in SIZE_OPTIONS:
            parser.error(f'--size must be one of {", ".join(SIZE_OPTIONS)}, got {args.size!r}')
        args.size = SIZE_OPTIONS[key]
    filters = []
    for chunk in args.only or []:
        filters.extend(q.strip() for q in chunk.split(',') if q.strip())
    if args.only is not None and not filters:
        parser.error('--only requires at least one non-empty scenario name')
    args.only = filters
    return args


def normalize(text):
    return re.sub(r'[\s_-]+', ' ', text.lower()).strip()


def matches(query, *names):
    q = normalize(query)
    return bool(q) and any(q in normalize(name) for name in names if name)


def build_catalog(sizes=SIZES, other_sizes=OTHER_SIZES, single_size=None):
    """Every scenario group and task, in the order the suite runs them."""
    sizes, other_sizes = tuple(sizes), tuple(other_sizes)
    restore_size = single_size or MIN_SIZE

    def task(key, fn, *args, size=None, baseline=True, selectable=True):
        return {'key': key, 'fn': fn, 'args': args, 'size': size, 'baseline': baseline, 'selectable': selectable}

    def group(key, title, tasks, baseline=True, header=True):
        return {'key': key, 'title': title, 'tasks': tasks, 'baseline': baseline, 'header': header}

    return [
        group('startup', 'startup on this Mac, 5 runs per size', [
            task('startup', startup_latency, command, c, r, size=(c, r))
            for command in (('tui',), ()) for c, r in sizes
        ] + ([] if single_size else [task('startup', startup_latency, ('tui',), 80, 24, size=(80, 24))])),
        group('real_scenario', 'this Mac, every category', [
            task('real_scenario', real_scenario, c, r, size=(c, r)) for c, r in reversed(sizes)
        ]),
        group('mock_walk', 'mock HOME, every screen', [
            task('mock_walk', mock_walk, c, r, size=(c, r)) for c, r in reversed(sizes)
        ]),
        group('scope_search', 'scope, search, work only on this Mac, tools per skill', [
            task(fn.__name__, fn, c, r, size=(c, r))
            for fn in (real_upgrades, mock_upgrades, linked_skills) for c, r in sizes
        ]),
        group('shell', 'header, frames, footer and the bean', [
            task('shell', shell, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('list_design', 'the first screen and the rows of every list', [
            task('list_design', list_design, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('scope_toggle', 'Tab keeps the page', [
            task('scope_toggle', scope_toggle, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('chat_memory', 'chat memory', [
            task('chat_memory', chat_memory, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('mcp_servers', 'MCP servers of every tool', [
            task('mcp_servers', mcp_servers, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('mcp_differs', 'the same MCP server in several places', [
            task('mcp_differs', mcp_differs, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('same_names', 'servers and files with the same name', [
            task(fn.__name__, fn, c, r, size=(c, r)) for fn in (same_names, names_in_column) for c, r in sizes
        ]),
        group('tool_files', 'what the files of each tool say', [
            task('tool_files', tool_files, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('changes', 'fix, preview and undo', [
            task('changes', changes, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('views', 'v: views of the selected row', [
            task('views', views, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('inspector', 'what stands beside a list, for every kind of item', [
            task('inspector', inspector, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('key_help', '?: every key', [
            task('key_help', key_help, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('themes', 't: the 4 themes', [
            task('themes', themes, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('tool_overview', 'the page of each tool', [
            task(key, fn, c, r, size=(c, r)) for key, fn in (('tool_overview', tool_overview), ('tool_overview_edges', tool_overview_edges)) for c, r in sizes
        ]),
        group('finding_titles', 'repeated findings name their key or skill', [
            task('finding_titles', finding_titles, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('other_sizes', 'other sizes and live resize', [
            task('real_sizes', real_sizes, c, r, size=(c, r)) for c, r in other_sizes
        ] + [task('real_resize', real_resize)]),
        group('too_small', 'a window that is too small', [
            task('too_small', too_small, c, r, size=(c, r)) for c, r in SMALL_SIZES
        ] + [task('too_small_live', too_small_live)]),
        group('restore', 'terminal restoration', [
            task('restore', restore, how, want, ('tui',), *restore_size, size=restore_size)
            for how, want in (('q', 0), ('Ctrl+C', 130), ('crash', 1), ('SIGTERM', 143), ('SIGHUP', 129))
        ] + [task('restore', restore, 'q', 0, (), *restore_size, size=restore_size)]),
        group('colour', 'colour', [
            task('colorless', colorless, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('redaction_smoke', 'redaction smoke', [
            task('redaction_smoke', redaction_smoke, c, r, size=(c, r)) for c, r in sizes
        ], baseline=False),
        group('config_roots', 'config root overrides', [
            task('config_roots', config_roots, c, r, size=(c, r)) for c, r in sizes
        ], baseline=False),
        group('invariants', 'invariants', [
            task('invariants', invariants_check)
        ], header=False),
        group('words', 'words', [
            task('copy_checks', None), task('screen_checks', None, selectable=False)
        ]),
        group('cli', 'no terminal, Codex, repository', [
            task('non_tty', None), task('bare_status', None), task('codex_only_on_r', None), task('repo_unchanged', None)
        ]),
    ]


def scenario_entries():
    """(key, description) for every selectable scenario, in catalog order."""
    entries, seen = [], set()
    for group in build_catalog():
        for task in group['tasks']:
            if not task.get('selectable', True) or task['key'] in seen:
                continue
            seen.add(task['key'])
            entries.append((task['key'], SCENARIO_DOCS.get(task['key'], group['title'])))
    return entries


def listing_lines():
    entries = scenario_entries()
    width = max(len(key) for key, _ in entries)
    return [f'{key:<{width}}  {doc}' for key, doc in entries]


def selected(task, group, args):
    if args.only and not task.get('selectable', True):
        return False
    names = (group['key'], group['title'], task['key'])
    matched = any(matches(q, *names) for q in args.only) if args.only else True
    if args.smoke:
        matched = matched and (task['key'] in SMOKE_KEYS or group['key'] in SMOKE_KEYS)
    if not args.only and not args.smoke:
        matched = matched and task.get('baseline', True) and group.get('baseline', True)
    return matched


def unknown_only(args, groups):
    names, hidden = [], set()
    for g in groups:
        names.extend((g['key'], g['title']))
        for t in g['tasks']:
            if t.get('selectable', True):
                names.append(t['key'])
            else:
                hidden.add(t['key'])
    out = []
    for q in args.only:
        if any(matches(q, name) for name in names):
            continue
        out.append((q, any(matches(q, key) for key in hidden)))
    return out


SCREEN_KEYS = {'real_scenario', 'real_upgrades', 'real_sizes', 'real_resize', 'redaction_smoke'}
PER_SHARD_KEYS = {'invariants', 'repo_unchanged'}
# Relative runtime weights (measured seconds; size-specific where it matters) used to balance --shard runs.
TASK_WEIGHTS = {
    'startup': 1.4,
    'real_scenario': {(110, 30): 2.0, (160, 45): 2.8},
    'mock_walk': {(110, 30): 27.0, (160, 45): 47.5},
    'real_upgrades': {(110, 30): 2.1, (160, 45): 2.6},
    'mock_upgrades': {(110, 30): 9.5, (160, 45): 11.8},
    'linked_skills': {(110, 30): 3.9, (160, 45): 4.6},
    'shell': {(110, 30): 5.6, (160, 45): 6.2},
    'list_design': {(110, 30): 15.6, (160, 45): 20.0},
    'scope_toggle': {(110, 30): 8.0, (160, 45): 11.3},
    'chat_memory': {(110, 30): 10.5, (160, 45): 14.3},
    'mcp_servers': {(110, 30): 3.4, (160, 45): 4.6},
    'mcp_differs': {(110, 30): 3.8, (160, 45): 5.5},
    'same_names': {(110, 30): 4.0, (160, 45): 5.5},
    'names_in_column': {(110, 30): 1.0, (160, 45): 1.1},
    'tool_files': {(110, 30): 2.6, (160, 45): 3.4},
    'changes': {(110, 30): 37.0, (160, 45): 43.0},
    'views': {(110, 30): 8.5, (160, 45): 12.3},
    'inspector': {(110, 30): 14.0, (160, 45): 17.5},
    'key_help': {(110, 30): 8.3, (160, 45): 9.6},
    'themes': {(110, 30): 22.1, (160, 45): 23.3},
    'tool_overview': {(110, 30): 45.0, (160, 45): 56.2},
    'tool_overview_edges': {(110, 30): 16.0, (160, 45): 21.1},
    'finding_titles': {(110, 30): 0.9, (160, 45): 1.0},
    'real_sizes': {(110, 24): 1.0, (200, 60): 1.2},
    'real_resize': 1.2,
    'too_small': 5.0,
    'too_small_live': 12.0,
    'restore': 0.45,
    'colorless': {(110, 30): 2.0, (160, 45): 2.2},
    'redaction_smoke': 1.5,
    'config_roots': 1.5,
    'invariants': 0.05,
    'copy_checks': 0.7,
    'screen_checks': 0.6,
    'non_tty': 0.6,
    'bare_status': 7.6,
    'codex_only_on_r': 5.2,
    'repo_unchanged': 0.05,
}


def task_weight(task):
    weight = TASK_WEIGHTS.get(task['key'], 1.0)
    return weight.get(task.get('size'), 1.0) if isinstance(weight, dict) else weight


def assign_shards(tasks, n):
    """Partition selected scenario tasks across shards; per-shard checks run on every shard at the end."""
    tasks = [t for t in tasks if t['key'] not in PER_SHARD_KEYS]
    if any(t['key'] == 'screen_checks' for t in tasks):
        bundle = [t for t in tasks if t['key'] in SCREEN_KEYS or t['key'] == 'screen_checks']
        bundled = {id(t) for t in bundle}
        rest = [t for t in tasks if id(t) not in bundled]
    else:
        bundle, rest = [], list(tasks)
    items = ([(sum(task_weight(t) for t in bundle), bundle)] if bundle else []) + [(task_weight(t), [t]) for t in rest]
    order = sorted(enumerate(items), key=lambda pair: (-pair[1][0], pair[0]))
    loads = [0.0] * n
    for _, (weight, group) in order:
        shard = min(range(n), key=lambda i: (loads[i], i))
        loads[shard] += weight
        for t in group:
            t['_shard'] = shard + 1


def main(args, groups):
    global REAL_HOME_BEFORE
    fails, n = [], 0

    if not DARWIN and REAL_HOME_BEFORE is None:
        REAL_HOME_BEFORE = fingerprint(HOME)
    if args.shard:
        active = [t for g in groups for t in g['tasks'] if selected(t, g, args)]
        assign_shards(active, args.shard[1])

    def check(name, ok, detail=''):
        nonlocal n
        if ok is None:
            print(name, flush=True)
            return
        n += 1
        print(f'{"PASS" if ok else "FAIL"} {name}{"  " + str(detail) if detail and not ok else ""}', flush=True)
        if not ok:
            fails.append(name)

    files0 = sorted(os.path.join(d, x) for d, _, fs in os.walk(REPO) if '/.git' not in d for x in fs)

    def check_repo_unchanged():
        check('the repository has no new files', files0 == sorted(os.path.join(d, x) for d, _, fs in os.walk(REPO) if '/.git' not in d for x in fs))

    screens, summaries, mocks = {}, {}, []
    for group in groups:
        tasks = [t for t in group['tasks'] if selected(t, group, args) and (args.shard is None or t.get('_shard') == args.shard[0])]
        if not tasks:
            continue
        if group['header']:
            print(f'== {group["title"]} ==', flush=True)
        if group['key'] == 'words':
            for t in tasks:
                if t['key'] == 'copy_checks':
                    copy_checks(check)
                elif t['key'] == 'screen_checks':
                    screen_checks(check, screens, summaries, single_size=bool(args.size))
            continue
        if group['key'] == 'cli':
            for t in tasks:
                if t['key'] == 'non_tty':
                    non_tty(check)
                elif t['key'] == 'bare_status':
                    bare_status(check)
                elif t['key'] == 'codex_only_on_r':
                    codex_only_on_r(check)
                elif t['key'] == 'repo_unchanged':
                    check_repo_unchanged()
            continue
        for t in tasks:
            res = isolated(t['fn'], *t['args'])
            if t['key'] == 'mock_walk':
                mocks.append(res)
            results, scr, sums, *_ = res
            for k, ok in results.items():
                check(k, ok)
            screens.update(scr); summaries.update(sums)

    if args.shard:
        results, *_ = isolated(invariants_check)
        for k, ok in results.items():
            check(k, ok)
        check_repo_unchanged()

    totals = [r[3] for r in mocks if len(r) > 3]
    if totals:
        print(f'\nmock HOME: {totals[0]["secrets"]} secrets, {sum(t["grams"] for t in totals)} six-character fragments searched for in {sum(t["bytes"] for t in totals):,} bytes over {sum(t["frames"] for t in totals)} frames')
    print(f'{n - len(fails)} of {n} checks passed' + ''.join('\n  FAILED ' + x for x in fails), flush=True)
    return 1 if fails else 0


if __name__ == '__main__':
    ARGS = parse_args()
    if ARGS.list:
        print('\n'.join(listing_lines()))
        sys.exit(0)
    GROUPS = build_catalog(sizes=[ARGS.size] if ARGS.size else SIZES, other_sizes=[ARGS.size] if ARGS.size else OTHER_SIZES, single_size=ARGS.size)
    UNKNOWN = unknown_only(ARGS, GROUPS)
    if UNKNOWN:
        for query, aggregate in UNKNOWN:
            extra = ' (aggregate check; runs with the full suite)' if aggregate else ''
            print(f'error: --only matched no scenarios: {query}{extra}', file=sys.stderr)
        print('Run with --list to see available scenario names.', file=sys.stderr)
        sys.exit(2)
    if not any(selected(t, g, ARGS) for g in GROUPS for t in g['tasks']):
        print('error: no scenarios selected by the given filters', file=sys.stderr)
        sys.exit(2)
    write(os.path.join(SHIM, 'codex'), f'#!/bin/sh\necho "$@" >> "{CODEX_LOG}"\n' + "echo '- manual-0: x (file: r0/a) '\necho '- manual-1: x (file: r0/b) '\n", 0o755)
    write(os.path.join(SHIM, 'grep'), f'#!/bin/sh\necho "$@" >> "{GREP_LOG}"\nexec /usr/bin/grep "$@"\n', 0o755)
    REAL = real_secrets()
    REAL_TMP = os.path.join(TMP, 'real')
    auto, manual = skill_modes()
    MANUAL, SKILLS = len(manual), len(auto | manual)
    SNAPSHOTS = os.environ.get('MAMEMOP_TEST_SNAPSHOTS')  # a folder outside the repository, for people to look at
    write(os.path.join(REAL_TMP, 'mamemop-cache/codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': sorted(auto | manual)}))
    WORKTREES = real_worktrees()
    WORKTREE_JP = next(((p.replace(HOME, '~', 1), os.path.basename(p)) for p, _ in WORKTREES if JP.search(os.path.basename(p)) and os.path.isdir(p)), None)
    sys.exit(main(ARGS, GROUPS))
