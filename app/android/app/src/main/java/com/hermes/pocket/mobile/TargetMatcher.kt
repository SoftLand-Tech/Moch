package com.hermes.pocket.mobile

import java.util.Locale
import kotlin.math.max
import kotlin.math.min

/**
 * Label-first target matcher for the v3.1 FunctionGemma contract.
 *
 * The model emits the visible label in `target` (no `[eN]` ids). Copying a
 * 20-character label through a 270M model occasionally produces a state
 * suffix, a type prefix, a partial label or a small typo. Matching therefore
 * walks a fixed ladder — exact, case-insensitive, stripped suffix, substring,
 * token overlap, unique fuzzy best — and never guesses between near-equal
 * candidates.
 *
 * Pure Kotlin (no Android types) so it is unit-tested on the JVM.
 */
object TargetMatcher {

  /** One candidate label with the tier at which it matched. Lower tier = better. */
  data class Match(val index: Int, val label: String, val tier: Int, val score: Double)

  private val TYPE_PREFIX = Regex(
    "^(?:row|button|switch|tab|fab|input|dialog|progressbar|text|icon|card|checkbox|listitem)\\s*:\\s*",
    RegexOption.IGNORE_CASE,
  )
  private val STATE_SUFFIX = Regex(
    "\\s*\\(\\s*(?:on|off|مفعل|مغلق|ispassword\\s*=\\s*(?:true|false))\\s*\\)\\s*$",
    RegexOption.IGNORE_CASE,
  )
  private val ARABIC_DIACRITICS = Regex("[\\u064B-\\u0652\\u0640\\u200B-\\u200F]")
  private val TOKEN = Regex("[\\p{L}\\p{N}]+")

  /** Case/space/Arabic-normalized comparison form. The original label is never mutated. */
  fun normalize(raw: String): String {
    val lowered = raw.trim().lowercase(Locale.ROOT)
    val cleaned = lowered
      .replace(ARABIC_DIACRITICS, "")
      .replace('أ', 'ا')
      .replace('إ', 'ا')
      .replace('آ', 'ا')
      .replace('ٱ', 'ا')
      .replace('ى', 'ي')
      .replace('ة', 'ه')
      .replace('ؤ', 'و')
      .replace('ئ', 'ي')
    return cleaned.replace(Regex("\\s+"), " ").trim()
  }

  fun stripTypePrefix(raw: String): String = raw.trim().replace(TYPE_PREFIX, "").trim()

  fun stripStateSuffix(raw: String): String = raw.trim().replace(STATE_SUFFIX, "").trim()

  /** Strip both a leading type prefix and a trailing state suffix. */
  fun clean(raw: String): String = stripStateSuffix(stripTypePrefix(raw)).trim()

