/**
 * Pure history merging & turn-grouping helpers — NO React Native / AsyncStorage
 * imports, so `scripts/test-history-merge.ts` can verify every edge case directly.
 *
 * Solves two bugs:
 * 1. Consecutive assistant step rows in server history (multi-tool turns,
 *    interim commentary, length continuations) are merged into ONE assistant
 *    bubble between user turns, matching live streaming and `ocHistory.ts`.
 * 2. Reconciling server history on `session.resume` / mid-turn switch back
 *    preserves any local unpersisted trailing user messages, failed/unconfirmed
 *    user messages, active streaming assistant tails, command cards, and
 *    `res.inflight` turn snapshots from the gateway.
 */

export const HISTORY_TEXT_MAX = 64_000

export interface MergeSegment {
  kind: 'thinking' | 'text' | 'media'
  text: string
  startedAt?: number
  chars?: number
  meta?: string
  mediaType?: 'image' | 'video' | 'audio' | 'file'
  path?: string
  name?: string
  size?: number
  mime?: string
  state?: 'ok' | 'missing'
  localUri?: string
}

export interface MergeCommandMeta {
  name: string
  variant?: string
  suggestion?: string
  hint?: string
}

export interface MergeMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  segments?: MergeSegment[]
  ts: number
  streaming?: boolean
  status?: 'ok' | 'failed' | 'unconfirmed'
  error?: string
  cmd?: MergeCommandMeta
}

export interface ServerInflightTurn {
  user?: string
  assistant?: string
  streaming?: boolean
  /** Gateway turn start time, seconds (or milliseconds for defensive clients). */
  started_at?: number
  corrections?: string[]
  error?: string
  status?: string
}

function segmentsForMessage(m: MergeMessage): MergeSegment[] {
  if (m.segments?.length) return m.segments.map((s) => ({ ...s }))
  return m.text ? [{ kind: 'text', text: m.text }] : []
}

function mergeTwoAssistantMessages(first: MergeMessage, next: MergeMessage): MergeMessage {
  const segs: MergeSegment[] = []
  for (const src of [first, next]) {
    for (const seg of segmentsForMessage(src)) {
      if (seg.kind === 'media') {
        segs.push(seg)
        continue
      }
      const trimmed = seg.text
      if (!trimmed.trim()) continue
      const last = segs[segs.length - 1]
      if (last && last.kind === seg.kind) {
        const joined = seg.kind === 'text' ? `${last.text}\n${trimmed}` : `${last.text}${trimmed}`
        segs[segs.length - 1] = {
          ...last,
          text: joined.slice(0, HISTORY_TEXT_MAX),
          ...(seg.kind === 'thinking'
            ? { chars: (last.chars ?? last.text.length) + (seg.chars ?? trimmed.length) }
            : {}),
        }
      } else {
        segs.push({ ...seg, text: trimmed.slice(0, HISTORY_TEXT_MAX) })
      }
    }
  }
  const text = segs
    .filter((s) => s.kind === 'text')
    .map((s) => s.text)
    .join('\n')
    .slice(0, HISTORY_TEXT_MAX)
  return {
    ...first,
    text,
    ...(segs.length ? { segments: segs } : {}),
    streaming: !!(first.streaming || next.streaming),
    ...(next.status ? { status: next.status } : first.status ? { status: first.status } : {}),
    ...(next.error ? { error: next.error } : first.error ? { error: first.error } : {}),
    ...(next.cmd && !first.cmd ? { cmd: next.cmd } : {}),
  }
}

/** Group consecutive non-command assistant rows between user rows into ONE
 *  assistant message with ordered segments, preventing long multi-step /
 *  multi-part responses from breaking into multiple bubbles on reload. */
export function groupConsecutiveAssistantMessages(rows: MergeMessage[]): MergeMessage[] {
  const out: MergeMessage[] = []
  for (const row of rows) {
    const prev = out[out.length - 1]
    if (row.role === 'assistant' && !row.cmd && prev && prev.role === 'assistant' && !prev.cmd) {
      out[out.length - 1] = mergeTwoAssistantMessages(prev, row)
    } else {
      out.push(row)
    }
  }
  return out
}

function normUserText(text: string): string {
  return text.trim().replace(/\s+/g, ' ')
}

function inflightStartedMs(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value < 1_000_000_000_000 ? value * 1000 : value
}

function stripTrailingFileRefs(text: string): string {
  const lines = text.split('\n')
  while (lines.length && /^\s*@file:/.test(lines[lines.length - 1])) lines.pop()
  return lines.join('\n').trim()
}

