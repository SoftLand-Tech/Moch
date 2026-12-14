/**
 * Regression tests for OpenCode auto-install (`ensureOpencodeInstalled`,
 * `ocEnsureServer`, `ocModelsOneShot`, and `runOneShotTurn`) — plus pins for
 * the Alpine/glibc download variant per guest distro and the apk package
 * catalogue mapping for the default selection.
 *
 * Run: cd app && npx tsx scripts/test-opencode-auto-install.ts
 */

import { createRequire } from 'node:module'
import ws from 'ws'

export {}

const require = createRequire(import.meta.url)
const Module = require('node:module') as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}

const asyncStorageBacking = new Map<string, string>()
const asyncStorageMock = {
  getItem: async (k: string) => asyncStorageBacking.get(k) ?? null,
  setItem: async (k: string, v: string) => void asyncStorageBacking.set(k, v),
  removeItem: async (k: string) => void asyncStorageBacking.delete(k),
  multiGet: async (keys: string[]) => keys.map((k) => [k, asyncStorageBacking.get(k) ?? null]),
  multiSet: async (pairs: [string, string][]) => {
    for (const [k, v] of pairs) asyncStorageBacking.set(k, v)
  },
}

interface GuestState {
  bootstrapped: boolean
  rootfsExists: boolean
  tmpExists: boolean
  tarballExists: boolean
  opencodeInstalled: boolean
  bootstrapOk: boolean
  /** status().reinstallReplaces — what the guest would do on reinstall. */
  reinstallReplaces: boolean
  bootstrapSteps: string
  bootstrapCalls: number
  /** Distro ids passed to linuxBootstrap, in order (fallback pinning). */
  bootstrapDistroCalls: string[]
  /** When true, the mocked bridge rejects 'alpine' like a pre-Alpine native. */
  rejectAlpineDistro: boolean
  downloadCalls: number
  downloadShouldFail: boolean
  /** PRETTY_NAME the mocked linuxStatus reports (the runtime never returns ids). */
  distroName: string
  /** URL the last createDownloadTask was called with (variant pinning). */
  lastDownloadUrl: string
  downloadGate: Promise<void> | null
  downloadGateResolve: (() => void) | null
  bootstrapGate: Promise<void> | null
  bootstrapGateResolve: (() => void) | null
  execCalls: string[]
  termProbeCalls: number
  termWrites: string[]
}

const state: GuestState = {
  bootstrapped: false,
  rootfsExists: false,
  tmpExists: false,
  tarballExists: false,
  opencodeInstalled: false,
  bootstrapOk: true,
  reinstallReplaces: false,
  bootstrapSteps: '',
  bootstrapCalls: 0,
  bootstrapDistroCalls: [],
  rejectAlpineDistro: false,
  downloadCalls: 0,
  downloadShouldFail: false,
  distroName: 'Ubuntu 24.04.4 LTS',
  lastDownloadUrl: '',
  downloadGate: null,
  downloadGateResolve: null,
  bootstrapGate: null,
  bootstrapGateResolve: null,
  execCalls: [],
  termProbeCalls: 0,
  termWrites: [],
}

function resetState(overrides?: Partial<GuestState>) {
  state.bootstrapped = false
  state.rootfsExists = false
  state.tmpExists = false
  state.tarballExists = false
  state.opencodeInstalled = false
  state.bootstrapOk = true
  state.reinstallReplaces = false
  state.bootstrapSteps = ''
  state.bootstrapCalls = 0
  state.bootstrapDistroCalls = []
  state.rejectAlpineDistro = false
  state.downloadCalls = 0
  state.downloadShouldFail = false
  state.distroName = 'Ubuntu 24.04.4 LTS'
  state.lastDownloadUrl = ''
  state.downloadGate = null
  state.downloadGateResolve = null
  state.bootstrapGate = null
  state.bootstrapGateResolve = null
  state.execCalls = []
  state.termProbeCalls = 0
  state.termWrites = []
  // The OpenCode launch decision reads the time of the last typed launch.
  asyncStorageBacking.delete('hermes.opencode.lastLaunch.v1')
  if (overrides) Object.assign(state, overrides)
}

class MockDirectory {
  path: string
  constructor(parent: string | MockDirectory, name: string) {
    const base = typeof parent === 'string' ? parent : parent.path
    this.path = `${base.replace(/\/$/, '')}/${name}`
  }
  get exists(): boolean {
    if (this.path.endsWith('/.hermes/linux/rootfs')) return state.rootfsExists
    if (this.path.endsWith('/.hermes/linux/rootfs/tmp')) return state.rootfsExists && state.tmpExists
    return true
  }
}

