import AsyncStorage from '@react-native-async-storage/async-storage'
import { atom } from 'nanostores'
import {
  MOBILE_TOOLS,
  DEVELOPER_PROMPT,
  buildMochPrompt,
  callLabel,
  normalizeGoal,
  parseFunctionCall,
  simpleLaunchTarget,
  validateCall,
  type MobileToolArgs,
} from './mobileTools'
import {
  appendMobileTrace,
  clearMobileStop,
  ensureMobileRelay,
  getLocalModelStatus,
  isMobileStopRequested,
  mobileRelayCall,
  requestMobileStop,
  snapshotIsCanvas,
  snapshotIsProtected,
  startLocalModel,
  type LocalModelStatus,
  type MobileActionResponse,
  type MobileControlStatus,
  type MobileSnapshot,
} from './mobileControl'
import { groqChatStep, groqFallbackReady, messageCalls, type GroqCall, type GroqChatMessage, type GroqStep, GROQ_VISION_MODEL } from './mobileGroq'

/**
 * The three-tier Mobile Control controller.
 *
 *   Tier 0  repeat-task macro cache: (app_package, goal) -> verified label steps
 *   Tier 1  on-device FunctionGemma-270M v3.1 (llama-server, OpenAI-compatible)
 *   Tier 2  BYOK Groq vision + tool calling (only canvas/empty, Tier 1 failed
 *           twice, or complex reasoning; never a protected screen)
 *
 * The Kotlin relay still owns matching, gestures and the hard safety gate.
 * This module only picks the next `phone_*` call and executes it.
 */

export type MobileTaskTier = 0 | 1 | 2

export type MobileTaskStatus =
  | 'idle'
  | 'starting'
  | 'running'
  | 'done'
  | 'stopped'
  | 'waiting_user'
  | 'error'

export interface MobileTaskState {
  status: MobileTaskStatus
  goal: string
  tier: MobileTaskTier | null
  step: number
  lastAction: string | null
  summary: string | null
  error: string | null
  startedAt: number | null
  app: string | null
  /** Short chronological trail of what the controller did (shown in Settings). */
  trail: string[]
}

export const mobileTaskAtom = atom<MobileTaskState>({
  status: 'idle',
  goal: '',
  tier: null,
  step: 0,
  lastAction: null,
  summary: null,
  error: null,
  startedAt: null,
  app: null,
  trail: [],
})

const CACHE_KEY = 'moch.mobile.macros.v1'
const MAX_STEPS = 18
const MAX_CACHE_ENTRIES = 60
const MAX_CACHE_STEPS = 24
const LOCAL_MODEL_ID = 'moch-fg270m-v31'

interface ToolCall {
  name: string
  args: MobileToolArgs
}

interface MacroEntry {
  steps: ToolCall[]
  updatedAt: number
}

type MacroMap = Record<string, MacroEntry>

interface LoopOutcome {
  kind: 'done' | 'handoff' | 'failed' | 'stopped' | 'denied' | 'protected' | 'max'
  summary?: string
  error?: string
  steps: ToolCall[]
  lastSnapshot: MobileSnapshot | null
}

interface NextCall {
  call: ToolCall | null
  error?: string
  protected?: boolean
}

type ModelNext = (snapshot: MobileSnapshot, history: string[]) => Promise<NextCall>

let runSeq = 0
let activeRun = false

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function patchTask(patch: Partial<MobileTaskState>) {
  mobileTaskAtom.set({ ...mobileTaskAtom.get(), ...patch })
}

function trail(line: string) {
  const cur = mobileTaskAtom.get().trail ?? []
  mobileTaskAtom.set({ ...mobileTaskAtom.get(), trail: [...cur, line].slice(-10) })
}

function isActive(): boolean {
  const s = mobileTaskAtom.get().status
  return s === 'starting' || s === 'running'
}

function cacheKey(app: string, goal: string): string {
  return `${app}::${normalizeGoal(goal).slice(0, 160)}`
}

async function loadMacros(): Promise<MacroMap> {
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as MacroMap
  } catch {
    return {}
  }
}

async function saveMacros(map: MacroMap): Promise<void> {
  try {
    const entries = Object.entries(map)
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, MAX_CACHE_ENTRIES)
    await AsyncStorage.setItem(CACHE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    // Cache is an optimization; a failed write must never fail the task.
  }
}

