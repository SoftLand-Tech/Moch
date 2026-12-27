// Unit tests for Brag Cards pure logic (no RN, no network):
// path/secret redaction, Mochi Almanac stats math, SVG/text formatting,
// and BCP-47 TTS language mapping + Arabic/Chinese script detection.
import {
  BRAG_CARD_LAYOUT,
  BRAG_PALETTE,
  bragCardTextWidth,
  buildBragCardSvg,
  computeAlmanacStats,
  formatBragCardText,
  redactForShare,
  speechLanguageFor,
  stripMarkdownForCard,
  wrapBragExcerpt,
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

    // ── Regression: JSON-quoted secret keys before the separator ──
    const jsonSecrets = redactForShare(
      '{"api_key": "abcdef1234567890", "password": "hunter2hunter2", "access_token": "tok_ABCDEFGHIJKLMNOP"}',
    )
    check(
      'redacts JSON-quoted api_key/password/access_token values',
      !jsonSecrets.text.includes('abcdef1234567890') &&
        !jsonSecrets.text.includes('hunter2hunter2') &&
        !jsonSecrets.text.includes('tok_ABCDEFGHIJKLMNOP') &&
        jsonSecrets.text.includes('[redacted]') &&
        jsonSecrets.redactedCount === 3,
      `${jsonSecrets.redactedCount} -> ${jsonSecrets.text}`,
    )

    const jsonColonNoSpaces = redactForShare('"secret":"topsecretvalue123"')
    check(
      'redacts quoted key with colon and no spaces',
      !jsonColonNoSpaces.text.includes('topsecretvalue123') && jsonColonNoSpaces.text.includes('[redacted]'),
      jsonColonNoSpaces.text,
    )

    const iniQuotedKey = redactForShare('"api_key" = "abcdef1234567890"')
    check(
      'redacts quoted key with = separator and quoted value',
      !iniQuotedKey.text.includes('abcdef1234567890') && iniQuotedKey.text.includes('[redacted]'),
      iniQuotedKey.text,
    )

    // Existing unquoted forms must keep working after the regex change.
    const unquotedAssign = redactForShare('api_key=abcdef1234567890 password: hunter2hunter2')
    check(
      'still redacts unquoted = and : assignment forms',
      !unquotedAssign.text.includes('abcdef1234567890') &&
        !unquotedAssign.text.includes('hunter2hunter2') &&
        unquotedAssign.redactedCount === 2,
      unquotedAssign.text,
    )

    // ── Regression: file:// URI and ~/ home paths ──
    const fileUri = redactForShare('see file:///home/alice/secret.txt and file:///C:/Users/alice/notes.md ok')
    check(
      'redacts file:/// POSIX and Windows paths',
      !fileUri.text.includes('file:///home/alice') &&
        !fileUri.text.includes('file:///C:/Users/alice') &&
        fileUri.text.includes('[path]') &&
        fileUri.redactedCount === 2,
      `${fileUri.redactedCount} -> ${fileUri.text}`,
    )
    // Windows drive file:/// URIs must be consumed whole — no ": /Users" tail,
    // no leftover filename. (Regression: FILE_URI_PATH_RE stopped at the colon.)
    check(
      'redacts the ENTIRE Windows file:/// URI including drive and tail',
      !fileUri.text.includes(':/Users') &&
        !fileUri.text.includes('Users/alice') &&
        !fileUri.text.includes('notes.md') &&
        !fileUri.text.includes('C:') &&
        fileUri.text === 'see [path] and [path] ok',
      fileUri.text,
    )

    const winFileUriOnly = redactForShare('file:///C:/Users/alice/notes.md')
    check(
      'standalone Windows file:/// URI redacts to a single [path]',
      winFileUriOnly.text === '[path]' && winFileUriOnly.redactedCount === 1,
      winFileUriOnly.text,
    )

    const sdcard = redactForShare('pulled from /sdcard/Download/secret.txt and /storage/emulated/0/DCIM/a.jpg')
    check(
      'redacts Android /sdcard and /storage/emulated shared-storage paths',
      !sdcard.text.includes('/sdcard/') &&
        !sdcard.text.includes('/storage/emulated/') &&
        !sdcard.text.includes('secret.txt') &&
        sdcard.text.includes('[path]') &&
        sdcard.redactedCount === 2,
      `${sdcard.redactedCount} -> ${sdcard.text}`,
    )

    const tildePath = redactForShare('config at ~/.config/moch/settings.json please')
    check(
      'redacts ~/ home shorthand paths',
      !tildePath.text.includes('~/.config') && tildePath.text.includes('[path]') && tildePath.redactedCount === 1,
      tildePath.text,
    )

    // file:// must not swallow ordinary https URLs; public URLs still pass.
    const mixedUri = redactForShare('local file:///home/a.md vs site https://moch.softland.tech/home')
    check(
      'redacts file URI but keeps public https URL on same line',
      !mixedUri.text.includes('file:///home/a.md') &&
        mixedUri.text.includes('https://moch.softland.tech/home') &&
        mixedUri.redactedCount === 1,
      mixedUri.text,
    )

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

  // ── 3b. CJK / no-space wrapping & card width ──────────────────────────────
  {
    // Approximate rendered advance in SVG user units at the 28px body size:
    // fullwidth/CJK glyphs ~1.0em, everything else ~0.5em. Conservative for
    // overflow detection (proportional Latin is usually narrower than 0.5em).
    const fontSize = BRAG_CARD_LAYOUT.bodyFontSize
    const estimatePx = (line: string): number => {
      let px = 0
      for (const ch of line) {
        const cp = ch.codePointAt(0) ?? 0
        const fullwidth =
          (cp >= 0x1100 && cp <= 0x115f) ||
          (cp >= 0x2e80 && cp <= 0xa4cf) ||
          (cp >= 0xac00 && cp <= 0xd7a3) ||
          (cp >= 0xf900 && cp <= 0xfaff) ||
          (cp >= 0xff00 && cp <= 0xff60) ||
          (cp >= 0x1f300 && cp <= 0x1faff) ||
          (cp >= 0x20000 && cp <= 0x3fffd)
        px += fullwidth ? fontSize : fontSize * 0.5
      }
      return px
    }

    const innerWidth = bragCardTextWidth()
    check('card inner text measure matches 1080 canvas with 92 insets', innerWidth === 896, `width=${innerWidth}`)

    // A long Chinese paragraph with no whitespace used to collapse into one
    // over-long "word" and get truncated with a single ellipsis line.
    const chinese = '这是一段没有任何空格的中文长文本'.repeat(8) // 16 chars * 8 = 128 glyphs
    const cjkLines = wrapBragExcerpt(chinese)
    check(
      'Chinese no-space paragraph wraps to multiple lines',
      cjkLines.length > 1,
      `lines=${cjkLines.length}`,
    )
    check(
      'every CJK line stays within the 6-line card cap',
      cjkLines.length <= BRAG_CARD_LAYOUT.maxLines,
      `lines=${cjkLines.length}`,
    )
    const cjkOverflow = cjkLines.filter((l) => estimatePx(l) > innerWidth)
    check(
      'no CJK line overflows the inner card width at 28px',
      cjkOverflow.length === 0,
      cjkOverflow.map((l) => `${estimatePx(l)}px: ${l}`).join(' | '),
    )

    // A moderate paragraph that fits within maxLines must NOT be ellipsized.
    const moderate = '这是一段适中的中文内容'.repeat(2) // 20 glyphs -> ~1 line
    const fitLines = wrapBragExcerpt(moderate)
    check(
      'content that fits does not get a truncation ellipsis',
      fitLines.length <= BRAG_CARD_LAYOUT.maxLines && !fitLines.some((l) => l.endsWith('…')),
      JSON.stringify(fitLines),
    )

    // Only content that genuinely exceeds the line cap gets truncated, and the
    // ellipsis appears on the final visible line.
    const huge = '中文'.repeat(400) // 800 glyphs -> far more than 6 lines
    const truncated = wrapBragExcerpt(huge)
    check(
      'overflowing content is capped to maxLines and ellipsized on last line',
      truncated.length === BRAG_CARD_LAYOUT.maxLines &&
        truncated[BRAG_CARD_LAYOUT.maxLines - 1].endsWith('…'),
      `n=${truncated.length} last=${truncated[truncated.length - 1]?.slice(-12)}`,
    )
    const truncOverflow = truncated.filter((l) => estimatePx(l) > innerWidth)
    check(
      'truncated CJK lines still do not overflow width',
      truncOverflow.length === 0,
      truncOverflow.map((l) => `${estimatePx(l)}px`).join(','),
    )

    // Emoji / surrogate pairs must not be split into replacement chars.
    const emojiRun = '😀'.repeat(60)
    const emojiLines = wrapBragExcerpt(emojiRun)
    check(
      'emoji run wraps without broken surrogate pairs',
      emojiLines.length > 1 && emojiLines.every((l) => !l.includes('\uFFFD')),
      JSON.stringify(emojiLines),
    )

    // Long Latin no-space token also wraps instead of overflowing.
    const longToken = 'a'.repeat(400)
    const tokenLines = wrapBragExcerpt(longToken)
    check(
      'long unbreakable Latin token wraps to multiple bounded lines',
      tokenLines.length > 1 &&
        tokenLines.length <= BRAG_CARD_LAYOUT.maxLines &&
        tokenLines.every((l) => estimatePx(l) <= innerWidth),
      `lines=${tokenLines.length}`,
    )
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
