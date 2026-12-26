/**
 * Hands-Free Pocket Kitchen & Family Desk — pure recipe detection, step/scaling
 * prompt builders, local parser, and offline AsyncStorage recipe box (no cloud).
 *
 * Node-safe at module scope: AsyncStorage loads lazily with an injectable test
 * fake (same contract as drafts.ts / shareIn.ts).
 */

export type KitchenLocale = 'en' | 'ar' | 'zh' | 'fr'

export const KITCHEN_STORAGE_KEY = 'moch.kitchen.recipes.v1'
const MAX_SAVED_RECIPES = 50

export interface SavedRecipe {
  id: string
  title: string
  sourceUrl?: string
  servings?: number
  ingredients: string[]
  steps: string[]
  savedAt: number
  locale?: KitchenLocale
}

export const RECIPE_HOSTS = new Set([
  'allrecipes.com',
  'seriouseats.com',
  'bonappetit.com',
  'cooking.nytimes.com',
  'foodnetwork.com',
  'bbcgoodfood.com',
  'epicurious.com',
  'budgetbytes.com',
  'tasty.co',
  'delish.com',
  'simplyrecipes.com',
  'kingarthurbaking.com',
  'sallysbakingaddiction.com',
  'minimalistbaker.com',
  'smittenkitchen.com',
  'loveandlemons.com',
  'cookieandkate.com',
  'recipetineats.com',
  'jamieoliver.com',
  'marmiton.org',
  '750g.com',
  'cookpad.com',
  'xiachufang.com',
  'yummly.com',
  'food.com',
  'justonecookbook.com',
  'themediterraneandish.com',
  'mawdoo3.com',
])

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/
const RECIPE_PATH_RE = /\/(?:recipes?|recettes?|wasfa|cooking|baking|ingredients?)(?:\/|$|\?|-)/i
const RECIPE_TEXT_CUE_RES = [
  /\b(?:recipe|recette|ingredients?|ingrédients?|preheat|tbsp|tsp|tablespoons?|teaspoons?|simmer|servings|prep time|cook time|bake at|وصفة|المقادير|مكونات)\b/i,
  /食谱|配料|食材|预热|步骤|份量/,
]
const RECIPE_FILE_RE = /(?:recipe|menu|fridge|pantry|ingredients|cook|meal)/i

function stripWww(host: string): string {
  return host.toLowerCase().replace(/^www\./, '')
}

function hostMatchesRecipeDomain(host: string): boolean {
  const clean = stripWww(host)
  for (const domain of RECIPE_HOSTS) {
    if (clean === domain || clean.endsWith(`.${domain}`)) return true
  }
  return false
}

/** True when a URL points to a known recipe host or has a recipe path segment. */
export function isRecipeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim().replace(TRAILING_PUNCT_RE, ''))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    if (hostMatchesRecipeDomain(u.hostname)) return true
    return RECIPE_PATH_RE.test(u.pathname)
  } catch {
    return false
  }
}

export interface RecipeDetection {
  detected: boolean
  reason: 'url' | 'text' | 'file' | null
  url: string | null
}