/** Exposed for Settings → Mobile Control (a future "reset learned steps" row). */
export async function clearMobileMacroCache(): Promise<void> {
  try {
    await AsyncStorage.removeItem(CACHE_KEY)
  } catch {}
}

function isCacheable(call: ToolCall): boolean {
  return (
    call.name !== 'phone_snapshot' &&
    call.name !== 'phone_done' &&
    call.name !== 'phone_request_handoff'
  )
}

async function getSnapshot(status: MobileControlStatus, full = false): Promise<MobileSnapshot> {
  const raw = await mobileRelayCall(status, '/snapshot', { full }, 15_000)
  return {
    ok: raw.ok !== false,
    app: typeof (raw as any).app === 'string' ? (raw as any).app : '',
    lines: Array.isArray((raw as any).lines) ? (raw as any).lines.map(String) : [],
    flagSecure: !!(raw as any).flagSecure,
    sensitive: !!(raw as any).sensitive,
    allowed: (raw as any).allowed !== false,
    hasPassword: !!(raw as any).hasPassword,
    width: Number((raw as any).width ?? 0),
    height: Number((raw as any).height ?? 0),
    ownApp: !!(raw as any).ownApp,
    error: typeof raw.error === 'string' ? raw.error : typeof raw.message === 'string' ? raw.message : null,
  }
}

function traceCall(
  goal: string,
  snapshot: MobileSnapshot,
  call: ToolCall,
  ok: boolean,
  userCorrection = false,
) {
  if (snapshotIsProtected(snapshot)) return
  void appendMobileTrace({
    goal,
    app_package: snapshot.app,
    screen_lines: snapshot.lines,
    has_password: snapshot.hasPassword,
    flag_secure: snapshot.flagSecure,
    action: { name: call.name, args: call.args },
    outcome_success: ok,
    user_correction: userCorrection,
  })
}

interface StepResult {
  ok: boolean
  message: string
  raw?: MobileActionResponse
}

function asRecord(value: unknown): MobileToolArgs {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as MobileToolArgs) : {}
}

async function executeCall(status: MobileControlStatus, call: ToolCall): Promise<StepResult> {
  const errs = validateCall(call.name, call.args)
  if (errs.length) return { ok: false, message: errs.join(', ') }
  const args = call.args
  if (call.name === 'phone_done') {
    return { ok: true, message: String(args.summary ?? 'Done') }
  }
  let route = ''
  let body: Record<string, unknown> = {}
  let timeout = 130_000
  switch (call.name) {
    case 'phone_snapshot':
      route = '/snapshot'
      body = { full: args.full === true }
      timeout = 15_000
      break
    case 'phone_tap':
      route = '/tap'
      body = {
        ...(typeof args.target === 'string' ? { target: args.target } : {}),
        ...(typeof args.x === 'number' ? { x: args.x } : {}),
        ...(typeof args.y === 'number' ? { y: args.y } : {}),
      }
      break
    case 'phone_type':
      route = '/type'
      body = {
        target: String(args.target ?? ''),
        text: String(args.text ?? ''),
        submit: args.submit === true,
        clear: args.clear === true,
      }
      break
    case 'phone_scroll':
      route = '/scroll'
      body = { direction: String(args.direction ?? 'down'), amount: String(args.amount ?? 'medium') }
      timeout = 30_000
      break
    case 'phone_back':
      route = '/back'
      break
    case 'phone_home':
      route = '/home'
      break
    case 'phone_launch_app':
      route = '/launch_app'
      body = { app_name: String(args.app_name ?? '') }
      break
    case 'phone_press':
      route = '/press'
      body = { key: String(args.key ?? '') }
      break
    case 'phone_wait': {
      route = '/wait'
      const seconds = typeof args.seconds === 'number' ? args.seconds : 1
      body = { seconds }
      timeout = Math.ceil(seconds * 1000) + 15_000
      break
    }
    case 'phone_request_handoff':
      route = '/request_handoff'
      body = { reason: String(args.reason ?? ''), risk_level: String(args.risk_level ?? 'confirm') }
      break
    default:
      return { ok: false, message: `Unknown tool: ${call.name}` }
  }
  try {
    const raw = await mobileRelayCall(status, route, body, timeout)
    if (raw.ok === false) {
      return { ok: false, message: raw.error || raw.message || 'Mobile Control relay refused the action', raw }
    }
    return { ok: true, message: raw.message ?? 'ok', raw }
  } catch (e) {
    return { ok: false, message: errMessage(e) }
  }
}