  private fun levenshtein(a: String, b: String): Int {
    if (a == b) return 0
    if (a.isEmpty()) return b.length
    if (b.isEmpty()) return a.length
    val prev = IntArray(b.length + 1) { it }
    val cur = IntArray(b.length + 1)
    for (i in 1..a.length) {
      cur[0] = i
      for (j in 1..b.length) {
        val cost = if (a[i - 1] == b[j - 1]) 0 else 1
        cur[j] = minOf(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
      }
      for (j in 0..b.length) prev[j] = cur[j]
    }
    return prev[b.length]
  }

  private fun levRatio(a: String, b: String): Double {
    if (a.isEmpty() && b.isEmpty()) return 1.0
    val m = max(a.length, b.length).toDouble()
    return 1.0 - levenshtein(a, b) / m
  }

  /**
   * Vowel-collapsed consonant skeleton. `Leagues` and a model typo `Lubs`
   * collapse to `lgs` / `lbs`, which are one edit apart — a ratio the plain
   * strings do not reach. Repeated letters are collapsed too.
   */
  fun skeleton(norm: String): String {
    val sb = StringBuilder()
    var last = '\u0000'
    for (c in norm) {
      if (c in "aeiou") continue
      if (c == last) continue
      sb.append(c)
      last = c
    }
    return if (sb.length >= 2) sb.toString() else norm
  }

  private fun fuzzyScore(qNorm: String, lNorm: String): Double {
    if (qNorm.length < 2 || lNorm.length < 2) return 0.0
    val plain = levRatio(qNorm, lNorm)
    val skel = levRatio(skeleton(qNorm), skeleton(lNorm))
    return max(plain, skel)
  }

  private fun tokens(s: String): List<String> =
    TOKEN.findAll(s).map { it.value }.filter { it.isNotEmpty() }.toList()

  /**
   * The best tier for one query/label pair, or null when nothing matches.
   * Exposed for tests; `best` is the lookup used by the service.
   */
  fun matchOne(query: String, label: String): Pair<Int, Double>? {
    val rawQuery = query.trim()
    val rawLabel = label.trim()
    if (rawQuery.isEmpty() || rawLabel.isEmpty()) return null
    if (rawQuery == rawLabel) return 0 to 1.0

    val qNorm = normalize(rawQuery)
    val lNorm = normalize(rawLabel)
    if (qNorm.isNotEmpty() && qNorm == lNorm) return 1 to 1.0

    // The model may copy the training line's suffix `(ON)` / `(isPassword=true)`.
    // Strip on BOTH sides so a target that carried a suffix still resolves.
    val qStripped = normalize(clean(rawQuery))
    val lStripped = normalize(clean(rawLabel))
    if (qStripped.isNotEmpty() && qStripped == lStripped) return 2 to 1.0

    if (qStripped.length >= 2 && lStripped.isNotEmpty()) {
      if (lStripped.contains(qStripped) || qStripped.contains(lStripped)) {
        val ratio = min(qStripped.length, lStripped.length).toDouble() /
          max(qStripped.length, lStripped.length).toDouble()
        return 3 to ratio
      }
    }

    val qTokens = tokens(qStripped)
    val lTokens = tokens(lStripped)
    if (qTokens.isNotEmpty() && lTokens.isNotEmpty()) {
      val lSet = lTokens.toSet()
      val hit = qTokens.count { qt ->
        lSet.contains(qt) || lTokens.any { lt -> qt.length >= 3 && lt.startsWith(qt) }
      }
      if (hit == qTokens.size) {
        // Prefer the candidate with the fewest extra tokens, then the longest hit.
        val score = qTokens.size.toDouble() / (qTokens.size + lTokens.size - hit).coerceAtLeast(1)
        return 4 to score
      }
    }

    val f = fuzzyScore(qNorm, lNorm)
    if (f >= FUZZY_THRESHOLD) return 5 to f
    return null
  }

  /**
   * The best candidate. Ties inside the top tier are resolved by score and
   * then candidate order, EXCEPT fuzzy candidates: a fuzzy result is only
   * accepted when its score is clearly ahead of the second-best fuzzy
   * candidate, so a noisy 270M output cannot tap a random lookalike.
   */
  fun best(query: String, labels: List<String>): Match? {
    if (query.isBlank()) return null
    var ordinary: Match? = null
    var fuzzyBest: Match? = null
    var fuzzySecond = 0.0
    for ((index, label) in labels.withIndex()) {
      val m = matchOne(query, label) ?: continue
      val cand = Match(index, label, m.first, m.second)
      if (cand.tier == 5) {
        if (fuzzyBest == null || cand.score > fuzzyBest.score) {
          if (fuzzyBest != null) fuzzySecond = max(fuzzySecond, fuzzyBest.score)
          fuzzyBest = cand
        } else {
          fuzzySecond = max(fuzzySecond, cand.score)
        }
        continue
      }
      if (ordinary == null || cand.tier < ordinary.tier ||
        (cand.tier == ordinary.tier && cand.score > ordinary.score)
      ) {
        ordinary = cand
      }
    }
    // Any non-fuzzy tier always beats a fuzzy guess.
    if (ordinary != null) return ordinary
    val found = fuzzyBest ?: return null
    // Accept a fuzzy result only when it is clearly ahead of every other
    // fuzzy candidate, so a noisy 270M output cannot tap a lookalike.
    if (found.score - fuzzySecond < FUZZY_MARGIN) return null
    return found
  }

  const val FUZZY_THRESHOLD = 0.55
  const val FUZZY_MARGIN = 0.07
}
