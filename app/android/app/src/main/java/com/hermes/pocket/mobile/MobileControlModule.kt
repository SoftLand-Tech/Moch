package com.hermes.pocket.mobile

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.accessibility.AccessibilityManager
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.ReadableType
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.hermes.pocket.hermes.MochNative
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.util.Locale

/**
 * RN bridge for Mobile Control.
 *
 * Exposes the relay (port/token), accessibility + policy prefs, the overlay
 * toggle, local-model runner control through the Rust JNI runtime, model
 * import, trace append and handoff acks. Events go to JS as
 * `mochMobileHandoff`, `mochMobileHandoffResolved`, `mochMobilePttDown/Up`,
 * `mochMobileStop` and `mochMobileAccessibility`.
 */
class MobileControlModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

  override fun getName() = "MobileControl"

  init {
    MobileEvents.sink = { event, payload -> emitToJs(event, payload) }
  }

  private fun emitToJs(event: String, payload: JSONObject) {
    try {
      val map = jsonToWritable(payload)
      reactApplicationContext
        .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
        .emit(event, map)
    } catch (_: Throwable) {
    }
  }

  // ── Conversions ───────────────────────────────────────────────────────────

  private fun jsonToWritable(obj: JSONObject): WritableMap {
    val map = Arguments.createMap()
    for (key in obj.keys()) {
      when (val v = obj.opt(key)) {
        is JSONObject -> map.putMap(key, jsonToWritable(v))
        is JSONArray -> map.putArray(key, jsonToWritableArray(v))
        is Boolean -> map.putBoolean(key, v)
        is Int -> map.putInt(key, v)
        is Long -> map.putDouble(key, v.toDouble())
        is Double -> map.putDouble(key, v)
        is Float -> map.putDouble(key, v.toDouble())
        is String -> map.putString(key, v)
        JSONObject.NULL, null -> map.putNull(key)
        else -> map.putString(key, v.toString())
      }
    }
    return map
  }

  private fun jsonToWritableArray(arr: JSONArray): WritableArray {
    val out = Arguments.createArray()
    for (i in 0 until arr.length()) {
      when (val v = arr.opt(i)) {
        is JSONObject -> out.pushMap(jsonToWritable(v))
        is JSONArray -> out.pushArray(jsonToWritableArray(v))
        is Boolean -> out.pushBoolean(v)
        is Int -> out.pushInt(v)
        is Long -> out.pushDouble(v.toDouble())
        is Double -> out.pushDouble(v)
        is String -> out.pushString(v)
        JSONObject.NULL, null -> out.pushNull()
        else -> out.pushString(v.toString())
      }
    }
    return out
  }

  private fun fromReadable(map: ReadableMap): JSONObject {
    val out = JSONObject()
    val keys = map.keySetIterator()
    while (keys.hasNextKey()) {
      val key = keys.nextKey()
      when (map.getType(key)) {
        ReadableType.Null -> out.put(key, JSONObject.NULL)
        ReadableType.Boolean -> out.put(key, map.getBoolean(key))
        ReadableType.Number -> out.put(key, map.getDouble(key))
        ReadableType.String -> out.put(key, map.getString(key))
        ReadableType.Map -> out.put(key, fromReadable(map.getMap(key)!!))
        ReadableType.Array -> out.put(key, fromReadableArray(map.getArray(key)!!))
      }
    }
    return out
  }

  private fun fromReadableArray(arr: ReadableArray): JSONArray {
    val out = JSONArray()
    for (i in 0 until arr.size()) {
      when (arr.getType(i)) {
        ReadableType.Null -> out.put(JSONObject.NULL)
        ReadableType.Boolean -> out.put(arr.getBoolean(i))
        ReadableType.Number -> out.put(arr.getDouble(i))
        ReadableType.String -> out.put(arr.getString(i))
        ReadableType.Map -> out.put(fromReadable(arr.getMap(i)!!))
        ReadableType.Array -> out.put(fromReadableArray(arr.getArray(i)!!))
      }
    }
    return out
  }

  private fun statusMap(): WritableMap {
    val ctx = reactApplicationContext
    val relay = MobileRelay.status()
    val packages = JSONArray()
    MobilePrefs.policyPackages(ctx).forEach { packages.put(it) }
    val obj = JSONObject()
      .put("running", relay.running)
      .put("port", relay.port)
      .put("token", relay.token ?: JSONObject.NULL)
      .put("lastError", relay.lastError ?: JSONObject.NULL)
      .put("accessibilityEnabled", isAccessibilityEnabled(ctx))
      .put("enabled", MobilePrefs.enabled(ctx))
      .put("overlayEnabled", MobilePrefs.overlayEnabled(ctx))
      .put("traceEnabled", MobilePrefs.traceEnabled(ctx))
      .put("policyMode", MobilePrefs.policyMode(ctx))
      .put("policyPackages", packages)
      .put("stopRequested", MobileRuntime.isStopped())
      .put("handoffRequestId", MobileSafetyGate.currentId() ?: JSONObject.NULL)
      .put("overlayActive", MobileOverlay.isPillVisible())
      // Android 10+ background activity start exemption ("Display over other
      // apps"). The HUD itself still uses TYPE_ACCESSIBILITY_OVERLAY only.
      .put("displayOverOtherApps", try { Settings.canDrawOverlays(ctx) } catch (_: Throwable) { false })
      // Android 10 (Q) introduced background-activity-start restrictions.
      .put("backgroundLaunchNeedsOverlay", Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q)
    return jsonToWritable(obj)
  }

  // ── Relay / lifecycle ─────────────────────────────────────────────────────

  @ReactMethod
  fun status(promise: Promise) {
    try {
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_control_status", e.message, e)
    }
  }

  @ReactMethod
  fun ensureRunning(preferPort: Int, promise: Promise) {
    Thread {
      try {
        if (!MobileRelay.status().running) MobileRelay.start(reactApplicationContext, preferPort)
        MobileOverlay.refreshPill()
        promise.resolve(statusMap())
      } catch (e: Exception) {
        promise.reject("mobile_relay_start", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun stop(promise: Promise) {
    Thread {
      try {
        MobileRelay.stop()
        promise.resolve(statusMap())
      } catch (e: Exception) {
        promise.reject("mobile_relay_stop", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun setEnabled(enabled: Boolean, promise: Promise) {
    Thread {
      try {
        val ctx = reactApplicationContext
        MobilePrefs.setEnabled(ctx, enabled)
        if (enabled) {
          MobileRuntime.clearStop()
          if (!MobileRelay.status().running) MobileRelay.start(ctx, 9338)
        } else {
          MobileSafetyGate.stopAll()
          MobileRelay.stop()
        }
        MobileOverlay.refreshPill()
        promise.resolve(statusMap())
      } catch (e: Exception) {
        promise.reject("mobile_enabled", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun isAccessibilityEnabled(promise: Promise) {
    try {
      promise.resolve(isAccessibilityEnabled(reactApplicationContext))
    } catch (e: Exception) {
      promise.reject("mobile_accessibility", e.message, e)
    }
  }

  @ReactMethod
  fun openAccessibilitySettings(promise: Promise) {
    try {
      val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      reactApplicationContext.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("mobile_open_a11y", e.message, e)
    }
  }

  @ReactMethod
  fun openAppDetailsSettings(promise: Promise) {
    try {
      val intent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", reactApplicationContext.packageName, null),
      ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      reactApplicationContext.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("mobile_open_details", e.message, e)
    }
  }

  // ── Prefs / policy ────────────────────────────────────────────────────────

  @ReactMethod
  fun setOverlayEnabled(enabled: Boolean, promise: Promise) {
    try {
      val ctx = reactApplicationContext
      MobilePrefs.setOverlayEnabled(ctx, enabled)
      if (enabled) MobileOverlay.refreshPill() else MobileOverlay.removePill()
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_overlay", e.message, e)
    }
  }

  @ReactMethod
  fun isDisplayOverOtherAppsGranted(promise: Promise) {
    try {
      promise.resolve(Settings.canDrawOverlays(reactApplicationContext))
    } catch (e: Exception) {
      promise.reject("mobile_overlay_permission", e.message, e)
    }
  }

  @ReactMethod
  fun openDisplayOverOtherAppsSettings(promise: Promise) {
    try {
      val intent = Intent(
        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
        Uri.parse("package:${reactApplicationContext.packageName}"),
      ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      reactApplicationContext.startActivity(intent)
      promise.resolve(true)
    } catch (e: Exception) {
      promise.reject("mobile_overlay_permission_open", e.message, e)
    }
  }

  @ReactMethod
  fun setTraceEnabled(enabled: Boolean, promise: Promise) {
    try {
      MobilePrefs.setTraceEnabled(reactApplicationContext, enabled)
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_trace", e.message, e)
    }
  }

  @ReactMethod
  fun setPolicyMode(mode: String, promise: Promise) {
    try {
      MobilePrefs.setPolicyMode(reactApplicationContext, mode)
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_policy_mode", e.message, e)
    }
  }

  @ReactMethod
  fun setPolicyPackages(packages: ReadableArray, promise: Promise) {
    try {
      val out = ArrayList<String>(packages.size())
      for (i in 0 until packages.size()) {
        val p = packages.getString(i)
        if (!p.isNullOrBlank()) out.add(p)
      }
      MobilePrefs.setPolicyPackages(reactApplicationContext, out)
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_policy_packages", e.message, e)
    }
  }

  @ReactMethod
  fun listLaunchableApps(promise: Promise) {
    Thread {
      try {
        val ctx = reactApplicationContext
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val activities = pm.queryIntentActivities(intent, 0)
        val byPkg = LinkedHashMap<String, WritableMap>()
        for (ri in activities) {
          val info = ri.activityInfo?.applicationInfo ?: continue
          val pkg = info.packageName
          if (byPkg.containsKey(pkg)) continue
          val label = try {
            info.loadLabel(pm).toString().trim()
          } catch (_: Throwable) {
            pkg
          }
          if (label.isBlank()) continue
          byPkg[pkg] = Arguments.createMap().apply {
            putString("label", label)
            putString("package", pkg)
          }
        }
        val arr = Arguments.createArray()
        byPkg.values.sortedBy { it.getString("label").orEmpty().lowercase(Locale.ROOT) }.forEach { arr.pushMap(it) }
        promise.resolve(arr)
      } catch (e: Exception) {
        promise.reject("mobile_list_apps", e.message, e)
      }
    }.start()
  }

  // ── Trace / handoff / stop ───────────────────────────────────────────────

  @ReactMethod
  fun appendTrace(record: ReadableMap, promise: Promise) {
    Thread {
      try {
        val result = MobileTrace.appendRecord(reactApplicationContext, fromReadable(record))
        promise.resolve(jsonToWritable(result))
      } catch (e: Exception) {
        promise.reject("mobile_trace_append", e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun handoffAck(requestId: String, accepted: Boolean) {
    MobileSafetyGate.ack(requestId, accepted)
  }

  @ReactMethod
  fun stopRequested(promise: Promise) {
    promise.resolve(MobileRuntime.isStopped())
  }

  @ReactMethod
  fun requestStop(promise: Promise) {
    try {
      MobileSafetyGate.stopAll()
      MobileRuntime.requestStop()
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_stop_request", e.message, e)
    }
  }

  @ReactMethod
  fun clearStop(promise: Promise) {
    try {
      MobileRuntime.clearStop()
      promise.resolve(statusMap())
    } catch (e: Exception) {
      promise.reject("mobile_clear_stop", e.message, e)
    }
  }

  // ── Local model ──────────────────────────────────────────────────────────

  @ReactMethod
  fun localModelStatus(promise: Promise) {
    jniJson(promise, "mobile_model_status") { MochNative.nativeMobileModelStatusJson() }
  }

  @ReactMethod
  fun localModelStart(autoInstall: Boolean, promise: Promise) {
    jniJson(promise, "mobile_model_start") { MochNative.nativeMobileModelStart(autoInstall) }
  }

  @ReactMethod
  fun localModelStop(promise: Promise) {
    jniJson(promise, "mobile_model_stop") { MochNative.nativeMobileModelStop() }
  }

  private fun jniJson(promise: Promise, code: String, call: () -> String) {
    Thread {
      try {
        val raw = call()
        val obj = try {
          JSONObject(raw)
        } catch (e: Exception) {
          JSONObject().put("ok", false).put("error", "bad JNI json: ${e.message}")
        }
        promise.resolve(jsonToWritable(obj))
      } catch (e: Throwable) {
        promise.reject(code, e.message, e)
      }
    }.start()
  }

  @ReactMethod
  fun importModel(uri: String, promise: Promise) {
    Thread {
      try {
        val ctx = reactApplicationContext
        val target = File(File(hermesHome(ctx), "mobile"), "models")
        target.mkdirs()
        val model = File(target, MODEL_FILE)
        val tmp = File(target, "$MODEL_FILE.part")
        val stream = ctx.contentResolver.openInputStream(Uri.parse(uri))
          ?: throw IllegalStateException("cannot open the selected model URI")
        stream.use { input -> copyGguf(input, tmp) }
        if (!looksLikeGguf(tmp)) {
          tmp.delete()
          throw IllegalStateException("Not a GGUF model file (missing magic)")
        }
        if (model.exists()) model.delete()
        if (!tmp.renameTo(model)) {
          tmp.copyTo(model, overwrite = true)
          tmp.delete()
        }
        val obj = JSONObject()
          .put("ok", true)
          .put("modelPath", model.absolutePath)
          .put("modelBytes", model.length())
          .put("imported", true)
        promise.resolve(jsonToWritable(obj))
      } catch (e: Exception) {
        promise.reject("mobile_import_model", e.message, e)
      }
    }.start()
  }

  private fun copyGguf(input: InputStream, dest: File) {
    FileOutputStream(dest).use { out ->
      val buf = ByteArray(1 shl 20)
      while (true) {
        val n = input.read(buf)
        if (n < 0) break
        out.write(buf, 0, n)
      }
    }
  }

  private fun looksLikeGguf(file: File): Boolean {
    if (!file.isFile || file.length() < 8) return false
    val head = ByteArray(4)
    return try {
      file.inputStream().use { it.read(head) }
      head[0] == 'G'.code.toByte() && head[1] == 'G'.code.toByte() &&
        head[2] == 'U'.code.toByte() && head[3] == 'F'.code.toByte()
    } catch (_: Throwable) {
      false
    }
  }

  private fun hermesHome(context: android.content.Context): File {
    val env = System.getenv("HERMES_HOME")
    return if (!env.isNullOrBlank()) File(env) else File(context.applicationContext.filesDir, ".hermes")
  }

  companion object {
    const val MODEL_FILE = "moch-fg270m-q8_0.gguf"

    fun isAccessibilityEnabled(context: android.content.Context): Boolean {
      return try {
        val am = context.getSystemService(AccessibilityManager::class.java) ?: return false
        val expected = ComponentName(context, MochAccessibilityService::class.java)
        val list = am.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
        list.any { info ->
          val si = info.resolveInfo?.serviceInfo
          si != null && si.packageName == expected.packageName && si.name == expected.className
        }
      } catch (_: Throwable) {
        false
      }
    }
  }
}
