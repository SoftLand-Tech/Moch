package com.hermes.pocket.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TargetMatcherTest {
  @Test fun exactAndCaseInsensitiveWinInOrder() {
    assertEquals(0 to 1.0, TargetMatcher.matchOne("Sign in", "Sign in"))
    assertEquals(1 to 1.0, TargetMatcher.matchOne("sign  IN", "Sign in"))
    val m = TargetMatcher.best("sign in", listOf("Cancel", "Sign in", "Sign in later"))
    assertNotNull(m)
    assertEquals(1, m!!.index)
    assertEquals(1, m.tier)
  }

  @Test fun stripsTrainingSuffixesAndTypePrefix() {
    assertEquals(2, TargetMatcher.matchOne("Dark mode", "Dark mode (ON)")!!.first)
    assertEquals(2, TargetMatcher.matchOne("Dark mode", "Dark mode (OFF)")!!.first)
    assertEquals(2, TargetMatcher.matchOne("Password", "Input: Password (isPassword=true)")!!.first)
    assertEquals(2, TargetMatcher.matchOne("الوضع الداكن", "الوضع الداكن (مغلق)")!!.first)
    assertEquals("Sign in", TargetMatcher.clean("Button: Sign in (ON)"))
  }

  @Test fun substringAndTokenOverlap() {
    assertEquals(3, TargetMatcher.matchOne("Sign", "Sign in")!!.first)
    assertEquals(3, TargetMatcher.matchOne("Private", "Mask (Private)")!!.first)
    assertEquals(4, TargetMatcher.matchOne("Mask Private", "Mask (Private)")!!.first)
    assertEquals(4, TargetMatcher.matchOne("Dark settings", "Settings: Dark mode")!!.first)
  }

  @Test fun fuzzyTypoMatchesUniqueBest() {
    val m = TargetMatcher.best("Lubs", listOf("Photos", "Leagues", "Chrome", "Maps"))
    assertNotNull("Leagues -> Lubs typo should match", m)
    assertEquals("Leagues", m!!.label)
    assertEquals(5, m.tier)
    assertNull(TargetMatcher.best("zzzz", listOf("Photos", "Maps")))
  }

  @Test fun fuzzyTieIsRefused() {
    assertNull(TargetMatcher.best("Lubs", listOf("Labs", "Lobs")))
  }

  @Test fun normalizesArabicAlifAndDiacritics() {
    assertEquals(TargetMatcher.normalize("إعدادات"), TargetMatcher.normalize("اعدادات"))
    assertEquals(TargetMatcher.normalize("مُسْتَخدم"), TargetMatcher.normalize("مستخدم"))
    assertNotNull(TargetMatcher.best("اعدادات", listOf("الإعدادات", "المساعدة")))
  }

  @Test fun emptyQueryNeverMatches() {
    assertNull(TargetMatcher.best("   ", listOf("Sign in")))
    assertTrue(TargetMatcher.FUZZY_THRESHOLD > 0.0)
  }
}
