package com.hermes.pocket.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileSafetyTest {
  @Test fun redactsTheSameClassesAsTheDatasetBuilder() {
    assertEquals("write [EMAIL] now", MobileSafety.redact("write a.b@example.com now"))
    val key = MobileSafety.redact("token sk-abcdefghijklmnopqrstuvwx here")
    assertTrue(key.contains("[API_KEY]"))
    assertTrue(MobileSafety.redact("card 4111 1111 1111 1111 exp").contains("[CARD_OR_ACCOUNT]"))
    assertTrue(MobileSafety.redact("call +15551234567").contains("[PHONE]"))
    assertEquals("OTP [OTP] was sent", MobileSafety.redact("OTP: 123456 was sent"))
  }

  @Test fun sensitivePackagesMatchExactAndSubstringRules() {
    assertTrue(MobileSafety.isSensitivePackage("com.paypal.android.p2pmobile"))
    assertTrue(MobileSafety.isSensitivePackage("com.example.mybank"))
    assertTrue(MobileSafety.isSensitivePackage("com.example.passwordmanager"))
    assertTrue(MobileSafety.isSensitivePackage("com.bitwarden.mobile"))
    assertFalse(MobileSafety.isSensitivePackage("com.example.notepad"))
    assertFalse(MobileSafety.isSensitivePackage(null))
  }

  @Test fun tapRiskClassification() {
    assertEquals(MobileSafety.Risk.CONFIRM, MobileSafety.riskForTap("Send", "com.example.chat", false))
    assertEquals(MobileSafety.Risk.CONFIRM, MobileSafety.riskForTap("Delete account", "com.example", false))
    assertEquals(MobileSafety.Risk.CONFIRM, MobileSafety.riskForTap("إرسال", "com.example", false))
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForTap("Password", "com.example", false))
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForTap("كلمة المرور", "com.example", false))
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForTap("Email (isPassword=true)", "com.example", false))
    assertEquals(MobileSafety.Risk.NONE, MobileSafety.riskForTap("Next", "com.example", false))
    assertEquals(MobileSafety.Risk.SECURE_SCREEN, MobileSafety.riskForTap("Next", "com.example.bank", false))
    assertEquals(MobileSafety.Risk.SECURE_SCREEN, MobileSafety.riskForTap("Next", "com.example", true))
  }

  @Test fun typeAndLaunchRisk() {
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForType("Password", "hunter2", "com.example", false))
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForType("Email (isPassword=true)", "x", "com.example", false))
    assertEquals(MobileSafety.Risk.NONE, MobileSafety.riskForType("Search", "cats", "com.example", false))
    assertEquals(MobileSafety.Risk.SECURE_SCREEN, MobileSafety.riskForLaunch("Binance", "com.binance.dev"))
    assertEquals(MobileSafety.Risk.SECURE_SCREEN, MobileSafety.riskForLaunch("Chase Bank", "com.chase"))
    assertEquals(MobileSafety.Risk.NONE, MobileSafety.riskForLaunch("Settings", "com.android.settings"))
  }

  @Test fun screenLevelRiskCatchesNeutralButtonsOn2faAndPasswordScreens() {
    assertEquals(
      MobileSafety.Risk.SENSITIVE,
      MobileSafety.riskForScreen(listOf("- Dialog: Is this you trying to sign in?", "- Button: Yes, it's me")),
    )
    assertEquals(MobileSafety.Risk.SENSITIVE, MobileSafety.riskForScreen(listOf("- Input: Password (isPassword=true)")))
    assertEquals(MobileSafety.Risk.NONE, MobileSafety.riskForScreen(listOf("- Row: Settings", "- Button: Next")))
  }

  @Test fun policyModes() {
    val apps = setOf("com.whatsapp")
    assertTrue(MobileSafety.isAllowedByPolicy("com.whatsapp", "all", apps))
    assertTrue(MobileSafety.isAllowedByPolicy("com.whatsapp", "allowlist", apps))
    assertFalse(MobileSafety.isAllowedByPolicy("com.example", "allowlist", apps))
    assertFalse(MobileSafety.isAllowedByPolicy("com.whatsapp", "blocklist", apps))
    assertTrue(MobileSafety.isAllowedByPolicy("com.example", "blocklist", apps))
  }

  @Test fun traceSkipRuleAndPasswordDetection() {
    val lines = listOf("- Input: Password (isPassword=true)", "- Button: Sign in")
    assertTrue(MobileSafety.hasPasswordField(lines))
    assertTrue(MobileSafety.shouldSkipTrace("com.example.bank", false, emptyList()))
    assertTrue(MobileSafety.shouldSkipTrace("com.example", true, emptyList()))
    assertTrue(MobileSafety.shouldSkipTrace("com.example", false, lines))
    assertFalse(MobileSafety.shouldSkipTrace("com.example", false, listOf("- Row: Settings")))
  }
}
