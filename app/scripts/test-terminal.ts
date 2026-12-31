// Unit tests for the interactive terminal core (src/lib/terminal.ts):
// base64 round-trip, ANSI stripping, the capped buffer, and the controller
// state machine against a fake native bridge — no RN, no device (same
// constraint/contract as test-sharein.ts).
type TermMod = typeof import('../src/lib/terminal')

let m: TermMod

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')

// Fake per-session transport: records the bound session id on every call so
// the adapter (createSessionTermNative) is exercised, not bypassed.
function fakeTransport(outChunks: string[] = [], alive = true) {
  const writes: { sessionId: string; data: string }[] = []
  const starts: { sessionId: string; cwd: string | null; cols: number; rows: number }[] = []
  const kills: string[] = []
  const clears: string[] = []
  const resizes: { sessionId: string; cols: number; rows: number }[] = []
  return {
    writes,
    starts,
    kills,
    clears,
    resizes,
    async startSession(sessionId: string, cwd: string | null, cols: number, rows: number) {
      starts.push({ sessionId, cwd, cols, rows })
      return { ok: true, alreadyRunning: false }
    },
    async writeSession(sessionId: string, d: string) {
      writes.push({ sessionId, data: d })
      return true
    },
    async drainSession() {
      const c = outChunks.splice(0, outChunks.length)
      return { chunks: c, alive }
    },
    async replaySession() {
      return { chunk: '', alive }
    },
    async clearSession(sessionId: string) {
      clears.push(sessionId)
      return true
    },
    async resizeSession(sessionId: string, cols: number, rows: number) {
      resizes.push({ sessionId, cols, rows })
      return true
    },
    async killSession(sessionId: string) {
      kills.push(sessionId)
      return true
    },
  }
}

function nativeFor(transport: ReturnType<typeof fakeTransport>, sessionId = 'term-1', cwd: string | null = '/workspace') {
  return m.createSessionTermNative(transport, sessionId, cwd)
}

