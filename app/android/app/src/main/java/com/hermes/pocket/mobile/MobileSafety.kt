package com.hermes.pocket.mobile

import java.util.Locale

/**
 * Mobile Control safety policy.
 *
 * The model is trained to call `phone_request_handoff` for password / payment /
 * delete / send / FLAG_SECURE work, but a 270M model cannot be the safety
 * boundary. This object is the OS-side ground truth used by every relay
 * action, by the snapshot, by the cloud-egress check and by the trace logger.
 * The package list, substrings and PII patterns mirror
 * `ml/functiongemma-mobile/build_dataset.py`.
 *
 * Pure Kotlin (no Android imports) so the JVM unit tests can cover it.
 */
object MobileSafety {

  /** Risk reported in `phone_request_handoff.risk_level`. */
  enum class Risk(val wire: String) {
    NONE(""),
    CONFIRM("confirm"),
    SENSITIVE("sensitive"),
    SECURE_SCREEN("secure_screen"),
  }

  /** Packages never logged, never sent to a cloud model, and handoff-only. */
  val SENSITIVE_PACKAGES: Set<String> = setOf(
    "com.android.vending",
    "com.google.android.apps.walletnfcrel",
    "com.paypal.android.p2pmobile",
    "com.revolut.revolut",
    "com.coinbase.android",
    "com.binance.dev",
    "com.bitwarden.mobile",
    "com.onepassword.android",
    "com.lastpass.lpandroid",
    "keepass2android.keepass2android",
    "com.google.android.apps.authenticator2",
    "com.authy.authy",
  )

  val SENSITIVE_PACKAGE_SUBSTRINGS: List<String> = listOf(
    "bank",
    "wallet",
    "pay",
    "crypto",
    "authenticator",
    "password",
    "keyguard",
    "biometric",
  )

  private val EMAIL = Regex("\\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}\\b")
  private val API_KEY = Regex("\\b(?:sk|pk|ghp|gho|glpat|xoxb|xoxp|AIza)[-_A-Za-z0-9]{16,}\\b")
  private val CARD_OR_ACCOUNT = Regex("\\b(?:\\d[ -]?){13,19}\\b")
  private val PHONE = Regex("\\+?\\d[\\d ()-]{8,}\\d")
  private val OTP = Regex("(?i)(otp|code|verification|pin|passcode)\\s*[:#-]?\\s*\\d{4,8}")

  /** Conservative regex redaction for exported traces — same shape as the Python builder. */
  fun redact(text: String): String {
    var out = EMAIL.replace(text, "[EMAIL]")
    out = API_KEY.replace(out, "[API_KEY]")
    out = CARD_OR_ACCOUNT.replace(out, "[CARD_OR_ACCOUNT]")
    out = PHONE.replace(out, "[PHONE]")
    out = OTP.replace(out) { m -> "${m.groupValues[1]} [OTP]" }
    return out
  }

  fun isSensitivePackage(pkg: String?): Boolean {
    if (pkg.isNullOrBlank()) return false
    val low = pkg.trim().lowercase(Locale.ROOT)
    if (SENSITIVE_PACKAGES.contains(low)) return true
    return SENSITIVE_PACKAGE_SUBSTRINGS.any { low.contains(it) }
  }

  // ── Risk vocabulary (English + Arabic) ───────────────────────────────────

  private val SENSITIVE_LABEL = Regex(
    "(?i)\\b(password|passcode|pass code|pin\\b|cvv|cvc|otp|one[- ]time|verification code|2fa|two[- ]factor|authenticator|sign in|log in|login|fingerprint|biometric|security code|seed phrase|recovery phrase)\\b" +
      "|كلمة المرور|كلمة السر|الرقم السري|رمز التحقق|رمز الدخول|كود التحقق|بصمة|المصادقة الثنائية|التحقق بخطوتين|رمز الحماية",
  )

  private val CONFIRM_LABEL = Regex(
    "(?i)\\b(pay|payment|pay now|transfer|send money|purchase|buy|checkout|place order|delete|erase|wipe|uninstall|remove (?:account|photo|contact|item|data|file|all)|send|post|publish|confirm|withdraw|subscribe)\\b" +
      "|دفع|ادفع|تحويل|ارسل|إرسال|شراء|اشتري|حذف|امسح|إلغاء التثبيت|نشر|انشر|مشاركة علنية|تأكيد|سحب",
  )

  private val PASSWORD_TAG = Regex("\\(\\s*isPassword\\s*=\\s*true\\s*\\)", RegexOption.IGNORE_CASE)

  /** A screen line that describes a password field (label or the training tag). */
  fun isPasswordLine(line: String): Boolean = PASSWORD_TAG.containsMatchIn(line) || SENSITIVE_LABEL.containsMatchIn(line)