function firstCall(step: GroqStep): NextCall {
  if (step.calls.length) {
    const c = step.calls[0]
    if (!c.args || typeof c.args !== 'object' || Array.isArray(c.args)) {
      return { call: null, error: 'tool-call arguments were not a JSON object' }
    }
    return { call: { name: c.name, args: c.args as MobileToolArgs } }
  }
  const parsed = parseFunctionCall(step.content)
  if (!parsed) return { call: null, error: 'no phone_* function call in the model reply' }
  if (!parsed.args || typeof parsed.args !== 'object' || Array.isArray(parsed.args)) {
    return { call: null, error: 'could not parse the function-call arguments' }
  }
  return { call: { name: parsed.name, args: parsed.args } }
}

async function localChatStep(local: LocalModelStatus, messages: GroqChatMessage[]): Promise<GroqStep> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  try {
    const base = local.baseUrl.replace(/\/+$/, '')
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: LOCAL_MODEL_ID,
        messages,
        tools: MOBILE_TOOLS,
        tool_choice: 'auto',
        temperature: 0,
        max_tokens: 160,
        stop: ['<end_of_turn>', '<end_function_call>', '<eos>'],
      }),
      signal: controller.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`local llama-server ${res.status}: ${text.slice(0, 220)}`)
    const json = JSON.parse(text) as any
    const message = json?.choices?.[0]?.message ?? {}
    const content = typeof message.content === 'string' ? message.content : ''
    return { content, calls: messageCalls(message) }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('local FunctionGemma request timed out')
    throw e instanceof Error ? e : new Error(String(e))
  } finally {
    clearTimeout(timer)
  }
}

function goalWantsReasoning(goal: string): boolean {
  return /\b(explain|compare|plan|summari[sz]e|why|how many|calculate|decide|choose|recommend|draft|rewrite)\b|اشرح|قارن|خطط|لخص|لماذا|احسب|اختر|اقترح/i.test(
    goal,
  )
}

async function ensureLocalReady(): Promise<LocalModelStatus | null> {
  try {
    let st = await getLocalModelStatus()
    if (st.ok && st.running) return st
    // A model still loading answers /health 503: wait for it instead of
    // spawning a second server.
    if (st.ok && st.starting) {
      for (let i = 0; i < 24; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2500))
        st = await getLocalModelStatus()
        if (st.ok && st.running) return st
        if (!st.starting) break
      }
      return null
    }
    if (!st.ok || !st.modelPresent || !st.serverPresent) return null
    st = await startLocalModel(false)
    if (st.ok && st.running) return st
    if (st.ok && st.logTail) {
      throw new Error(`Local model failed to start: ${st.error || st.lastExit || 'see Settings'} ${st.logTail.slice(-400)}`)
    }
    return null
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Local model failed to start')) throw e
    return null
  }
}

function requestRiskFor(snapshot: MobileSnapshot): 'confirm' | 'sensitive' | 'secure_screen' {
  if (snapshot.flagSecure || snapshot.sensitive) return 'secure_screen'
  if (snapshot.hasPassword) return 'sensitive'
  return 'sensitive'
}

/** Execute a Tier 0 cache entry against the live screen. Returns true on success. */
async function replayMacro(
  status: MobileControlStatus,
  key: string,
  goal: string,
  seq: number,
): Promise<boolean> {
  const macros = await loadMacros()
  const entry = macros[key]
  if (!entry || !Array.isArray(entry.steps) || entry.steps.length === 0) return false
  patchTask({ status: 'running', tier: 0, step: 0, app: mobileTaskAtom.get().app })
  let stepNo = 0
  for (const rawCall of entry.steps) {
    if (seq !== runSeq) return true
    if (await isMobileStopRequested()) {
      patchTask({ status: 'stopped' })
      return true
    }
    const call: ToolCall = { name: String(rawCall?.name ?? ''), args: asRecord(rawCall?.args) }
    if (call.name === 'phone_done' || call.name === 'phone_request_handoff') {
      // A stale/manual cache must not auto-confirm or auto-handoff.
      delete macros[key]
      await saveMacros(macros)
      return false
    }
    const errs = validateCall(call.name, call.args)
    if (errs.length) {
      delete macros[key]
      await saveMacros(macros)
      return false
    }
    let snapshot: MobileSnapshot
    try {
      snapshot = await getSnapshot(status)
    } catch {
      return false
    }
    if (!snapshot.ok || !snapshot.allowed) return false
    stepNo++
    patchTask({ step: stepNo, lastAction: callLabel(call.name, call.args) })
    const res = await executeCall(status, call)
    traceCall(goal, snapshot, call, res.ok)
    if (seq !== runSeq) return true
    if (!res.ok) {
      delete macros[key]
      await saveMacros(macros)
      return false
    }
  }
  if (seq !== runSeq) return true
  patchTask({
    status: 'done',
    tier: 0,
    step: stepNo,
    summary: 'Repeated previous verified steps.',
    error: null,
  })
  return true
}

