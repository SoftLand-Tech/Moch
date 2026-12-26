/**
 * Unit tests for goal-first starter cards (src/lib/goalStarters.ts) and
 * onboarding Mochi contracts (OnboardingMochi.tsx / onboarding/*.tsx).
 *
 * Node-safe: no React Native runtime imports.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GOAL_STARTERS,
  getGoalStarter,
  goalStarterMatchesThinker,
  goalStarterPrompt,
  goalStarterThinkerLabelKey,
  selectGoalStarter,
  type GoalStarterId,
} from '../src/lib/goalStarters'
import { BUNDLES, translate, type Locale } from '../src/lib/i18n'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const LOCALES: Locale[] = ['en', 'ar', 'zh', 'fr']
const EMOJI_RE = /\p{Extended_Pictographic}/u

let pass = 0
let fail = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) pass++
  else fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  // ── 1) Starter inventory & metadata ──────────────────────────────────────
  const expectedIds: GoalStarterId[] = ['plan-trip', 'ace-exam', 'run-shop', 'build-app']
  check(
    'exactly 4 expected goal starter ids',
    GOAL_STARTERS.length === 4 &&
      expectedIds.every((id) => GOAL_STARTERS.some((g) => g.id === id)),
    GOAL_STARTERS.map((g) => g.id).join(', '),
  )

  check(
    'trip/exam/shop recommend moch, build-app recommends opencode',
    getGoalStarter('plan-trip').recommendedThinker === 'moch' &&
      getGoalStarter('ace-exam').recommendedThinker === 'moch' &&
      getGoalStarter('run-shop').recommendedThinker === 'moch' &&
      getGoalStarter('build-app').recommendedThinker === 'opencode',
  )

  check(
    'all starters carry requiresNetworkNote: true',
    GOAL_STARTERS.every((g) => g.requiresNetworkNote === true),
  )

  check(
    'optional recommendedPackIds are non-empty string metadata',
    GOAL_STARTERS.every(
      (g) =>
        Array.isArray(g.recommendedPackIds) &&
        g.recommendedPackIds.length > 0 &&
        g.recommendedPackIds.every((p) => typeof p === 'string' && p.trim().length > 0),
    ),
  )

  // Ensure every icon exists in Icon.tsx GLYPHS (static file read keeps node clean)
  const iconSrc = fs.readFileSync(path.join(ROOT, 'src/components/Icon.tsx'), 'utf8')
  const glyphsBlock = iconSrc.match(/export const GLYPHS = \{([\s\S]*?)\} as const/)?.[1] ?? ''
  for (const starter of GOAL_STARTERS) {
    const keyPresent =
      glyphsBlock.includes(`'${starter.icon}':`) || glyphsBlock.includes(` ${starter.icon}:`)
    check(`icon "${starter.icon}" exists in Icon.tsx GLYPHS (${starter.id})`, keyPresent)
  }

  // ── 2) Translations, non-empty prompts, zero emojis across EN/AR/ZH/FR ──
  for (const loc of LOCALES) {
    for (const starter of GOAL_STARTERS) {
      const title = translate(loc, starter.titleKey)
      const sub = translate(loc, starter.subtitleKey)
      const prompt = goalStarterPrompt(starter.id, loc)
      check(
        `${loc}: ${starter.id} has non-empty title/sub/prompt`,
        title !== starter.titleKey &&
          title.trim().length > 0 &&
          sub !== starter.subtitleKey &&
          sub.trim().length > 0 &&
          prompt !== starter.promptKey &&
          prompt.trim().length > 20,
      )
      check(
        `${loc}: ${starter.id} copy has zero emojis`,
        !EMOJI_RE.test(title) && !EMOJI_RE.test(sub) && !EMOJI_RE.test(prompt),
      )
    }

    const bundle = BUNDLES[loc]
    for (const key of [
      'projects.goals.title',
      'projects.goals.note',
      'projects.goal.forThinker',
      'projects.goal.bestWith',
      'projects.goal.thinker.moch',
      'projects.goal.thinker.opencode',
      'projects.goal.a11y',
      'setup.mochi.patHint',
      'setup.mochi.patEnjoy',
      'setup.mochi.patA11y',
    ]) {
      const val = bundle[key] ?? ''
      check(`${loc}: key "${key}" present and emoji-free`, val.trim().length > 0 && !EMOJI_RE.test(val))
    }
  }

  // ── 3) Thinker labeling & match helper ───────────────────────────────────
  check(
    'thinker label keys resolve honestly',
    goalStarterThinkerLabelKey('moch') === 'projects.goal.thinker.moch' &&
      goalStarterThinkerLabelKey('opencode') === 'projects.goal.thinker.opencode',
  )
  check(
    'goalStarterMatchesThinker distinguishes match vs mismatch',
    goalStarterMatchesThinker(getGoalStarter('plan-trip'), 'moch') === true &&
      goalStarterMatchesThinker(getGoalStarter('plan-trip'), 'opencode') === false &&
      goalStarterMatchesThinker(getGoalStarter('build-app'), 'opencode') === true &&
      goalStarterMatchesThinker(getGoalStarter('build-app'), 'moch') === false,
  )

  // ── 4) selectGoalStarter behavior & no silent thinker mutation ───────────
  let activeThinker: 'moch' | 'opencode' = 'moch'
  let storedId: string | null = null
  const events: string[] = []
  const drafts = new Map<string, string>()

  const resMismatch = await selectGoalStarter('build-app', {
    locale: 'ar',
    deps: {
      newChat: () => {
        storedId = 'new:test-1'
        events.push('newChat')
        return Promise.resolve('pending:new:test-1')
      },
      getActiveStoredId: () => storedId,
      setDraft: (sid, text) => {
        drafts.set(sid, text)
        events.push(`setDraft:${sid}`)
      },
      push: (route) => {
        events.push(`push:${route}`)
      },
      getActiveThinker: () => activeThinker,
    },
  })

  check(
    'selectGoalStarter drafts synchronously before push',
    events.join(',') === 'newChat,setDraft:new:test-1,push:/(tabs)/chat',
    events.join(','),
  )
  check(
    'selectGoalStarter writes exact localized prompt',
    drafts.get('new:test-1') === goalStarterPrompt('build-app', 'ar'),
  )
  check(
    'selectGoalStarter flags thinker mismatch without mutating active thinker',
    activeThinker === 'moch' &&
      resMismatch.activeThinker === 'moch' &&
      resMismatch.recommendedThinker === 'opencode' &&
      resMismatch.thinkerMismatch === true,
  )

  // Async storedId fallback path
  activeThinker = 'opencode'
  storedId = null
  drafts.clear()
  events.length = 0
  const resMatch = await selectGoalStarter('build-app', {
    locale: 'fr',
    deps: {
      newChat: async () => {
        await Promise.resolve()
        storedId = 'new:async-2'
        events.push('newChatAsync')
        return 'pending:new:async-2'
      },
      getActiveStoredId: () => storedId,
      setDraft: (sid, text) => {
        drafts.set(sid, text)
        events.push(`setDraft:${sid}`)
      },
      push: (route) => {
        events.push(`push:${route}`)
      },
      getActiveThinker: () => activeThinker,
    },
  })

  check(
    'async newChat fallback still writes localized draft',
    drafts.get('new:async-2') === goalStarterPrompt('build-app', 'fr') &&
      resMatch.thinkerMismatch === false &&
      activeThinker === 'opencode',
  )

  // ── 5) Static safety checks on goalStarters & OnboardingMochi ────────────
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const goalCode = stripComments(fs.readFileSync(path.join(ROOT, 'src/lib/goalStarters.ts'), 'utf8'))
  check(
    'goalStarters never imports mcpPacks or calls setThinker',
    !goalCode.includes('mcpPacks') && !goalCode.includes('setThinker'),
  )

  const onboardingMochiCode = stripComments(
    fs.readFileSync(path.join(ROOT, 'src/components/OnboardingMochi.tsx'), 'utf8'),
  )
  check('OnboardingMochi uses zero haptics', !/haptic/i.test(onboardingMochiCode))

  const mochiStatesSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/mochi/mochiStates.gen.ts'),
    'utf8',
  )
  const namesRaw = mochiStatesSrc.match(/export const MOCHI_STATE_NAMES = (\[[^\]]+\])/)?.[1] ?? '[]'
  const validStates = new Set<string>(JSON.parse(namesRaw) as string[])
  const onboardingDir = path.join(ROOT, 'app/onboarding')
  for (const file of fs.readdirSync(onboardingDir).filter((f) => f.endsWith('.tsx'))) {
    const src = fs.readFileSync(path.join(onboardingDir, file), 'utf8')
    check(`onboarding/${file} mounts OnboardingMochi`, src.includes('OnboardingMochi'))
    for (const m of src.matchAll(/'(mochi(?:-[a-z-]+)?)'/g)) {
      check(`onboarding/${file} mood "${m[1]}" exists in MOCHI_STATE_NAMES`, validStates.has(m[1]))
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

void main()
