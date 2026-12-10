// Unit tests for the pure dial-transport and local-retry helpers
// (src/lib/dialTransport.ts, src/lib/transportGate.ts) — no gateway, no RN,
// no network. These were extracted from gateway.ts (tracker BH-000028)
// precisely so this surface could be pinned offline: gateway.ts itself loads
// AsyncStorage/SecureStore/react-native at module scope and cannot be imported
// in plain node.
type D = typeof import('../src/lib/dialTransport')
/** The dial-target shape (host/token/tls + the optional Moch `wsHost`). */
type DialTarget = import('../src/lib/dialTransport').DialTarget

let d: D

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  d = await import('../src/lib/dialTransport')
  const gate = await import('../src/lib/transportGate')
  const target = { host: '127.0.0.1:9119', token: 'sekret-token', tls: false }
  const targetTls = { host: 'box.tailnet.ts.net', token: 'sekret-token', tls: true }

  // ── fnv1a: change-detector hash for push-token fingerprints ───────────
  check('fnv1a empty string is the FNV offset basis', d.fnv1a('') === '811c9dc5')
  check('fnv1a matches the known 32-bit vector for "foobar"', d.fnv1a('foobar') === 'bf9cf968')
  check('fnv1a emits 8-char zero-padded lowercase hex', /^[0-9a-f]{8}$/.test(d.fnv1a('x')) && d.fnv1a('moch').length === 8)
  check('fnv1a is deterministic and input-sensitive', d.fnv1a('abc') === d.fnv1a('abc') && d.fnv1a('abc') !== d.fnv1a('abd'))

  // ── header-mode dial URL: token NEVER on the URL ───────────────────────
  check('header dial without a push token is the bare ws URL', d.buildDialUrl(target, 'headers', null, 'salt') === 'ws://127.0.0.1:9119/api/ws')
  check('header dial with tls uses wss', d.buildDialUrl(targetTls, 'headers', null, 'salt') === 'wss://box.tailnet.ts.net/api/ws')
  const fpUrl = d.buildDialUrl(target, 'headers', 'ExpoPushToken[abc]', 's4lt')
  check(
    'header dial with a push token carries only a fingerprint, never the token',
    fpUrl.startsWith('ws://127.0.0.1:9119/api/ws?pushfp=') && !fpUrl.includes('ExpoPushToken'),
    fpUrl,
  )
  check(
    'the fingerprint is fnv1a(salt + token) and changes with either',
    fpUrl.endsWith(d.fnv1a('s4lt' + 'ExpoPushToken[abc]')) &&
      d.buildDialUrl(target, 'headers', 'ExpoPushToken[abc]', 's4lt') !== d.buildDialUrl(target, 'headers', 'ExpoPushToken[abc]', 'OTHER') &&
      d.buildDialUrl(target, 'headers', 'ExpoPushToken[abc]', 's4lt') !== d.buildDialUrl(target, 'headers', 'ExpoPushToken[xyz]', 's4lt'),
  )

  // ── legacy query dial URL: the documented plaintext fallback ───────────
  check(
    'query dial URL-encodes the session token (legacy contract)',
    d.buildDialUrl(target, 'query', null, 'salt') === 'ws://127.0.0.1:9119/api/ws?token=sekret-token' &&
      d.buildDialUrl({ host: 'h', token: 'a b&c', tls: false }, 'query', null, 'salt').endsWith('token=a%20b%26c'),
  )
  check(
    'query dial appends an encoded push token when held',
    d.buildDialUrl(target, 'query', 'p+tok', 'salt') === 'ws://127.0.0.1:9119/api/ws?token=sekret-token&push=p%2Btok',
  )

  // ── upgrade headers ─────────────────────────────────────────────────────
  check(
    'dial headers carry the session token always, push token only when held',
    d.buildDialHeaders(target, null)['X-Hermes-Session-Token'] === 'sekret-token' && !('X-Hermes-Push-Token' in d.buildDialHeaders(target, null)) &&
      d.buildDialHeaders(target, 'ExpoPushToken[x]')['X-Hermes-Push-Token'] === 'ExpoPushToken[x]',
  )

  // ── handshake refusal detection ─────────────────────────────────────────
  check(
    'refusal matches pre-open closes/errors only — never timeouts',
    d.isHandshakeRefusal(new Error('socket closed during handshake')) === true &&
      d.isHandshakeRefusal(new Error('Error before open: 403')) === true &&
      d.isHandshakeRefusal(new Error('request timed out after 120s: prompt.submit')) === false &&
      d.isHandshakeRefusal(new Error('gateway not connected')) === false,
  )
  check('refusal detection accepts non-Error values', d.isHandshakeRefusal('WebSocket closed during handshake') === true && d.isHandshakeRefusal(null) === false)

  // ── redaction ───────────────────────────────────────────────────────────
  check(
    'redactedUrl never prints the token, keeps scheme+host',
    d.redactedUrl(target) === 'ws://127.0.0.1:9119/api/ws?token=***' &&
      d.redactedUrl(targetTls) === 'wss://box.tailnet.ts.net/api/ws?token=***' &&
      !d.redactedUrl({ ...target, token: '' } as typeof target & { token: string }).includes('sekret'),
  )

  // ── wsHost: the Moch gateway dial target (docs/RUST-GATEWAY.md §7) ──────
  // `wsHost` is a SEPARATE dial target — REST and the backend fingerprint
  // keep keying on `host`. Only the URL builders read it, as `wsHost ?? host`;
  // the checks above pin the exact URLs of a dial without one.
  const mochTarget: DialTarget = { ...target, wsHost: '127.0.0.1:9120' }
  check(
    'header dial with wsHost goes to the Moch gateway',
    d.buildDialUrl(mochTarget, 'headers', null, 'salt') === 'ws://127.0.0.1:9120/api/ws',
  )
  check(
    'query dial with wsHost goes to the Moch gateway',
    d.buildDialUrl(mochTarget, 'query', null, 'salt') === 'ws://127.0.0.1:9120/api/ws?token=sekret-token',
  )
  check(
    'a dial without wsHost (absent or explicitly undefined) keeps its exact URL — the fallback',
    d.buildDialUrl(target, 'headers', null, 'salt') === 'ws://127.0.0.1:9119/api/ws' &&
      d.buildDialUrl(target, 'query', null, 'salt') === 'ws://127.0.0.1:9119/api/ws?token=sekret-token' &&
      d.buildDialUrl({ ...target, wsHost: undefined }, 'headers', null, 'salt') === 'ws://127.0.0.1:9119/api/ws' &&
      d.buildDialUrl({ ...target, wsHost: undefined }, 'query', null, 'salt') === 'ws://127.0.0.1:9119/api/ws?token=sekret-token',
  )
  check(
    'redactedUrl with wsHost names the Moch gateway and still hides the token',
    d.redactedUrl(mochTarget) === 'ws://127.0.0.1:9120/api/ws?token=***',
  )

  // ── mochWsHost: live runtime info → dial host, or the fallback ──────────
  // Every branch: no info at all, not ready, port missing / wrong type / not
  // positive. Only "ready AND a positive numeric port" yields a dial host.
  const noMoch: Array<[string, Parameters<typeof d.mochWsHost>[0]]> = [
    ['undefined', undefined],
    ['null', null],
    ['{}', {}],
    ['{ mochPort: 9120 }', { mochPort: 9120 }],
    ['{ mochReady: true }', { mochReady: true }],
    ['{ mochPort: 0, mochReady: true }', { mochPort: 0, mochReady: true }],
    ['{ mochPort: null, mochReady: true }', { mochPort: null, mochReady: true }],
    ['{ mochPort: 9120, mochReady: false }', { mochPort: 9120, mochReady: false }],
    ["{ mochPort: '9120', mochReady: true }", { mochPort: '9120', mochReady: true }],
    ["{ mochPort: 9120, mochReady: 'true' }", { mochPort: 9120, mochReady: 'true' }],
  ]
  for (const [label, gw] of noMoch) check(`mochWsHost(${label}) is undefined — no wsHost, dial Hermes directly`, d.mochWsHost(gw) === undefined)
  check(
    'mochWsHost is 127.0.0.1:<mochPort> exactly when the gateway is ready on a positive port',
    d.mochWsHost({ mochPort: 9120, mochReady: true }) === '127.0.0.1:9120',
  )

  // ── withWsHost: the live value replaces a stale one on every dial ───────
  const fresh: DialTarget = { ...target }
  const set = d.withWsHost(fresh, '127.0.0.1:9120')
  check('withWsHost sets wsHost on a config that had none', set.wsHost === '127.0.0.1:9120' && 'wsHost' in set)
  check(
    'withWsHost leaves the input untouched when setting',
    !('wsHost' in fresh) && set !== fresh && set.host === fresh.host && set.token === fresh.token,
  )
  const stale: DialTarget = { ...target, wsHost: '127.0.0.1:9999' }
  const replaced = d.withWsHost(stale, '127.0.0.1:9120')
  check(
    'withWsHost replaces an existing wsHost and keeps the rest of the config',
    replaced.wsHost === '127.0.0.1:9120' && replaced.host === '127.0.0.1:9119' && replaced.token === 'sekret-token' && replaced.tls === false,
  )
  const removed = d.withWsHost(stale, undefined)
  check(
    'withWsHost removes the property entirely when the live value is undefined',
    !('wsHost' in removed) && removed.wsHost === undefined && removed.host === '127.0.0.1:9119',
  )
  check(
    'withWsHost never mutates its input, whichever way it goes',
    stale.wsHost === '127.0.0.1:9999' && 'wsHost' in stale && replaced !== stale && removed !== stale,
  )

  // ── sanitizeWsHost: validateConfig keeps wsHost only when loopback ──────
  check('sanitizeWsHost keeps a loopback wsHost', d.sanitizeWsHost('127.0.0.1:9120') === '127.0.0.1:9120')
  check(
    'sanitizeWsHost drops a non-loopback wsHost and undefined',
    d.sanitizeWsHost('box.tailnet.ts.net:443') === undefined && d.sanitizeWsHost(undefined) === undefined,
  )

  // The dial() sequence, composed from the pure helpers (gateway.ts itself
  // cannot load in plain node): whatever an earlier dial left on the config,
  // the LIVE info decides the next one — replaced while the Moch gateway is
  // up, gone when the runtime is older or the gateway is not ready.
  const nextUp = d.withWsHost(stale, d.mochWsHost({ mochPort: 9121, mochReady: true }))
  const nextDown = d.withWsHost(stale, d.mochWsHost({ mochPort: 9121, mochReady: false }))
  const nextOldRuntime = d.withWsHost(stale, d.mochWsHost(null))
  check('a stale wsHost is replaced by the live port on the next dial', nextUp.wsHost === '127.0.0.1:9121')
  check(
    'a stale wsHost is removed when the gateway is not ready or the runtime is older',
    !('wsHost' in nextDown) && !('wsHost' in nextOldRuntime),
  )
  check(
    'the fallback config dials host exactly as before',
    d.buildDialUrl(nextDown, 'headers', null, 'salt') === 'ws://127.0.0.1:9119/api/ws' &&
      d.buildDialUrl(nextOldRuntime, 'query', null, 'salt') === 'ws://127.0.0.1:9119/api/ws?token=sekret-token' &&
      d.redactedUrl(nextDown) === 'ws://127.0.0.1:9119/api/ws?token=***',
  )

  // ── wsHost validation: only a real loopback port is a dial target ──────
  // A port no socket can dial must fall back to `host`, not fail the dial.
  const badPorts: Array<[string, unknown]> = [
    ['NaN', NaN],
    ['-1', -1],
    ['Infinity', Infinity],
    ['9120.5', 9120.5],
    ['65536', 65536],
    ['70000', 70000],
  ]
  for (const [label, mochPort] of badPorts) {
    check(`mochWsHost refuses a port that is ${label}`, d.mochWsHost({ mochPort, mochReady: true }) === undefined)
  }
  check(
    'mochWsHost accepts the first and the last real port',
    d.mochWsHost({ mochPort: 1, mochReady: true }) === '127.0.0.1:1' &&
      d.mochWsHost({ mochPort: 65535, mochReady: true }) === '127.0.0.1:65535',
  )
  check(
    'sanitizeWsHost returns the normalized host',
    d.sanitizeWsHost('http://127.0.0.1:9120/foo') === '127.0.0.1:9120' &&
      d.sanitizeWsHost(' 127.0.0.1:9120 ') === '127.0.0.1:9120',
  )
  for (const bad of ['127.0.0.1:70000', '127.0.0.1:0', '127.0.0.1:9120.5', '127.0.0.1', 'box.tailnet.ts.net:443', '']) {
    check(`sanitizeWsHost drops ${JSON.stringify(bad)}`, d.sanitizeWsHost(bad) === undefined)
  }
  check(
    'an unusable port falls back to host instead of failing the dial',
    (() => {
      const cfg = d.withWsHost({ ...target, wsHost: '127.0.0.1:9999' }, d.mochWsHost({ mochPort: 70000, mochReady: true }))
      const kept = d.sanitizeWsHost(cfg.wsHost)
      return kept === undefined && d.buildDialUrl({ ...cfg, ...(kept ? { wsHost: kept } : {}) }, 'headers', null, 'salt') === 'ws://127.0.0.1:9119/api/ws'
    })(),
  )

  // ── local-only retry host gate ───────────────────────────────────────────
  const loopback = [
    '127.0.0.1', '127.0.0.1:9119', 'localhost', 'LOCALHOST:9119',
    '[::1]', '[::1]:9119', 'http://127.0.0.1:9119/api/ws',
  ]
  const nonLoopback = [
    '192.168.1.10:9119', '10.0.0.5:9119', '172.16.0.1', '8.8.8.8:443',
    'gateway.example.com:443', 'myserver.tailnet.ts.net', '::1', '[2606:4700::6810]:443',
    '127.0.0.1.example.com', 'localhost.example.com',
  ]
  for (const h of loopback) check(`isLoopbackHost(${h})`, gate.isLoopbackHost(h) === true)
  for (const h of nonLoopback) check(`!isLoopbackHost(${h})`, gate.isLoopbackHost(h) === false)
  check('invalid saved host is not retryable', gate.isLoopbackHost('not a host') === false)

  // ── foreground recovery decision (boot backgrounded / half-open) ────────
  check(
    'foreground resumes local boot when connectThisPhone timed out while backgrounded',
    d.decideForegroundAction({
      manualClose: false,
      wantConnection: false,
      wantLocalBoot: true,
      connectionState: 'idle',
      bootConnectInFlight: false,
    }) === 'resume-boot',
  )
  check(
    'foreground does not spawn duplicate boot connect while one is already in flight',
    d.decideForegroundAction({
      manualClose: false,
      wantConnection: false,
      wantLocalBoot: true,
      connectionState: 'idle',
      bootConnectInFlight: true,
    }) === 'none',
  )
  check(
    'foreground retries dial if stalled inside embedded wait loop during dial()',
    d.decideForegroundAction({
      manualClose: false,
      wantConnection: true,
      wantLocalBoot: true,
      connectionState: 'connecting',
      bootConnectInFlight: false,
      dialWaitInFlight: true,
    }) === 'retry-dial',
  )
  check(
    'foreground respects manualClose even when wantLocalBoot was set earlier',
    d.decideForegroundAction({
      manualClose: true,
      wantConnection: false,
      wantLocalBoot: true,
      connectionState: 'idle',
      bootConnectInFlight: false,
    }) === 'none',
  )
  check(
    'foreground probes open socket and retries closed/error sockets',
    d.decideForegroundAction({
      manualClose: false,
      wantConnection: true,
      wantLocalBoot: false,
      connectionState: 'open',
      bootConnectInFlight: false,
    }) === 'probe-open' &&
      d.decideForegroundAction({
        manualClose: false,
        wantConnection: true,
        wantLocalBoot: false,
        connectionState: 'closed',
        bootConnectInFlight: false,
      }) === 'retry-dial',
  )

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

// Module scope (this `export` keeps the helpers from colliding with the
// other scripts/*.ts files, which tsconfig.scripts.json treats as one scope).
export {}

main().catch((err) => {
  console.error('test-gateway-logic crashed:', err)
  process.exit(1)
})
