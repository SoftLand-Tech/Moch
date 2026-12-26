/**
 * Unit tests for Fleet starter squads (#15 Midnight Hecklers, #13 Accountability
 * Wolfpack) and the Wolfpack 3-check-in -> 24h freeze shield state machine.
 *
 * Run: npx tsx scripts/test-fleet-squads.ts
 */
import {
  EMPTY_WOLFPACK_STATE,
  STARTER_SQUADS,
  WOLFPACK_CHECKIN_TARGET,
  WOLFPACK_ROAST_PROFILE,
  WOLFPACK_SHIELD_DURATION_MS,
  activateWolfpackShield,
  applyWolfpackCheckIn,
  clearExpiredWolfpackShield,
  createSquadProfiles,
  findSquad,
  isValidSquadSlug,
  isWolfpackShieldActive,
  loadWolfpackState,
  normalizeWolfpackState,
  reconcileWolfpackShield,
  reconcileWolfpackUnfreeze,
  recordWolfpackCheckIn,
  remainingShieldHours,
  remainingShieldMs,
  saveWolfpackState,
  squadMembership,
  _resetCheckInQueueForTests,
  type StorageLike,
  type WolfpackShieldState,
} from '../src/lib/fleetSquads'

const DEFAULT_CHECKLIST = { copyUserMemory: true, copyMemory: false, skills: [] as string[] }

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

function makeMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    async getItem(key) {
      return data.has(key) ? (data.get(key) ?? null) : null
    },
    async setItem(key, value) {
      data.set(key, value)
    },
  }
}

interface FlakyStorage extends StorageLike {
  data: Map<string, string>
  failWrites: boolean
  failReads: boolean
  writeCalls: number
}