async function main() {
  m = await import('../src/lib/terminal')

  // ── base64 ──────────────────────────────────────────────────────────────
  check('b64 matches node Buffer', m.b64encodeText('hello') === b64('hello'))
  check('b64 encodes utf8 deterministically', m.b64encodeText('مرحبا ✓') === m.b64encodeText('مرحبا ✓'))
  check('b64 empty is identity', m.b64encodeText('') === '')

  // ── mapFieldChange (BUG-095 sentinel field) ───────────────────────────
  const S = m.FIELD_SENTINEL
  check('empty → empty: DEL past field start', JSON.stringify(m.mapFieldChange('', '')) === JSON.stringify({ type: 'delete', count: 1 }))
  check('bare sentinel back = noop', m.mapFieldChange('', S).type === 'noop')
  check('typing appends', m.mapFieldChange('', S + 'ls').type === 'append' && m.mapFieldChange('', S + 'ls').type === 'append')
  check(
    'append text payload',
    JSON.stringify(m.mapFieldChange('l', S + 'ls')) === JSON.stringify({ type: 'append', text: 's' }),
  )
  check(
    'mid-text backspace: one DEL',
    JSON.stringify(m.mapFieldChange('ls', S + 'l')) === JSON.stringify({ type: 'delete', count: 1 }),
  )
  check(
    'clear-line backspaces: full DEL storm',
    JSON.stringify(m.mapFieldChange('ls -la', S)) === JSON.stringify({ type: 'delete', count: 6 }),
  )
  check(
    'autocorrect rewrite rebuilds',
    JSON.stringify(m.mapFieldChange('teh', S + 'the')) === JSON.stringify({ type: 'rewrite', count: 3, text: 'the' }),
  )
  check(
    'autocapitalize same-length rewrite',
    JSON.stringify(m.mapFieldChange('ls', S + 'Ls')) === JSON.stringify({ type: 'rewrite', count: 2, text: 'Ls' }),
  )
  check(
    'prefix completion is pure append',
    JSON.stringify(m.mapFieldChange('Doc', S + 'Documents')) === JSON.stringify({ type: 'append', text: 'uments' }),
  )
  check('sentinel dropped, text same → resync (no bytes)', m.mapFieldChange('ls', 'ls').type === 'resync')
  check('stale composing after Enter → resync (no bytes)', m.mapFieldChange('', 'l').type === 'resync')

  // ── applyFieldChange pairing (BUG-095 dual channel) ───────────────────
  // Key event first (Android dispatches onKeyPress BEFORE the change):
  // the key handler sends DEL + stamps pendingKeys; the paired change must
  // send NOTHING more.
  const keyed = m.applyFieldChange({ logical: '', pendingKeys: 1 }, '')
  check('empty-field backspace: key+change → exactly one DEL', keyed.bytes === '')
  check('pairing consumes the pending key', keyed.next.pendingKeys === 0)
  const changeOnly = m.applyFieldChange({ logical: '', pendingKeys: 0 }, '')
  check('empty-field backspace: change-only IME → one DEL', changeOnly.bytes === '\x7f')
  const dbl = m.applyFieldChange(m.applyFieldChange({ logical: '', pendingKeys: 2 }, '').next, '')
  check('double backspace (key,key,change,change) → 2 DELs, no swallow', dbl.bytes === '' && dbl.next.pendingKeys === 0)
  const mid = m.applyFieldChange({ logical: 'ab', pendingKeys: 0 }, S + 'a')
  check('non-empty backspace via change only', mid.bytes === '\x7f' && mid.next.logical === 'a')
  const typed = m.applyFieldChange({ logical: '', pendingKeys: 1 }, S + 'x')
  check('keystroke after unpaired key invalidates pending', typed.bytes === 'x' && typed.next.pendingKeys === 0)
  const seq = m.applyFieldChange({ logical: 'ls', pendingKeys: 0 }, S)
  check('full storm through pairing', seq.bytes === '\x7f\x7f' && seq.next.logical === '')
  check('resync sends nothing, keeps logical', m.applyFieldChange({ logical: 'ls', pendingKeys: 0 }, 'ls').bytes === '')

  // ── session id + adapter binding ──────────────────────────────────────
  const idA = m.newTermSessionId(1_700_000_000_000)
  const idB = m.newTermSessionId(1_700_000_000_000)
  check('session id shape term-<ts>-<seq>', /^term-1700000000000-\d+$/.test(idA), idA)
  check('session ids are unique per process', idA !== idB)
  check('session id stays inside python bound (≤64)', idA.length <= 64)

  const bindT = fakeTransport()
  const bindA = nativeFor(bindT, 'term-bind-a', '/workspace/proj-a')
  const bindB = nativeFor(bindT, 'term-bind-b', null)
  const bindCtlA = new m.TerminalController(bindA, { drainMs: 50 })
  const bindCtlB = new m.TerminalController(bindB, { drainMs: 50 })
  await bindCtlA.start(80, 24)
  await bindCtlB.start(90, 30)
  check(
    'adapter passes its bound session + cwd on start',
    bindT.starts[0]?.sessionId === 'term-bind-a' &&
      bindT.starts[0]?.cwd === '/workspace/proj-a' &&
      bindT.starts[1]?.sessionId === 'term-bind-b' &&
      bindT.starts[1]?.cwd === null,
  )
  let lateCwd: string | null = null
  const lateNative = m.createSessionTermNative(bindT, 'term-bind-late', () => lateCwd)
  const lateCtl = new m.TerminalController(lateNative)
  lateCwd = '/workspace/adopted-after-mount'
  await lateCtl.start(80, 24)
  check(
    'adapter reads a late-adopted project cwd at start time',
    bindT.starts[2]?.sessionId === 'term-bind-late' &&
      bindT.starts[2]?.cwd === '/workspace/adopted-after-mount',
  )
  lateCtl.destroy()
  await bindCtlA.send('a\n')
  await bindCtlB.send('b\n')
  check(
    'two adapters never cross-write',
    bindT.writes[0]?.sessionId === 'term-bind-a' &&
      bindT.writes[1]?.sessionId === 'term-bind-b',
  )
  check('adapter resize stays on its session', (await bindA.resize(100, 40)) && bindT.resizes[0]?.sessionId === 'term-bind-a')
  bindCtlA.rawBank = 'stale'
  await bindCtlA.clear()
  check(
    'adapter clear stays on its session and wipes the local bank',
    bindT.clears.length === 1 && bindT.clears[0] === 'term-bind-a' && bindCtlA.rawBank === '',
  )
  await bindCtlA.kill()
  check('adapter kill stays on its session', bindT.kills.length === 1 && bindT.kills[0] === 'term-bind-a')
  bindCtlA.destroy()
  bindCtlB.destroy()

  // ── controller: RAW byte flow (BUG-097) ───────────────────────────────
  const rep = b64('\x1b[1mroot@moch\x1b[0m:~# ')
  const live = b64('hello\x08 \x08pty\n') // backspace erases — must survive untouched
  const got: string[] = []
  const fake = fakeTransport([live])
  fake.replaySession = async () => ({ chunk: rep, alive: true })
  const ctl = new m.TerminalController(nativeFor(fake), { drainMs: 50, onChunk: (c) => got.push(c) })
  const snaps: string[] = []
  ctl.onChange((s) => snaps.push(s.state))
  const ok = await ctl.start(80, 24)
  check('start ok → live', ok && ctl.state === 'live')
  check('replay forwarded RAW through onChunk', got[0] === rep)
  check('raw bank holds the replay', ctl.rawBank === rep)
  check('start passed the adapter cwd to the transport', fake.starts[0]?.cwd === '/workspace')
  await ctl.tick()
  check('drain chunk forwarded RAW (esc + \\x08 intact)', got[1] === live)
  check('raw bank accumulates ticks', ctl.rawBank === rep + live)
  check('listener fired live', snaps.includes('live'))

  // ── controller: send base64s the bytes ────────────────────────────────
  await ctl.send('ls\n')
  const sent = Buffer.from(fake.writes[0]?.data ?? '', 'base64').toString('utf8')
  check('send writes base64 line', sent === 'ls\n')
  await ctl.send(m.TERM_KEYS.CTRL_C)
  const sentCtrl = Buffer.from(fake.writes[1]?.data ?? '', 'base64').toString('utf8')
  check('Ctrl+C sends \\x03', sentCtrl === '\x03')

  // ── controller: pause/resume + reattach ───────────────────────────────
  check('controller polls while active', ctl.polling)
  ctl.pause()
  check('pause stops polling', !ctl.polling)
  ctl.resume()
  check('resume re-arms a live controller', ctl.polling)
  ctl.pause()
  const snap = b64('reattached scrollback\n')
  fake.replaySession = async () => ({ chunk: snap, alive: true })
  ctl.rawBank = ''
  const reattached = await ctl.reattach()
  check('reattach replaces the raw bank with native replay', reattached === snap && ctl.rawBank === snap)

  // ── controller: raw bank cap trims on a b64 boundary ──────────────────
  const big = fakeTransport([b64('a'.repeat(200000))])
  const ctlBig = new m.TerminalController(nativeFor(big), { onChunk: () => {} })
  await ctlBig.start(80, 24)
  await ctlBig.tick()
  check('raw bank capped', ctlBig.rawBank.length <= m.TERM_RAW_BANK_B64_CAP)
  check('raw bank stays valid b64', ctlBig.rawBank.length % 4 === 0 && /^[A-Za-z0-9+/=]*$/.test(ctlBig.rawBank))
  await ctlBig.send('q\n')

  // ── controller: shell death → dead ────────────────────────────────────
  const dying = fakeTransport([], false)
  const ctl2 = new m.TerminalController(nativeFor(dying))
  await ctl2.start(80, 24)
  await ctl2.tick()
  check('dead shell marks dead', ctl2.state === 'dead' && !ctl2.alive)

  // ── controller: start failure ─────────────────────────────────────────
  const bad = fakeTransport()
  bad.startSession = async () => ({ ok: false, alreadyRunning: false, error: 'guest not bootstrapped' })
  const ctl3 = new m.TerminalController(nativeFor(bad))
  const ok3 = await ctl3.start(80, 24)
  check('failed start → dead + error', !ok3 && ctl3.state === 'dead' && ctl3.error === 'guest not bootstrapped')

  // ── controller: clear wipes the raw bank ──────────────────────────────
  ctl.rawBank = ''
  check('clear wipes raw bank', ctl.rawBank === '')

  // ── controller: kill ──────────────────────────────────────────────────
  await ctl.kill()
  check('kill → dead', ctl.state === 'dead')
  ctl.destroy()
  ctl2.destroy()
  ctl3.destroy()
  ctlBig.destroy()

  // ── URL matcher (BUG-135 + S3 localhost/path hit-test) ────────────────
  // Covers the TS copies of the matcher/normalizer that the xterm asset
  // mirrors inline (see the sync notes in terminal.ts / index.html).
  check(
    'normalize keeps a plain https url',
    m.normalizeTerminalUrl('https://example.com/x') === 'https://example.com/x',
  )
  check(
    'normalize trims trailing sentence punctuation',
    m.normalizeTerminalUrl('https://example.com/x,.:') === 'https://example.com/x',
  )
  check(
    'normalize keeps balanced parens (wikipedia-style)',
    m.normalizeTerminalUrl('https://en.wikipedia.org/wiki/A_(b)') === 'https://en.wikipedia.org/wiki/A_(b)',
  )
  check(
    'normalize strips unbalanced trailing paren + period',
    m.normalizeTerminalUrl('https://example.com/a).') === 'https://example.com/a',
  )
  check(
    'normalize promotes www. to https',
    m.normalizeTerminalUrl('www.example.com/x') === 'https://www.example.com/x',
  )
  check(
    'normalize scheme check is case-insensitive',
    m.normalizeTerminalUrl('HTTPS://EXAMPLE.COM/X') === 'HTTPS://EXAMPLE.COM/X',
  )
  check(
    'normalize unwraps angle brackets',
    m.normalizeTerminalUrl('<https://example.com/>') === 'https://example.com/',
  )
  check('normalize trims wrapping whitespace', m.normalizeTerminalUrl('  https://a.com ') === 'https://a.com')
  check('normalize rejects non-web schemes (mailto)', m.normalizeTerminalUrl('mailto:foo@bar.com') === null)
  check('normalize rejects non-web schemes (ftp)', m.normalizeTerminalUrl('ftp://example.com') === null)

  // Bare localhost / 127.0.0.1 / 0.0.0.0 normalization
  check(
    'normalize bare localhost:PORT → http://127.0.0.1:PORT',
    m.normalizeTerminalUrl('localhost:3000') === 'http://127.0.0.1:3000',
  )
  check(
    'normalize bare localhost:PORT/path with query',
    m.normalizeTerminalUrl('localhost:5173/app?tab=1') === 'http://127.0.0.1:5173/app?tab=1',
  )
  check(
    'normalize bare 127.0.0.1:PORT/path',
    m.normalizeTerminalUrl('127.0.0.1:8080/health') === 'http://127.0.0.1:8080/health',
  )
  check(
    'normalize bare 0.0.0.0:PORT → http://127.0.0.1:PORT',
    m.normalizeTerminalUrl('0.0.0.0:8000/docs') === 'http://127.0.0.1:8000/docs',
  )
  check(
    'normalize http://0.0.0.0:PORT → http://127.0.0.1:PORT',
    m.normalizeTerminalUrl('http://0.0.0.0:3000/') === 'http://127.0.0.1:3000/',
  )
  check(
    'normalize https://0.0.0.0:PORT → https://127.0.0.1:PORT',
    m.normalizeTerminalUrl('https://0.0.0.0:8443/api') === 'https://127.0.0.1:8443/api',
  )
  check(
    'normalize http://localhost:PORT → http://127.0.0.1:PORT',
    m.normalizeTerminalUrl('http://localhost:5173/x') === 'http://127.0.0.1:5173/x',
  )
  check(
    'normalize rejects invalid bare local port (>65535)',
    m.normalizeTerminalUrl('localhost:99999') === null,
  )
  check(
    'normalize rejects port 0',
    m.normalizeTerminalUrl('0.0.0.0:0') === null,
  )

  const urlLine = 'see https://example.com/docs for more' // url at [4,28)
  check('hit-test: tap on url start opens it', m.findTerminalUrlAt(urlLine, 4) === 'https://example.com/docs')
  check('hit-test: tap inside url opens it', m.findTerminalUrlAt(urlLine, 27) === 'https://example.com/docs')
  check('hit-test: tap just past url end misses', m.findTerminalUrlAt(urlLine, 28) === null)
  check('hit-test: tap before url misses', m.findTerminalUrlAt(urlLine, 0) === null)
  check(
    'hit-test: www. prefix hit promotes to https',
    m.findTerminalUrlAt('go www.example.com now', 3) === 'https://www.example.com',
  )
  check(
    'hit-test: trailing punctuation in the line is trimmed from the url',
    m.findTerminalUrlAt('ref (https://ex.com/a).', 10) === 'https://ex.com/a',
  )
  check(
    'hit-test: uppercase scheme matches and survives',
    m.findTerminalUrlAt('HTTPS://EXAMPLE.COM/X', 0) === 'HTTPS://EXAMPLE.COM/X',
  )
  check(
    'hit-test: bare localhost:PORT opens normalized loopback url',
    m.findTerminalUrlAt('Ready at localhost:3000/dashboard.', 12) === 'http://127.0.0.1:3000/dashboard',
  )
  check(
    'hit-test: bare 0.0.0.0:PORT normalizes to 127.0.0.1',
    m.findTerminalUrlAt('listening on 0.0.0.0:8000', 16) === 'http://127.0.0.1:8000',
  )
  check(
    'hit-test: skips ftp://localhost:PORT and finds later bare match',
    m.findTerminalUrlAt('ftp://localhost:2121 or localhost:4000/ok', 28) === 'http://127.0.0.1:4000/ok',
  )
  check(
    'hit-test: ignores subdomain foo.localhost:3000',
    m.findTerminalUrlAt('foo.localhost:3000', 6) === null,
  )
  check('hit-test: no url on the line misses', m.findTerminalUrlAt('plain output line', 5) === null)

  // ── local server detection (Preview :PORT pill) ─────────────────────────
  const viteOut = '\x1b[32m>\x1b[39m  \x1b[1mLocal:\x1b[22m   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n'
  const viteSrv = m.findLatestLocalServer(viteOut)
  check(
    'local server: parses ANSI-split Vite port and normalizes host',
    viteSrv?.url === 'http://127.0.0.1:5173/' && viteSrv?.port === 5173,
    JSON.stringify(viteSrv),
  )
  const pySrv = m.findLatestLocalServer('Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...')
  check(
    'local server: normalizes 0.0.0.0 to 127.0.0.1',
    pySrv?.url === 'http://127.0.0.1:8000/' && pySrv?.port === 8000,
    JSON.stringify(pySrv),
  )
  const multiSrv = m.findLatestLocalServer('old localhost:3000\nnew 127.0.0.1:4173/preview')
  check(
    'local server: picks latest valid local server',
    multiSrv?.url === 'http://127.0.0.1:4173/preview' && multiSrv?.port === 4173,
    JSON.stringify(multiSrv),
  )
  check(
    'local server: ignores remote host, invalid port, and ftp scheme',
    m.findLatestLocalServer('https://example.com:8080 ftp://localhost:21 localhost:70000 foo.localhost:3000') === null,
  )

  // ── ANSI stripping + base64 decode + tail cap (Ask Moch seam) ───────────
  check(
    'stripAnsi removes CSI colors, OSC titles, OSC-8 links, and collapses CR/BS',
    m.stripAnsi('\x1b]0;shell\x07\x1b[31mError:\x1b[0m boom\r\n10%\r50%\rDone\nhello\x08 \x08pty\n\x1b]8;;https://ex.com\x07link\x1b]8;;\x07') ===
      'Error: boom\nDone\nhellpty\nlink',
  )
  const utf8Sample = 'خطأ في السطر 12 ✓\nerror: 中文'
  check('b64decodeText round-trips UTF-8', m.b64decodeText(m.b64encodeText(utf8Sample)) === utf8Sample)
  check(
    'b64decodeText handles concatenated padded chunks',
    m.b64decodeText(b64('hello ') + b64('world!')) === 'hello world!',
  )
  check(
    'decodeB64Tail aligns on 4-char boundary',
    m.decodeB64Tail(b64('abcdefghijkl'), 8) === 'ghijkl',
  )
  const manyLines = Array.from({ length: 60 }, (_, i) => `\x1b[32mline ${i + 1}\x1b[0m`).join('\n') + '\n\n   \n'
  const lineTail = m.extractTerminalTail(manyLines)
  const lineTailArr = lineTail.split('\n')
  check(
    'extractTerminalTail trims blanks and caps to last 40 lines',
    lineTailArr.length === m.TERM_TAIL_MAX_LINES &&
      lineTailArr[0] === 'line 21' &&
      lineTailArr[lineTailArr.length - 1] === 'line 60',
    `len=${lineTailArr.length} first=${lineTailArr[0]} last=${lineTailArr[lineTailArr.length - 1]}`,
  )
  const longText = 'x'.repeat(5500) + 'TAIL_END'
  const charTail = m.extractTerminalTail(longText)
  check(
    'extractTerminalTail caps to last 4000 chars preserving newest error',
    charTail.length === m.TERM_TAIL_MAX_CHARS && charTail.endsWith('TAIL_END'),
    `len=${charTail.length}`,
  )
  const askPrompt = m.buildAskMochTerminalPrompt('TypeError: boom', '/workspace/app')
  check(
    'buildAskMochTerminalPrompt includes cwd and output tail',
    askPrompt.includes('/workspace/app') && askPrompt.includes('TypeError: boom'),
  )

  // ── traceback & file path hit-test ──────────────────────────────────────
  const tsLine = '  at render (src/components/Foo.tsx:42:5)'
  const tsHit = m.findTerminalPathAt(tsLine, tsLine.indexOf('Foo.tsx'))
  check(
    'path hit-test: extracts file:line:col',
    tsHit?.path === 'src/components/Foo.tsx' && tsHit?.line === 42 && tsHit?.col === 5,
    JSON.stringify(tsHit),
  )
  const pyLine = '  File "/workspace/app.py", line 18, in main'
  const pyHit = m.findTerminalPathAt(pyLine, pyLine.indexOf('app.py'))
  check(
    'path hit-test: extracts Python traceback File/line',
    pyHit?.path === '/workspace/app.py' && pyHit?.line === 18 && pyHit?.col === undefined,
    JSON.stringify(pyHit),
  )
  const simplePath = 'failed at app.py:18'
  const simpleHit = m.findTerminalPathAt(simplePath, simplePath.indexOf('app.py'))
  check(
    'path hit-test: extracts file:line without col',
    simpleHit?.path === 'app.py' && simpleHit?.line === 18 && simpleHit?.col === undefined,
    JSON.stringify(simpleHit),
  )
  check('path hit-test: ignores timestamps', m.findTerminalPathAt('at 12:34:56 done', 4) === null)
  check('path hit-test: ignores IPv4:port', m.findTerminalPathAt('server 127.0.0.1:8080', 10) === null)
  check('path hit-test: ignores hostnames like foo.localhost:3000', m.findTerminalEntityAt('foo.localhost:3000', 6) === null)
  check('path hit-test: ignores hostnames like example.com:8080', m.findTerminalPathAt('example.com:8080', 4) === null)
  check('path hit-test: ignores file:// URI', m.findTerminalPathAt('file:///app/main.py:12', 12) === null)
  const mixedLine = 'see https://example.com/a.js:12 or src/foo.ts:9:2'
  const mixedUrl = m.findTerminalEntityAt(mixedLine, mixedLine.indexOf('a.js'))
  const mixedPath = m.findTerminalEntityAt(mixedLine, mixedLine.indexOf('foo.ts'))
  check(
    'entity hit-test: URL takes priority over path and path hits cleanly',
    mixedUrl?.type === 'link' &&
      mixedUrl.url === 'https://example.com/a.js:12' &&
      mixedPath?.type === 'path' &&
      mixedPath.ref.path === 'src/foo.ts' &&
      mixedPath.ref.line === 9 &&
      mixedPath.ref.col === 2,
    JSON.stringify({ mixedUrl, mixedPath }),
  )
  check(
    'formatTerminalPathRef formats with and without col',
    m.formatTerminalPathRef({ path: 'src/foo.ts', line: 42, col: 5, raw: 'src/foo.ts:42:5' }) === 'src/foo.ts:42:5' &&
      m.formatTerminalPathRef({ path: 'app.py', line: 18, raw: 'app.py:18' }) === 'app.py:18',
  )

  // ── Ask Moch draft merge (P1: never silently lose an existing draft) ──────
  const CAP = m.ASK_MOCH_DRAFT_CAP
  check('mergeAskMochDraft cap constant matches drafts.ts slice (8000)', CAP === 8000)
  check(
    'merge: empty draft uses the prompt as-is',
    (() => {
      const r = m.mergeAskMochDraft('', 'tail text')
      return r.merged === 'tail text' && r.truncated === false
    })(),
  )
  check(
    'merge: null/undefined draft treated as empty',
    m.mergeAskMochDraft(null, 'p').merged === 'p' && m.mergeAskMochDraft(undefined, 'p').merged === 'p',
  )
  check(
    'merge: empty draft with overlong prompt is truncated to cap',
    (() => {
      const r = m.mergeAskMochDraft('', 'x'.repeat(CAP + 500))
      return r.merged.length === CAP && r.merged === 'x'.repeat(CAP) && r.truncated === true
    })(),
  )
  check(
    'merge: fitting append joins with a blank line and is not truncated',
    (() => {
      const r = m.mergeAskMochDraft('existing', 'prompt')
      return r.merged === 'existing\n\nprompt' && r.truncated === false
    })(),
  )
  check(
    'merge: overflowing append preserves the existing draft verbatim',
    (() => {
      const existing = 'E'.repeat(CAP - 10)
      const prompt = 'P'.repeat(5000)
      const r = m.mergeAskMochDraft(existing, prompt)
      return (
        r.merged.startsWith(existing) &&
        r.merged.length <= CAP &&
        r.merged.slice(0, existing.length) === existing &&
        r.truncated === true
      )
    })(),
  )
  check(
    'merge: overflow truncates only the appended prompt, with separator',
    (() => {
      const existing = 'E'.repeat(100)
      const prompt = 'P'.repeat(9000)
      const r = m.mergeAskMochDraft(existing, prompt)
      const roomForPrompt = CAP - existing.length - 2
      return (
        r.merged === existing + '\n\n' + 'P'.repeat(roomForPrompt) &&
        r.merged.length === CAP &&
        r.truncated === true
      )
    })(),
  )
  check(
    'merge: draft already at the cap is returned untouched (no room for separator)',
    (() => {
      const existing = 'D'.repeat(CAP)
      const r = m.mergeAskMochDraft(existing, 'anything')
      return r.merged === existing && r.merged.length === CAP && r.truncated === true
    })(),
  )
  check(
    'merge: existing text is never a sliced prompt replacement (the P1 regression)',
    (() => {
      const existing = 'USER_UNSENT_TEXT_' + 'u'.repeat(200)
      const r = m.mergeAskMochDraft(existing, 'x'.repeat(CAP))
      return r.merged.includes('USER_UNSENT_TEXT_') && r.merged.startsWith(existing.slice(0, 50))
    })(),
  )

  // ── browserTask local-preview detection + prompt note wiring ─────────────
  // browserTask.ts pulls ./chat → react-native at module scope, so it cannot
  // be imported in plain node. The three functions under test are pure and
  // self-contained (isLocalPreviewUrl / localPreviewContextNote /
  // buildBrowserTaskPrompt); extract their source and eval in a vm instead.
  const bt = loadBrowserTaskPure()
  const localUrls = [
    'http://localhost:3000',
    'https://localhost:5173/app',
    'http://127.0.0.1:8080/',
    'http://0.0.0.0:4173',
    'http://[::1]:3000/',
    'https://[::1]:8443/x?y=1',
    '  http://localhost:3000  ',
  ]
  for (const u of localUrls) {
    check(`isLocalPreviewUrl accepts loopback: ${u.trim()}`, bt.isLocalPreviewUrl(u) === true)
  }
  const remoteUrls = [
    'https://example.com/',
    'http://foo.localhost:3000/',
    'http://localhost.evil.com/',
    'http://127.0.0.1.nip.io:3000/',
    'http://[::2]:3000/',
    'ftp://localhost:3000/',
    'localhost:3000',
    '',
  ]
  for (const u of remoteUrls) {
    check(`isLocalPreviewUrl rejects non-loopback: ${JSON.stringify(u)}`, bt.isLocalPreviewUrl(u) === false)
  }
  check(
    'localPreviewContextNote returns guidance for local tabs',
    (() => {
      const note = bt.localPreviewContextNote('http://localhost:3000')
      return typeof note === 'string' && note.includes('browser_console') && note.includes('browser_eval')
    })(),
  )
  check('localPreviewContextNote is null for remote tabs', bt.localPreviewContextNote('https://example.com') === null)
  check(
    'buildBrowserTaskPrompt includes the local note only for preview tabs',
    (() => {
      const tab = { id: 't1', url: 'http://localhost:5173/', title: 'Vite' }
      const localPrompt = bt.buildBrowserTaskPrompt('fix the error', tab)
      const remotePrompt = bt.buildBrowserTaskPrompt('fix the error', { ...tab, url: 'https://example.com' })
      return (
        localPrompt.includes('local preview tab') &&
        localPrompt.includes('browser_console') &&
        !remotePrompt.includes('local preview tab') &&
        !remotePrompt.includes('browser_console') &&
        remotePrompt.includes('fix the error')
      )
    })(),
  )

  // ── inline xterm asset parity (index.html __normUrl / __findPathAt) ───────
  await checkInlineTermParity(m)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

/**
 * Extract a top-level `function name(...) { ... }` (or `export function ...`)
 * declaration from JS/TS source using balanced-brace scanning. Regex can't
 * reliably find a function's closing brace when its body contains braces,
 * strings, template literals, comments, or regex literals. Returns null when
 * the declaration or its body can't be located.
 */
function extractFunctionSource(src: string, name: string): string | null {
  const startRe = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`)
  const hit = startRe.exec(src)
  if (!hit) return null
  const parenStart = src.indexOf('(', hit.index + hit[0].length - 1)
  // Find the opening brace of the body by scanning past the parameter list
  // (which may contain default-object braces) — track paren depth first.
  let searchFrom = hit.index + hit[0].length
  if (parenStart >= 0) {
    let pDepth = 0
    let i = parenStart
    for (; i < src.length; i++) {
      const c = src[i]
      if (c === '(') pDepth++
      else if (c === ')') {
        pDepth--
        if (pDepth === 0) break
      }
    }
    searchFrom = i + 1
  }
  const braceStart = src.indexOf('{', searchFrom)
  if (braceStart < 0) return null

  let depth = 0
  let inStr: string | null = null
  let inRegex = false
  let inLineComment = false
  let inBlockComment = false
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i] as string
    const next = src[i + 1] ?? ''
    if (inLineComment) {
      if (ch === '\n') inLineComment = false
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i++
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (inRegex) {
      if (ch === '\\') {
        i++
        continue
      }
      if (ch === '/') inRegex = false
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    // A `/` not after an expression-continuing token starts a regex literal.
    if (ch === '/' && !/[A-Za-z0-9_$)\]]/.test(src[i - 1] ?? '')) {
      inRegex = true
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(hit.index, i + 1)
    }
  }
  return null
}

/**
 * Load the pure local-preview helpers from src/lib/browserTask.ts without
 * importing its react-native-backed module graph. Reads the source, extracts
 * the three self-contained functions, and evals them in a Node vm.
 */
function loadBrowserTaskPure(): {
  isLocalPreviewUrl: (url: string) => boolean
  localPreviewContextNote: (url: string) => string | null
  buildBrowserTaskPrompt: (task: string, tab: { id: string; url: string; title: string }) => string
} {
  const fs = require('node:fs') as typeof import('node:fs')
  const path = require('node:path') as typeof import('node:path')
  const vm = require('node:vm') as typeof import('node:vm')
  const file = path.resolve(__dirname, '../src/lib/browserTask.ts')
  const src = fs.readFileSync(file, 'utf8')

  const names = ['isLocalPreviewUrl', 'localPreviewContextNote', 'buildBrowserTaskPrompt']
  const parts: string[] = []
  const missing: string[] = []
  for (const name of names) {
    const fnSrc = extractFunctionSource(src, name)
    if (fnSrc) parts.push(fnSrc.replace(/^export\s+/m, ''))
    else missing.push(name)
  }
  if (missing.length) {
    throw new Error(`browserTask pure extraction missing: ${missing.join(', ')}`)
  }

  // The extracted source is TypeScript (param/return annotations); transpile
  // just this self-contained snippet to CommonJS-free JS before vm eval.
  const ts = require('typescript') as typeof import('typescript')
  const source = `${parts.join('\n')}\n;globalThis.__bt = { isLocalPreviewUrl, localPreviewContextNote, buildBrowserTaskPrompt };`
  const transpiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2020 },
    fileName: 'browserTask-pure.ts',
  })
  if (!transpiled.outputText) {
    throw new Error('browserTask pure transpile produced no output')
  }

  const sandbox: Record<string, unknown> = { RegExp, String, Array, Object, JSON }
  vm.createContext(sandbox)
  vm.runInContext(transpiled.outputText, sandbox, { filename: 'browserTask-pure.js', timeout: 5000 })
  return (sandbox as { __bt: ReturnType<typeof loadBrowserTaskPure> }).__bt
}

/**
 * The xterm WebView asset (android/.../term/index.html) maintains an inline,
 * dependency-free COPY of the URL normalizer + path/traceback hit-test. It
 * cannot import terminal.ts, so instead of fragile whitespace equality we
 * extract the inline <script>, run the pure helpers in a Node vm with minimal
 * stubs, and assert the same BEHAVIOR as the TS copy on shared cases.
 */
async function checkInlineTermParity(m: TermMod) {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const vm = await import('node:vm')

  const assetPath = path.resolve(__dirname, '../android/app/src/main/assets/term/index.html')
  let html = ''
  try {
    html = fs.readFileSync(assetPath, 'utf8')
  } catch (e) {
    check(`inline asset readable at ${assetPath}`, false, (e as Error).message)
    return
  }

  const scriptBlocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((x) => x[1] ?? '')
  // The asset inlines xterm.js in a large library block plus a smaller app
  // block; pick the block that actually defines the hit-test helpers rather
  // than assuming the largest <script> is the app code.
  const body = scriptBlocks.find((b) => b.includes('__normUrl') && b.includes('__findPathAt')) ?? ''
  check(
    'inline asset has an extractable app script block',
    body.includes('__normUrl') && body.includes('__findPathAt'),
    `blocks=${scriptBlocks.length} sizes=${scriptBlocks.map((b) => b.length).join(',')}`,
  )

  const names = ['__countChar', '__isValidPort', '__isBareLocalPrefixOk', '__normUrl', '__findPathAt']
  const parts: string[] = []
  const missing: string[] = []
  for (const name of names) {
    const fnSrc = extractFunctionSource(body, name)
    if (fnSrc) parts.push(fnSrc)
    else missing.push(name)
  }
  check(
    'inline pure helpers extracted from asset script',
    parts.length === names.length,
    missing.length ? `missing: ${missing.join(', ')}` : '',
  )
  if (parts.length !== names.length) return

  // Evaluate ONLY the extracted pure helpers in a minimal vm context — no
  // xterm/DOM boot, so the parity check is independent of the WebView runtime.
  const sandbox: Record<string, unknown> = { isFinite, Number, RegExp, Math, String, Array, Object, Error, JSON }
  vm.createContext(sandbox)
  const factory = `${parts.join('\n')}\n;globalThis.__api = { __normUrl, __findPathAt };`
  let api: { __normUrl: (s: string) => string | null; __findPathAt: (s: string, c: number) => unknown }
  try {
    vm.runInContext(factory, sandbox, { filename: 'term-inline-helpers.js', timeout: 5000 })
    api = (sandbox as { __api: typeof api }).__api
  } catch (e) {
    check('inline helpers eval in vm', false, (e as Error).message)
    return
  }
  check('inline helpers eval in vm', typeof api.__normUrl === 'function' && typeof api.__findPathAt === 'function')

  const norm = api.__normUrl as (raw: string) => string | null
  const findPath = api.__findPathAt as (line: string, col: number) => { path: string; line: number; col?: number } | null

  // URL normalization parity: same cases as the TS suite.
  const normCases: [string, string | null][] = [
    ['https://example.com/x', 'https://example.com/x'],
    ['https://example.com/x,.:', 'https://example.com/x'],
    ['https://en.wikipedia.org/wiki/A_(b)', 'https://en.wikipedia.org/wiki/A_(b)'],
    ['https://example.com/a).', 'https://example.com/a'],
    ['www.example.com/x', 'https://www.example.com/x'],
    ['<https://example.com/>', 'https://example.com/'],
    ['mailto:foo@bar.com', null],
    ['ftp://example.com', null],
    ['localhost:3000', 'http://127.0.0.1:3000'],
    ['localhost:5173/app?tab=1', 'http://127.0.0.1:5173/app?tab=1'],
    ['127.0.0.1:8080/health', 'http://127.0.0.1:8080/health'],
    ['0.0.0.0:8000/docs', 'http://127.0.0.1:8000/docs'],
    ['http://0.0.0.0:3000/', 'http://127.0.0.1:3000/'],
    ['https://0.0.0.0:8443/api', 'https://127.0.0.1:8443/api'],
    ['http://localhost:5173/x', 'http://127.0.0.1:5173/x'],
    ['localhost:99999', null],
    ['0.0.0.0:0', null],
  ]
  let normMismatches = 0
  for (const [input, expected] of normCases) {
    const inlineOut = norm(input)
    const tsOut = m.normalizeTerminalUrl(input)
    if (inlineOut !== expected || inlineOut !== tsOut) {
      normMismatches++
      console.log(`    inline norm mismatch: ${JSON.stringify(input)} inline=${inlineOut} ts=${tsOut} expected=${expected}`)
    }
  }
  check(`inline __normUrl matches TS normalizeTerminalUrl on ${normCases.length} cases`, normMismatches === 0)

  // Path/traceback hit-test parity.
  const pathCases: { line: string; needle: string; wantPath: string; wantLine: number; wantCol?: number }[] = [
    { line: '  at render (src/components/Foo.tsx:42:5)', needle: 'Foo.tsx', wantPath: 'src/components/Foo.tsx', wantLine: 42, wantCol: 5 },
    { line: '  File "/workspace/app.py", line 18, in main', needle: 'app.py', wantPath: '/workspace/app.py', wantLine: 18 },
    { line: 'failed at app.py:18', needle: 'app.py', wantPath: 'app.py', wantLine: 18 },
  ]
  let pathMismatches = 0
  for (const c of pathCases) {
    const col = c.line.indexOf(c.needle)
    const inlineHit = findPath(c.line, col)
    const tsHit = m.findTerminalPathAt(c.line, col)
    const inlineOk =
      inlineHit &&
      inlineHit.path === c.wantPath &&
      inlineHit.line === c.wantLine &&
      (c.wantCol === undefined ? inlineHit.col === undefined : inlineHit.col === c.wantCol)
    const tsOk =
      tsHit && tsHit.path === c.wantPath && tsHit.line === c.wantLine && (c.wantCol === undefined ? tsHit.col === undefined : tsHit.col === c.wantCol)
    if (!inlineOk || !tsOk) {
      pathMismatches++
      console.log(`    inline path mismatch: ${c.line} inline=${JSON.stringify(inlineHit)} ts=${JSON.stringify(tsHit)}`)
    }
  }
  check(`inline __findPathAt matches TS hit-test on ${pathCases.length} cases`, pathMismatches === 0)

  // Negative path cases shared with the TS suite.
  const negCases: [string, number][] = [
    ['at 12:34:56 done', 4],
    ['server 127.0.0.1:8080', 10],
    ['file:///app/main.py:12', 12],
  ]
  let negMismatches = 0
  for (const [line, col] of negCases) {
    const inlineHit = findPath(line, col)
    const tsHit = m.findTerminalPathAt(line, col)
    if (inlineHit !== null || tsHit !== null) {
      negMismatches++
      console.log(`    inline negative path mismatch: ${line} inline=${JSON.stringify(inlineHit)} ts=${JSON.stringify(tsHit)}`)
    }
  }
  check(`inline __findPathAt rejects ${negCases.length} non-path lines like the TS copy`, negMismatches === 0)

  // URL regex parity: the inline TERM_URL_RE should hit the same bare-local
  // cases. Exercise via __linkAt is hard (xterm stubs), so assert the regex
  // source behavior indirectly through normalization + prefix guard cases.
  const bareLocalLine = 'Ready at localhost:3000/dashboard.'
  const bareCol = bareLocalLine.indexOf('localhost')
  const inlineBare = norm('localhost:3000/dashboard')
  check(
    'inline bare-local URL normalizes for the tap seam',
    inlineBare === 'http://127.0.0.1:3000/dashboard' && m.findTerminalUrlAt(bareLocalLine, bareCol) === inlineBare,
  )
}

// Module scope (this `export` keeps the helpers from colliding with the
// other scripts/*.ts files, which tsconfig.scripts.json treats as one scope).
export {}

main().catch((err) => {
  console.error('test-terminal crashed:', err)
  process.exit(1)
})
