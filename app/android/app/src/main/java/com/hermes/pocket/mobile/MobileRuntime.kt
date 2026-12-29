package com.hermes.pocket.mobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean

/** SharedPreferences owned by Mobile Control (defaults: off, all apps, no traces). */
object MobilePrefs {
  private const val NAME = "moch_mobile_control"
  private const val KEY_ENABLED = "enabled"
  private const val KEY_OVERLAY = "overlay_enabled"
  private const val KEY_TRACE = "trace_enabled"
  private const val KEY_POLICY_MODE = "policy_mode"
  private const val KEY_POLICY_PACKAGES = "policy_packages"

  private fun prefs(context: Context) = context.applicationContext.getSharedPreferences(NAME, Context.MODE_PRIVATE)

  fun enabled(context: Context): Boolean = prefs(context).getBoolean(KEY_ENABLED, false)
  fun setEnabled(context: Context, value: Boolean) = prefs(context).edit().putBoolean(KEY_ENABLED, value).apply()

  fun overlayEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_OVERLAY, true)
  fun setOverlayEnabled(context: Context, value: Boolean) = prefs(context).edit().putBoolean(KEY_OVERLAY, value).apply()

  fun traceEnabled(context: Context): Boolean = prefs(context).getBoolean(KEY_TRACE, false)
  fun setTraceEnabled(context: Context, value: Boolean) = prefs(context).edit().putBoolean(KEY_TRACE, value).apply()

  fun policyMode(context: Context): String = prefs(context).getString(KEY_POLICY_MODE, "all") ?: "all"
  fun setPolicyMode(context: Context, value: String) {
    val mode = when (value.trim().lowercase()) {
      "allowlist", "blocklist" -> value.trim().lowercase()
      else -> "all"
    }
    prefs(context).edit().putString(KEY_POLICY_MODE, mode).apply()
  }

  fun policyPackages(context: Context): Set<String> {
    val raw = prefs(context).getString(KEY_POLICY_PACKAGES, "[]") ?: "[]"
    return try {
      val arr = JSONArray(raw)
      val out = LinkedHashSet<String>()
      for (i in 0 until arr.length()) {
        val p = arr.optString(i, "").trim()
        if (p.isNotEmpty()) out.add(p)
      }
      out
    } catch (_: Exception) {
      emptySet()
    }
  }

  fun setPolicyPackages(context: Context, packages: Collection<String>) {
    val arr = JSONArray()
    packages.map { it.trim() }.filter { it.isNotEmpty() }.distinct().forEach { arr.put(it) }
    prefs(context).edit().putString(KEY_POLICY_PACKAGES, arr.toString()).apply()
  }
}

/** Emitter from native -> React Native, installed by MobileControlModule.init. */
object MobileEvents {
  @Volatile var sink: ((String, JSONObject) -> Unit)? = null

  fun emit(event: String, payload: JSONObject = JSONObject()) {
    try {
      sink?.invoke(event, payload)
    } catch (_: Throwable) {
      // A dead React context must never break an accessibility action.
    }
  }
}

/** Process-wide emergency stop: the pill, relay /stop and RN all set the same flag. */
object MobileRuntime {
  private val stopFlag = AtomicBoolean(false)
  @Volatile var onStop: (() -> Unit)? = null

  fun isStopped(): Boolean = stopFlag.get()

  fun requestStop() {
    stopFlag.set(true)
    try {
      onStop?.invoke()
    } catch (_: Throwable) {
    }
    MobileEvents.emit("mochMobileStop")
  }

  fun clearStop() {
    stopFlag.set(false)
  }
}
