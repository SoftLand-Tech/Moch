package com.hermes.pocket.mobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.charset.StandardCharsets
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Opt-in, redacted local trace log for the DPO/fine-tuning flywheel.
 *
 * Records `(goal, app_package, screen_lines, action, outcome_success,
 * user_correction)` as one JSON object per line at
 * `<HERMES_HOME>/mobile/traces.jsonl`.
 *
 * The skip/redact policy matches `ml/functiongemma-mobile/build_dataset.py`:
 * sensitive packages, FLAG_SECURE, password fields and trace-disabled bridges
 * write nothing; every string is run through `MobileSafety.redact`.
 */
object MobileTrace {

  fun append(context: Context, rawBody: ByteArray): JSONObject {
    if (!MobilePrefs.traceEnabled(context)) {
      return JSONObject().put("ok", true).put("written", false).put("reason", "trace disabled")
    }
    val record = try {
      JSONObject(String(rawBody, StandardCharsets.UTF_8))
    } catch (e: Exception) {
      return JSONObject().put("ok", false).put("written", false).put("error", "bad trace json: ${e.message}")
    }
    return appendRecord(context, record)
  }

  fun appendRecord(context: Context, record: JSONObject): JSONObject {
    if (!MobilePrefs.traceEnabled(context)) {
      return JSONObject().put("ok", true).put("written", false).put("reason", "trace disabled")
    }
    val pkg = record.optString("app_package", record.optString("package", ""))
    val flagSecure = record.optBoolean("flag_secure", record.optBoolean("flagSecure", false))
    val hasPassword = record.optBoolean("has_password", record.optBoolean("hasPassword", false))
    val linesArr = record.optJSONArray("screen_lines")
    val lines = mutableListOf<String>()
    if (linesArr != null) {
      for (i in 0 until linesArr.length()) {
        val v = linesArr.opt(i)
        if (v is String) lines.add(v)
      }
    }
    if (MobileSafety.shouldSkipTrace(pkg, flagSecure, lines) || hasPassword) {
      return JSONObject().put("ok", true).put("written", false).put("reason", "sensitive screen")
    }
    val out = JSONObject()
      .put("goal", MobileSafety.redact(record.optString("goal", "")))
      .put("app_package", pkg)
      .put("screen_lines", JSONArray(lines.map { MobileSafety.redact(it) }))
      .put("action", redactValue(record.opt("action")))
      .put("outcome_success", record.optBoolean("outcome_success", false))
      .put("user_correction", redactValue(record.opt("user_correction") ?: false))
      .put("ts", isoNow())
    return try {
      val dir = File(hermesHome(context), "mobile").apply { mkdirs() }
      val file = File(dir, "traces.jsonl")
      file.appendText(out.toString() + "\n", StandardCharsets.UTF_8)
      JSONObject().put("ok", true).put("written", true)
    } catch (e: Exception) {
      JSONObject().put("ok", false).put("written", false).put("error", "trace write failed: ${e.message}")
    }
  }

  private fun redactValue(value: Any?): Any {
    return when (value) {
      null, JSONObject.NULL -> JSONObject.NULL
      is String -> MobileSafety.redact(value)
      is JSONObject -> {
        val out = JSONObject()
        for (key in value.keys()) out.put(key, redactValue(value.opt(key)))
        out
      }
      is JSONArray -> {
        val out = JSONArray()
        for (i in 0 until value.length()) out.put(redactValue(value.opt(i)))
        out
      }
      is Boolean, is Number -> value
      else -> MobileSafety.redact(value.toString())
    }
  }

  private fun hermesHome(context: Context): File {
    val env = System.getenv("HERMES_HOME")
    return if (!env.isNullOrBlank()) File(env) else File(context.applicationContext.filesDir, ".hermes")
  }

  private fun isoNow(): String {
    val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
    fmt.timeZone = TimeZone.getTimeZone("UTC")
    return fmt.format(Date())
  }
}
