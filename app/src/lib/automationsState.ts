import { atom } from 'nanostores'
import { isConnected, rpc } from './gateway'
import { thinkerAtom } from './thinker'
import { ocAutomationsList, type OcAutomation, type OcAutomationTrigger } from './opencodeClient'

/**
 * How many automations are currently active — the sidebar's little Mochi row
 * next to "Automations". Paused and canceled jobs don't count.
 */
export const runningAutomationCount = atom(0)

/** A minimal slice of the cron job shape (the screen owns the full type). */
export interface CronJobLite {
  enabled?: boolean
  state?: string | null
}

/** Active = not paused (disabled/paused) and not canceled. */
export function countRunningJobs(jobs: CronJobLite[]): number {
  return jobs.filter((j) => {
    if (j.enabled === false) return false
    const st = (j.state ?? '').toLowerCase()
    return st !== 'paused' && !st.includes('cancel')
  }).length
}

/**
 * Re-count from the backend. The automations screen mirrors its own loads
 * into the store; this covers everywhere else (connect, background poll) so
 * the row is fresh before the screen is ever visited. Thinker-aware: in
 * OpenCode mode the count comes from the OpenCode automation API, not the
 * Hermes cron.
 */
export async function refreshRunningAutomations(): Promise<void> {
  if (!isConnected.get()) return
  try {
    if (thinkerAtom.get() === 'opencode') {
      const rows = await ocAutomationsList()
      runningAutomationCount.set((rows ?? []).filter(ocAutomationActive).length)
      return
    }
    const res = await rpc<{ jobs?: CronJobLite[] }>('cron.manage', { action: 'list', include_disabled: true })
    runningAutomationCount.set(countRunningJobs(res?.jobs ?? []))
  } catch {
    // Keep the previous count — the next refresh (poll or screen visit) retries.
  }
}

// ── OpenCode automations adapter ────────────────────────────────────────────
//
// The Automations screen renders one Job shape; in OpenCode mode its rows are
// OpenCode automations mapped onto that shape here, so the screen keeps one
// render path for both thinkers. Edit (the /cron rewrite flow) has no
// OpenCode equivalent — the screen hides it; create/pause/resume/run/delete
// map 1:1 onto the experimental automation API.

/** True when an automation would still fire (not paused, not done). */
export function ocAutomationActive(a: OcAutomation): boolean {
  return a.status !== 'paused' && a.status !== 'done'
}

/** Human schedule line for the card chip ("0 9 * * *" / "every 30m" / "at …"). */
export function ocTriggerLabel(trg: OcAutomationTrigger): string {
  switch (trg.type) {
    case 'cron': return trg.cron ?? 'cron'
    case 'every': return `every ${trg.every ?? '?'}`
    case 'at': return `at ${trg.at ?? '?'}`
    case 'event': return `on ${trg.server ?? '?'}/${trg.event ?? '?'}`
    default: return trg.type
  }
}

/** The prompt/shell line the card previews. */
export function ocActionPreview(a: OcAutomation): string {
  if (a.action.type === 'shell') return a.action.command ?? ''
  if (a.action.type === 'prompt') return a.action.prompt ?? ''
  return `[${a.action.type}]`
}

export interface OcJobLite {
  job_id: string
  name?: string
  schedule?: string
  prompt_preview?: string
  repeat?: string | null
  deliver?: string | null
  next_run_at?: string | null
  last_run_at?: string | null
  last_status?: string | null
  enabled?: boolean
  state?: string | null
}

/** Map an OpenCode automation onto the screen's job shape. */
export function ocAutomationToJob(a: OcAutomation): OcJobLite {
  return {
    job_id: a.id,
    name: a.name,
    schedule: ocTriggerLabel(a.trigger),
    prompt_preview: ocActionPreview(a),
    enabled: ocAutomationActive(a),
    state: a.status ?? null,
    next_run_at: a.nextDueAt ?? null,
    last_run_at: a.lastRunAt ?? null,
    last_status: a.lastOutcome ?? null,
  }
}

/**
 * Parse the create-form's schedule field into an OpenCode trigger. Accepted:
 * cron expressions (5–6 fields), "every <duration>", or an at-time
 * ("2026-10-27T09:00" / "HH:MM"). Everything else is rejected with the
 * localized hint key so the form can say what IS accepted.
 */
export function parseOcTrigger(
  schedule: string,
): { ok: true; trigger: OcAutomationTrigger } | { ok: false; reason: 'badSchedule' } {
  const s = schedule.trim()
  if (!s) return { ok: false, reason: 'badSchedule' }
  if (/^every\s+\S+/i.test(s)) {
    return { ok: true, trigger: { type: 'every', every: s.replace(/^every\s+/i, '') } }
  }
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})?$/.test(s) || /^\d{1,2}:\d{2}$/.test(s)) {
    return { ok: true, trigger: { type: 'at', at: s } }
  }
  // Cron: 5–6 whitespace-separated fields of cron vocabulary.
  if (/^[\d*/,A-Za-z-]+(\s+[\d*/,A-Za-z-]+){4,5}$/.test(s)) {
    return { ok: true, trigger: { type: 'cron', cron: s } }
  }
  return { ok: false, reason: 'badSchedule' }
}
