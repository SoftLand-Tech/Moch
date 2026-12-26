// Unit tests for Brag Cards pure logic (no RN, no network):
// path/secret redaction, Mochi Almanac stats math, SVG/text formatting,
// and BCP-47 TTS language mapping + Arabic/Chinese script detection.
import {
  BRAG_PALETTE,
  buildBragCardSvg,
  computeAlmanacStats,
  formatBragCardText,
  redactForShare,
  speechLanguageFor,
  stripMarkdownForCard,
} from '../src/lib/bragCard'

let pass = 0
let fail = 0

function check(name: string, ok: boolean, extra = '') {
  if (ok) {
    pass++
    console.log(`  ok ${name}`)
  } else {
    fail++
    console.error(`FAIL ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

function dayTs(year: number, month1: number, day: number, hour = 12): number {
  return new Date(year, month1 - 1, day, hour, 0, 0, 0).getTime()
}

function main() {
  // ── 1. Path & secret redaction ────────────────────────────────────────────
  {
    const r = redactForShare(
      'Check /data/user/0/com.hermes.pocket/files/app.db and /home/mamoun/.env and /root/config.yaml.',
    )
    check('strips /data, /home, and /root paths', !r.text.includes('/data/') && !r.text.includes('/home/') && !r.text.includes('/root/'), r.text)
    check('preserves trailing sentence period on POSIX path', r.text.endsWith('[path].'), r.text)
    check('counts redacted POSIX paths', r.redactedCount === 3, `count=${r.redactedCount}`)

    const win = redactForShare('Open C:\\Users\\alice\\secrets\\notes.txt now')
    check('strips Windows paths', !win.text.includes('C:\\Users') && win.text.includes('[path]') && win.redactedCount === 1, win.text)

    const url = redactForShare('Visit https://example.com/home/docs and https://moch.softland.tech/data/info')
    check('leaves public https URLs intact', url.text.includes('https://example.com/home/docs') && url.text.includes('https://moch.softland.tech/data/info') && url.redactedCount === 0, url.text)

    const keys = redactForShare(
      'sk-proj-1234567890abcdef ghp_1234567890abcdefghij AIzaSyA12345678901234567890 Bearer abcdef1234567890',
    )
    check(
      'strips sk-, ghp_, AIza, and Bearer tokens',
      !keys.text.includes('sk-proj-') &&
        !keys.text.includes('ghp_') &&
        !keys.text.includes('AIzaSyA') &&
        !keys.text.includes('abcdef1234567890') &&
        keys.text.includes('Bearer [redacted]') &&
        keys.redactedCount === 4,
      `${keys.redactedCount} -> ${keys.text}`,
    )

    const jwt = redactForShare('token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U')
    check('strips JWT token', !jwt.text.includes('eyJhbGci') && jwt.text.includes('[redacted]'), jwt.text)

    const custom = redactForShare('Tell ClientAcme about ProjectOrion in /home/me/a.md', {
      hidePathsAndKeys: false,
      extraSubstrings: ['ClientAcme', 'ProjectOrion', ''],
    })
    check(
      'applies custom substrings even when path/key toggle is off',
      custom.text === 'Tell [redacted] about [redacted] in /home/me/a.md' && custom.redactedCount === 2,
      custom.text,
    )

    const untouched = redactForShare('Check /home/me/a.md with sk-1234567890abcdef', { hidePathsAndKeys: false })
    check('toggle off leaves paths and keys untouched', untouched.redactedCount === 0 && untouched.text.includes('/home/me/a.md'), untouched.text)

    const cleaned = stripMarkdownForCard('See **[Moch](https://moch.softland.tech)** `ok`\n```sh\nls\n```')
    check('strips basic markdown wrappers cleanly', cleaned === 'See Moch ok\nls', cleaned)
  }

  // ── 2. Mochi Almanac stats math ───────────────────────────────────────────
  {
    const now = dayTs(2026, 12, 26, 18)
    const empty = computeAlmanacStats([], now)
    check(
      'empty history zeroes all Almanac stats',
      empty.totalMessages === 0 && empty.turns === 0 && empty.activeDays === 0 && empty.longestReplyStreak === 0 && empty.currentStreakDays === 0,
      JSON.stringify(empty),
    )

    const msgs = [
      // Day 20: greeting only + cmd row (ignored)
      { role: 'assistant' as const, ts: dayTs(2026, 12, 20, 9), cmd: { kind: 'info' } },
      // Day 20: turn 1
      { role: 'user' as const, ts: dayTs(2026, 12, 20, 10) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 20, 10) + 10_000 },
      // Day 21: turn 2
      { role: 'user' as const, ts: dayTs(2026, 12, 21, 11) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 21, 11) + 5_000 },
      // Day 22: failed reply should NOT count as reply/turn/streak
      { role: 'user' as const, ts: dayTs(2026, 12, 22, 12) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 22, 12) + 3_000, status: 'failed' as const },
      // Gap on Day 23
      // Day 24, 25, 26: 3-day active streak
      { role: 'user' as const, ts: dayTs(2026, 12, 24, 10) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 24, 10) + 5_000 },
      { role: 'user' as const, ts: dayTs(2026, 12, 25, 10) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 25, 10) + 5_000 },
      { role: 'user' as const, ts: dayTs(2026, 12, 26, 10) },
      { role: 'assistant' as const, ts: dayTs(2026, 12, 26, 10) + 5_000 },
    ]
    const s = computeAlmanacStats(msgs, now)
    check('ignores cmd rows and failed assistant rows in totalMessages', s.userMessages === 6 && s.assistantReplies === 5 && s.totalMessages === 11, JSON.stringify(s))
    check('counts completed user->assistant turns accurately', s.turns === 5, `turns=${s.turns}`)
    check('counts distinct active days (20,21,22,24,25,26)', s.activeDays === 6 && s.windowDays === 7, JSON.stringify(s))
    check('computes longest reply streak excluding gap/failed day', s.longestReplyStreak === 3 && s.currentStreakDays === 3, JSON.stringify(s))

    const staleNow = dayTs(2026, 12, 30, 12)
    const stale = computeAlmanacStats(msgs, staleNow)
    check('resets current streak after missed day while keeping best streak', stale.longestReplyStreak === 3 && stale.currentStreakDays === 0, JSON.stringify(stale))
  }

  // ── 3. SVG & text payload formatting ──────────────────────────────────────
  {
    const stats = computeAlmanacStats([
      { role: 'user', ts: dayTs(2026, 12, 26, 10) },
      { role: 'assistant', ts: dayTs(2026, 12, 26, 10) + 5_000 },
    ], dayTs(2026, 12, 26, 12))

    const svg = buildBragCardSvg({
      excerpt: 'Built a <local> agent & ran "tests" on my phone',
      stats,
      thinkerLabel: 'Hermes',
      locale: 'en',
      onPhoneLabel: 'On this phone',
    })
    check('SVG uses DESIGN.md tokens and no remote urls', svg.includes(BRAG_PALETTE.bg) && svg.includes(BRAG_PALETTE.card) && svg.includes(BRAG_PALETTE.accent) && svg.includes(BRAG_PALETTE.green) && !svg.includes('http://example') && !svg.includes('https://'), '')
    check('SVG escapes XML special characters', svg.includes('&lt;local&gt;') && svg.includes('&amp;') && svg.includes('&quot;tests&quot;'), '')
    check('SVG supports RTL direction for Arabic locale', buildBragCardSvg({ excerpt: 'مرحبا بك', stats, thinkerLabel: 'OpenCode', locale: 'ar' }).includes('direction="rtl"'))

    const txt = formatBragCardText({ excerpt: 'Hello local world', stats, thinkerLabel: 'OpenCode', includeStats: true })
    check('text share card includes thinker, excerpt, Almanac, and host', txt.includes('OpenCode') && txt.includes('Hello local world') && txt.includes('Mochi Almanac') && txt.includes('moch.softland.tech'), txt)
  }

  // ── 4. TTS language mapping & script detection ────────────────────────────
  {
    check('maps EN locale to en-US', speechLanguageFor('Hello world', 'en') === 'en-US')
    check('maps AR locale to ar-SA', speechLanguageFor('Try npm run test', 'ar') === 'ar-SA')
    check('maps ZH locale to zh-CN', speechLanguageFor('Hello from Moch', 'zh') === 'zh-CN')
    check('maps FR locale to fr-FR', speechLanguageFor('Bonjour tout le monde', 'fr') === 'fr-FR')
    check('detects Arabic message even under EN locale', speechLanguageFor('مرحبا كيف حالك اليوم', 'en') === 'ar-SA')
    check('detects mixed Arabic with short English terms', speechLanguageFor('افتح Terminal واكتب ls', 'en') === 'ar-SA')
    check('detects Chinese message even under EN locale', speechLanguageFor('你好，这是本地运行的智能体', 'en') === 'zh-CN')
    check('detects single Chinese character under FR locale', speechLanguageFor('好', 'fr') === 'zh-CN')
    check('does not flip long English sentence containing one short Arabic word', speechLanguageFor('Use the Arabic word مرحبا when greeting someone new', 'en') === 'en-US')
  }

  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exit(1)
}

export {}
main()