/**
 * Poll until the active accessibility window actually leaves Moch's own UI.
 * On MIUI 14 / Android 13, `GLOBAL_ACTION_HOME` takes ~800ms+ before
 * `rootInActiveWindow` switches away from MainActivity.
 */
interface LeaveAttempt {
  /** Non-null only when a readable, non-Moch snapshot was observed. */
  snapshot: MobileSnapshot | null
  /** Latest snapshot seen, even when it was still Moch or had failed. */
  last: MobileSnapshot | null
}

/** Compact snapshot state for actionable "could not leave Moch" errors. */
function snapshotSummary(last: MobileSnapshot | null): string {
  if (!last) return 'no snapshot was returned'
  const app = last.app || '(empty)'
  const error = last.error ? last.error.slice(0, 160) : 'none'
  return `ok=${last.ok} app=${app} ownApp=${last.ownApp === true} error=${error}`
}

async function waitToLeaveOwnApp(
  status: MobileControlStatus,
  seq: number,
  timeoutMs = 3_000,
): Promise<LeaveAttempt> {
  const deadline = Date.now() + timeoutMs
  let last: MobileSnapshot | null = null
  while (Date.now() < deadline) {
    if (seq !== runSeq) return { snapshot: null, last }
    if (await isMobileStopRequested()) return { snapshot: null, last }
    try {
      const snap = await getSnapshot(status)
      last = snap
      if (snap.ok && !snap.ownApp && snap.app) return { snapshot: snap, last }
    } catch (e) {
      // Transient window transition error; keep polling until the deadline,
      // but remember the failure so the caller can report what actually broke.
      last = {
        ok: false,
        app: '',
        lines: [],
        flagSecure: false,
        sensitive: false,
        allowed: true,
        hasPassword: false,
        width: 0,
        height: 0,
        ownApp: false,
        error: errMessage(e).slice(0, 160),
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  const snapshot = last && last.ok && !last.ownApp && last.app ? last : null
  return { snapshot, last }
}

/** Run one model tier to phone_done / handoff / failure. */
async function runModelTier(
  tier: 1 | 2,
  goal: string,
  status: MobileControlStatus,
  seq: number,
  next: ModelNext,
): Promise<LoopOutcome> {
  let history: string[] = []
  const steps: ToolCall[] = []
  let failures = 0
  let lastSnapshot: MobileSnapshot | null = null
  let lastActionKey = ''
  let lastScreenSig = ''
  let repeatCount = 0

  for (let stepNo = 1; stepNo <= MAX_STEPS; stepNo++) {
    if (seq !== runSeq) return { kind: 'stopped', steps, lastSnapshot }
    if (await isMobileStopRequested()) return { kind: 'stopped', steps, lastSnapshot }

    let snapshot: MobileSnapshot
    try {
      snapshot = await getSnapshot(status)
    } catch (e) {
      trail(`snapshot error: ${errMessage(e).slice(0, 90)}`)
      return { kind: 'failed', error: errMessage(e), steps, lastSnapshot }
    }
    lastSnapshot = snapshot
    trail(`tier ${tier === 1 ? 'local' : 'cloud'} step ${stepNo}: ${snapshot.app || '?'} ${snapshot.lines.length} lines`)
    if (snapshot.ownApp) {
      const left = await waitToLeaveOwnApp(status, seq)
      if (seq !== runSeq) return { kind: 'stopped', steps, lastSnapshot }
      if (await isMobileStopRequested()) return { kind: 'stopped', steps, lastSnapshot }
      if (!left.snapshot) {
        return {
          kind: 'failed',
          error: `Still on Moch screen — could not switch to the target app (${snapshotSummary(left.last)}).`,
          steps,
          lastSnapshot: left.last ?? lastSnapshot,
        }
      }
      snapshot = left.snapshot
      lastSnapshot = snapshot
      trail(`switched to ${snapshot.app} ${snapshot.lines.length} lines`)
    }
    if (!snapshot.ok) {
      return {
        kind: 'failed',
        error: snapshot.error || 'Could not read the phone screen.',
        steps,
        lastSnapshot,
      }
    }
    if (!snapshot.allowed) {
      return {
        kind: 'failed',
        error: 'This app is blocked by the Mobile Control allow/block list.',
        steps,
        lastSnapshot,
      }
    }
    if (tier === 2 && snapshotIsProtected(snapshot)) {
      return { kind: 'protected', steps, lastSnapshot }
    }
    patchTask({
      status: 'running',
      tier,
      step: stepNo,
      app: snapshot.app,
    })

    let nextCall: NextCall
    try {
      nextCall = await next(snapshot, history)
    } catch (e) {
      failures++
      history.push(`model error: ${errMessage(e).slice(0, 140)}`)
      trail(`model error: ${errMessage(e).slice(0, 90)}`)
      if (failures >= 2) {
        return { kind: 'failed', error: errMessage(e), steps, lastSnapshot }
      }
      continue
    }
    if (seq !== runSeq) return { kind: 'stopped', steps, lastSnapshot }
    if (nextCall.protected) {
      return { kind: 'protected', steps, lastSnapshot }
    }
    if (!nextCall.call) {
      failures++
      history.push(`model: ${nextCall.error ?? 'no call'}`)
      trail(`model: ${nextCall.error ?? 'no call'}`)
      if (failures >= 2) {
        return { kind: 'failed', error: nextCall.error || 'The model did not produce a valid phone_* call.', steps, lastSnapshot }
      }
      continue
    }
    const call = nextCall.call
    const validation = validateCall(call.name, call.args)
    if (validation.length) {
      failures++
      history.push(`invalid call ${call.name}: ${validation.join(', ')}`)
      trail(`invalid call ${call.name}: ${validation.join(', ')}`)
      if (failures >= 2) {
        return { kind: 'failed', error: `Invalid tool call: ${validation.join(', ')}`, steps, lastSnapshot }
      }
      continue
    }

    if (call.name === 'phone_done') {
      const summary = String(call.args.summary ?? '').trim()
      trail(`done: ${summary.slice(0, 80)}`)
      traceCall(goal, snapshot, call, true)
      if (seq !== runSeq) return { kind: 'stopped', steps, lastSnapshot }
      return { kind: 'done', summary: summary || 'Task completed.', steps, lastSnapshot }
    }

    if (call.name !== 'phone_wait' && call.name !== 'phone_snapshot' && call.name !== 'phone_request_handoff') {
      const sortedArgs = Object.fromEntries(
        Object.keys(call.args).sort().map((k) => [k, call.args[k]]),
      )
      const aKey = `${call.name}:${JSON.stringify(sortedArgs)}`
      const sSig = `${snapshot.app}::${snapshot.lines.join('|')}`
      if (aKey === lastActionKey && sSig === lastScreenSig) {
        repeatCount++
        if (repeatCount >= 2) {
          trail(`loop break: repeated ${callLabel(call.name, call.args)} with no change`)
          return {
            kind: 'failed',
            error: `Repeated "${callLabel(call.name, call.args)}" with no screen change.`,
            steps,
            lastSnapshot,
          }
        }
        history.push('same action caused no screen change — try phone_launch_app or a different element')
      } else {
        lastActionKey = aKey
        lastScreenSig = sSig
        repeatCount = 0
      }
    }

    patchTask({ lastAction: callLabel(call.name, call.args) })
    const res = await executeCall(status, call)
    trail(`${callLabel(call.name, call.args)} -> ${res.ok ? 'ok' : res.message.slice(0, 90)}`)
    if (seq !== runSeq) return { kind: 'stopped', steps, lastSnapshot }

    if (call.name === 'phone_request_handoff') {
      const accepted = res.raw?.accepted === true
      traceCall(goal, snapshot, call, accepted, true)
      if (accepted) {
        return {
          kind: 'handoff',
          summary: 'The human took over the phone.',
          steps,
          lastSnapshot,
        }
      }
      return {
        kind: 'denied',
        error: 'Control was NOT handed over (declined or timed out). The risky action was not executed.',
        steps,
        lastSnapshot,
      }
    }

    traceCall(goal, snapshot, call, res.ok)
    if (!res.ok) {
      failures++
      history.push(`${callLabel(call.name, call.args)} -> failed: ${res.message.slice(0, 120)}`)
      if (/Stopped by the user/i.test(res.message)) {
        return { kind: 'stopped', steps, lastSnapshot }
      }
      if (/user denied|did not approve|denied the|Control was NOT handed over/i.test(res.message)) {
        return { kind: 'denied', error: res.message, steps, lastSnapshot }
      }
      if (failures >= 2) {
        return { kind: 'failed', error: res.message, steps, lastSnapshot }
      }
      continue
    }

    failures = 0
    history.push(`${callLabel(call.name, call.args)} -> ok`)
    if (call.name !== 'phone_snapshot' && isCacheable(call)) {
      steps.push({ name: call.name, args: call.args })
    }
  }
  return {
    kind: 'max',
    error: `Reached the ${MAX_STEPS}-step limit without phone_done.`,
    steps,
    lastSnapshot,
  }
}

async function saveCacheFor(app: string, goal: string, outcome: LoopOutcome): Promise<void> {
  if (outcome.kind !== 'done') return
  if (outcome.lastSnapshot && snapshotIsProtected(outcome.lastSnapshot)) return
  const steps = outcome.steps.slice(0, MAX_CACHE_STEPS)
  if (!steps.length) return
  const macros = await loadMacros()
  macros[cacheKey(app, goal)] = { steps, updatedAt: Date.now() }
  await saveMacros(macros)
}

async function requestProtectedHandoff(
  status: MobileControlStatus,
  snapshot: MobileSnapshot,
): Promise<void> {
  try {
    const raw = await mobileRelayCall(
      status,
      '/request_handoff',
      {
        reason: 'Protected screen — please take over and complete this step yourself.',
        risk_level: requestRiskFor(snapshot),
      },
      130_000,
    )
    if (raw.ok !== false && raw.accepted === true) {
      patchTask({ status: 'waiting_user', summary: 'The human took over the phone.', error: null })
    } else {
      patchTask({
        status: 'error',
        error: 'Control was not handed over. Complete the protected step manually.',
      })
    }
  } catch (e) {
    patchTask({ status: 'error', error: errMessage(e) })
  }
}

async function settleOutcome(
  outcome: LoopOutcome,
  status: MobileControlStatus,
  goal: string,
  app: string,
  seq: number,
): Promise<void> {
  if (seq !== runSeq) return
  trail(`result: ${outcome.kind}${outcome.error ? ` — ${outcome.error.slice(0, 90)}` : ''}`)
  switch (outcome.kind) {
    case 'done':
      await saveCacheFor(app, goal, outcome)
      patchTask({
        status: 'done',
        tier: mobileTaskAtom.get().tier,
        summary: outcome.summary ?? 'Task completed.',
        error: null,
      })
      return
    case 'handoff':
      patchTask({ status: 'waiting_user', summary: outcome.summary ?? 'The human took over.', error: null })
      return
    case 'stopped':
      patchTask({ status: 'stopped', error: null })
      return
    case 'denied':
      patchTask({ status: 'stopped', error: outcome.error ?? 'Denied by the user.' })
      return
    case 'protected': {
      if (outcome.lastSnapshot) await requestProtectedHandoff(status, outcome.lastSnapshot)
      else patchTask({ status: 'error', error: 'Protected screen — cloud fallback cannot read it.' })
      return
    }
    case 'failed':
      patchTask({ status: 'error', error: outcome.error ?? 'Mobile Control failed.' })
      return
    case 'max':
      patchTask({ status: 'error', error: outcome.error ?? 'Step limit reached.' })
      return
  }
}

function makeLocalNext(
  local: LocalModelStatus,
  goal: string,
): ModelNext {
  return async (snapshot, history) => {
    const prompt = buildMochPrompt(goal, snapshot.app, snapshot.lines, history)
    // `system` renders identically to `developer` in the FunctionGemma chat
    // template (`<start_of_turn>developer`) and is accepted by every
    // llama-server version (older builds reject the role `developer`).
    const messages: GroqChatMessage[] = [
      { role: 'system', content: DEVELOPER_PROMPT },
      { role: 'user', content: prompt },
    ]
    const step = await localChatStep(local, messages)
    return firstCall(step)
  }
}

function makeCloudNext(
  status: MobileControlStatus,
  goal: string,
): ModelNext {
  return async (snapshot, history) => {
    if (snapshotIsProtected(snapshot)) return { call: null, protected: true }
    let png: string | null = null
    try {
      const shot = await mobileRelayCall(status, '/screenshot', {}, 20_000)
      if (shot.ok === false && shot.flagSecure) return { call: null, protected: true }
      if (shot.ok !== false && typeof shot.png_base64 === 'string' && shot.png_base64.length > 0) {
        png = shot.png_base64
      }
    } catch {
      png = null
    }
    const prompt = buildMochPrompt(goal, snapshot.app, snapshot.lines, history)
    const userContent: GroqChatMessage['content'] = png
      ? [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
        ]
      : prompt
    const messages: GroqChatMessage[] = [
      { role: 'system', content: DEVELOPER_PROMPT },
      { role: 'user', content: userContent },
    ]
    const step = await groqChatStep(messages, MOBILE_TOOLS, 120_000)
    return firstCall(step)
  }
}

/**
 * Run a Mobile Control goal through the three tiers. Never throws: the task
 * status atom is the result surface.
 */
export async function runMobileGoal(rawGoal: string): Promise<MobileTaskState> {
  const goal = rawGoal.trim()
  const current = mobileTaskAtom.get()
  if (isActive() || activeRun) return current
  if (!goal) {
    patchTask({ status: 'error', error: 'Type or say a goal first.', goal: '' })
    return mobileTaskAtom.get()
  }
  const seq = ++runSeq
  activeRun = true
  mobileTaskAtom.set({
    status: 'starting',
    goal,
    tier: null,
    step: 0,
    lastAction: null,
    summary: null,
    error: null,
    startedAt: Date.now(),
    app: null,
    trail: [],
  })

  try {
    let status = await ensureMobileRelay()
    if (!status.accessibilityEnabled) {
      throw new Error(
        'Moch Mobile Control accessibility service is not enabled. Open Settings → Mobile Control → Open accessibility settings, enable Moch Mobile Control, then retry.',
      )
    }
    await clearMobileStop().catch(() => {})
    status = await ensureMobileRelay()
    if (seq !== runSeq) return mobileTaskAtom.get()

    const local = await ensureLocalReady()
    const cloud = await groqFallbackReady()

    let initial: MobileSnapshot
    try {
      initial = await getSnapshot(status)
    } catch (e) {
      throw new Error(errMessage(e))
    }
    if (!initial.ok) throw new Error(initial.error || 'Could not read the phone screen.')
    if (!initial.allowed) throw new Error('This app is blocked by the Mobile Control allow/block list.')

    // Direct single-app launch fast-path ("Open Settings", "Launch YouTube").
    // Launch BEFORE going Home: Moch's Activity is still resumed, so Android
    // permits startActivity (no background-activity-launch block) and we never
    // have to wait for MIUI's launcher window to surface in activeRoot().
    // Still executes through the relay's policy, risk and approval gates.
    const directApp = simpleLaunchTarget(goal)
    if (directApp) {
      const call: ToolCall = { name: 'phone_launch_app', args: { app_name: directApp } }
      patchTask({ step: 1, lastAction: callLabel(call.name, call.args) })
      const res = await executeCall(status, call)
      trail(`${callLabel(call.name, call.args)} -> ${res.ok ? 'ok' : res.message.slice(0, 90)}`)
      traceCall(goal, initial, call, res.ok)
      if (seq !== runSeq) return mobileTaskAtom.get()
      if (res.ok) {
        await settleOutcome(
          { kind: 'done', summary: res.message, steps: [call], lastSnapshot: initial },
          status,
          goal,
          initial.app,
          seq,
        )
        return mobileTaskAtom.get()
      }
      if (/Stopped by the user/i.test(res.message)) {
        await settleOutcome({ kind: 'stopped', steps: [], lastSnapshot: initial }, status, goal, initial.app, seq)
        return mobileTaskAtom.get()
      }
      if (/user denied|did not approve|denied the|Control was NOT handed over/i.test(res.message)) {
        await settleOutcome(
          { kind: 'denied', error: res.message, steps: [], lastSnapshot: initial },
          status,
          goal,
          initial.app,
          seq,
        )
        return mobileTaskAtom.get()
      }
    }

    // The user started the task from Moch's own screen (Settings → Mobile
    // Control). Driving Moch's own UI is never the goal — go Home first and
    // wait until the active accessibility window actually leaves Moch (MIUI
    // takes ~800ms+ to pause the activity and swap rootInActiveWindow).
    if (initial.ownApp) {
      await executeCall(status, { name: 'phone_home', args: {} })
      const left = await waitToLeaveOwnApp(status, seq)
      if (seq !== runSeq) return mobileTaskAtom.get()
      if (await isMobileStopRequested()) {
        patchTask({ status: 'stopped', error: null })
        return mobileTaskAtom.get()
      }
      if (!left.snapshot) {
        throw new Error(
          `Could not leave Moch screen to control other apps. Press Home and retry. (${snapshotSummary(left.last)})`,
        )
      }
      initial = left.snapshot
      trail('left Moch screen -> Home')
    }
    trail(`screen: ${initial.app}`)
    patchTask({ app: initial.app, status: 'running' })

    // Tier 0: a repeat of a goal that already finished with phone_done.
    if (await replayMacro(status, cacheKey(initial.app, goal), goal, seq)) {
      return mobileTaskAtom.get()
    }
    if (seq !== runSeq) return mobileTaskAtom.get()

    if (!local && !cloud.ok) {
      throw new Error(
        'No local FunctionGemma server is running and cloud fallback is off. Import/start moch-fg270m-q8_0.gguf or add a Groq key in Settings → Mobile Control.',
      )
    }

    const preferCloud =
      cloud.ok && !snapshotIsProtected(initial) && (snapshotIsCanvas(initial) || goalWantsReasoning(goal))

    const runTier = async (tier: 1 | 2): Promise<LoopOutcome> => {
      if (tier === 1) {
        if (!local) throw new Error('local model is not available')
        return runModelTier(1, goal, status, seq, makeLocalNext(local, goal))
      }
      return runModelTier(2, goal, status, seq, makeCloudNext(status, goal))
    }

    if (preferCloud) {
      const cloudOutcome = await runTier(2)
      if (['done', 'handoff', 'stopped', 'denied', 'protected'].includes(cloudOutcome.kind)) {
        await settleOutcome(cloudOutcome, status, goal, initial.app, seq)
        return mobileTaskAtom.get()
      }
      if (local) {
        const localOutcome = await runTier(1)
        await settleOutcome(localOutcome, status, goal, initial.app, seq)
        return mobileTaskAtom.get()
      }
      await settleOutcome(cloudOutcome, status, goal, initial.app, seq)
      return mobileTaskAtom.get()
    }

    if (local) {
      const localOutcome = await runTier(1)
      if (['done', 'handoff', 'stopped', 'denied', 'protected'].includes(localOutcome.kind)) {
        await settleOutcome(localOutcome, status, goal, initial.app, seq)
        return mobileTaskAtom.get()
      }
      if (cloud.ok) {
        const cloudOutcome = await runTier(2)
        await settleOutcome(cloudOutcome, status, goal, initial.app, seq)
        return mobileTaskAtom.get()
      }
      await settleOutcome(localOutcome, status, goal, initial.app, seq)
      return mobileTaskAtom.get()
    }

    if (cloud.ok) {
      const cloudOutcome = await runTier(2)
      await settleOutcome(cloudOutcome, status, goal, initial.app, seq)
      return mobileTaskAtom.get()
    }
    throw new Error('No model tier available.')
  } catch (e) {
    if (seq === runSeq) {
      trail(`error: ${errMessage(e).slice(0, 120)}`)
      patchTask({ status: 'error', error: errMessage(e) })
    }
  } finally {
    if (seq === runSeq) activeRun = false
  }
  return mobileTaskAtom.get()
}

/** Stop both the controller loop and any pending native handoff card. */
export async function stopMobileGoal(): Promise<void> {
  runSeq++
  activeRun = false
  try {
    await requestMobileStop()
  } catch {}
  const st = mobileTaskAtom.get()
  if (st.status === 'starting' || st.status === 'running' || st.status === 'waiting_user') {
    patchTask({ status: 'stopped' })
  }
}

export function resetMobileTask(): void {
  runSeq++
  activeRun = false
  mobileTaskAtom.set({
    status: 'idle',
    goal: '',
    tier: null,
    step: 0,
    lastAction: null,
    summary: null,
    error: null,
    startedAt: null,
    app: null,
    trail: [],
  })
}

/** Exported for tests / future diagnostics. */
export const _mobileAgentInternals = {
  cacheKey,
  goalWantsReasoning,
  firstCall,
  isCacheable,
  requestRiskFor,
  MOBILE_MODEL_ID: LOCAL_MODEL_ID,
  GROQ_MODEL: GROQ_VISION_MODEL,
}