function hasTrailingFileRefs(text: string): boolean {
  return stripTrailingFileRefs(text) !== text.trim()
}

function userMatchKey(text: string): string {
  const stripped = stripTrailingFileRefs(text)
  return stripped === '[attachment]' ? '' : normUserText(stripped)
}

function userTextMatches(a: string, b: string): boolean {
  const ak = userMatchKey(a)
  const bk = userMatchKey(b)
  if (ak && bk) return ak === bk
  return !ak && !bk && (
    hasTrailingFileRefs(a) || hasTrailingFileRefs(b) ||
    a.trim() === '[attachment]' || b.trim() === '[attachment]'
  )
}

const TURN_MATCH_WINDOW_MS = 120_000
const ATTACHMENT_MATCH_WINDOW_MS = 600_000

function userRowsMatch(local: MergeMessage, server: MergeMessage): boolean {
  const age = Math.abs(local.ts - server.ts)
  if (userTextMatches(local.text, server.text) && (
    age <= TURN_MATCH_WINDOW_MS ||
    (!!local.segments?.some((s) => s.kind === 'media') && age <= ATTACHMENT_MATCH_WINDOW_MS)
  )) return true
  // Attachment-only local rows have no caption. They may correspond to a
  // refs-only or placeholder server row; order/turn matching disambiguates
  // multiple such turns.
  const localEmpty = !normUserText(local.text)
  const serverEmpty = !userMatchKey(server.text)
  if (localEmpty && serverEmpty && age <= ATTACHMENT_MATCH_WINDOW_MS && (
    !!local.segments?.some((s) => s.kind === 'media') ||
    hasTrailingFileRefs(server.text) || server.text.trim() === '[attachment]'
  )) return true
  // appendRefText budgets the caption to make room for refs. The local row is
  // stamped before upload and the server row after it, so attachment turns get
  // a wider window; ordinary shared prefixes remain non-matches.
  const localKey = normUserText(local.text)
  const serverKey = userMatchKey(server.text)
  return !!local.segments?.some((s) => s.kind === 'media') &&
    hasTrailingFileRefs(server.text) &&
    !!serverKey && localKey.startsWith(serverKey) &&
    age <= ATTACHMENT_MATCH_WINDOW_MS
}

function findMatchingUserIndex(list: MergeMessage[], targetText: string, occurrenceFromEnd = 1): number {
  const want = normUserText(targetText)
  if (!want) return -1
  let seen = 0
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role !== 'user') continue
    if (userTextMatches(list[i].text, targetText)) {
      seen++
      if (seen === occurrenceFromEnd) return i
    }
  }
  return -1
}

function countOccurrences(list: MergeMessage[], targetText: string): number {
  const want = normUserText(targetText)
  if (!want) return 0
  let n = 0
  for (const m of list) {
    if (m.role === 'user' && userTextMatches(m.text, targetText)) n++
  }
  return n
}

function assistantTextAfter(messages: MergeMessage[], userIndex: number): string {
  const parts: string[] = []
  for (let i = userIndex + 1; i < messages.length; i++) {
    const m = messages[i]
    if (m.role === 'user') break
    if (m.role === 'assistant' && !m.cmd && m.text) parts.push(m.text)
  }
  return parts.join('\n')
}

/** Keep local user-row identity/media/status when the server has the same turn. */
function preserveLocalUserRows(merged: MergeMessage[], prevMessages: MergeMessage[]): MergeMessage[] {
  const used = new Set<number>()
  return merged.map((row, rowIdx) => {
    if (row.role !== 'user') return row
    const serverAnswer = assistantTextAfter(merged, rowIdx)
    let bestIdx = -1
    let bestScore = -Infinity
    for (let i = 0; i < prevMessages.length; i++) {
      const candidate = prevMessages[i]
      if (used.has(i) || candidate.role !== 'user' || !userRowsMatch(candidate, row)) continue
      const localAnswerIdx = (() => {
        for (let j = i + 1; j < prevMessages.length; j++) {
          const m = prevMessages[j]
          if (m.role === 'user') break
          if (m.role === 'assistant' && !m.cmd) return j
        }
        return -1
      })()
      if (localAnswerIdx >= 0 && prevMessages[localAnswerIdx].ts < row.ts) continue
      const localAnswer = assistantTextAfter(prevMessages, i)
      let score = Math.max(0, 100 - Math.min(100, Math.abs(candidate.ts - row.ts) / 1000))
      if (serverAnswer && localAnswer) {
        if (serverAnswer === localAnswer) score += 1000
        else if (serverAnswer.startsWith(localAnswer) || localAnswer.startsWith(serverAnswer)) score += 100
      }
      if (candidate.segments?.some((s) => s.kind === 'media')) score += 1
      if (score > bestScore) {
        bestScore = score
        bestIdx = i
      }
    }
    if (bestIdx < 0) return row
    used.add(bestIdx)
    return { ...prevMessages[bestIdx], ts: row.ts }
  })
}