/** Detect whether shared text/links or filenames look like a cooking recipe. */
export function detectRecipeContext(input: {
  text?: string
  files?: ReadonlyArray<{ name?: string; mime?: string }>
}): RecipeDetection {
  const text = input.text ?? ''
  if (text) {
    for (const m of text.matchAll(URL_RE)) {
      const candidate = (m[0] ?? '').replace(TRAILING_PUNCT_RE, '')
      if (isRecipeUrl(candidate)) return { detected: true, reason: 'url', url: candidate }
    }
    const cueMatches = new Set<string>()
    for (const re of RECIPE_TEXT_CUE_RES) {
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`)
      for (const m of text.matchAll(g)) {
        if (m[0]) cueMatches.add(m[0].toLowerCase())
      }
    }
    if (cueMatches.size >= 2) return { detected: true, reason: 'text', url: null }
  }
  const files = input.files ?? []
  if (files.some((f) => f.name && RECIPE_FILE_RE.test(f.name))) {
    return { detected: true, reason: 'file', url: null }
  }
  return { detected: false, reason: null, url: null }
}

/** Build a prompt asking Mochi to turn a recipe link/text into short hands-free steps. */
export function buildRecipeStepPrompt(source: {
  text?: string
  url?: string
  servings?: number
  locale?: KitchenLocale
}): string {
  const target = (source.url || source.text || '').trim()
  const scaleLine =
    source.servings && source.servings > 0
      ? `Scale all ingredient quantities to ${source.servings} servings.`
      : ''
  const localeHint: Record<KitchenLocale, string> = {
    en: 'Reply in English.',
    ar: 'أجب باللغة العربية.',
    zh: '请用中文回复。',
    fr: 'Réponds en français.',
  }
  const lang = localeHint[source.locale ?? 'en']
  const header = [
    'Turn this recipe into a clean hands-free cooking guide with:',
    '1. Title line',
    '2. Ingredients section (bulleted with exact measurements)',
    '3. Steps section (short numbered steps, one action each, mentioning timer durations clearly)',
    scaleLine,
    lang,
  ]
    .filter(Boolean)
    .join('\n')
  return target ? `${header}\n\n${target}` : header
}

/** Build a prompt to rescale a saved recipe in chat. */
export function buildScaleRecipePrompt(recipe: SavedRecipe, targetServings: number): string {
  const safeServings = Math.max(1, Math.round(targetServings))
  const from = recipe.servings ? ` (currently ${recipe.servings} servings)` : ''
  const ingredients = recipe.ingredients.map((i) => `- ${i}`).join('\n')
  return [
    `Scale "${recipe.title}"${from} to ${safeServings} servings.`,
    'Keep cooking temperatures and timing honest, and note any pan-size or bake-time adjustments.',
    ingredients ? `\nIngredients:\n${ingredients}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * Lightweight local parser so users can save a pasted recipe or assistant
 * reply into their offline recipe box without any network call.
 */
export function parseRecipeDraft(
  rawText: string,
  opts?: { title?: string; sourceUrl?: string; servings?: number; locale?: KitchenLocale },
): Omit<SavedRecipe, 'id' | 'savedAt'> {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)

  let title = (opts?.title ?? '').trim()
  const ingredients: string[] = []
  const steps: string[] = []
  let section: 'none' | 'ingredients' | 'steps' = 'none'

  const ingredientHeaderRe = /^(?:#+\s*)?(?:ingredients?|المقادير|مكونات|ingrédients?|配料|食材)\s*:?$/i
  const stepHeaderRe = /^(?:#+\s*)?(?:steps?|instructions?|directions?|method|preparation|الخطوات|طريقة التحضير|étapes?|préparation|步骤|做法)\s*:?$/i
  // Number-first: "6 servings", "4 portions", "8 أشخاص", "2 份".
  const servingsRe = /(\d{1,2})\s*(?:servings?|portions?|أشخاص|حصة|份)/i
  // Keyword-first: "Serves 6", "Makes 4 servings", "Serves: 6". The number is
  // captured after the keyword so the common recipe phrasing infers too.
  const servesKeywordRe = /(?:serves?|makes?|yield|yields?|يكفي|تكفي)\s*:?\s*(\d{1,2})\b/i

  let inferredServings = opts?.servings

  for (const line of lines) {
    const clean = line.replace(/^#+\s*/, '').trim()
    if (!title && !ingredientHeaderRe.test(line) && !stepHeaderRe.test(line)) {
      title = clean.replace(/^\*\*|\*\*$/g, '').trim()
      continue
    }
    if (ingredientHeaderRe.test(line)) {
      section = 'ingredients'
      continue
    }
    if (stepHeaderRe.test(line)) {
      section = 'steps'
      continue
    }
    if (!inferredServings) {
      const sm = line.match(servingsRe) ?? line.match(servesKeywordRe)
      if (sm) inferredServings = Number(sm[1])
    }
    const strippedBullet = line.replace(/^[-*•]\s+/, '').trim()
    const strippedStep = line.replace(/^\d+[.)]\s+/, '').trim()

    if (section === 'ingredients') {
      ingredients.push(strippedBullet)
    } else if (section === 'steps') {
      steps.push(strippedStep)
    } else if (/^[-*•]\s+/.test(line)) {
      ingredients.push(strippedBullet)
    } else if (/^\d+[.)]\s+/.test(line)) {
      steps.push(strippedStep)
    } else {
      steps.push(clean)
    }
  }

  return {
    title: title || 'Saved recipe',
    ...(opts?.sourceUrl ? { sourceUrl: opts.sourceUrl } : {}),
    ...(inferredServings && inferredServings > 0 ? { servings: inferredServings } : {}),
    ingredients,
    steps: steps.length > 0 ? steps : lines.slice(0, 12),
    ...(opts?.locale ? { locale: opts.locale } : {}),
  }
}

/** Extract a suggested countdown duration in minutes from a cooking step, if present. */
export function parseStepMinutes(step: string): number | null {
  const hourMatch = step.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|heures?|ساعة|ساعات|小时)/i)
  if (hourMatch) {
    const mins = Math.round(Number(hourMatch[1]) * 60)
    return mins > 0 && mins <= 600 ? mins : null
  }
  const minMatch = step.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|دقيقة|دقائق|分钟)/i)
  if (minMatch) {
    const mins = Math.round(Number(minMatch[1]))
    return mins > 0 && mins <= 600 ? mins : null
  }
  return null
}