function makeFlakyStorage(): FlakyStorage {
  const data = new Map<string, string>()
  return {
    data,
    failWrites: false,
    failReads: false,
    writeCalls: 0,
    async getItem(key) {
      if (this.failReads) throw new Error('read disk offline')
      return data.has(key) ? (data.get(key) ?? null) : null
    },
    async setItem(key, value) {
      this.writeCalls++
      if (this.failWrites) throw new Error('write disk full')
      data.set(key, value)
    },
  }
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u

async function main() {
  // ── 1. Squad definitions & slug uniqueness ───────────────────────────────
  const hecklers = findSquad('midnight-hecklers')
  const wolfpack = findSquad('accountability-wolfpack')
  check('midnight-hecklers squad exists with 2 bots', !!hecklers && hecklers.bots.length === 2)
  check('accountability-wolfpack squad exists with 3 bots', !!wolfpack && wolfpack.bots.length === 3)
  check(
    'midnight-hecklers slugs are futurist and sysadmin',
    hecklers?.bots.map((b) => b.slug).join(',') === 'futurist,sysadmin',
  )
  check(
    'accountability-wolfpack slugs are cheerleader, roastbot, tactician',
    wolfpack?.bots.map((b) => b.slug).join(',') === 'cheerleader,roastbot,tactician',
  )

  const seenSlugs = new Set<string>()
  let allValid = true
  let allUnique = true
  let noEmojis = true
  let allSafeSouls = true
  for (const squad of STARTER_SQUADS) {
    for (const bot of squad.bots) {
      if (!isValidSquadSlug(bot.slug)) allValid = false
      if (seenSlugs.has(bot.slug.toLowerCase())) allUnique = false
      seenSlugs.add(bot.slug.toLowerCase())
      if (EMOJI_RE.test(bot.displayName) || EMOJI_RE.test(bot.soul)) noEmojis = false
      if (!bot.soul.toLowerCase().includes('never disclose secrets')) allSafeSouls = false
    }
  }
  check('all squad bot slugs match folder pattern', allValid)
  check('all squad bot slugs are globally unique', allUnique)
  check('no emojis in starter squad names or SOUL.md seeds', noEmojis)
  check('all starter SOUL.md seeds include non-secret safety rule', allSafeSouls)
  check(
    'hecklers and roastbot SOUL.md seeds state 2-sentence cap',
    !!hecklers?.bots.every((b) => b.soul.includes('2 ')) &&
      !!wolfpack?.bots.find((b) => b.slug === 'roastbot')?.soul.includes('2 '),
  )

  // ── 2. Idempotent creation skip logic & partial failure handling ─────────
  if (hecklers && wolfpack) {
    const emptyMember = squadMembership(hecklers, [])
    check('empty roster reports all hecklers missing', !emptyMember.complete && emptyMember.missing.length === 2)

    const partialMember = squadMembership(wolfpack, ['Cheerleader', 'other'])
    check(
      'membership check is case-insensitive',
      partialMember.existing.join(',') === 'cheerleader' &&
        partialMember.missing.join(',') === 'roastbot,tactician' &&
        !partialMember.complete,
    )

    const createdCalls: string[] = []
    const res1 = await createSquadProfiles({
      squad: wolfpack,
      existingNames: ['CHEERLEADER'],
      checklist: DEFAULT_CHECKLIST,
      createOne: async (input) => {
        createdCalls.push(input.name)
        if (input.name === 'roastbot') return { ok: true, seedError: 'skill missing' }
        return { ok: true }
      },
    })
    check(
      'idempotent create skips existing bot and creates only missing',
      createdCalls.join(',') === 'roastbot,tactician' &&
        res1.skipped.join(',') === 'cheerleader' &&
        res1.created.join(',') === 'roastbot,tactician' &&
        res1.failed.length === 0,
    )
    check('seedError is reported as seed warning without failing bot creation', res1.seedWarnings.join(',') === 'roastbot')

    const res2 = await createSquadProfiles({
      squad: hecklers,
      existingNames: ['futurist', 'sysadmin'],
      checklist: DEFAULT_CHECKLIST,
      createOne: async () => {
        throw new Error('should not be called')
      },
    })
    check(
      'complete squad creates zero profiles',
      res2.created.length === 0 && res2.skipped.length === 2 && res2.failed.length === 0,
    )

    const res3 = await createSquadProfiles({
      squad: wolfpack,
      existingNames: [],
      checklist: DEFAULT_CHECKLIST,
      createOne: async (input) => {
        if (input.name === 'cheerleader') return { ok: false, error: 'disk full' }
        if (input.name === 'roastbot') throw new Error('gateway timeout')
        return { ok: true }
      },
    })
    check(
      'partial failure continues creating remaining squad bots',
      res3.created.join(',') === 'tactician' &&
        res3.failed.length === 2 &&
        res3.failed[0].error === 'disk full' &&
        res3.failed[1].error === 'gateway timeout',
    )
  }

  // ── 3. Wolfpack 3-check-in -> 24h freeze shield unlock & expiry ──────────
  const t0 = 1_700_000_000_000
  const s1 = applyWolfpackCheckIn(EMPTY_WOLFPACK_STATE, t0)
  const s2 = applyWolfpackCheckIn(s1, t0 + 1000)
  const s3 = applyWolfpackCheckIn(s2, t0 + 2000)
  const s4 = applyWolfpackCheckIn(s3, t0 + 3000)
  check('1st and 2nd check-ins do not unlock shield', s1.checkIns === 1 && !s1.shieldReady && s2.checkIns === 2 && !s2.shieldReady)
  check(
    '3rd check-in unlocks shield ready state',
    s3.checkIns === WOLFPACK_CHECKIN_TARGET && s3.shieldReady && s3.totalCheckIns === 3,
  )
  check('extra check-in while ready clamps progress and preserves total', s4.checkIns === 3 && s4.shieldReady && s4.totalCheckIns === 4)

  const store = makeMemoryStorage()
  let freezeCalls: { profile: string; frozen: boolean }[] = []
  const freezeOk = async (profile: string, frozen: boolean) => {
    freezeCalls.push({ profile, frozen })
  }

  await recordWolfpackCheckIn(store, t0)
  await recordWolfpackCheckIn(store, t0 + 1000)
  const earlyActivate = await activateWolfpackShield(freezeOk, store, t0 + 1500)
  check('activating before 3 check-ins refuses without calling freeze', !earlyActivate.ok && earlyActivate.error === 'shield_not_ready' && freezeCalls.length === 0)

  await recordWolfpackCheckIn(store, t0 + 2000)
  const failActivate = await activateWolfpackShield(
    async () => {
      throw new Error('offline')
    },
    store,
    t0 + 2500,
  )
  check('gateway failure on activate preserves earned shield', !failActivate.ok && failActivate.state.shieldReady && failActivate.state.checkIns === 3)

  const tActivate = t0 + 3000
  const okActivate = await activateWolfpackShield(freezeOk, store, tActivate)
  check(
    'activating earned shield freezes @roastbot for 24h and resets counter',
    okActivate.ok &&
      freezeCalls.length === 1 &&
      freezeCalls[0].profile === WOLFPACK_ROAST_PROFILE &&
      freezeCalls[0].frozen === true &&
      okActivate.state.checkIns === 0 &&
      !okActivate.state.shieldReady &&
      okActivate.state.shieldActiveUntil === tActivate + WOLFPACK_SHIELD_DURATION_MS,
  )
  check(
    'active shield reports remaining duration accurately',
    isWolfpackShieldActive(okActivate.state, tActivate + 60_000) &&
      remainingShieldHours(okActivate.state, tActivate + 60_000) === 24 &&
      remainingShieldMs(okActivate.state, tActivate + WOLFPACK_SHIELD_DURATION_MS - 30_000) === 30_000,
  )

  const midLoad = await loadWolfpackState(store, tActivate + WOLFPACK_SHIELD_DURATION_MS - 1)
  check('shield remains active 1ms before expiry', isWolfpackShieldActive(midLoad, tActivate + WOLFPACK_SHIELD_DURATION_MS - 1))

  const expired = await clearExpiredWolfpackShield(store, tActivate + WOLFPACK_SHIELD_DURATION_MS)
  check(
    'expiry clears shieldActiveUntil cleanly and persists',
    expired.expired &&
      expired.state.shieldActiveUntil === null &&
      !isWolfpackShieldActive(expired.state, tActivate + WOLFPACK_SHIELD_DURATION_MS),
  )

  const afterReload = await clearExpiredWolfpackShield(store, tActivate + WOLFPACK_SHIELD_DURATION_MS + 1000)
  check('second reconcile after expiry is a clean no-op', !afterReload.expired && afterReload.state.shieldActiveUntil === null)

  // ── 4. Expiry latches needsUnfreeze + gateway unfreeze reconciliation ───
  // The earlier expiry (section 3) persisted needsUnfreeze=true because
  // activation froze @roastbot and expiry alone never unfreezes it.
  check(
    'expiry latches needsUnfreeze so the frozen bot is not orphaned',
    expired.state.needsUnfreeze === true && afterReload.state.needsUnfreeze === true,
  )

  // A fresh shield lifecycle to test unfreeze reconcile end-to-end.
  const store2 = makeMemoryStorage()
  const freezeCalls2: { profile: string; frozen: boolean }[] = []
  const freezeOk2 = async (profile: string, frozen: boolean) => {
    freezeCalls2.push({ profile, frozen })
  }
  for (let i = 0; i < WOLFPACK_CHECKIN_TARGET; i++) {
    await recordWolfpackCheckIn(store2, t0 + i * 1000)
  }
  const act2 = await activateWolfpackShield(freezeOk2, store2, tActivate)
  check('second lifecycle: activation freezes roastbot', act2.ok && freezeCalls2.length === 1 && freezeCalls2[0].frozen === true)

  // While the shield is still active (no expiry), reconcile must NOT unfreeze.
  const activeUnfreeze = await reconcileWolfpackUnfreeze(
    freezeOk2,
    store2,
    tActivate + 60_000,
  )
  check(
    'reconcile while shield active does not unfreeze and has no pending flag',
    activeUnfreeze.unfrozen === false &&
      activeUnfreeze.state.needsUnfreeze === false &&
      freezeCalls2.length === 1,
  )

  const exp2 = await clearExpiredWolfpackShield(store2, tActivate + WOLFPACK_SHIELD_DURATION_MS)
  check('second lifecycle: expiry marks needsUnfreeze', exp2.expired && exp2.state.needsUnfreeze === true)

  // Successful unfreeze clears the flag and persists.
  const unfreezeOk = await reconcileWolfpackUnfreeze(
    async (profile, frozen) => {
      freezeCalls2.push({ profile, frozen })
    },
    store2,
    tActivate + WOLFPACK_SHIELD_DURATION_MS + 5000,
  )
  check(
    'reconcileWolfpackUnfreeze unfreezes roastbot and clears needsUnfreeze',
    unfreezeOk.unfrozen === true &&
      unfreezeOk.error === undefined &&
      unfreezeOk.state.needsUnfreeze === false &&
      freezeCalls2.length === 2 &&
      freezeCalls2[1].profile === WOLFPACK_ROAST_PROFILE &&
      freezeCalls2[1].frozen === false,
  )
  const persistedAfterUnfreeze = await loadWolfpackState(store2, tActivate + WOLFPACK_SHIELD_DURATION_MS + 6000)
  check('cleared needsUnfreeze persists to storage', persistedAfterUnfreeze.needsUnfreeze === false)

  // Idempotent: a further reconcile with no pending flag does nothing.
  const unfreezeAgain = await reconcileWolfpackUnfreeze(freezeOk2, store2, tActivate + WOLFPACK_SHIELD_DURATION_MS + 7000)
  check('reconcile after successful unfreeze is a no-op (no double unfreeze)', unfreezeAgain.unfrozen === false && freezeCalls2.length === 2)

  // Gateway unfreeze failure retains the flag and surfaces an error.
  const store3 = makeMemoryStorage()
  for (let i = 0; i < WOLFPACK_CHECKIN_TARGET; i++) {
    await recordWolfpackCheckIn(store3, t0 + i * 1000)
  }
  await activateWolfpackShield(freezeOk, store3, tActivate)
  await clearExpiredWolfpackShield(store3, tActivate + WOLFPACK_SHIELD_DURATION_MS)
  const failUnfreeze = await reconcileWolfpackUnfreeze(
    async () => {
      throw new Error('gateway offline')
    },
    store3,
    tActivate + WOLFPACK_SHIELD_DURATION_MS + 1000,
  )
  check(
    'failed unfreeze retains needsUnfreeze and returns error',
    failUnfreeze.unfrozen === false &&
      failUnfreeze.error === 'gateway offline' &&
      failUnfreeze.state.needsUnfreeze === true,
  )
  const persistedPending = await loadWolfpackState(store3, tActivate + WOLFPACK_SHIELD_DURATION_MS + 2000)
  check('retained needsUnfreeze survives reload for persistent CTA', persistedPending.needsUnfreeze === true)

  // ── 5. Check-in serialization: rapid concurrent taps lose no increments ──
  _resetCheckInQueueForTests()
  const raceStore = makeMemoryStorage()
  const raceNow = 5_000_000_000_000
  // Fire many check-ins concurrently without awaiting between them.
  const raceResults = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      recordWolfpackCheckIn(raceStore, raceNow + i).catch((e) => ({ __error: String(e) })),
    ),
  )
  const finalRace = await loadWolfpackState(raceStore, raceNow + 100)
  // 12 increments, but checkIns clamps at target and totalCheckIns counts all.
  check(
    'rapid concurrent check-ins are serialized: all 12 increments counted',
    finalRace.totalCheckIns === 12 &&
      finalRace.checkIns === WOLFPACK_CHECKIN_TARGET &&
      finalRace.shieldReady === true &&
      raceResults.every((r) => !('__error' in (r as object))),
    `total=${finalRace.totalCheckIns}`,
  )

  // ── 6. Storage failures surface instead of being swallowed ───────────────
  const flaky = makeFlakyStorage()
  flaky.failWrites = true
  let saveThrew = false
  try {
    await saveWolfpackState({ ...EMPTY_WOLFPACK_STATE, totalCheckIns: 1 }, flaky)
  } catch (e) {
    saveThrew = e instanceof Error && e.message === 'write disk full'
  }
  check('saveWolfpackState propagates write failures', saveThrew)

  _resetCheckInQueueForTests()
  flaky.failWrites = false
  await recordWolfpackCheckIn(flaky, raceNow) // seed one good state
  flaky.failWrites = true
  let checkInThrew = false
  try {
    await recordWolfpackCheckIn(flaky, raceNow + 1000)
  } catch (e) {
    checkInThrew = e instanceof Error && e.message === 'write disk full'
  }
  check('recordWolfpackCheckIn rejects when the write fails (no silent loss)', checkInThrew)

  // clearExpiredWolfpackShield reports read/write storage errors.
  const readFlaky = makeFlakyStorage()
  readFlaky.failReads = true
  const readErr = await clearExpiredWolfpackShield(readFlaky, raceNow)
  check(
    'clearExpiredWolfpackShield reports read storageError instead of fake empty',
    readErr.storageError === 'read disk offline' && readErr.expired === false,
  )

  const writeFlaky = makeFlakyStorage()
  // Seed an expired active shield directly.
  const expiredState: WolfpackShieldState = {
    checkIns: 0,
    shieldReady: false,
    shieldActiveUntil: raceNow - 1000,
    totalCheckIns: 3,
    needsUnfreeze: false,
  }
  writeFlaky.data.set('hermes.fleet.wolfpackShield.v1', JSON.stringify(expiredState))
  writeFlaky.failWrites = true
  const writeErr = await clearExpiredWolfpackShield(writeFlaky, raceNow)
  check(
    'clearExpiredWolfpackShield reports persist storageError on expiry write failure',
    writeErr.expired === true && writeErr.storageError === 'write disk full',
  )

  // ── 7. normalize/reconcile preserves needsUnfreeze across bad/missing data ─
  const preserved = normalizeWolfpackState(
    { checkIns: 1, shieldReady: false, shieldActiveUntil: null, totalCheckIns: 4, needsUnfreeze: true },
    raceNow,
  )
  check('normalize preserves an existing needsUnfreeze flag', preserved.needsUnfreeze === true)

  const reconciledExpire = reconcileWolfpackShield(
    { ...EMPTY_WOLFPACK_STATE, shieldActiveUntil: raceNow - 1, needsUnfreeze: false },
    raceNow,
  )
  check('reconcile latches needsUnfreeze exactly on expiry', reconciledExpire.expired && reconciledExpire.state.needsUnfreeze === true)

  const noExpire = reconcileWolfpackShield(
    { ...EMPTY_WOLFPACK_STATE, shieldActiveUntil: raceNow + 10_000, needsUnfreeze: false },
    raceNow,
  )
  check('reconcile does not latch needsUnfreeze while shield active', !noExpire.expired && noExpire.state.needsUnfreeze === false)

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

void main()