class MockFile {
  path: string
  constructor(parent: string | MockDirectory, name: string) {
    const base = typeof parent === 'string' ? parent : parent.path
    this.path = `${base.replace(/\/$/, '')}/${name}`
  }
  get exists(): boolean {
    return state.tarballExists
  }
  delete(): void {
    state.tarballExists = false
  }
  static createDownloadTask(
    url: string,
    dest: MockFile,
    opts?: { onProgress?: (p: { bytesWritten: number; totalBytes: number }) => void },
  ) {
    state.lastDownloadUrl = url
    return {
      async downloadAsync() {
        state.downloadCalls++
        if (state.downloadGate) await state.downloadGate
        if (state.downloadShouldFail) throw new Error('network error')
        opts?.onProgress?.({ bytesWritten: 50, totalBytes: 100 })
        opts?.onProgress?.({ bytesWritten: 100, totalBytes: 100 })
        state.tarballExists = true
        return dest
      },
    }
  }
}

let mockGatewayInfo: Record<string, unknown> | null = null

const origLoad = Module._load
Module._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'react-native') {
    return {
      Platform: { OS: 'android', select: (m: Record<string, unknown>) => m.android ?? m.default },
      AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
      NativeModules: {
        HermesBridge: {
          getGateway: async () => mockGatewayInfo,
          status: async () => ({ ready: true }),
          linuxStatus: async () => ({
            bootstrapped: state.bootstrapped,
            sizeMb: state.bootstrapped ? 120 : 0,
            // The runtime reports the PRETTY_NAME from /etc/os-release, never
            // a bootstrap id — keep the mock honest about that shape. With no
            // rootfs it reports null, which the Android bridge turns into a
            // real null (it used to be the string "null").
            distro: state.rootfsExists || state.bootstrapped ? state.distroName : null,
            // An interrupted reset leaves a tree without bin/proot: status
            // reports bootstrapped:false while a rootfs is still on disk.
            guestTree: state.rootfsExists,
            reinstallReplaces: state.reinstallReplaces,
          }),
          linuxBootstrap: async (distro: string) => {
            state.bootstrapCalls++
            state.bootstrapDistroCalls.push(distro)
            if (state.rejectAlpineDistro && distro === 'alpine') {
              // A pre-Alpine native: unknown distro, nothing installed.
              return { ok: false, steps: '[]', error: 'unsupported distro: alpine' }
            }
            if (state.bootstrapGate) await state.bootstrapGate
            if (state.bootstrapOk) {
              state.bootstrapped = true
              state.rootfsExists = true
              state.tmpExists = true
            }
            return { ok: state.bootstrapOk, steps: state.bootstrapSteps }
          },
          linuxExec: async (cmd: string, _timeoutSec: number | null) => {
            state.execCalls.push(cmd)
            if (cmd.includes('command -v opencode')) {
              return state.opencodeInstalled
                ? { ok: true, stdout: '2.3.0\n', stderr: '', error: '' }
                : { ok: false, stdout: '', stderr: '', error: '' }
            }
            if (cmd.includes('tar xzf /tmp/opencode-arm64.tgz')) {
              if (!state.tarballExists) {
                return { ok: false, stdout: '', stderr: 'tarball missing', error: 'tarball missing' }
              }
              state.tarballExists = false
              state.opencodeInstalled = true
              return { ok: true, stdout: '2.3.0\n', stderr: '', error: '' }
            }
            if (cmd.includes('opencode models')) {
              if (!state.opencodeInstalled) {
                return { ok: false, stdout: '', stderr: 'opencode: command not found', error: '' }
              }
              return { ok: true, stdout: 'opencode/big-pickle\n', stderr: '', error: '' }
            }
            if (cmd.includes('opencode run')) {
              if (!state.opencodeInstalled) {
                return { ok: false, stdout: '', stderr: 'opencode: command not found', error: '' }
              }
              return {
                ok: true,
                stdout: JSON.stringify({
                  sessionID: 'ses_oneshot_1',
                  part: { type: 'text', text: 'Hello from auto-installed opencode!' },
                }),
                stderr: '',
                error: '',
              }
            }
            return { ok: true, stdout: '', stderr: '', error: '' }
          },
          linuxTermProbe: async () => {
            state.termProbeCalls++
            return { pty: true, guest: true, shell: true }
          },
          linuxTermStart: async () => ({ ok: true, alreadyRunning: true }),
          linuxTermWrite: async (dataB64: string) => {
            state.termWrites.push(Buffer.from(dataB64, 'base64').toString('utf8'))
            return true
          },
        },
      },
      NativeEventEmitter: class {
        addListener() {
          return { remove: () => {} }
        }
      },
    }
  }
  if (request === '@react-native-async-storage/async-storage') {
    return { default: asyncStorageMock, ...asyncStorageMock }
  }
  if (request === 'expo-file-system') {
    return {
      Directory: MockDirectory,
      File: MockFile,
      Paths: { document: '/data/user/0/ai.moch/files' },
    }
  }
  if (request === 'expo/fetch') {
    return { fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args) }
  }
  if (request === '@react-native-community/netinfo') {
    return {
      default: { addEventListener: () => () => {}, fetch: async () => ({ isConnected: true }) },
      addEventListener: () => () => {},
      fetch: async () => ({ isConnected: true }),
    }
  }
  if (
    request === 'expo' ||
    request.startsWith('expo-') ||
    request.startsWith('expo/')
  ) {
    return new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === '__esModule') return true
          if (prop === 'default') return {}
          if (prop === 'EventEmitter' || prop === 'NativeModule') return class {}
          return () => Promise.resolve(undefined)
        },
      },
    )
  }
  return origLoad.call(this, request, parent, isMain)
}

