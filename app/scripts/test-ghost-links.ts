// Unit tests for Ghost-Link Magic Pills (src/lib/ghostLinks.ts) and
// Pocket Kitchen pure helpers + offline storage (src/lib/kitchenMode.ts).
// Pure Node — no RN, no device.
let pass = 0
let fail = 0

const check = (name: string, ok: boolean, detail = '') => {
  ok ? pass++ : fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

async function main() {
  const gl = await import('../src/lib/ghostLinks')
  const km = await import('../src/lib/kitchenMode')
  const drafts = await import('../src/lib/drafts')

  // ── MCP_SUGGEST_HOSTS sanity ────────────────────────────────────────────
  const entries = Object.entries(gl.MCP_SUGGEST_HOSTS)
  check('MCP_SUGGEST_HOSTS has 66 verified manifest entries', entries.length === 66, `got ${entries.length}`)
  check(
    'every MCP_SUGGEST_HOSTS entry has non-empty lowercase hostnames',
    entries.every(([, hosts]) => hosts.length > 0 && hosts.every((h) => h === h.toLowerCase() && h.includes('.'))),
  )

  // ── extractUrls ─────────────────────────────────────────────────────────
  const urls = gl.extractUrls('Check https://github.com/org/repo/pull/12, docs at www.figma.com/file/abc and mail me@github.com.')
  check('extracts https URL stripping trailing comma', urls[0] === 'https://github.com/org/repo/pull/12', urls[0])
  check('extracts bare www domain/path URL', urls.includes('https://www.figma.com/file/abc'), JSON.stringify(urls))
  check('does not treat email addresses as URLs', !urls.some((u) => u.includes('me@')), JSON.stringify(urls))

  // ── hostnameMatches ─────────────────────────────────────────────────────
  check('exact host matches', gl.hostnameMatches('github.com', 'github.com'))
  check('www prefix ignored', gl.hostnameMatches('www.github.com', 'github.com'))
  check('subdomain matches', gl.hostnameMatches('api.linear.app', 'linear.app'))
  check('rejects suffix collision (notgithub.com)', !gl.hostnameMatches('notgithub.com', 'github.com'))
  check('rejects partial label collision', !gl.hostnameMatches('my-figma.com', 'figma.com'))

  // ── matchGhostLinks ─────────────────────────────────────────────────────
  const m1 = gl.matchGhostLinks(
    'Review https://github.com/a/b and https://github.com/c/d plus https://acme.atlassian.net/browse/X-1',
    { installed: ['github'], enabled: ['github'] },
  )
  check('deduplicates same connector', m1.length === 2, `got ${m1.length}`)
  check(
    'marks installed/enabled accurately',
    m1[0]?.connector === 'github' && m1[0]?.installed === true && m1[0]?.enabled === true,
  )
  check(
    'matches subdomain host (atlassian.net)',
    m1[1]?.connector === 'atlassian' && m1[1]?.installed === false && m1[1]?.enabled === false,
  )

  const m2 = gl.matchGhostLinks(
    'https://notion.so/p1 https://sentry.io/i1 https://supabase.com/d1 https://vercel.com/v1',
  )
  check('caps results at max=3 by default', m2.length === 3, `got ${m2.length}`)
  check('respects custom max=4', gl.matchGhostLinks('https://notion.so/p1 https://sentry.io/i1 https://supabase.com/d1 https://vercel.com/v1', { max: 4 }).length === 4)

  check('matches Hugging Face short host hf.co', gl.matchGhostLinks('https://hf.co/models/test')[0]?.connector === 'hugging_face')
  check('matches AWS docs specific host', gl.matchGhostLinks('https://docs.aws.amazon.com/s3/')[0]?.connector === 'aws-knowledge')
  check('matches Stripe dashboard host only', gl.matchGhostLinks('https://dashboard.stripe.com/payments')[0]?.connector === 'stripe')
  check('ignores unrelated host', gl.matchGhostLinks('https://example.com/hello').length === 0)
  check('connectorDisplayName formats slugs nicely', gl.connectorDisplayName('hugging_face') === 'Hugging Face' && gl.connectorDisplayName('github') === 'GitHub' && gl.connectorDisplayName('linear') === 'Linear')

  // ── Pocket Kitchen detection & helpers ──────────────────────────────────
  check('detects known recipe host URL', km.isRecipeUrl('https://www.seriouseats.com/pasta-alla-vodka'))
  check('detects generic /recipe/ path URL', km.isRecipeUrl('https://myblog.example/recipes/sourdough'))
  check('ignores plain unrelated URL', !km.isRecipeUrl('https://github.com/org/repo'))

  const dUrl = km.detectRecipeContext({ text: 'Try https://www.bbcgoodfood.com/recipes/pancakes tonight' })
  check('detectRecipeContext reports url reason', dUrl.detected && dUrl.reason === 'url' && dUrl.url?.includes('bbcgoodfood.com') === true)
  const dText = km.detectRecipeContext({ text: 'Ingredients: 2 tbsp olive oil, preheat oven to 200C' })
  check('detectRecipeContext reports text reason on 2+ cues', dText.detected && dText.reason === 'text')
  const dNone = km.detectRecipeContext({ text: 'Let us ship this PR tomorrow' })
  check('detectRecipeContext ignores non-recipe text', !dNone.detected)

  const parsed = km.parseRecipeDraft('# Garlic Pasta\n\nIngredients:\n- 200g spaghetti\n- 3 cloves garlic\n\nSteps:\n1. Boil water for 10 minutes.\n2. Saute garlic 2 minutes.')
  check(
    'parseRecipeDraft extracts title, ingredients, steps',
    parsed.title === 'Garlic Pasta' && parsed.ingredients.length === 2 && parsed.steps.length === 2,
    JSON.stringify(parsed),
  )
  check('parseStepMinutes parses minutes and hours', km.parseStepMinutes('Simmer 15 minutes') === 15 && km.parseStepMinutes('Chill 1.5 hours') === 90 && km.parseStepMinutes('Stir gently') === null)
  check('buildRecipeStepPrompt includes scaling and locale', km.buildRecipeStepPrompt({ url: 'https://example.com/recipes/soup', servings: 6, locale: 'fr' }).includes('6 servings') && km.buildRecipeStepPrompt({ url: 'https://example.com/recipes/soup', locale: 'fr' }).includes('français'))
  check('buildScaleRecipePrompt includes title and target servings', km.buildScaleRecipePrompt({ id: '1', title: 'Soup', servings: 2, ingredients: ['2 cups broth'], steps: ['Boil'], savedAt: 1 }, 6).includes('6 servings'))

  // ── Pocket Kitchen offline storage CRUD ─────────────────────────────────
  const mem = new Map<string, string>()
  km._useStorageForTests({
    getItem: async (k) => mem.get(k) ?? null,
    setItem: async (k, v) => { mem.set(k, v) },
  })
  const afterSave = await km.saveRecipe({ ...parsed, id: 'r1', savedAt: 100 })
  check('saveRecipe persists locally', afterSave.length === 1 && afterSave[0]!.id === 'r1')
  const reloaded = await km.loadSavedRecipes()
  check('loadSavedRecipes reads back saved recipe', reloaded.length === 1 && reloaded[0]!.title === 'Garlic Pasta')
  const afterDelete = await km.deleteRecipe('r1')
  check('deleteRecipe removes entry', afterDelete.length === 0 && (await km.loadSavedRecipes()).length === 0)
  km._useStorageForTests(null)

  // ── Servings inference (P2: default 4 must not pin pasted recipes) ───────
  // When the caller does NOT pass an explicit servings value, a "Serves N" /
  // "N servings" / "N portions" / "N أشخاص" line in the recipe text wins.
  const inferred = km.parseRecipeDraft(
    'Pasta\n\nServes 6\n\nIngredients:\n- 200g pasta\n\nSteps:\n1. Boil.',
  )
  check('infers servings from text when not explicitly set', inferred.servings === 6, JSON.stringify(inferred.servings))

  const inferredPortions = km.parseRecipeDraft(
    'Soup\n\n4 portions\n\nIngredients:\n- water\n\nSteps:\n1. Simmer.',
  )
  check('infers "N portions" servings', inferredPortions.servings === 4, JSON.stringify(inferredPortions.servings))

  // An explicit servings value (user touched the stepper) overrides inference.
  const explicit = km.parseRecipeDraft(
    'Pasta\n\nServes 6\n\nIngredients:\n- x\n\nSteps:\n1. Boil.',
    { servings: 2 },
  )
  check('explicit servings override inferred text servings', explicit.servings === 2, JSON.stringify(explicit.servings))

  // No cue and no explicit value → servings omitted (not a phantom default 4).
  const noServings = km.parseRecipeDraft(
    'Salad\n\nIngredients:\n- lettuce\n\nSteps:\n1. Toss.',
  )
  check('omits servings when neither text nor explicit value provides one', noServings.servings === undefined, JSON.stringify(noServings.servings))

  // ── Draft append/merge helper (P2: onStagePrompt must not discard draft) ──
  const merge = drafts.mergePromptIntoDraft
  check('mergePromptIntoDraft: empty draft takes the prompt', merge('', 'Translate this') === 'Translate this')
  check('mergePromptIntoDraft: blank draft takes the prompt', merge('   \n  ', 'Translate this') === 'Translate this')
  check(
    'mergePromptIntoDraft: appends to existing unsent draft with blank line',
    merge('half-typed thought', 'Summarize the selection') === 'half-typed thought\n\nSummarize the selection',
  )
  check(
    'mergePromptIntoDraft: trims trailing whitespace on existing draft',
    merge('half-typed thought\n\n', 'Summarize') === 'half-typed thought\n\nSummarize',
  )
  check('mergePromptIntoDraft: empty prompt leaves draft untouched', merge('keep me', '   ') === 'keep me')

  const longDraft = 'x'.repeat(drafts.DRAFT_TEXT_MAX - 10)
  const mergedLong = merge(longDraft, 'PROMPT')
  check(
    'mergePromptIntoDraft: caps combined length at DRAFT_TEXT_MAX',
    mergedLong.length <= drafts.DRAFT_TEXT_MAX,
    `len=${mergedLong.length}`,
  )
  check(
    'mergePromptIntoDraft: preserves existing draft when at cap',
    mergedLong.startsWith(longDraft.slice(0, 100)),
  )
  const fullDraft = 'y'.repeat(drafts.DRAFT_TEXT_MAX)
  check(
    'mergePromptIntoDraft: full draft is not replaced/discarded',
    merge(fullDraft, 'new prompt').startsWith(fullDraft.slice(0, 100)) && merge(fullDraft, 'new prompt').length <= drafts.DRAFT_TEXT_MAX,
  )

  // ── Ghost host parity: every manifest-derived host is well-formed and the
  //    matcher resolves each registered host back to its connector (no
  //    suffix-collision / stale-entry drift). ───────────────────────────────
  let parityOk = true
  const parityFailures: string[] = []
  for (const [connector, hosts] of entries) {
    for (const host of hosts) {
      const m = gl.matchGhostLinks(`https://${host}/some/path`)
      const hit = m.find((r) => r.connector === connector)
      if (!hit) {
        parityOk = false
        parityFailures.push(`${connector}:${host} did not match (got ${m.map((r) => r.connector).join(',') || 'none'})`)
      }
    }
  }
  check('every registered ghost host matches its own connector', parityOk, parityFailures.slice(0, 5).join('; '))

  // Longest-pattern-wins: a subdomain shared by two connectors resolves to the
  // more specific (longer) pattern, e.g. docs.aws.amazon.com → aws-knowledge.
  check(
    'longest host pattern wins for overlapping subdomains',
    gl.matchGhostLinks('https://docs.aws.amazon.com/x')[0]?.connector === 'aws-knowledge',
  )

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

export {}

main().catch((err) => {
  console.error('test-ghost-links crashed:', err)
  process.exit(1)
})