/** Keep local failed assistant rows across an OpenCode forced hydration. The
 *  OpenCode server persists user prompts (and sometimes an incomplete/plain
 *  assistant step) but not the app-facing failure state; without this, a
 *  reconciliation right after `busy` flips false drops the red error row, so
 *  it flashes briefly and disappears. */
function preserveLocalFailedAnswers(merged: MergeMessage[], prevMessages: MergeMessage[]): MergeMessage[] {
  const failedTurns: { user: MergeMessage; failed: MergeMessage }[] = []
  for (let i = 0; i < prevMessages.length; i++) {
    const m = prevMessages[i]
    if (m.role !== 'user') continue
    let failed: MergeMessage | undefined
    for (let j = i + 1; j < prevMessages.length; j++) {
      const next = prevMessages[j]
      if (next.role === 'user') break
      if (next.role === 'assistant' && !next.cmd && next.status === 'failed' && next.error) {
        failed = next
      }
    }
    if (failed) failedTurns.push({ user: m, failed })
  }
  if (!failedTurns.length) return merged
  const out = merged.map((m) => ({ ...m }))
  const usedUsers = new Set<number>()
  const inserts = new Map<number, MergeMessage[]>()
  for (const { user, failed } of failedTurns) {
    let best = -1
    let bestScore = -Infinity
    for (let i = 0; i < out.length; i++) {
      const row = out[i]
      if (row.role !== 'user' || usedUsers.has(i)) continue
      if (!userTextMatches(row.text, user.text)) continue
      const age = Math.abs((row.ts || 0) - (user.ts || 0))
      const score = -Math.min(age, 1e12)
      if (score > bestScore) {
        bestScore = score
        best = i
      }
    }
    if (best < 0) continue
    usedUsers.add(best)
    let assistantIdx = -1
    for (let j = best + 1; j < out.length; j++) {
      if (out[j].role === 'user') break
      if (out[j].role === 'assistant' && !out[j].cmd) {
        assistantIdx = j
        break
      }
    }
    if (assistantIdx >= 0) {
      const existing = out[assistantIdx]
      const useLocalText = failed.text.length > existing.text.length
      out[assistantIdx] = {
        ...existing,
        ...(useLocalText
          ? {
              text: failed.text,
              ...(failed.segments?.length ? { segments: failed.segments } : {}),
            }
          : {}),
        streaming: false,
        status: 'failed',
        error: failed.error,
      }
    } else {
      const list = inserts.get(best) ?? []
      list.push({ ...failed, streaming: false })
      inserts.set(best, list)
    }
  }
  if (!inserts.size) return groupConsecutiveAssistantMessages(out)
  const withInserts: MergeMessage[] = []
  for (let i = 0; i < out.length; i++) {
    withInserts.push(out[i])
    const extra = inserts.get(i)
    if (extra) withInserts.push(...extra)
  }
  return groupConsecutiveAssistantMessages(withInserts)
}

/**
 * Reconcile server history rows + optional `inflight` snapshot with existing
 * local `prevMessages` so mid-turn switches NEVER lose sent user messages,
 * failed/unconfirmed messages, local command cards, or live streaming tails.
 */