if (!(globalThis as Record<string, unknown>).WebSocket) {
  const WsCtor = (ws as unknown as { WebSocket?: unknown }).WebSocket ?? ws
  ;(globalThis as Record<string, unknown>).WebSocket = WsCtor
}
if (!globalThis.window) {
  ;(globalThis as unknown as Record<string, unknown>).window = globalThis
}
;(globalThis as Record<string, unknown>).__DEV__ = false

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

const READY = {
  type: 'gateway.ready',
  payload: { heartbeat: true, change_events: true, replay_epoch: 'oc-autoinstall-1', skin: {} },
}

async function startMockGateway(
  handlers: Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>,
) {
  const WebSocketServerImpl = ((ws as unknown as Record<string, unknown>).WebSocketServer ??
    (ws as unknown as Record<string, unknown>).Server) as typeof import('ws').WebSocketServer
  const wss = new WebSocketServerImpl({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((r) => wss.once('listening', () => r()))
  const port = (wss.address() as { port: number }).port
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = []

  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: READY }))
    socket.on('message', async (raw) => {
      const msg = JSON.parse(String(raw)) as { id?: string | number; method?: string; params?: Record<string, unknown> }
      if (!msg.method) return
      if (msg.method === 'client.capabilities') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { server_requests: [] } }))
        return
      }
      const params = msg.params ?? {}
      rpcCalls.push({ method: msg.method, params })
      const handler = handlers[msg.method]
      if (!handler) {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }))
        return
      }
      try {
        const result = await handler(params)
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }))
      } catch (err) {
        socket.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          }),
        )
      }
    })
  })

  return {
    port,
    host: `127.0.0.1:${port}`,
    rpcCalls,
    async close() {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((r) => wss.close(() => r()))
    },
  }
}