// ── Offline AsyncStorage box (lazy; injectable for tests) ────────────────────

type StorageLike = {
  getItem: (key: string) => Promise<string | null>
  setItem: (key: string, value: string) => Promise<void>
}

let storageOverride: StorageLike | null = null

/** Scripts inject an in-memory storage fake here; real apps never call this. */
export function _useStorageForTests(s: StorageLike | null): void {
  storageOverride = s
}

async function storage(): Promise<StorageLike> {
  if (storageOverride) return storageOverride
  const mod = (await import('@react-native-async-storage/async-storage')) as unknown as
    StorageLike & { default?: StorageLike }
  return mod.default ?? mod
}

function isValidRecipe(v: unknown): v is SavedRecipe {
  if (!v || typeof v !== 'object') return false
  const r = v as Partial<SavedRecipe>
  return (
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.title === 'string' &&
    Array.isArray(r.ingredients) &&
    Array.isArray(r.steps) &&
    typeof r.savedAt === 'number'
  )
}

export async function loadSavedRecipes(): Promise<SavedRecipe[]> {
  try {
    const s = await storage()
    const raw = await s.getItem(KITCHEN_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isValidRecipe).slice(0, MAX_SAVED_RECIPES)
  } catch {
    return []
  }
}

export async function saveRecipe(
  input: Omit<SavedRecipe, 'id' | 'savedAt'> & { id?: string; savedAt?: number },
): Promise<SavedRecipe[]> {
  const cur = await loadSavedRecipes()
  const next: SavedRecipe = {
    id: input.id || `rcp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: input.title.trim() || 'Saved recipe',
    ...(input.sourceUrl ? { sourceUrl: input.sourceUrl.trim() } : {}),
    ...(input.servings && input.servings > 0 ? { servings: Math.round(input.servings) } : {}),
    ingredients: input.ingredients.map((i) => i.trim()).filter(Boolean),
    steps: input.steps.map((st) => st.trim()).filter(Boolean),
    savedAt: input.savedAt ?? Date.now(),
    ...(input.locale ? { locale: input.locale } : {}),
  }
  const merged = [next, ...cur.filter((r) => r.id !== next.id)].slice(0, MAX_SAVED_RECIPES)
  const s = await storage()
  await s.setItem(KITCHEN_STORAGE_KEY, JSON.stringify(merged))
  return merged
}

export async function deleteRecipe(id: string): Promise<SavedRecipe[]> {
  const cur = await loadSavedRecipes()
  const merged = cur.filter((r) => r.id !== id)
  const s = await storage()
  await s.setItem(KITCHEN_STORAGE_KEY, JSON.stringify(merged))
  return merged
}
