/**
 * Goal-first starter cards for the Projects home screen (#40).
 *
 * Pure and node-loadable at module import time: React Native, AsyncStorage,
 * chat.ts, and expo-router are only dynamically imported inside
 * `selectGoalStarter` when no test dependencies are injected. Pack ids stay
 * plain string metadata so this file has zero coupling to `mcpPacks.ts`.
 *
 * Contract: selecting a goal NEVER silently switches the user's active thinker.
 * It opens a fresh local chat draft in the current thinker and surfaces the
 * recommended thinker honestly on the card.
 */
import { translate, type Locale } from './i18n'

export type GoalStarterId = 'plan-trip' | 'ace-exam' | 'run-shop' | 'build-app'

export type GoalStarterThinker = 'moch' | 'opencode'

/** Subset of Lucide `IconName` values from `components/Icon.tsx`. */
export type GoalStarterIcon = 'globe' | 'book-open' | 'package' | 'code'

export interface GoalStarter {
  id: GoalStarterId
  icon: GoalStarterIcon
  titleKey: string
  subtitleKey: string
  promptKey: string
  recommendedThinker: GoalStarterThinker
  /** Optional starter pack slugs stored as plain string metadata. */
  recommendedPackIds?: readonly string[]
  /** True because hosted models, search, and remote connectors use internet. */
  requiresNetworkNote: true
}

export const GOAL_STARTERS: readonly GoalStarter[] = [
  {
    id: 'plan-trip',
    icon: 'globe',
    titleKey: 'projects.goal.planTrip.title',
    subtitleKey: 'projects.goal.planTrip.sub',
    promptKey: 'projects.goal.planTrip.prompt',
    recommendedThinker: 'moch',
    recommendedPackIds: ['weekend-escape'],
    requiresNetworkNote: true,
  },
  {
    id: 'ace-exam',
    icon: 'book-open',
    titleKey: 'projects.goal.aceExam.title',
    subtitleKey: 'projects.goal.aceExam.sub',
    promptKey: 'projects.goal.aceExam.prompt',
    recommendedThinker: 'moch',
    recommendedPackIds: ['pocket-polymath'],
    requiresNetworkNote: true,
  },
  {
    id: 'run-shop',
    icon: 'package',
    titleKey: 'projects.goal.runShop.title',
    subtitleKey: 'projects.goal.runShop.sub',
    promptKey: 'projects.goal.runShop.prompt',
    recommendedThinker: 'moch',
    recommendedPackIds: ['research-scout'],
    requiresNetworkNote: true,
  },
  {
    id: 'build-app',
    icon: 'code',
    titleKey: 'projects.goal.buildApp.title',
    subtitleKey: 'projects.goal.buildApp.sub',
    promptKey: 'projects.goal.buildApp.prompt',
    recommendedThinker: 'opencode',
    recommendedPackIds: ['research-scout'],
    requiresNetworkNote: true,
  },
] as const

export function getGoalStarter(id: GoalStarterId): GoalStarter {
  const found = GOAL_STARTERS.find((g) => g.id === id)
  if (!found) {
    throw new Error(`Unknown goal starter: ${id}`)
  }
  return found
}

/** Localized first-turn starter prompt for a goal card. */
export function goalStarterPrompt(id: GoalStarterId, locale: Locale = 'en'): string {
  const starter = getGoalStarter(id)
  return translate(locale, starter.promptKey)
}

/** Translation key naming a thinker in plain consumer copy. */
export function goalStarterThinkerLabelKey(thinker: GoalStarterThinker): string {
  return thinker === 'opencode' ? 'projects.goal.thinker.opencode' : 'projects.goal.thinker.moch'
}

/** True when the user's current thinker matches the card's recommendation. */
export function goalStarterMatchesThinker(
  starter: Pick<GoalStarter, 'recommendedThinker'>,
  activeThinker: GoalStarterThinker,
): boolean {
  return starter.recommendedThinker === activeThinker
}

export interface SelectGoalStarterDeps {
  newChat: () => Promise<string>
  getActiveStoredId: () => string | null
  setDraft: (storedId: string, text: string) => void
  push: (route: '/(tabs)/chat') => void
  getActiveThinker: () => GoalStarterThinker
}

export interface SelectGoalStarterOptions {
  locale?: Locale
  activeThinker?: GoalStarterThinker
  deps?: SelectGoalStarterDeps
}

export interface SelectGoalStarterResult {
  id: GoalStarterId
  prompt: string
  recommendedThinker: GoalStarterThinker
  activeThinker: GoalStarterThinker
  thinkerMismatch: boolean
  storedId: string | null
}

async function defaultDeps(): Promise<SelectGoalStarterDeps> {
  const [chatMod, draftsMod, routerMod, thinkerMod] = await Promise.all([
    import('./chat'),
    import('./drafts'),
    import('expo-router'),
    import('./thinker'),
  ])
  return {
    newChat: chatMod.newChat,
    getActiveStoredId: () => chatMod.activeStoredId.get() || null,
    setDraft: draftsMod.setDraft,
    push: (route) => routerMod.router.push(route),
    getActiveThinker: () => thinkerMod.thinkerAtom.get(),
  }
}

/**
 * Start a fresh chat prefilled with the selected goal's starter prompt.
 *
 * Writes the draft in the same synchronous turn as `newChat()` (which updates
 * `activeStoredId` synchronously before returning) so Chat's `useLayoutEffect`
 * hydrates the prompt on frame 1. Never changes the active thinker.
 */
export async function selectGoalStarter(
  id: GoalStarterId,
  opts: SelectGoalStarterOptions = {},
): Promise<SelectGoalStarterResult> {
  const starter = getGoalStarter(id)
  const locale = opts.locale ?? 'en'
  const prompt = goalStarterPrompt(id, locale)
  const d = opts.deps ?? (await defaultDeps())
  const activeThinker = opts.activeThinker ?? d.getActiveThinker()

  const chatPromise = d.newChat()
  let storedId = d.getActiveStoredId()
  if (storedId) {
    d.setDraft(storedId, prompt)
  }
  d.push('/(tabs)/chat')
  await chatPromise
  if (!storedId) {
    storedId = d.getActiveStoredId()
    if (storedId) {
      d.setDraft(storedId, prompt)
    }
  }

  return {
    id,
    prompt,
    recommendedThinker: starter.recommendedThinker,
    activeThinker,
    thinkerMismatch: !goalStarterMatchesThinker(starter, activeThinker),
    storedId,
  }
}