async function main() {
  const thinker = await import('../src/lib/thinker')
  const ocClient = await import('../src/lib/opencodeClient')
  const ocChat = await import('../src/lib/opencodeChat')
  const gateway = await import('../src/lib/gateway')
  const packages = await import('../src/lib/linuxPackages')
  const distros = await import('../src/lib/linuxDistro')

  // ── 0b. Pin distroIdFromName: status distros are PRETTY_NAMEs ────────────
  {
    check(
      'distroIdFromName maps PRETTY_NAMEs (and ids) back to bootstrap ids',
      distros.distroIdFromName('Alpine Linux v3.22') === 'alpine' &&
        distros.distroIdFromName('alpine') === 'alpine' &&
        distros.distroIdFromName('Ubuntu 24.04.4 LTS') === 'ubuntu-24.04' &&
        distros.distroIdFromName('Debian GNU/Linux 12 (bookworm)') === 'debian-12',
      [
        distros.distroIdFromName('Alpine Linux v3.22'),
        distros.distroIdFromName('Ubuntu 24.04.4 LTS'),
        distros.distroIdFromName('Debian GNU/Linux 12 (bookworm)'),
      ].join(' '),
    )
  }

  // ── 0b2. A status with no guest must not read as Ubuntu ──────────────────
  {
    // The Android bridge historically stringified a JSON null distro as the
    // literal "null"; mapping that to ubuntu-24.04 turned a failed Alpine
    // install into an Ubuntu download on the next tap.
    check(
      'distroIdFromName never turns an empty status into Ubuntu',
      distros.distroIdFromName(null) === distros.DEFAULT_DISTRO &&
        distros.distroIdFromName(undefined) === distros.DEFAULT_DISTRO &&
        distros.distroIdFromName('') === distros.DEFAULT_DISTRO &&
        distros.distroIdFromName('null') === distros.DEFAULT_DISTRO &&
        distros.distroIdFromName('undefined') === distros.DEFAULT_DISTRO &&
        distros.distroIdFromName('Ubuntu 24.04.4 LTS') === 'ubuntu-24.04',
      [
        distros.distroIdFromName(null),
        distros.distroIdFromName('null'),
        distros.distroIdFromName('Ubuntu 24.04.4 LTS'),
      ].join(' '),
    )
  }

  // ── 0. Pin the apk catalogue mapping for the default selection ───────────
  // The wizard's default selection must resolve to the Alpine spellings
  // (build-base, py3-virtualenv, …), never the apt ones — Alpine is the
  // default guest and has no apt. Pure-function pins, same spirit as
  // test-install-watcher.ts pinning the watcher shell.
  {
    const defaults = packages.defaultsPackageIds()
    const apk = packages.apkCommand(defaults) ?? ''
    const apt = packages.aptCommand(defaults) ?? ''
    check(
      'defaultsPackageIds is non-empty',
      defaults.length > 0,
      JSON.stringify(defaults),
    )
    check(
      'apkCommand(defaults) uses the Alpine spellings (build-base, py3-virtualenv, sqlite)',
      apk.includes('build-base') && apk.includes('py3-virtualenv') && apk.includes('sqlite'),
      apk,
    )
    check(
      'apkCommand(defaults) never leaks apt-only spellings (build-essential, python3-venv)',
      !/\bbuild-essential\b/.test(apk) && !/\bpython3-venv\b/.test(apk),
      apk,
    )
    check(
      'aptCommand(defaults) still uses the apt spellings (build-essential, python3-venv)',
      apt.includes('build-essential') && apt.includes('python3-venv'),
      apt,
    )
  }

  // ── 1. Already installed -> succeeds immediately without download ────────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: true })
  {
    const stages: string[] = []
    const r = await thinker.ensureOpencodeInstalled({
      onStage: (s) => stages.push(s),
    })
    check(
      'ensureOpencodeInstalled succeeds immediately when already installed',
      r.ok && r.stdout === 'installed' && state.downloadCalls === 0 && state.bootstrapCalls === 0 && stages.length === 0,
      `r=${JSON.stringify(r)} downloads=${state.downloadCalls} stages=${JSON.stringify(stages)}`,
    )
  }

  // ── 2. Guest bootstrapped, opencode missing -> downloads & installs ──────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    const events: Array<[string, number | undefined]> = []
    const r = await thinker.ensureOpencodeInstalled({
      onStage: (s, pct) => events.push([s, pct]),
    })
    check(
      'ensureOpencodeInstalled downloads & installs when guest is bootstrapped and opencode is missing',
      r.ok &&
        state.bootstrapCalls === 0 &&
        state.downloadCalls === 1 &&
        state.opencodeInstalled &&
        events[0]?.[0] === 'downloading' &&
        events.some(([s, pct]) => s === 'downloading' && pct === 99),
      `r=${JSON.stringify(r)} downloads=${state.downloadCalls} events=${JSON.stringify(events)}`,
    )
    check(
      'Ubuntu guest (PRETTY_NAME) picks the glibc OpenCode build',
      state.lastDownloadUrl === 'https://opencode.ai/update/api/latest/cli/opencode/opencode-linux-arm64.tar.gz',
      state.lastDownloadUrl,
    )
    check(
      'Ubuntu install does not install Alpine runtime packages',
      !state.execCalls.some((c) => c.includes('libstdc++')),
      state.execCalls.join(' | ').slice(0, 200),
    )
  }

  // ── 2b. Alpine guest (PRETTY_NAME) -> musl build ─────────────────────────
  resetState({
    bootstrapped: true,
    rootfsExists: true,
    tmpExists: true,
    opencodeInstalled: false,
    distroName: 'Alpine Linux v3.22',
  })
  {
    const r = await thinker.ensureOpencodeInstalled({})
    check(
      'Alpine guest (PRETTY_NAME) picks the musl OpenCode build and installs it',
      r.ok &&
        state.downloadCalls === 1 &&
        state.opencodeInstalled &&
        state.lastDownloadUrl ===
          'https://opencode.ai/update/api/latest/cli/opencode/opencode-linux-arm64-musl.tar.gz',
      `r=${JSON.stringify(r)} url=${state.lastDownloadUrl}`,
    )
    check(
      'Alpine install adds libstdc++ before running the musl binary',
      state.execCalls.some((c) => /apk .*add --no-cache libstdc\+\+/.test(c)),
      state.execCalls.join(' | ').slice(0, 220),
    )
  }

  // ── 3. Guest missing, autoInstallGuest=false -> Settings error ───────────
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false, opencodeInstalled: false })
  {
    const r = await thinker.ensureOpencodeInstalled()
    const lower = r.stderr.toLowerCase()
    check(
      'ensureOpencodeInstalled returns clear Settings-based error when guest missing and autoInstallGuest=false',
      !r.ok &&
        r.stderr.includes('Settings → Runtime & agent') &&
        !lower.includes('onboarding') &&
        !lower.includes('previous step') &&
        state.bootstrapCalls === 0 &&
        state.downloadCalls === 0,
      `stderr=${JSON.stringify(r.stderr)}`,
    )
  }

  // ── 4. Guest missing, autoInstallGuest=true -> bootstraps + installs ─────
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false, opencodeInstalled: false })
  {
    const stages: string[] = []
    const r = await thinker.ensureOpencodeInstalled({
      autoInstallGuest: true,
      onStage: (s, pct) => stages.push(pct === undefined ? s : `${s}:${pct}`),
    })
    check(
      'ensureOpencodeInstalled({ autoInstallGuest: true }) bootstraps guest and installs OpenCode',
      r.ok &&
        state.bootstrapCalls === 1 &&
        state.downloadCalls === 1 &&
        state.bootstrapped &&
        state.opencodeInstalled &&
        stages[0] === 'guest' &&
        stages.includes('downloading'),
      `r=${JSON.stringify(r)} stages=${JSON.stringify(stages)}`,
    )
  }

  // ── 4b. Pre-Alpine native (OTA) -> default bootstrap falls back ──────────
  // bootstrapDefaultDistro must retry with ubuntu-24.04 when the native
  // rejects 'alpine' with "unsupported distro" — an OTA JS on an APK whose
  // Rust bootstrap predates Alpine gets exactly that error.
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false, opencodeInstalled: false, rejectAlpineDistro: true })
  {
    const r = await thinker.ensureOpencodeInstalled({ autoInstallGuest: true })
    check(
      'unsupported-distro error for alpine falls back to a ubuntu-24.04 bootstrap',
      r.ok &&
        state.bootstrapCalls === 2 &&
        JSON.stringify(state.bootstrapDistroCalls) === JSON.stringify(['alpine', 'ubuntu-24.04']) &&
        state.bootstrapped &&
        state.opencodeInstalled,
      `r=${JSON.stringify(r)} bootstraps=${JSON.stringify(state.bootstrapDistroCalls)}`,
    )
  }

  // ── 4c. bootstrapDefaultDistro never switches an installed guest ─────────
  // Settings (and every other "make sure a guest exists" caller) uses this
  // helper, whose status may still be loading when the user taps Install.
  // Bootstrapping DEFAULT_DISTRO there would re-provision (delete) an
  // existing Ubuntu/Debian guest, so the helper must pin the installed one.
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, distroName: 'Ubuntu 24.04.4 LTS' })
  {
    const boot = await (await import('../src/lib/mochiRuntime')).bootstrapDefaultDistro()
    check(
      'bootstrapDefaultDistro re-bootstraps the installed guest instead of switching to Alpine',
      JSON.stringify(state.bootstrapDistroCalls) === JSON.stringify(['ubuntu-24.04']) &&
        boot?.ok === true &&
        boot?.existing === true,
      `bootstraps=${JSON.stringify(state.bootstrapDistroCalls)} boot=${JSON.stringify(boot)}`,
    )
  }

  // Fresh install still takes the Alpine-first default with its OTA fallback.
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false })
  {
    const boot = await (await import('../src/lib/mochiRuntime')).bootstrapDefaultDistro()
    check(
      'bootstrapDefaultDistro with no guest still bootstraps the Alpine default',
      JSON.stringify(state.bootstrapDistroCalls) === JSON.stringify(['alpine']) && boot?.ok === true,
      `bootstraps=${JSON.stringify(state.bootstrapDistroCalls)} boot=${JSON.stringify(boot)}`,
    )
  }

  // A tree on disk that cannot run (an interrupted reset left os-release but
  // no bin/proot) must still be treated as an installed guest: falling through
  // to the Alpine default would switch the user's distro, and the native side
  // replaces a tree it cannot repair.
  resetState({ bootstrapped: false, rootfsExists: true, tmpExists: false, distroName: 'Debian GNU/Linux 12 (bookworm)' })
  {
    const boot = await (await import('../src/lib/mochiRuntime')).bootstrapDefaultDistro()
    check(
      'bootstrapDefaultDistro pins a runnable-less guest tree to its own distro',
      JSON.stringify(state.bootstrapDistroCalls) === JSON.stringify(['debian-12']) &&
        boot?.ok === true &&
        boot?.existing === true,
      `bootstraps=${JSON.stringify(state.bootstrapDistroCalls)} boot=${JSON.stringify(boot)}`,
    )
  }

  // ── 5. Concurrent calls single-flight so only one download occurs ────────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    state.downloadGate = new Promise<void>((resolve) => {
      state.downloadGateResolve = resolve
    })
    const p1 = thinker.ensureOpencodeInstalled()
    const p2 = thinker.ensureOpencodeInstalled()
    const p3 = thinker.ensureOpencodeInstalled()
    await new Promise((r) => setTimeout(r, 15))
    state.downloadGateResolve?.()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    check(
      'concurrent ensureOpencodeInstalled() calls single-flight to one download',
      r1.ok && r2.ok && r3.ok && state.downloadCalls === 1,
      `downloads=${state.downloadCalls} results=${JSON.stringify([r1.ok, r2.ok, r3.ok])}`,
    )
  }

  // ── 5b. Concurrent autoInstallGuest=false + autoInstallGuest=true ────────
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false, opencodeInstalled: false })
  {
    const pNoGuest = thinker.ensureOpencodeInstalled({ autoInstallGuest: false })
    const pWithGuest = thinker.ensureOpencodeInstalled({ autoInstallGuest: true })
    const [rNoGuest, rWithGuest] = await Promise.all([pNoGuest, pWithGuest])
    check(
      'concurrent autoInstallGuest=true still bootstraps after in-flight non-autoInstallGuest fails for missing guest',
      !rNoGuest.ok && rWithGuest.ok && state.bootstrapCalls === 1 && state.downloadCalls === 1,
      `rNoGuest=${rNoGuest.ok} rWithGuest=${rWithGuest.ok} boots=${state.bootstrapCalls} downloads=${state.downloadCalls}`,
    )
  }

  // ── 6. ocEnsureServer() auto-installs OpenCode before launching ──────────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    let serverAlive = false
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/info') && serverAlive) {
        return new Response(JSON.stringify({ version: '2.3.0' }), { status: 200 })
      }
      throw new Error('ECONNREFUSED')
    }) as typeof fetch

    const gw = await startMockGateway({
      'moch.opencode.ensure': async () => {
        serverAlive = true
        return { ok: true, started: true }
      },
    })
    mockGatewayInfo = {
      running: true,
      ready: true,
      port: gw.port,
      token: 'test-token',
      workspace: '/workspace',
      error: '',
    }
    await gateway.connect({ host: gw.host, token: 'test-token', tls: false })
    const deadline = Date.now() + 4000
    while (!gateway.isConnected.get() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }

    let opencodeInstalledAtEnsure = false
    // Verify order: opencode is installed BEFORE termProbe / RPC ensure runs.
    const res = await ocClient.ocEnsureServer()
    opencodeInstalledAtEnsure = state.opencodeInstalled
    gateway.disconnect()
    mockGatewayInfo = null
    await gw.close()

    check(
      'ocEnsureServer() auto-installs OpenCode before launching when server is not alive',
      res.ok &&
        opencodeInstalledAtEnsure &&
        state.downloadCalls === 1 &&
        state.termProbeCalls === 1 &&
        gw.rpcCalls.some((c) => c.method === 'moch.opencode.ensure'),
      `res=${JSON.stringify(res)} downloads=${state.downloadCalls} termProbe=${state.termProbeCalls}`,
    )
  }

  // ── 7. runOneShotTurn() auto-installs OpenCode before `opencode run` ─────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    const res = await ocChat.runOneShotTurn({ mapKey: 'chat_1', text: 'hello' })
    check(
      'runOneShotTurn() auto-installs OpenCode before running opencode run',
      !res.failed &&
        res.text === 'Hello from auto-installed opencode!' &&
        state.downloadCalls === 1 &&
        state.opencodeInstalled &&
        state.execCalls.some((c) => c.includes('opencode run')),
      `res=${JSON.stringify(res)} downloads=${state.downloadCalls}`,
    )
  }

  // ── 8. ocModelsOneShot() auto-installs OpenCode before `opencode models` ─
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    const models = await ocClient.ocModelsOneShot()
    check(
      'ocModelsOneShot() auto-installs OpenCode before listing models',
      models.length === 1 && models[0].id === 'big-pickle' && state.downloadCalls === 1 && state.opencodeInstalled,
      `models=${JSON.stringify(models)} downloads=${state.downloadCalls}`,
    )
  }

  // ── 9. Failure paths reset single-flight so subsequent retries work ─────
  resetState({
    bootstrapped: true,
    rootfsExists: true,
    tmpExists: true,
    opencodeInstalled: false,
    downloadShouldFail: true,
  })
  {
    const failedDownload = await thinker.ensureOpencodeInstalled()
    state.downloadShouldFail = false
    const retriedDownload = await thinker.ensureOpencodeInstalled()
    check(
      'download failure surfaces error and resets single-flight for retry',
      !failedDownload.ok &&
        failedDownload.stderr.includes('Downloading OpenCode failed') &&
        retriedDownload.ok &&
        state.downloadCalls === 2,
      `fail=${failedDownload.stderr} retry=${retriedDownload.ok} downloads=${state.downloadCalls}`,
    )
  }

  resetState({
    bootstrapped: false,
    rootfsExists: false,
    tmpExists: false,
    opencodeInstalled: false,
    bootstrapOk: false,
    bootstrapSteps: '[]',
  })
  {
    const failedBoot = await thinker.ensureOpencodeInstalled({ autoInstallGuest: true })
    state.bootstrapOk = true
    const retriedBoot = await thinker.ensureOpencodeInstalled({ autoInstallGuest: true })
    check(
      'bootstrap failure ignores empty "[]" steps and resets single-flight for retry',
      !failedBoot.ok &&
        failedBoot.stderr === 'Failed to install the Linux guest.' &&
        retriedBoot.ok &&
        state.bootstrapCalls === 2,
      `err=${JSON.stringify(failedBoot.stderr)} retry=${retriedBoot.ok}`,
    )
  }

  // ── 10. Active flight replays latest stage to late-joining onStage ──────
  resetState({ bootstrapped: false, rootfsExists: false, tmpExists: false, opencodeInstalled: false })
  {
    state.bootstrapGate = new Promise((r) => {
      state.bootstrapGateResolve = r
    })
    const lateStages: string[] = []
    const p1 = thinker.ensureOpencodeInstalled({ autoInstallGuest: true })
    await new Promise((r) => setTimeout(r, 10))
    const p2 = thinker.ensureOpencodeInstalled({
      autoInstallGuest: true,
      onStage: (stage, pct) => lateStages.push(pct !== undefined ? `${stage}:${pct}` : stage),
    })
    state.bootstrapGateResolve?.()
    await Promise.all([p1, p2])
    check(
      'joining an active flight replays its current stage immediately',
      lateStages[0] === 'guest' && lateStages.includes('downloading'),
      `lateStages=${JSON.stringify(lateStages)}`,
    )
  }

  // ── 11. ocEnsureServer() fast path when already alive skips install ─────
  resetState({ bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: false })
  {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/info')) {
        return new Response(JSON.stringify({ version: '2.3.0' }), { status: 200 })
      }
      throw new Error('unexpected fetch')
    }) as typeof fetch

    const gw = await startMockGateway({
      'moch.opencode.ensure': async () => ({ ok: true, started: false }),
    })
    mockGatewayInfo = {
      running: true,
      ready: true,
      port: gw.port,
      token: 'test-token',
      workspace: '/workspace',
      error: '',
    }
    await gateway.connect({ host: gw.host, token: 'test-token', tls: false })
    const deadline = Date.now() + 4000
    while (!gateway.isConnected.get() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const res = await ocClient.ocEnsureServer()
    gateway.disconnect()
    mockGatewayInfo = null
    await gw.close()

    check(
      'ocEnsureServer() fast path skips install checks when server is already alive',
      res.ok && state.downloadCalls === 0 && state.execCalls.length === 0 && state.termProbeCalls === 0,
      `res=${JSON.stringify(res)} downloads=${state.downloadCalls} execs=${state.execCalls.length}`,
    )
  }

  // ── 12-15. ocEnsureServer() never starts a second server into a busy port ──
  // The launch is typed into the terminal. A second launch while the first
  // server is still starting fails with "port in use" and wipes its log, so
  // the decision is made from what the probe sees and the last launch time.
  {
    const { OC_STARTUP_GRACE_MS } = await import('../src/lib/ocLaunch')
    const LAST_LAUNCH = 'hermes.opencode.lastLaunch.v1'
    type InfoMode = 'refused' | 'hang' | 'unauthorized'
    let infoMode: InfoMode = 'refused'
    let ensureResult: unknown = { ok: true, started: true }
    let ensureCalls = 0
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/info')) {
        if (infoMode === 'unauthorized') return new Response('no', { status: 401 })
        if (infoMode === 'hang') {
          // The port is held but nothing answers: only the probe's own
          // timeout ends it, as on the phone.
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')))
          })
        }
      }
      throw new Error('ECONNREFUSED')
    }) as typeof fetch
    ocClient._setOcProbeTimeoutForTests(150)

    const launchesTyped = () => state.termWrites.filter((w) => w.includes('opencode serve')).length
    const stops = () => state.execCalls.filter((c) => c.includes("pkill -f '[o]pencode serve'")).length
    const ensure = async () => {
      const gw = await startMockGateway({
        'moch.opencode.ensure': async () => {
          ensureCalls++
          return ensureResult
        },
      })
      mockGatewayInfo = {
        running: true,
        ready: true,
        port: gw.port,
        token: 'test-token',
        workspace: '/workspace',
        error: '',
      }
      await gateway.connect({ host: gw.host, token: 'test-token', tls: false })
      const deadline = Date.now() + 4000
      while (!gateway.isConnected.get() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15))
      }
      const res = await ocClient.ocEnsureServer()
      gateway.disconnect()
      mockGatewayInfo = null
      await gw.close()
      return res
    }
    const NO_ANSWER = { ok: false, error: 'OpenCode did not answer on 127.0.0.1:4096' }
    const installed = { bootstrapped: true, rootfsExists: true, tmpExists: true, opencodeInstalled: true }

    // 12. A launch that is still starting is waited for, never launched again.
    resetState(installed)
    infoMode = 'refused'
    ensureResult = NO_ANSWER
    const first = await ensure()
    const afterFirst = { launches: launchesTyped(), stops: stops() }
    check(
      'a port with nothing on it is launched',
      afterFirst.launches === 1 && afterFirst.stops === 0 && ensureCalls === 1 && first.ok === false,
      `launches=${afterFirst.launches} stops=${afterFirst.stops} calls=${ensureCalls} res=${JSON.stringify(first)}`,
    )
    infoMode = 'hang' // the typed launch now holds the port but has not answered yet
    // Model the real sequence: the runtime's own health wait has just given
    // up (45 s) and the next attempt runs. That is well past the old 15 s
    // cooldown, which is exactly when a second launch used to be typed.
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now() - 46_000))
    const second = await ensure()
    check(
      'a launch that is still starting is waited for: no second launch, no stop',
      second.ok === false &&
        launchesTyped() === afterFirst.launches &&
        stops() === afterFirst.stops &&
        ensureCalls === 2,
      `launches=${launchesTyped()} (was ${afterFirst.launches}) stops=${stops()} calls=${ensureCalls}`,
    )

    // 13. A server that rejects this app's password cannot be fixed by
    // relaunching into its port: it is stopped first.
    resetState(installed)
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now() - 10 * 60_000))
    infoMode = 'unauthorized'
    ensureResult = { ok: true, started: true }
    const replaced = await ensure()
    check(
      'a server with another password is stopped and then replaced',
      replaced.ok === true && stops() === 1 && launchesTyped() === 1,
      `res=${JSON.stringify(replaced)} stops=${stops()} launches=${launchesTyped()}`,
    )
    ensureResult = NO_ANSWER
    const stuck = await ensure()
    check(
      'a server with another password that survives is named in the error, not "did not answer"',
      stuck.ok === false &&
        /different password/.test(stuck.error ?? '') &&
        !/did not answer/.test(stuck.error ?? '') &&
        stops() === 1,
      `error=${stuck.error} stops=${stops()}`,
    )

    // 14. A launch gets its whole startup grace; only then is a silent port replaced.
    resetState(installed)
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now()))
    infoMode = 'hang'
    ensureResult = NO_ANSWER
    const young = await ensure()
    check(
      'a launch inside the startup grace is never replaced',
      young.ok === false && stops() === 0 && launchesTyped() === 0,
      `stops=${stops()} launches=${launchesTyped()}`,
    )
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now() - OC_STARTUP_GRACE_MS - 1_000))
    ensureResult = { ok: true, started: true }
    const hung = await ensure()
    check(
      'a launch that stopped answering after the grace is stopped and replaced',
      hung.ok === true && stops() === 1 && launchesTyped() === 1,
      `res=${JSON.stringify(hung)} stops=${stops()} launches=${launchesTyped()}`,
    )

    // 15. A server that crashes is launched again, but not at once.
    resetState(installed)
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now()))
    infoMode = 'refused'
    ensureResult = { ok: true, started: true }
    const guarded = await ensure()
    check(
      'a server that crashed right after a launch is not relaunched at once',
      stops() === 0 && launchesTyped() === 0,
      `stops=${stops()} launches=${launchesTyped()}`,
    )
    asyncStorageBacking.set(LAST_LAUNCH, String(Date.now() - 20_000))
    const relaunched = await ensure()
    check(
      'once the cooldown is over a crashed server is launched again, without a stop',
      relaunched.ok === true && stops() === 0 && launchesTyped() === 1,
      `stops=${stops()} launches=${launchesTyped()}`,
    )

    ocClient._setOcProbeTimeoutForTests(null)
  }

  console.log(`\nSummary: ${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
