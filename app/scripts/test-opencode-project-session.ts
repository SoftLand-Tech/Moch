/**
 * Regression tests for OpenCode & Hermes project-scoped session creation,
 * verification/move repair, workspace refresh races, and unused draft re-homing.
 *
 * Run: cd app && npx tsx scripts/test-opencode-project-session.ts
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
          linuxStatus: async () => ({ installed: true }),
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
          if (prop === 'EventEmitter' || prop === 'NativeModule') {
            return class {}
          }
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

const tick = (ms = 10) => new Promise<void>((r) => setTimeout(r, ms))

interface FetchCall {
  method: string
  url: string
  headers: Record<string, string>
  body: unknown
}

type FetchHandler = (call: FetchCall) => Promise<Response> | Response

interface RpcCall {
  method: string
  params: Record<string, unknown>
}

const READY = {
  type: 'gateway.ready',
  payload: { heartbeat: true, change_events: true, replay_epoch: 'oc-proj-test-1', skin: {} },
}

async function startMockGateway(
  handlers: Record<string, (params: Record<string, unknown>, socket: ws) => Promise<unknown> | unknown>,
) {
  const WebSocketServerImpl = ((ws as unknown as Record<string, unknown>).WebSocketServer ??
    (ws as unknown as Record<string, unknown>).Server) as typeof import('ws').WebSocketServer
  const wss = new WebSocketServerImpl({ port: 0, host: '127.0.0.1' })
  await new Promise<void>((r) => wss.once('listening', () => r()))
  const port = (wss.address() as { port: number }).port
  const rpcCalls: RpcCall[] = []
  let activeSocket: ws | null = null

  wss.on('connection', (socket) => {
    activeSocket = socket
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
        const result = await handler(params, socket)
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
    url: `ws://127.0.0.1:${port}`,
    rpcCalls,
    sendEvent(type: string, payload: Record<string, unknown>) {
      activeSocket?.send(JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, payload } }))
    },
    async close() {
      for (const client of wss.clients) client.terminate()
      await new Promise<void>((r) => wss.close(() => r()))
    },
  }
}

async function main() {
  const ocClient = await import('../src/lib/opencodeClient')
  const ocChat = await import('../src/lib/opencodeChat')
  const workspace = await import('../src/lib/workspace')
  const sessionList = await import('../src/lib/sessionList')
  const projectScope = await import('../src/lib/projectScope')
  const gateway = await import('../src/lib/gateway')
  const thinker = await import('../src/lib/thinker')
  const chat = await import('../src/lib/chat')

  // ── 1. ocSessionDir ──────────────────────────────────────────────────────
  check(
    'ocSessionDir reads nested location.directory',
    ocClient.ocSessionDir({ location: { directory: '/workspace/proj-a' }, directory: '/workspace' }) ===
      '/workspace/proj-a',
  )
  check(
    'ocSessionDir falls back to legacy top-level directory',
    ocClient.ocSessionDir({ directory: '/workspace/legacy' }) === '/workspace/legacy',
  )
  check('ocSessionDir returns undefined on null/blank', ocClient.ocSessionDir({ location: { directory: '  ' } }) === undefined)

  // ── 2. ocCreateSession + createVerifiedOcSession ─────────────────────────
  const fetchCalls: FetchCall[] = []
  let fetchHandler: FetchHandler = async () => new Response('{}', { status: 200 })
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    if (init?.headers && typeof init.headers === 'object' && !(init.headers instanceof Headers)) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = String(v)
    }
    let body: unknown = undefined
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    const call = { method, url, headers, body }
    fetchCalls.push(call)
    return fetchHandler(call)
  }) as typeof fetch

  // Primary create sends JSON body location: { directory }
  fetchCalls.length = 0
  fetchHandler = async (call) => {
    if (call.method === 'POST' && call.url.endsWith('/api/session')) {
      return new Response(
        JSON.stringify({ id: 'oc_1', title: 'New chat', location: { directory: '/workspace/alpha' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }
  const created = await ocClient.ocCreateSession('New chat', '/workspace/alpha')
  check(
    'ocCreateSession sends location.directory in JSON body on POST /api/session',
    fetchCalls.length === 1 &&
      fetchCalls[0].url === 'http://127.0.0.1:4096/api/session' &&
      JSON.stringify(fetchCalls[0].body) === JSON.stringify({ title: 'New chat', location: { directory: '/workspace/alpha' } }) &&
      !fetchCalls[0].headers['x-opencode-directory'],
    `calls=${JSON.stringify(fetchCalls)}`,
  )
  check('ocCreateSession returns location.directory', ocClient.ocSessionDir(created) === '/workspace/alpha')

  // 400 fallback to legacy query + header
  fetchCalls.length = 0
  let fallbackAttempt = 0
  fetchHandler = async (call) => {
    fallbackAttempt++
    if (fallbackAttempt === 1) {
      return new Response(JSON.stringify({ error: 'bad body' }), { status: 400 })
    }
    return new Response(
      JSON.stringify({ id: 'oc_legacy', title: 'Legacy', directory: '/workspace/alpha' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  const legacyCreated = await ocClient.ocCreateSession('Legacy', '/workspace/alpha')
  check(
    'ocCreateSession falls back on 400 to ?directory= and X-Opencode-Directory',
    fetchCalls.length === 2 &&
      fetchCalls[1].url.includes('directory=%2Fworkspace%2Falpha') &&
      fetchCalls[1].headers['x-opencode-directory'] === encodeURIComponent('/workspace/alpha') &&
      ocClient.ocSessionDir(legacyCreated) === '/workspace/alpha',
    `calls=${JSON.stringify(fetchCalls)}`,
  )

  // createVerifiedOcSession repairs directory via POST /move if server minted in /workspace
  fetchCalls.length = 0
  fetchHandler = async (call) => {
    if (call.method === 'POST' && call.url.endsWith('/api/session')) {
      return new Response(
        JSON.stringify({ id: 'oc_repair', title: 'Chat', location: { directory: '/workspace' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (call.method === 'GET' && call.url.endsWith('/api/session/oc_repair')) {
      return new Response(
        JSON.stringify({ id: 'oc_repair', title: 'Chat', location: { directory: '/workspace' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (call.method === 'POST' && call.url.includes('/api/session/oc_repair/move')) {
      return new Response(null, { status: 204 })
    }
    return new Response('{}', { status: 404 })
  }
  const repaired = await ocChat.createVerifiedOcSession('Chat', '/workspace/alpha')
  check(
    'createVerifiedOcSession repairs mismatched directory via ocMoveSession',
    ocClient.ocSessionDir(repaired) === '/workspace/alpha' &&
      fetchCalls.some(
        (c) =>
          c.method === 'POST' &&
          c.url.includes('/api/session/oc_repair/move') &&
          (c.body as { directory?: string })?.directory === '/workspace/alpha',
      ),
    `dir=${ocClient.ocSessionDir(repaired)}`,
  )

  // ── 3. Gateway-backed workspace races, sessionList & chat draft re-homing ─
  interface FakeProject {
    id: string
    label: string
    path: string
    sessionIds: string[]
  }
  const projectList: FakeProject[] = [
    { id: 'proj_a', label: 'Alpha', path: '/workspace/alpha', sessionIds: [] },
  ]
  let serverActiveProjectId: string | null = 'proj_a'
  const sessionStore: Record<string, { id: string; title?: string; project_id?: string; cwd?: string; kind?: string }> = {}
  // Slice A: server-persisted detach markers (the mock gateway owns them).
  const detachedIds = new Set<string>()
  const cleanedDeletedIds: string[] = []
  workspace._useDeletedSessionCleanupForTests(async (ids) => {
    cleanedDeletedIds.push(...ids)
    sessionList.sessionRows.set(sessionList.sessionRows.get().filter((row) => !ids.includes(row.id)))
  })
  let treeCallCount = 0
  let releaseFirstTree: (() => void) | null = null

  const gw = await startMockGateway({
    'projects.tree': async () => {
      treeCallCount++
      if (treeCallCount === 1) {
        // Deliberately stall the initial refresh so createProject overlaps it,
        // and still report the pre-create active_id ('proj_a').
        await new Promise<void>((r) => {
          releaseFirstTree = r
        })
        return {
          projects: [{ id: 'proj_a', label: 'Alpha', path: '/workspace/alpha', sessionIds: [] }],
          active_id: 'proj_a',
          unscoped_count: 0,
          detachedSessionIds: [...detachedIds],
        }
      }
      return {
        projects: JSON.parse(JSON.stringify(projectList)),
        active_id: serverActiveProjectId,
        unscoped_count: 0,
        detachedSessionIds: [...detachedIds],
      }
    },
    'projects.project_sessions': async (params) => ({
      project: projectList.find((p) => p.id === String(params.project_id ?? '')) ?? null,
      detachedSessionIds: [...detachedIds],
    }),
    'projects.delete': async (params) => {
      const id = String(params.id ?? '')
      const idx = projectList.findIndex((p) => p.id === id)
      let deletedSessionIds: string[] = []
      if (idx >= 0) {
        deletedSessionIds = [...projectList[idx].sessionIds]
        for (const sid of deletedSessionIds) delete sessionStore[sid]
        projectList.splice(idx, 1)
        if (serverActiveProjectId === id) serverActiveProjectId = null
      }
      return { ok: true, deletedSessionIds }
    },
    'projects.create': async (params) => {
      const label = String(params.name ?? 'Project')
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-')
      const p: FakeProject = {
        id: `proj_${slug}`,
        label,
        path: `/workspace/${slug}`,
        sessionIds: [],
      }
      projectList.push(p)
      if (params.use) serverActiveProjectId = p.id
      return { project: { id: p.id, name: label, primary_path: p.path } }
    },
    'projects.set_active': async (params) => {
      serverActiveProjectId = typeof params.id === 'string' ? params.id : null
      return { ok: true, active_id: serverActiveProjectId }
    },
    'session.list': async () => ({ sessions: Object.values(sessionStore), total: Object.keys(sessionStore).length }),
    'session.create': async (params) => {
      const id = `srv_${Object.keys(sessionStore).length + 1}`
      const cwd = typeof params.cwd === 'string' ? params.cwd : undefined
      const proj = projectList.find((p) => p.path === cwd)
      sessionStore[id] = {
        id,
        title: typeof params.title === 'string' ? params.title : undefined,
        project_id: typeof params.project_id === 'string' ? params.project_id : proj?.id,
        cwd,
        kind: typeof params.kind === 'string' ? params.kind : undefined,
      }
      if (proj) proj.sessionIds.push(id)
      return { id, session_id: id, session: sessionStore[id] }
    },
    'session.workspace.move': async (params) => {
      const sid = String(params.session_key ?? params.session_id ?? '')
      const cwd = typeof params.cwd === 'string' ? params.cwd : undefined
      const proj = projectList.find((p) => p.path === cwd)
      if (sessionStore[sid]) {
        // An explicit server-side move clears the detach marker.
        detachedIds.delete(sid)
        for (const p of projectList) p.sessionIds = p.sessionIds.filter((x) => x !== sid)
        sessionStore[sid].cwd = cwd
        sessionStore[sid].project_id = proj?.id
        if (proj) proj.sessionIds.push(sid)
      }
      return { ok: true, session: sessionStore[sid] }
    },
    'session.delete': async (params) => {
      delete sessionStore[String(params.session_id ?? '')]
      return { ok: true }
    },
    'chat.submit': async () => ({ queued: true }),
    'chat.history': async () => ({ messages: [] }),
    'config.get': async () => ({}),
    'model.options': async () => ({ options: [], current: {} }),
  })

  try {
    mockGatewayInfo = {
      running: true,
      ready: true,
      port: gw.port,
      token: 'tok',
      workspace: '/workspace',
      error: '',
    }
    await gateway.connect({ host: gw.host, token: 'tok', tls: false })
    const deadline = Date.now() + 4000
    while (!gateway.isConnected.get() && Date.now() < deadline) await tick(15)
    check('mock gateway connected', gateway.isConnected.get())

    // Start slow refreshProjects() before createProject('Beta')
    const staleRefresh = workspace.refreshProjects()
    while (!releaseFirstTree) await tick(10)
    // Release stale tree ONLY after createProject resolves or concurrently: first call createProject while stale is inflight
    const createBetaPromise = workspace.createProject('Beta')
    await tick(20)
    releaseFirstTree!()
    await Promise.all([staleRefresh, createBetaPromise])

    check(
      'createProject selects newly created project despite overlapping pre-create refreshProjects',
      workspace.activeProjectIdAtom.get() === 'proj_beta' &&
        workspace.projectsAtom.get().some((p) => p.id === 'proj_beta'),
      `active=${workspace.activeProjectIdAtom.get()} projects=${workspace.projectsAtom.get().map((p) => p.id).join(',')}`,
    )

    // sessionList preserves optimistic project_id/cwd when server omits them
    const { rpc } = gateway
    sessionList._useSessionRpcForTests(rpc)
    sessionList.upsertOptimisticRow('srv_opt', 'Optimistic', {
      project_id: 'proj_beta',
      cwd: '/workspace/beta',
    })
    sessionStore['srv_opt'] = { id: 'srv_opt', title: 'Optimistic' }
    await sessionList.loadSessions()
    const optRow = sessionList.sessionRows.get().find((r) => r.id === 'srv_opt')
    check(
      'sessionList.loadSessions preserves optimistic project_id/cwd when server omits them',
      optRow?.project_id === 'proj_beta' && optRow?.cwd === '/workspace/beta',
      `row=${JSON.stringify(optRow)}`,
    )

    // Test unused 0-message draft re-homing for OpenCode
    let nextOcNum = 10
    const movedOcIds: Array<{ id: string; dir: string }> = []
    fetchCalls.length = 0
    fetchHandler = async (call) => {
      if (call.method === 'POST' && call.url.endsWith('/api/session')) {
        const body = call.body as { title?: string; location?: { directory?: string } }
        const id = `oc_d${nextOcNum++}`
        return new Response(
          JSON.stringify({ id, title: body.title ?? 'New chat', location: { directory: body.location?.directory ?? '/workspace' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const moveMatch = call.url.match(/\/api\/session\/([^/?]+)\/move/)
      if (call.method === 'POST' && moveMatch) {
        const dir = String((call.body as { directory?: string })?.directory ?? '')
        movedOcIds.push({ id: moveMatch[1], dir })
        return new Response(null, { status: 204 })
      }
      if (call.method === 'GET' && call.url.includes('/api/session/oc_')) {
        if (call.url.includes('/message')) {
          return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(
          JSON.stringify({ id: 'oc_d10', title: 'New chat', location: { directory: '/workspace/alpha' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (call.method === 'POST' && call.url.includes('/prompt_async')) {
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    thinker.thinkerAtom.set('opencode')
    await workspace.setActiveProject('proj_a')
    chat.activeSession.set(null)
    const freshOcDraftLiveId = await chat.ensureSession({ create: true })
    const freshOcDraftId = chat.activeStoredId.get() ?? ''
    const freshOcRow = sessionList.sessionRows.get().find((r) => r.id === freshOcDraftId)
    check(
      'ensureSession materializes a local OpenCode draft scoped to proj_a without a Hermes session',
      !!freshOcDraftLiveId &&
        !!freshOcDraftId &&
        freshOcDraftId.startsWith('oclocal:') &&
        chat.thinkerForChat(freshOcDraftId) === 'opencode' &&
        freshOcRow?.project_id === 'proj_a' &&
        freshOcRow?.cwd === '/workspace/alpha' &&
        !sessionStore[freshOcDraftId],
      `draft=${freshOcDraftId} row=${JSON.stringify(freshOcRow)}`,
    )

    const gwCallsBefore = gw.rpcCalls.length
    await workspace.createProject('Gamma')
    await tick(40)
    const moveRpcAfterCreate = gw.rpcCalls
      .slice(gwCallsBefore)
      .find(
        (c) =>
          c.method === 'session.workspace.move' &&
          c.params.session_key === freshOcDraftId &&
          c.params.cwd === '/workspace/gamma',
      )
    const rehomedOcRow = sessionList.sessionRows.get().find((r) => r.id === freshOcDraftId)
    check(
      'creating Gamma re-homes active unused OpenCode draft row locally (no Hermes workspace.move RPC)',
      !moveRpcAfterCreate && rehomedOcRow?.project_id === 'proj_gamma' && rehomedOcRow?.cwd === '/workspace/gamma',
      `draft=${freshOcDraftId} row=${JSON.stringify(rehomedOcRow)}`,
    )

    // Also test unused Hermes ('moch') draft re-homing on project switch
    thinker.thinkerAtom.set('moch')
    chat.activeSession.set(null)
    await chat.ensureSession({ create: true })
    const freshHermesDraftId = chat.activeStoredId.get() ?? ''
    check(
      'ensureSession under moch materializes draft scoped to proj_gamma',
      sessionStore[freshHermesDraftId]?.project_id === 'proj_gamma',
      `session=${JSON.stringify(sessionStore[freshHermesDraftId])}`,
    )
    await workspace.setActiveProject('proj_beta')
    await tick(40)
    check(
      'switching active project to proj_beta re-homes unused Hermes draft to proj_beta',
      sessionStore[freshHermesDraftId]?.project_id === 'proj_beta' &&
        sessionStore[freshHermesDraftId]?.cwd === '/workspace/beta',
      `session=${JSON.stringify(sessionStore[freshHermesDraftId])}`,
    )

    // openOcChat should force opencode thinker even if curState is an empty moch-stamped draft
    thinker.thinkerAtom.set('moch')
    await chat.newChat()
    const mochEmptyStoredId = chat.activeStoredId.get() ?? ''
    await chat.openOcChat('oc_opened_1', 'Opened OC Chat')
    const openedStoredId = chat.activeStoredId.get() ?? ''
    check(
      'openOcChat opens a storedId separate from moch-stamped empty draft and stamps opencode thinker',
      !!openedStoredId &&
        openedStoredId !== mochEmptyStoredId &&
        chat.thinkerForChat(openedStoredId) === 'opencode',
      `opened=${openedStoredId} mochDraft=${mochEmptyStoredId} thinker=${chat.thinkerForChat(openedStoredId)}`,
    )

    // ── Slice A: detached sessions outrank every stale association source ──
    // A dedicated project keeps the earlier draft re-homing assertions intact.
    await workspace.createProject('Detached')
    const detachedPid = 'proj_detached'
    check(
      'created Detached project for detach regression',
      workspace.projectsAtom.get().some((p) => p.id === detachedPid),
    )

    const detachedSid = 'srv_detached'
    const detachedWorkingDir = '/workspace/detached'
    const detachedServerRow = {
      id: detachedSid,
      title: 'Detached chat',
      project_id: detachedPid,
      cwd: detachedWorkingDir,
    }
    sessionStore[detachedSid] = { ...detachedServerRow }
    const createdDetached = projectList.find((p) => p.id === detachedPid)
    if (createdDetached) createdDetached.sessionIds.push(detachedSid)
    await workspace.setActiveProject('proj_a')
    await workspace.refreshProjects({ force: true })
    await sessionList.loadSessions({ force: true })
    let ownerIndex = workspace.buildSessionOwnerIndex(workspace.projectSessionIdsAtom.get())
    check(
      'baseline: chat classifies to Detached before deletion',
      workspace.projectIdForSession(detachedServerRow, ownerIndex, workspace.detachedSessionIdsAtom.get()) === detachedPid,
    )

    // Simulate a legacy chat detached by an older app version. New project
    // deletion now removes chats instead of creating these markers.
    detachedIds.add(detachedSid)
    if (createdDetached) createdDetached.sessionIds = createdDetached.sessionIds.filter((sid) => sid !== detachedSid)
    await workspace.refreshProjects({ force: true })
    await sessionList.loadSessions({ force: true })
    check(
      'legacy detachedSessionIds are consumed from projects.tree',
      workspace.detachedSessionIdsAtom.get().has(detachedSid),
      `detached=${JSON.stringify([...workspace.detachedSessionIdsAtom.get()])}`,
    )

    // The server row still carries the old project_id/cwd; a fresh list must
    // not re-claim the chat through its optimistic-merge path.
    await sessionList.loadSessions({ force: true })
    const staleRow = sessionList.sessionRows.get().find((r) => r.id === detachedSid)
    check(
      'detached row keeps title/cwd but loses stale project_id overlay',
      staleRow?.title === 'Detached chat' &&
        staleRow?.cwd === detachedWorkingDir &&
        staleRow?.project_id === undefined,
      `row=${JSON.stringify(staleRow)}`,
    )

    const treeResult = await gateway.rpc<{ detachedSessionIds?: unknown }>('projects.tree', {})
    const drillResult = await gateway.rpc<{ detachedSessionIds?: unknown }>('projects.project_sessions', {
      project_id: 'proj_a',
    })
    check(
      'both tree and project_sessions expose the same detachedSessionIds field',
      workspace.readDetachedSessionIds(treeResult).has(detachedSid) &&
        workspace.readDetachedSessionIds(drillResult).has(detachedSid),
    )
    // OpenCode rows carry oc_* ids; markers are keyed by the Hermes srv_*
    // handle stored by ocRememberSession. Distinct ids prove the old direct
    // oc-id comparison could never find (or falsely find) a marker.
    const ocDetachedId = 'oc_detached'
    const ocDetachedStored = 'srv_detached_oc'
    const ocRows = [{ id: 'p-oc-detached', path: '/workspace/detached' }]
    await ocChat.ocRememberSession(ocDetachedStored, ocDetachedId)
    detachedIds.add(ocDetachedStored)
    await workspace.refreshProjects({ force: true })
    const ocMarkers = workspace.detachedSessionIdsAtom.get()
    const ocStored = await ocChat.findStoredIdForOcSession(ocDetachedId)
    check(
      'detached OpenCode chat stays unclassified via its mapped srv_* id',
      ocStored === ocDetachedStored &&
        ocMarkers.has(ocDetachedStored) &&
        !ocMarkers.has(ocDetachedId) &&
        projectScope.projectIdForOcSession(ocStored, ocRows, '/workspace/detached/src', ocMarkers) === undefined,
      `mapped=${ocStored} classified=${String(projectScope.projectIdForOcSession(ocStored, ocRows, '/workspace/detached/src', ocMarkers))}`,
    )
    const ocFreshId = 'oc_fresh'
    const ocFreshStored = 'srv_fresh_oc'
    await ocChat.ocRememberSession(ocFreshStored, ocFreshId)
    const freshOcStored = await ocChat.findStoredIdForOcSession(ocFreshId)
    check(
      'mapped non-detached OpenCode chat still classifies by cwd',
      freshOcStored === ocFreshStored &&
        projectScope.projectIdForOcSession(freshOcStored, ocRows, '/workspace/detached/src', ocMarkers) === 'p-oc-detached',
    )
    check(
      'unmapped OpenCode chat is unclassified (no cwd guessing)',
      (await ocChat.findStoredIdForOcSession('oc_unmapped')) === null &&
        projectScope.projectIdForOcSession(null, ocRows, '/workspace/detached', ocMarkers) === undefined,
    )

    // Worst stale metadata: row.project_id + an owner-index entry for a
    // DIFFERENT project + a cwd that prefix-matches that project.
    ownerIndex = workspace.buildSessionOwnerIndex(workspace.projectSessionIdsAtom.get())
    const staleOwnerIndex = new Map(ownerIndex)
    staleOwnerIndex.set(detachedSid, 'proj_a')
    const detachedAsSeen = workspace.projectIdForSession(
      { id: detachedSid, project_id: 'proj_a', cwd: '/workspace/alpha' },
      staleOwnerIndex,
      workspace.detachedSessionIdsAtom.get(),
    )
    check(
      'detached beats row.project_id, server owner index and cwd fallback',
      detachedAsSeen === null,
      `classified=${String(detachedAsSeen)}`,
    )
    check(
      'detached chat lands in Personal only, never in a project mini-list',
      detachedAsSeen === null || detachedAsSeen === undefined,
    )

    // A brand-new chat in the recreated project has a fresh id and no marker,
    // so it must classify normally (including via the owner index alone).
    await workspace.createProject('Detached Reborn')
    const rebornPid = 'proj_detached-reborn'
    const rebornSid = 'srv_reborn'
    const rebornRow = {
      id: rebornSid,
      title: 'Reborn chat',
      project_id: rebornPid,
      cwd: '/workspace/detached-reborn',
    }
    sessionStore[rebornSid] = { ...rebornRow }
    const rebornProject = projectList.find((p) => p.id === rebornPid)
    if (rebornProject) rebornProject.sessionIds.push(rebornSid)
    await workspace.refreshProjects({ force: true })
    await sessionList.loadSessions({ force: true })
    const freshIndex = workspace.buildSessionOwnerIndex(workspace.projectSessionIdsAtom.get())
    check(
      'new chat in the recreated project classifies normally',
      !workspace.detachedSessionIdsAtom.get().has(rebornSid) &&
        workspace.projectIdForSession(rebornRow, freshIndex, workspace.detachedSessionIdsAtom.get()) === rebornPid &&
        workspace.projectIdForSession({ id: rebornSid }, freshIndex, workspace.detachedSessionIdsAtom.get()) === rebornPid,
    )

    // Production path: switching project re-homes an unused draft through
    // chat.ts's session.workspace.move, which must refresh the tree on success
    // so its detach marker disappears locally too (no manual refresh here).
    thinker.thinkerAtom.set('moch')
    chat.activeSession.set(null)
    await chat.ensureSession({ create: true })
    const movedStoredId = chat.activeStoredId.get() ?? ''
    check('created an unused draft for the production move', !!movedStoredId, `stored=${movedStoredId}`)
    detachedIds.add(movedStoredId)
    await workspace.refreshProjects({ force: true })
    check('draft detach marker published before the move', workspace.detachedSessionIdsAtom.get().has(movedStoredId))
    await workspace.setActiveProject('proj_a')
    const moveDeadline = Date.now() + 2000
    while (workspace.detachedSessionIdsAtom.get().has(movedStoredId) && Date.now() < moveDeadline) await tick(20)
    const afterMove = workspace.detachedSessionIdsAtom.get()
    const afterMoveIndex = workspace.buildSessionOwnerIndex(workspace.projectSessionIdsAtom.get())
    check(
      'production workspace move refreshes detach state and restores grouping',
      !afterMove.has(movedStoredId) &&
        sessionStore[movedStoredId]?.cwd === '/workspace/alpha' &&
        workspace.projectIdForSession({ id: movedStoredId, cwd: '/workspace/alpha' }, afterMoveIndex, afterMove) === 'proj_a',
      `cwd=${sessionStore[movedStoredId]?.cwd} detached=${JSON.stringify([...afterMove])}`,
    )

    // Backend/user re-scope (backendIdentity → resetSessionList) must drop
    // markers from the previous backend even while offline.
    detachedIds.add('srv_from_old_backend')
    await workspace.refreshProjects({ force: true })
    sessionList.resetSessionList()
    check(
      'backend re-scope clears stale detached markers',
      workspace.detachedSessionIdsAtom.get().size === 0,
      `detached=${JSON.stringify([...workspace.detachedSessionIdsAtom.get()])}`,
    )

    // Project deletion is a cascade, not a move to Home; local cached history
    // is cleared using the ids returned by the gateway.
    const cascadePid = 'proj_delete_cascade'
    const cascadeSid = 'srv_project_chat_to_delete'
    projectList.push({ id: cascadePid, label: 'Cascade', path: '/workspace/cascade', sessionIds: [cascadeSid] })
    sessionStore[cascadeSid] = { id: cascadeSid, title: 'Cascade chat', project_id: cascadePid, cwd: '/workspace/cascade' }
    sessionList.sessionRows.set([...sessionList.sessionRows.get(), { id: cascadeSid, title: 'Cascade chat' }])
    await workspace.refreshProjects({ force: true })
    await workspace.deleteProject(cascadePid)
    check(
      'deleting a project removes its chats from server and local list/cache cleanup',
      !sessionStore[cascadeSid] && !sessionList.sessionRows.get().some((row) => row.id === cascadeSid) &&
        cleanedDeletedIds.includes(cascadeSid),
      `cleanup=${JSON.stringify(cleanedDeletedIds)}`,
    )

    await workspace.setActiveProject(null)
    const homeChat = await chat.createSession('Unfiled Home chat', { thinker: 'moch' })
    const homeRow = sessionStore[homeChat.storedId]
    const homeOwner = workspace.projectIdForSession(
      { id: homeChat.storedId, cwd: homeRow?.cwd },
      workspace.buildSessionOwnerIndex(workspace.projectSessionIdsAtom.get()),
      workspace.detachedSessionIdsAtom.get(),
    )
    check(
      'new Home chats omit folder/project metadata and stay unclassified',
      !!homeRow && homeRow.cwd === undefined && homeRow.project_id === undefined && homeOwner === undefined,
      `row=${JSON.stringify(homeRow)} owner=${String(homeOwner)}`,
    )
  } finally {
    workspace._useDeletedSessionCleanupForTests(null)
    gateway.disconnect()
    await gw.close()
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