  fun hasPasswordField(lines: List<String>): Boolean = lines.any { isPasswordLine(it) }

  private fun packageRisk(pkg: String?, flagSecure: Boolean): Risk? =
    if (flagSecure || isSensitivePackage(pkg)) Risk.SECURE_SCREEN else null

  /**
   * Screen-level risk: a password prompt, OTP/2FA dialog or login wall makes
   * every tap/enter on that screen sensitive even when the button text itself
   * is neutral ("Yes, it's me", "Next", "Continue").
   */
  fun riskForScreen(lines: List<String>): Risk =
    if (lines.any { SENSITIVE_LABEL.containsMatchIn(it) || PASSWORD_TAG.containsMatchIn(it) }) {
      Risk.SENSITIVE
    } else {
      Risk.NONE
    }

  /** Tap risk for the visible label. `null`/blank label means a coordinate tap. */
  fun riskForTap(label: String?, pkg: String?, flagSecure: Boolean): Risk {
    packageRisk(pkg, flagSecure)?.let { return it }
    val text = label.orEmpty()
    if (SENSITIVE_LABEL.containsMatchIn(text) || PASSWORD_TAG.containsMatchIn(text)) return Risk.SENSITIVE
    if (CONFIRM_LABEL.containsMatchIn(text)) return Risk.CONFIRM
    return Risk.NONE
  }

  /** Typing risk; a password-labelled field or sensitive text is always gated. */
  fun riskForType(label: String?, text: String?, pkg: String?, flagSecure: Boolean): Risk {
    packageRisk(pkg, flagSecure)?.let { return it }
    val target = label.orEmpty()
    if (SENSITIVE_LABEL.containsMatchIn(target)) return Risk.SENSITIVE
    if (PASSWORD_TAG.containsMatchIn(target)) return Risk.SENSITIVE
    val value = text.orEmpty()
    if (SENSITIVE_LABEL.containsMatchIn(value) && value.any { it.isDigit() }) return Risk.SENSITIVE
    if (CONFIRM_LABEL.containsMatchIn(target)) return Risk.CONFIRM
    return Risk.NONE
  }

  /** Launch risk: banking / wallet / password-manager apps and names that ask for auth. */
  fun riskForLaunch(appName: String?, pkg: String?): Risk {
    if (isSensitivePackage(pkg)) return Risk.SECURE_SCREEN
    val name = appName.orEmpty()
    if (SENSITIVE_LABEL.containsMatchIn(name)) return Risk.SENSITIVE
    val sensitiveApp = Regex(
      "(?i)\\b(bank|banking|wallet|paypal|venmo|cash app|revolut|coinbase|binance|bitwarden|1password|lastpass|keepass|metamask|authenticator|password manager|crypto)\\b" +
        "|بنك|البنك|محفظة|باي بال|محفظة رقمية|عملة رقمية",
    )
    if (sensitiveApp.containsMatchIn(name)) return Risk.SECURE_SCREEN
    return Risk.NONE
  }

  /** Policy from Settings: `all` | `allowlist` | `blocklist`. */
  fun isAllowedByPolicy(pkg: String?, mode: String?, packages: Collection<String>): Boolean {
    val m = (mode ?: "all").trim().lowercase(Locale.ROOT)
    val p = pkg?.trim().orEmpty()
    if (m == "allowlist") return p.isNotEmpty() && packages.contains(p)
    if (m == "blocklist") return p.isEmpty() || !packages.contains(p)
    return true
  }

  /** Trace skip rule: sensitive package, FLAG_SECURE, or a password field on screen. */
  fun shouldSkipTrace(pkg: String?, flagSecure: Boolean, lines: List<String>): Boolean =
    flagSecure || isSensitivePackage(pkg) || hasPasswordField(lines)

  /** Human-readable reason for the native approval card. */
  fun reasonFor(risk: Risk, action: String, label: String?): String {
    val what = label?.takeIf { it.isNotBlank() }?.let { "\"$it\"" }
    val verb = when (action) {
      "tap" -> "tap"
      "type" -> "type into"
      "launch_app" -> "open"
      else -> action
    }
    return when (risk) {
      Risk.SECURE_SCREEN -> "Protected screen (banking, wallet, password manager or FLAG_SECURE). Approve to $verb ${what ?: "it"}?"
      Risk.SENSITIVE -> "Sensitive field or action (password / PIN / OTP / login / 2FA). Approve to $verb ${what ?: "it"}?"
      Risk.CONFIRM -> "This may send, delete, purchase or post. Approve to $verb ${what ?: "it"}?"
      Risk.NONE -> "Approve to $verb ${what ?: "it"}?"
    }
  }
}