export function reconcileHistoryMessages(
  serverMapped: MergeMessage[],
  prevMessages: MergeMessage[],
  opts: {
    inflight?: ServerInflightTurn | null
    makeId: () => string
    now?: number
    /** OpenCode hydration: keep local red error rows, even if the server saved
     *  an assistant step for the same user turn. */
    preserveLocalFailures?: boolean
  },
): MergeMessage[] {
  const now = opts.now ?? Date.now()
  const finish = (rows: MergeMessage[]) => {
    const grouped = groupConsecutiveAssistantMessages(rows)
    return opts.preserveLocalFailures ? preserveLocalFailedAnswers(grouped, prevMessages) : grouped
  }
  let merged = groupConsecutiveAssistantMessages(serverMapped.map((m) => ({ ...m })))

  // 1. Fold gateway `inflight` turn snapshot if the server hasn't flushed it
  //    into `res.messages` yet.
  const inf = opts.inflight
  if (inf) {
    const infUser = typeof inf.user === 'string' ? inf.user.trim() : ''
    const lastServerUserIdx = (() => {
      for (let i = merged.length - 1; i >= 0; i--) {
        if (merged[i].role === 'user') return i
      }
      return -1
    })()
    const lastServerUser = lastServerUserIdx >= 0 ? merged[lastServerUserIdx] : undefined
    const lastServerUserText = lastServerUser ? normUserText(lastServerUser.text) : ''
    const serverTail = lastServerUserIdx >= 0 ? merged.slice(lastServerUserIdx + 1) : []
    const infStartedMs = inflightStartedMs(inf.started_at)
    const serverTurnPending = !!lastServerUser &&
      (infStartedMs === undefined || Math.abs(lastServerUser.ts - infStartedMs) <= 1_000) &&
      !serverTail.some((m) => m.role === 'assistant' && !m.cmd && !m.streaming)
    const hasInfUser = !!(infUser && serverTurnPending && lastServerUserText === normUserText(infUser))
    if (infUser && !hasInfUser) {
      const localUserIdx = findMatchingUserIndex(prevMessages, infUser)
      const localUser = localUserIdx >= 0 ? prevMessages[localUserIdx] : undefined
      const localPending = (() => {
        if (!localUser || localUserIdx < 0) return false
        if (localUser.status === 'unconfirmed') return true
        for (let i = localUserIdx + 1; i < prevMessages.length; i++) {
          const m = prevMessages[i]
          if (m.role === 'user') break
          if (m.role === 'assistant' && !m.cmd) return !!m.streaming
        }
        return true
      })()
      merged.push(localUser && localPending
        ? { ...localUser }
        : {
            id: opts.makeId(),
            role: 'user',
            text: infUser.slice(0, HISTORY_TEXT_MAX),
            ts: now,
          })
    }
    for (const corr of inf.corrections ?? []) {
      const c = typeof corr === 'string' ? corr.trim() : ''
      if (!c) continue
      const tailUser = (() => {
        for (let i = merged.length - 1; i >= 0; i--) {
          if (merged[i].role === 'user') return merged[i].text
        }
        return ''
      })()
      if (normUserText(tailUser) !== normUserText(c)) {
        merged.push({ id: opts.makeId(), role: 'user', text: c.slice(0, HISTORY_TEXT_MAX), ts: now })
      }
    }
    const infAssistant = typeof inf.assistant === 'string' ? inf.assistant : ''
    const infFailed = inf.status === 'error' || !!inf.error
    const infError = typeof inf.error === 'string' && inf.error ? inf.error : undefined
    if (infAssistant || inf.streaming || infFailed) {
      const last = merged[merged.length - 1]
      if (last?.role === 'assistant' && !last.cmd && merged.length - 1 > lastServerUserIdx) {
        merged[merged.length - 1] = {
          ...last,
          ...(infAssistant && infAssistant.length >= last.text.length ? { text: infAssistant.slice(0, HISTORY_TEXT_MAX) } : {}),
          streaming: !!inf.streaming,
          ...(infFailed ? { status: 'failed' as const, error: infError ?? 'Turn failed' } : {}),
        }
      } else {
        merged.push({
          id: opts.makeId(),
          role: 'assistant',
          text: infAssistant.slice(0, HISTORY_TEXT_MAX),
          ts: now,
          ...(inf.streaming ? { streaming: true } : {}),
          ...(infFailed ? { status: 'failed' as const, error: infError ?? 'Turn failed' } : {}),
        })
      }
    }
  }

  if (!merged.length) {
    return prevMessages.length ? [...prevMessages] : []
  }
  if (!prevMessages.length) {
    return merged
  }

  // 2. Preserve local unpersisted turns after the last user message that
  //    server history already reflects. First reattach local user-row media
  //    and identity to matching server turns so hydration does not replace
  //    attachment tiles with text-only server rows.
  merged = preserveLocalUserRows(merged, prevMessages)
  const serverLastUserIdx = (() => {
    for (let i = merged.length - 1; i >= 0; i--) {
      if (merged[i].role === 'user') return i
    }
    return -1
  })()

  if (serverLastUserIdx < 0) {
    // Server has no user message at all (rare) — keep any local user turns +
    // following messages if the local transcript already started a conversation.
    const firstLocalUserIdx = prevMessages.findIndex((m) => m.role === 'user')
    if (firstLocalUserIdx >= 0) {
      // A server page with no user boundary cannot be safely aligned with a
      // local conversation. Keep the local transcript rather than appending
      // the whole cache after a leading assistant and duplicating turns.
      return [...prevMessages]
    }
  } else {
    const serverLastUserText = merged[serverLastUserIdx].text
    const preservedId = merged[serverLastUserIdx].id
    let localMatchIdx = prevMessages.findIndex((m) => m.id === preservedId)
    if (localMatchIdx < 0) {
      const serverCount = countOccurrences(merged, serverLastUserText)
      const localCount = countOccurrences(prevMessages, serverLastUserText)
      const occFromEnd = localCount >= serverCount ? localCount - serverCount + 1 : 1
      localMatchIdx = findMatchingUserIndex(prevMessages, serverLastUserText, occFromEnd)
    }

    if (localMatchIdx >= 0) {
      const localAfter = prevMessages.slice(localMatchIdx + 1)
      const firstExtraUserInLocal = localAfter.findIndex((m) => m.role === 'user')
      const localCmdsBeforeExtraUser = (
        firstExtraUserInLocal >= 0 ? localAfter.slice(0, firstExtraUserInLocal) : localAfter
      ).filter((m) => !!m.cmd)

      // Preserve the local assistant tail for this same user turn when the
      // server has not committed an answer yet. A completed local answer is
      // still authoritative during that persistence lag; once the server has
      // an answer, only a live streaming continuation may extend it.
      const localAnswerIdx = (() => {
        const bound = firstExtraUserInLocal >= 0 ? firstExtraUserInLocal : localAfter.length
        for (let i = bound - 1; i >= 0; i--) {
          if (localAfter[i].role === 'assistant' && !localAfter[i].cmd) return i
        }
        return -1
      })()
      if (localAnswerIdx >= 0) {
        const tail = localAfter[localAnswerIdx]
        const last = merged[merged.length - 1]
        const serverHasAnswerForLastTurn = merged.length - 1 > serverLastUserIdx && last?.role === 'assistant'
        const sameTurn = tail.ts >= merged[serverLastUserIdx].ts
        if (!sameTurn) {
          // A completed/streaming answer from an older identical prompt must
          // never be attached to a newer server-side occurrence.
        } else if (!serverHasAnswerForLastTurn) {
          merged.push(tail)
        } else if (tail.streaming) {
          const cont =
            last.text.length > 0 &&
            (tail.text.startsWith(last.text) || last.text.startsWith(tail.text))
          if (cont) {
            merged[merged.length - 1] = {
              ...last,
              ...(tail.text.length > last.text.length ? { text: tail.text, segments: tail.segments } : { segments: last.segments?.length ? last.segments : tail.segments }),
              streaming: true,
            }
          } else if (tail.text.length > last.text.length) {
            merged[merged.length - 1] = {
              ...tail,
              segments: tail.segments?.length ? tail.segments : last.segments,
              streaming: true,
            }
          }
        } else if (tail.text.length > last.text.length) {
          merged[merged.length - 1] = tail
        }
      }

      if (localCmdsBeforeExtraUser.length) {
        merged.push(...localCmdsBeforeExtraUser)
      }
      if (firstExtraUserInLocal >= 0) {
        merged.push(...localAfter.slice(firstExtraUserInLocal))
      }
      return finish(merged)
    } else {
      // Server's latest user message wasn't in local history (e.g. from another
      // device), OR local user sent prompts before server committed anything.
      // Preserve any trailing local user turns whose text isn't in `merged` at all
      // (plus their assistant/cmd rows after them), e.g., failed/unconfirmed
      // local sends or in-flight local sends.
      const unpersistedStart = (() => {
        for (let i = prevMessages.length - 1; i >= 0; i--) {
          const m = prevMessages[i]
          if (m.role !== 'user') continue
          const matchedInServer =
            !m.status || m.status === 'ok'
              ? findMatchingUserIndex(merged, m.text, 1) >= 0
              : false
          if (matchedInServer) return i + 1
        }
        // Only treat the whole local tail as unpersisted if the last local user
        // turn itself looks freshly sent (local failure/unconfirmed) or no server
        // overlap existed; otherwise avoid duplicating an ancient transcript.
        const lastLocalUser = [...prevMessages].reverse().find((m) => m.role === 'user')
        if (lastLocalUser && (lastLocalUser.status === 'failed' || lastLocalUser.status === 'unconfirmed')) {
          const idx = prevMessages.lastIndexOf(lastLocalUser)
          return idx
        }
        return -1
      })()
      if (unpersistedStart >= 0 && unpersistedStart < prevMessages.length) {
        const extra = prevMessages.slice(unpersistedStart)
        if (extra.some((m) => m.role === 'user')) {
          merged = [...merged, ...extra]
        }
      }
    }
  }

  return finish(merged)
}
